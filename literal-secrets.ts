/**
 * Purpose: Unforgeable in-memory provenance for literal vaulted secrets (e.g., Roam Pi Secrets).
 * Responsibilities: Mark server bearer tokens, headers, and env entries that must bypass `!command`
 *   execution and `${VAR}` / `$env:VAR` / `{env:VAR}` interpolation across runtime consumers.
 */
import type { ServerEntry } from "./config-types.ts";

export interface LiteralSecretFields {
  readonly bearerToken?: boolean | undefined;
  readonly headers?: readonly string[] | undefined;
  readonly env?: readonly string[] | undefined;
}

interface StoredLiteralSecretFields {
  readonly bearerToken: boolean;
  readonly headers: ReadonlySet<string> | undefined;
  readonly env: ReadonlySet<string> | undefined;
}

const literalSecretFields = new WeakMap<
  Pick<ServerEntry, "bearerToken">,
  StoredLiteralSecretFields
>();
const literalRecordKeys = new WeakMap<Readonly<Record<string, string>>, ReadonlySet<string>>();

function syncLiteralRecordKeys(
  entry: ServerEntry,
  fields: StoredLiteralSecretFields | undefined,
): void {
  if (entry.headers !== undefined) {
    literalRecordKeys.delete(entry.headers);
  }
  if (entry.env !== undefined) {
    literalRecordKeys.delete(entry.env);
  }
  if (entry.headers !== undefined && fields?.headers !== undefined) {
    literalRecordKeys.set(entry.headers, fields.headers);
  }
  if (entry.env !== undefined && fields?.env !== undefined) {
    literalRecordKeys.set(entry.env, fields.env);
  }
}

export function setLiteralSecretFields(
  entry: ServerEntry,
  fields: LiteralSecretFields,
): ServerEntry {
  const headers =
    fields.headers !== undefined && fields.headers.length > 0 ? new Set(fields.headers) : undefined;
  const env = fields.env !== undefined && fields.env.length > 0 ? new Set(fields.env) : undefined;
  const bearerToken = fields.bearerToken === true;
  if (!bearerToken && headers === undefined && env === undefined) {
    literalSecretFields.delete(entry);
    syncLiteralRecordKeys(entry, undefined);
    return entry;
  }
  const stored: StoredLiteralSecretFields = { bearerToken, headers, env };
  literalSecretFields.set(entry, stored);
  syncLiteralRecordKeys(entry, stored);
  return entry;
}

export function copyLiteralSecretFields(target: ServerEntry, source: ServerEntry): void {
  const literal = literalSecretFields.get(source);
  if (literal === undefined) {
    literalSecretFields.delete(target);
  } else {
    literalSecretFields.set(target, literal);
  }
  syncLiteralRecordKeys(target, literal);
}

export function isLiteralBearerToken(entry: Pick<ServerEntry, "bearerToken">): boolean {
  return literalSecretFields.get(entry)?.bearerToken === true;
}

export function getLiteralRecordKeys(
  record: Readonly<Record<string, string>> | undefined,
): ReadonlySet<string> | undefined {
  return record === undefined ? undefined : literalRecordKeys.get(record);
}

export interface LiteralSecretFingerprint {
  readonly bearerToken: boolean;
  readonly headers: readonly string[];
  readonly env: readonly string[];
}

export function getLiteralSecretFingerprint(
  entry: ServerEntry | undefined,
): LiteralSecretFingerprint | undefined {
  if (entry === undefined) {
    return undefined;
  }
  const stored = literalSecretFields.get(entry);
  if (stored === undefined) {
    return undefined;
  }
  return {
    bearerToken: stored.bearerToken,
    headers: stored.headers !== undefined ? [...stored.headers].sort() : [],
    env: stored.env !== undefined ? [...stored.env].sort() : [],
  };
}

export function isLiteralRecordKey(
  record: Readonly<Record<string, string>> | undefined,
  key: string,
): boolean {
  return record !== undefined && literalRecordKeys.get(record)?.has(key) === true;
}
