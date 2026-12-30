/**
 * MCP Auth Storage Module
 *
 * Handles secure URL-scoped storage of OAuth credentials, tokens, and client
 * information in the operating system credential store.
 */

import { randomUUID } from "node:crypto";
import { getAuthSecretStore, withAuthSecretLock, type AuthSecretStore } from "./keyring-store.ts";
import {
  linuxKeyringRecoveryAuthSecretStore,
  shouldAttemptLinuxKeyringRecovery,
} from "./keyring-recovery.ts";
import {
  InvalidOAuthCredentialRecordError,
  OAuthCredentialStoreError,
  formatOAuthCredentialStoreUnavailable,
} from "./credential-store-errors.ts";
export {
  OAuthCredentialStoreError,
  formatOAuthCredentialStoreUnavailable,
} from "./credential-store-errors.ts";
import {
  catalogGrantId,
  validateAuthEntry,
  type AuthEntry,
  type AuthIdentity,
  type OAuthCredentialStatus,
  type StoredClientInfo,
  type StoredTokens,
} from "./auth-record-types.ts";
import {
  getAuthEntryAccount,
  parseJsonPayload,
  readSecureAuthPayloadFromStore,
  removeAuthEntryFromStore,
  writeSecureAuthEntryToStore,
} from "./credential-payloads.ts";
export type {
  AuthEntry,
  AuthIdentity,
  OAuthCredentialStatus,
  StoredClientInfo,
  StoredTokens,
} from "./auth-record-types.ts";

const AUTH_SECRET_SERVICE = "fitch-mcp-adapter.oauth";
const storageRevisions = new Map<string, number>();

export interface TokenSnapshot {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
}

export interface UpdateTokensOptions {
  /** Preserve stored refreshToken and scope when omitted by a same-issuer refresh response. */
  preserveOnRefresh?: boolean;
}

function bumpAuthStorageRevision(identity: AuthIdentity): void {
  const account = getAuthEntryAccount(identity);
  storageRevisions.set(account, (storageRevisions.get(account) ?? 0) + 1);
}

/** Monotonic in-process revision for this credential identity; used to invalidate token caches. */
export function getAuthStorageRevision(identity: AuthIdentity): number {
  return storageRevisions.get(getAuthEntryAccount(identity)) ?? 0;
}

