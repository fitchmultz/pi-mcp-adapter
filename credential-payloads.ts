import { hash } from "node:crypto";
import type { AuthEntry, AuthIdentity } from "./auth-record-types.ts";
import {
  InvalidOAuthCredentialRecordError,
  OAuthCredentialStoreError,
} from "./credential-store-errors.ts";
import type { AuthSecretStore } from "./keyring-store.ts";

const AUTH_SECRET_MAX_CHUNKS = 1024;
const AUTH_STALE_MAX_TOTAL_CHUNKS = 4096;
const AUTH_CHUNK_MANIFEST_KEY = "__piMcpAdapterOAuthChunked";
const AUTH_STALE_CHUNKS_KEY = "__piMcpAdapterOAuthStaleChunks";

interface AuthEntryChunkRef {
  chunkCount: number;
  chunkDigest: string;
}

interface AuthEntryChunkManifest extends AuthEntryChunkRef {
  [AUTH_CHUNK_MANIFEST_KEY]: 1;
}

interface CredentialPayload {
  payload: string;
  source: string;
}

export function authSecretChunkSize(platform = process.platform): number {
  // Windows Credential Manager limits records to 2,560 bytes of UTF-16.
  return platform === "win32" ? 1200 : 1800;
}

export function getAuthEntryAccount(identity: AuthIdentity): string {
  if (typeof identity.serverName !== "string" || typeof identity.serverUrl !== "string") {
    throw new Error("MCP credential identity requires a server name and exact URL");
  }
  return `v2-sha256-${hash("sha256", JSON.stringify([identity.serverName, identity.serverUrl]), "hex")}`;
}

export function parseJsonPayload(serverName: string, payload: string, source: string): unknown {
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    throw new InvalidOAuthCredentialRecordError(
      `Invalid OAuth credential record for ${serverName} at ${source}: malformed JSON`,
    );
  }
}

function isChunkRef(value: unknown): value is AuthEntryChunkRef {
  return (
    typeof value === "object" &&
    value !== null &&
    "chunkCount" in value &&
    typeof value.chunkCount === "number" &&
    Number.isSafeInteger(value.chunkCount) &&
    value.chunkCount > 0 &&
    value.chunkCount <= AUTH_SECRET_MAX_CHUNKS &&
    "chunkDigest" in value &&
    typeof value.chunkDigest === "string" &&
    /^[a-f0-9]{16}$/.test(value.chunkDigest)
  );
}

function isChunkManifest(value: unknown): value is AuthEntryChunkManifest {
  return (
    typeof value === "object" &&
    value !== null &&
    AUTH_CHUNK_MANIFEST_KEY in value &&
    value[AUTH_CHUNK_MANIFEST_KEY] === 1 &&
    isChunkRef(value)
  );
}

function getChunkAccount(account: string, ref: AuthEntryChunkRef, index: number): string {
  return `${account}.chunk.${ref.chunkDigest}.${index}`;
}

function parseManifest(serverName: string, payload: string, source: string) {
  const parsed = parseJsonPayload(serverName, payload, source);
  return isChunkManifest(parsed) ? parsed : undefined;
}

function sameChunkRef(
  left: AuthEntryChunkRef | undefined,
  right: AuthEntryChunkRef | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.chunkDigest === right.chunkDigest &&
    left.chunkCount === right.chunkCount
  );
}

function totalChunkCount(refs: readonly AuthEntryChunkRef[]): number {
  return refs.reduce((sum, ref) => sum + ref.chunkCount, 0);
}

function collectStaleChunkRefs(
  previousManifest: AuthEntryChunkManifest | undefined,
  previousStale: readonly AuthEntryChunkRef[],
  currentRef: AuthEntryChunkRef | undefined,
): AuthEntryChunkRef[] {
  const byDigest = new Map<string, AuthEntryChunkRef>();
  const add = (ref: AuthEntryChunkRef | undefined): void => {
    if (!ref || ref.chunkDigest === currentRef?.chunkDigest) {
      return;
    }
    const existing = byDigest.get(ref.chunkDigest);
    if (existing === undefined || ref.chunkCount > existing.chunkCount) {
      byDigest.set(ref.chunkDigest, { chunkCount: ref.chunkCount, chunkDigest: ref.chunkDigest });
    }
  };
  for (const ref of previousStale) {
    add(ref);
  }
  add(previousManifest);
  return [...byDigest.values()];
}

