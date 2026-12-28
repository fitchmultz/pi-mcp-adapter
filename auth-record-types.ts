import { hash } from "node:crypto";
import { asObjectRecord } from "./mcp-output-values.ts";

export interface StoredTokens {
  accessToken: string;
  catalogGrantId?: string;
  refreshToken?: string;
  /** Unix timestamp in seconds. */
  expiresAt?: number;
  scope?: string;
  issuer?: string;
  [key: string]: unknown;
}

export interface StoredClientInfo {
  clientId: string;
  clientSecret?: string;
  clientIdIssuedAt?: number;
  clientSecretExpiresAt?: number;
  /** The OAuth flow validates legacy redirect metadata before reusing a registration. */
  redirectUris?: unknown;
  /** Only a positively identified CIMD registration permits loopback port changes. */
  registrationType?: "cimd";
  issuer?: string;
  /** Secretless issuer stubs require the matching configured client identity. */
  configPreRegistered?: boolean;
  [key: string]: unknown;
}

export interface AuthEntry {
  tokens?: StoredTokens;
  clientInfo?: StoredClientInfo;
  codeVerifier?: string;
  oauthState?: string;
  serverUrl?: string;
  [key: string]: unknown;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return asObjectRecord(value) !== undefined && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isCimdRegistrationType(value: unknown): value is "cimd" {
  return value === "cimd";
}

function matchesExactOptional(
  record: Record<string, unknown>,
  key: string,
  check: (value: unknown) => boolean,
): boolean {
  return !(key in record) || check(record[key]);
}

function isStoredTokens(value: unknown): value is StoredTokens {
  return (
    isObjectRecord(value) &&
    isString(value.accessToken) &&
    matchesExactOptional(value, "catalogGrantId", isString) &&
    matchesExactOptional(value, "refreshToken", isString) &&
    matchesExactOptional(value, "expiresAt", isFiniteNumber) &&
    matchesExactOptional(value, "scope", isString) &&
    matchesExactOptional(value, "issuer", isString)
  );
}

function isStoredClientInfo(value: unknown): value is StoredClientInfo {
  return (
    isObjectRecord(value) &&
    isString(value.clientId) &&
    matchesExactOptional(value, "clientSecret", isString) &&
    matchesExactOptional(value, "clientIdIssuedAt", isFiniteNumber) &&
    matchesExactOptional(value, "clientSecretExpiresAt", isFiniteNumber) &&
    matchesExactOptional(value, "registrationType", isCimdRegistrationType) &&
    matchesExactOptional(value, "issuer", isString) &&
    matchesExactOptional(value, "configPreRegistered", isBoolean)
  );
}

function isAuthEntry(value: unknown): value is AuthEntry {
  return (
    isObjectRecord(value) &&
    matchesExactOptional(value, "tokens", isStoredTokens) &&
    matchesExactOptional(value, "clientInfo", isStoredClientInfo) &&
    matchesExactOptional(value, "codeVerifier", isString) &&
    matchesExactOptional(value, "oauthState", isString) &&
    matchesExactOptional(value, "serverUrl", isString)
  );
}

/** Older credentials have no grant ID. Carry their initial binding through refresh rotation. */
export function catalogGrantId(tokens: StoredTokens): string {
  return (
    tokens.catalogGrantId ??
    (tokens.refreshToken !== undefined && tokens.refreshToken !== ""
      ? hash("sha256", tokens.refreshToken)
      : hash("sha256", `legacy-access:${tokens.accessToken}`))
  );
}

/** Structural validation leaves parsed records untouched, preserving legacy JSON property order. */
export async function validateAuthEntry(value: unknown): Promise<AuthEntry | undefined> {
  return isAuthEntry(value) ? value : undefined;
}

/** Credentials belong to one configured name and exact, unnormalized URL. */
export interface AuthIdentity {
  readonly serverName: string;
  readonly serverUrl: string;
}

export type OAuthCredentialStatus =
  | { status: "present"; entry: AuthEntry }
  | { status: "absent" }
  | { status: "unavailable"; message: string };

export function isTokenExpired(
  tokens: { readonly expiresAt?: number | undefined },
  nowSeconds = Date.now() / 1000,
): boolean {
  return tokens.expiresAt !== undefined && tokens.expiresAt !== 0 && tokens.expiresAt <= nowSeconds;
}