function issuersCompatible(existing: string | undefined, incoming: string | undefined): boolean {
  if (existing === undefined || existing === "" || incoming === undefined || incoming === "") {
    return true;
  }
  return (
    existing === incoming ||
    (existing.endsWith("/") && existing.slice(0, -1) === incoming) ||
    (incoming.endsWith("/") && incoming.slice(0, -1) === existing)
  );
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

function mergeRefreshedTokens(
  existing: StoredTokens | undefined,
  incoming: StoredTokens,
): StoredTokens {
  if (!existing || !issuersCompatible(existing.issuer, incoming.issuer)) {
    return incoming;
  }
  const merged: StoredTokens = { ...incoming };
  merged.catalogGrantId = catalogGrantId(existing);
  const refreshToken = nonEmpty(incoming.refreshToken) ?? nonEmpty(existing.refreshToken);
  const scope = nonEmpty(incoming.scope) ?? nonEmpty(existing.scope);
  if (refreshToken !== undefined) {
    merged.refreshToken = refreshToken;
  } else {
    delete merged.refreshToken;
  }
  if (scope !== undefined) {
    merged.scope = scope;
  }
  return merged;
}

function withCredentialLock<T>(
  identity: AuthIdentity,
  action: OAuthCredentialStoreError["operation"],
  operation: () => Promise<T>,
): Promise<T> {
  return withAuthSecretLock(AUTH_SECRET_SERVICE, getAuthEntryAccount(identity), action, operation);
}

async function parseAuthEntryPayload(
  serverName: string,
  payload: string,
  source: string,
): Promise<AuthEntry> {
  const entry = await validateAuthEntry(parseJsonPayload(serverName, payload, source));
  if (!entry) {
    throw new InvalidOAuthCredentialRecordError(
      `Invalid OAuth credential record for ${serverName} at ${source}`,
    );
  }
  return entry;
}

async function withLinuxRecovery<T>(
  service: string,
  operation: (store: AuthSecretStore) => Promise<T>,
): Promise<T> {
  try {
    const store = await getAuthSecretStore(service);
    return await operation(store);
  } catch (error) {
    if (!shouldAttemptLinuxKeyringRecovery(error)) {
      throw error;
    }
    return await operation(linuxKeyringRecoveryAuthSecretStore(service));
  }
}

async function writeSecureAuthEntry(identity: AuthIdentity, entry: AuthEntry): Promise<void> {
  const storedEntry = { ...entry, serverUrl: identity.serverUrl };
  const account = getAuthEntryAccount(identity);
  await withLinuxRecovery(AUTH_SECRET_SERVICE, (store) =>
    writeSecureAuthEntryToStore(store, identity.serverName, account, storedEntry),
  );
}

async function readSecureAuthEntry(identity: AuthIdentity): Promise<AuthEntry | undefined> {
  const account = getAuthEntryAccount(identity);
  return await withLinuxRecovery(AUTH_SECRET_SERVICE, async (store) => {
    const stored = await readSecureAuthPayloadFromStore(store, identity.serverName, account);
    return stored === undefined
      ? undefined
      : await parseAuthEntryPayload(identity.serverName, stored.payload, stored.source);
  });
}

async function removeSecureAuthEntry(identity: AuthIdentity): Promise<void> {
  const account = getAuthEntryAccount(identity);
  await withLinuxRecovery(AUTH_SECRET_SERVICE, (store) =>
    removeAuthEntryFromStore(store, identity.serverName, account),
  );
}

function matchesIdentity(entry: AuthEntry | undefined, identity: AuthIdentity): entry is AuthEntry {
  return entry !== undefined && entry.serverUrl !== "" && entry.serverUrl === identity.serverUrl;
}

async function readAuthEntry(identity: AuthIdentity): Promise<AuthEntry | undefined> {
  const scoped = await readSecureAuthEntry(identity);
  return matchesIdentity(scoped, identity) ? scoped : undefined;
}

/** Read credentials for exactly this configured name and URL. */
export async function getAuthEntry(identity: AuthIdentity): Promise<AuthEntry | undefined> {
  return await withCredentialLock(identity, "read", () => readAuthEntry(identity));
}

export async function getAuthForUrl(identity: AuthIdentity): Promise<AuthEntry | undefined> {
  return await getAuthEntry(identity);
}

/** Inspect credentials; unavailable storage is not reported as missing. */
export async function inspectAuthForUrl(identity: AuthIdentity): Promise<OAuthCredentialStatus> {
  try {
    const entry = await withCredentialLock(identity, "read", () => readAuthEntry(identity));
    return entry === undefined ? { status: "absent" } : { status: "present", entry };
  } catch (error) {
    if (error instanceof OAuthCredentialStoreError) {
      return { status: "unavailable", message: formatOAuthCredentialStoreUnavailable(error) };
    }
    if (error instanceof InvalidOAuthCredentialRecordError) {
      return { status: "unavailable", message: error.message };
    }
    throw error;
  }
}

/** Save a copy whose stored URL always comes from the credential identity. */
export async function saveAuthEntry(
  identity: AuthIdentity,
  entry: Readonly<AuthEntry>,
): Promise<void> {
  await withCredentialLock(identity, "write", () => writeAuthEntry(identity, entry));
}

async function writeAuthEntry(identity: AuthIdentity, entry: Readonly<AuthEntry>): Promise<void> {
  await writeSecureAuthEntry(identity, entry);
  bumpAuthStorageRevision(identity);
}

export async function removeAuthEntry(identity: AuthIdentity): Promise<void> {
  await withCredentialLock(identity, "remove", async () => {
    await removeSecureAuthEntry(identity);
    bumpAuthStorageRevision(identity);
  });
}

export async function updateTokens(
  identity: AuthIdentity,
  tokens: StoredTokens,
  updateOptions?: UpdateTokensOptions,
): Promise<StoredTokens> {
  return await withCredentialLock(identity, "write", async () => {
    const entry = (await readAuthEntry(identity)) ?? {};
    const nextTokens =
      updateOptions?.preserveOnRefresh === true
        ? mergeRefreshedTokens(entry.tokens, tokens)
        : tokens;
    entry.tokens = { ...nextTokens, catalogGrantId: nextTokens.catalogGrantId ?? randomUUID() };
    await writeAuthEntry(identity, entry);
    return entry.tokens;
  });
}

export async function updateClientInfo(
  identity: AuthIdentity,
  clientInfo: StoredClientInfo,
): Promise<void> {
  await withCredentialLock(identity, "write", async () => {
    const entry = (await readAuthEntry(identity)) ?? {};
    entry.clientInfo = clientInfo;
    await writeAuthEntry(identity, entry);
  });
}

export async function getOAuthState(identity: AuthIdentity): Promise<string | undefined> {
  return (await getAuthEntry(identity))?.oauthState;
}

export async function clearAllCredentials(identity: AuthIdentity): Promise<void> {
  await removeAuthEntry(identity);
}

async function clearField(
  identity: AuthIdentity,
  field: "codeVerifier" | "oauthState" | "clientInfo" | "tokens",
): Promise<void> {
  await withCredentialLock(identity, "write", async () => {
    let entry: AuthEntry | undefined;
    try {
      entry = await readAuthEntry(identity);
    } catch (error) {
      if (!(error instanceof InvalidOAuthCredentialRecordError)) {
        throw error;
      }
      await removeSecureAuthEntry(identity);
      bumpAuthStorageRevision(identity);
      return;
    }
    if (entry && Object.hasOwn(entry, field)) {
      delete entry[field];
      await writeAuthEntry(identity, entry);
    }
  });
}

export async function clearCodeVerifier(identity: AuthIdentity): Promise<void> {
  await clearField(identity, "codeVerifier");
}

export async function clearOAuthState(identity: AuthIdentity): Promise<void> {
  await clearField(identity, "oauthState");
}

export async function clearClientInfo(identity: AuthIdentity): Promise<void> {
  await clearField(identity, "clientInfo");
}

export async function clearTokens(identity: AuthIdentity): Promise<void> {
  await clearField(identity, "tokens");
}

/**
 * Stamp a discovered issuer onto stored tokens only if storage still holds the matching
 * token snapshot without an issuer, preserving any existing or legacy catalog grant ID.
 */
export async function stampTokenIssuerIfMatching(
  identity: AuthIdentity,
  expected: TokenSnapshot,
  issuer: string,
): Promise<StoredTokens | undefined> {
  return await withCredentialLock(identity, "write", async () => {
    const entry = await readAuthEntry(identity);
    const current = entry?.tokens;
    if (!entry || !current) {
      return;
    }
    if (
      current.accessToken !== expected.accessToken ||
      current.refreshToken !== expected.refreshToken ||
      current.issuer !== undefined
    ) {
      return current;
    }
    entry.tokens = {
      ...current,
      issuer,
      catalogGrantId: catalogGrantId(current),
    };
    await writeAuthEntry(identity, entry);
    return entry.tokens;
  });
}

/**
 * Stamp a discovered issuer onto stored client info only if storage still holds the same
 * client registration without an issuer.
 */
export async function stampClientIssuerIfMatching(
  identity: AuthIdentity,
  clientId: string,
  issuer: string,
): Promise<boolean> {
  return await withCredentialLock(identity, "write", async () => {
    const entry = await readAuthEntry(identity);
    const current = entry?.clientInfo;
    if (!entry || !current || current.clientId !== clientId || current.issuer !== undefined) {
      return false;
    }
    entry.clientInfo = { ...current, issuer };
    await writeAuthEntry(identity, entry);
    return true;
  });
}

/**
 * Conditionally clear stored OAuth state only if storage still holds the expected state.
 */
export async function clearOAuthStateIfMatching(
  identity: AuthIdentity,
  expectedState: string,
): Promise<boolean> {
  return await withCredentialLock(identity, "write", async () => {
    const entry = await readAuthEntry(identity);
    if (!entry || entry.oauthState !== expectedState) {
      return false;
    }
    delete entry.oauthState;
    await writeAuthEntry(identity, entry);
    return true;
  });
}

/**
 * Conditionally clear stored tokens only if storage still holds the exact failing snapshot.
 * Prevents a stale refresh failure from wiping newer tokens written by another request or session.
 */
export async function clearTokensIfMatching(
  identity: AuthIdentity,
  expected: TokenSnapshot,
): Promise<boolean> {
  return await withCredentialLock(identity, "write", async () => {
    const entry = await readAuthEntry(identity);
    const current = entry?.tokens;
    if (
      !entry ||
      !current ||
      current.accessToken !== expected.accessToken ||
      current.refreshToken !== expected.refreshToken
    ) {
      return false;
    }
    delete entry.tokens;
    await writeAuthEntry(identity, entry);
    return true;
  });
}