async function drainStaleRefsToBudget(
  store: AuthSecretStore,
  account: string,
  previousManifest: AuthEntryChunkManifest | undefined,
  currentRef: AuthEntryChunkRef | undefined,
  staleRefs: readonly AuthEntryChunkRef[],
): Promise<AuthEntryChunkRef[]> {
  const remaining = [...staleRefs];
  let total = totalChunkCount(remaining);
  for (let index = 0; index < remaining.length && total > AUTH_STALE_MAX_TOTAL_CHUNKS;) {
    const candidate = remaining[index];
    if (
      !candidate ||
      candidate.chunkDigest === previousManifest?.chunkDigest ||
      candidate.chunkDigest === currentRef?.chunkDigest
    ) {
      index += 1;
      continue;
    }
    await removeChunkPayloads(store, account, candidate);
    remaining.splice(index, 1);
    total -= candidate.chunkCount;
  }
  if (total > AUTH_STALE_MAX_TOTAL_CHUNKS) {
    throw new Error(
      `Pending stale OAuth credential chunks exceed cleanup budget (${AUTH_STALE_MAX_TOTAL_CHUNKS})`,
    );
  }
  return remaining;
}

function parseStaleChunkRefs(serverName: string, payload: string): AuthEntryChunkRef[] {
  const parsed = parseJsonPayload(serverName, payload, "OS secure credential store stale chunks");
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !(AUTH_STALE_CHUNKS_KEY in parsed) ||
    parsed[AUTH_STALE_CHUNKS_KEY] !== 1 ||
    !("staleChunks" in parsed) ||
    !Array.isArray(parsed.staleChunks) ||
    !parsed.staleChunks.every(isChunkRef)
  ) {
    throw new InvalidOAuthCredentialRecordError(
      `Invalid OAuth credential record for ${serverName} at OS secure credential store stale chunks`,
    );
  }
  if (totalChunkCount(parsed.staleChunks) > AUTH_STALE_MAX_TOTAL_CHUNKS) {
    throw new InvalidOAuthCredentialRecordError(
      `Invalid OAuth credential record for ${serverName} at OS secure credential store stale chunks`,
    );
  }
  return parsed.staleChunks;
}

function serializeManifest(ref: AuthEntryChunkRef): string {
  return JSON.stringify({
    [AUTH_CHUNK_MANIFEST_KEY]: 1,
    chunkCount: ref.chunkCount,
    chunkDigest: ref.chunkDigest,
  });
}

function serializeStaleChunkRefs(refs: readonly AuthEntryChunkRef[]): string {
  return JSON.stringify({ [AUTH_STALE_CHUNKS_KEY]: 1, staleChunks: refs });
}

async function removeChunkPayloads(
  store: AuthSecretStore,
  account: string,
  ref: AuthEntryChunkRef,
): Promise<void> {
  const errors: unknown[] = [];
  for (let index = 0; index < ref.chunkCount; index++) {
    try {
      await store.remove(getChunkAccount(account, ref, index));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) {
    const [error] = errors;
    throw error instanceof Error
      ? error
      : new Error("Failed to remove OAuth credential chunk", { cause: error });
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Failed to remove OAuth credential chunks", {
      cause: errors[0],
    });
  }
}

async function tryRemoveChunkPayloads(
  store: AuthSecretStore,
  account: string,
  ref: AuthEntryChunkRef | undefined,
): Promise<void> {
  if (!ref) {
    return;
  }
  try {
    await removeChunkPayloads(store, account, ref);
  } catch {
    // Preserve the primary credential-write failure during rollback.
  }
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function splitPayloadChunks(payload: string, maxChunkSize: number): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < payload.length) {
    let end = Math.min(offset + maxChunkSize, payload.length);
    if (
      end < payload.length &&
      end > offset + 1 &&
      isHighSurrogate(payload.charCodeAt(end - 1)) &&
      isLowSurrogate(payload.charCodeAt(end))
    ) {
      end -= 1;
    }
    chunks.push(payload.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function createChunkRef(payload: string, chunkCount: number): AuthEntryChunkRef {
  if (chunkCount > AUTH_SECRET_MAX_CHUNKS) {
    throw new Error(
      `OAuth credential payload exceeds maximum supported chunk count (${AUTH_SECRET_MAX_CHUNKS})`,
    );
  }
  return {
    chunkCount,
    chunkDigest: hash("sha256", payload, "hex").slice(0, 16),
  };
}

async function readChunkedAuthPayload(
  store: AuthSecretStore,
  serverName: string,
  account: string,
  manifest: AuthEntryChunkRef,
): Promise<string> {
  const chunks: string[] = [];
  for (let index = 0; index < manifest.chunkCount; index++) {
    const chunkAccount = getChunkAccount(account, manifest, index);
    try {
      const chunk = await store.read(chunkAccount);
      if (chunk === undefined) {
        throw new Error(`Missing OAuth credential chunk ${chunkAccount} for ${serverName}`);
      }
      chunks.push(chunk);
    } catch (error) {
      throw new OAuthCredentialStoreError(
        `Failed to read OAuth credentials for ${serverName} from the OS secure credential store`,
        "read",
        error,
      );
    }
  }
  const payload = chunks.join("");
  if (hash("sha256", payload, "hex").slice(0, 16) !== manifest.chunkDigest) {
    throw new OAuthCredentialStoreError(
      `Failed to read OAuth credentials for ${serverName} from the OS secure credential store`,
      "read",
      new Error(`OAuth credential chunk digest mismatch for ${serverName}`),
    );
  }
  return payload;
}

interface PreviousAuthState {
  readonly manifest: AuthEntryChunkManifest | undefined;
  readonly staleRaw: string | undefined;
  readonly stale: AuthEntryChunkRef[];
}

function parseStoredManifest(
  serverName: string,
  payload: string,
): AuthEntryChunkManifest | undefined {
  try {
    return parseManifest(serverName, payload, "OS secure credential store");
  } catch (error) {
    if (error instanceof InvalidOAuthCredentialRecordError) {
      return undefined;
    }
    throw error;
  }
}

function parseStoredStaleChunks(serverName: string, payload: string): AuthEntryChunkRef[] {
  try {
    return parseStaleChunkRefs(serverName, payload);
  } catch (error) {
    if (error instanceof InvalidOAuthCredentialRecordError) {
      return [];
    }
    throw error;
  }
}

async function readPreviousAuthState(
  store: AuthSecretStore,
  serverName: string,
  account: string,
  staleAccount: string,
): Promise<PreviousAuthState> {
  const previousPayload = await store.read(account);
  const staleRaw = await store.read(staleAccount);
  return {
    manifest:
      previousPayload === undefined ? undefined : parseStoredManifest(serverName, previousPayload),
    staleRaw,
    stale: staleRaw === undefined ? [] : parseStoredStaleChunks(serverName, staleRaw),
  };
}

async function writeChunkedPayload(
  store: AuthSecretStore,
  account: string,
  chunks: readonly string[],
  ref: AuthEntryChunkRef,
): Promise<void> {
  for (const [index, chunk] of chunks.entries()) {
    await store.write(getChunkAccount(account, ref, index), chunk);
  }
}

async function writeStaleBookkeeping(
  store: AuthSecretStore,
  staleAccount: string,
  pendingStale: readonly AuthEntryChunkRef[],
  previousStaleRaw: string | undefined,
): Promise<boolean> {
  if (pendingStale.length === 0) {
    return false;
  }
  const stalePayload = serializeStaleChunkRefs(pendingStale);
  if (stalePayload === previousStaleRaw) {
    return false;
  }
  await store.write(staleAccount, stalePayload);
  return true;
}

async function restoreStaleBookkeeping(
  store: AuthSecretStore,
  staleAccount: string,
  previousStaleRaw: string | undefined,
): Promise<void> {
  try {
    if (previousStaleRaw === undefined) {
      if ((await store.read(staleAccount)) !== undefined) {
        await store.remove(staleAccount);
      }
    } else {
      await store.write(staleAccount, previousStaleRaw);
    }
  } catch {
    // Preserve the primary credential-write failure.
  }
}

async function commitAuthPayload(
  store: AuthSecretStore,
  account: string,
  payload: string,
  currentRef: AuthEntryChunkRef | undefined,
  previousManifest: AuthEntryChunkManifest | undefined,
): Promise<void> {
  if (currentRef === undefined) {
    // Compact: multiline secrets corrupt gnome-keyring plaintext (GKeyFile) collections.
    await store.write(account, payload);
    return;
  }
  if (!sameChunkRef(previousManifest, currentRef)) {
    await store.write(account, serializeManifest(currentRef));
  }
}

async function cleanupStaleAfterCommit(
  store: AuthSecretStore,
  account: string,
  staleAccount: string,
  refs: readonly AuthEntryChunkRef[],
  hadStaleRecord: boolean,
): Promise<void> {
  if (refs.length === 0 ? !hadStaleRecord : !(await cleanupChunkRefs(store, account, refs))) {
    return;
  }
  try {
    await store.remove(staleAccount);
  } catch {
    // Cleanup refs stay retryable; the committed credential is already readable.
  }
}

export async function writeSecureAuthEntryToStore(
  store: AuthSecretStore,
  serverName: string,
  account: string,
  entry: AuthEntry,
): Promise<void> {
  const maxChunkSize = authSecretChunkSize();
  const payload = JSON.stringify(entry);
  if (store.singleRecord === true) {
    try {
      await store.write(account, payload);
      return;
    } catch (error) {
      throw new OAuthCredentialStoreError(
        `Failed to write OAuth credentials for ${serverName} to the OS secure credential store`,
        "write",
        error,
      );
    }
  }

  const staleAccount = `${account}.stale`;
  let previousStaleRaw: string | undefined;
  let currentChunkRef: AuthEntryChunkRef | undefined;
  let wroteChunks = false;
  let committed = false;
  let staleRecordChanged = false;
  try {
    const previous = await readPreviousAuthState(store, serverName, account, staleAccount);
    previousStaleRaw = previous.staleRaw;
    const chunks =
      payload.length > maxChunkSize ? splitPayloadChunks(payload, maxChunkSize) : undefined;
    const currentRef = chunks === undefined ? undefined : createChunkRef(payload, chunks.length);
    currentChunkRef = currentRef;
    const pendingStale = await drainStaleRefsToBudget(
      store,
      account,
      previous.manifest,
      currentRef,
      collectStaleChunkRefs(previous.manifest, previous.stale, currentRef),
    );

    if (chunks !== undefined && currentRef !== undefined) {
      // A matching manifest may still have missing chunks after interrupted cleanup/removal.
      // Rewrite them, but only roll back chunks that did not already belong to the committed set.
      wroteChunks = previous.manifest?.chunkDigest !== currentRef.chunkDigest;
      await writeChunkedPayload(store, account, chunks, currentRef);
    }
    staleRecordChanged = await writeStaleBookkeeping(
      store,
      staleAccount,
      pendingStale,
      previousStaleRaw,
    );
    await commitAuthPayload(store, account, payload, currentRef, previous.manifest);
    committed = true;
    await cleanupStaleAfterCommit(
      store,
      account,
      staleAccount,
      pendingStale,
      previousStaleRaw !== undefined,
    );
  } catch (error) {
    if (!committed && wroteChunks) {
      await tryRemoveChunkPayloads(store, account, currentChunkRef);
    }
    if (!committed && staleRecordChanged) {
      await restoreStaleBookkeeping(store, staleAccount, previousStaleRaw);
    }
    throw new OAuthCredentialStoreError(
      `Failed to write OAuth credentials for ${serverName} to the OS secure credential store`,
      "write",
      error,
    );
  }
}

async function cleanupChunkRefs(
  store: AuthSecretStore,
  account: string,
  refs: readonly AuthEntryChunkRef[],
): Promise<boolean> {
  for (const ref of refs) {
    try {
      await removeChunkPayloads(store, account, ref);
    } catch {
      return false;
    }
  }
  return true;
}

export async function readSecureAuthPayloadFromStore(
  store: AuthSecretStore,
  serverName: string,
  account: string,
): Promise<CredentialPayload | undefined> {
  let payload: string | undefined;
  try {
    payload = await store.read(account);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to read OAuth credentials for ${serverName} from the OS secure credential store`,
      "read",
      error,
    );
  }
  if (payload === undefined) {
    return undefined;
  }
  const manifest =
    store.singleRecord === true
      ? undefined
      : parseManifest(serverName, payload, "OS secure credential store");
  return manifest
    ? {
        payload: await readChunkedAuthPayload(store, serverName, account, manifest),
        source: "OS secure credential store chunks",
      }
    : { payload, source: "OS secure credential store" };
}

export async function removeAuthEntryFromStore(
  store: AuthSecretStore,
  serverName: string,
  account: string,
): Promise<void> {
  try {
    const payload = store.singleRecord === true ? undefined : await store.read(account);
    let manifest: AuthEntryChunkRef | undefined;
    if (payload !== undefined) {
      try {
        manifest = parseManifest(serverName, payload, "OS secure credential store");
      } catch (error) {
        if (!(error instanceof InvalidOAuthCredentialRecordError)) {
          throw error;
        }
      }
    }
    const staleAccount = `${account}.stale`;
    const stalePayload = store.singleRecord === true ? undefined : await store.read(staleAccount);
    let staleChunks: AuthEntryChunkRef[] = [];
    if (stalePayload !== undefined) {
      try {
        staleChunks = parseStaleChunkRefs(serverName, stalePayload);
      } catch (error) {
        if (!(error instanceof InvalidOAuthCredentialRecordError)) {
          throw error;
        }
      }
    }
    for (const staleChunk of staleChunks) {
      if (manifest && staleChunk.chunkDigest === manifest.chunkDigest) {
        continue;
      }
      await removeChunkPayloads(store, account, staleChunk);
    }
    if (stalePayload !== undefined) {
      await store.remove(staleAccount);
    }
    if (manifest) {
      await removeChunkPayloads(store, account, manifest);
    }
    await store.remove(account);
  } catch (error) {
    throw new OAuthCredentialStoreError(
      `Failed to remove OAuth credentials for ${serverName} from the OS secure credential store`,
      "remove",
      error,
    );
  }
}
