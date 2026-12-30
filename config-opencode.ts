import {
  getOwnRecordValue,
  isConfigObject,
  isStringArray,
  isUnknownArray,
  setOwnRecordValue,
} from "./config-validation.ts";
import type { ServerEntry } from "./config-types.ts";

function toSafeStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isConfigObject(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  let hasEntry = false;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      setOwnRecordValue(result, key, entry);
      hasEntry = true;
    }
  }
  return hasEntry ? result : undefined;
}

function safeOpenCodeBase(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const safe = { ...base };
  if (typeof override.type === "string" && override.type !== safe.type) {
    for (const field of ["command", "environment", "cwd", "url", "headers", "oauth"]) {
      delete safe[field];
    }
  }
  if (typeof override.url === "string" && override.url !== safe.url) {
    delete safe.headers;
    delete safe.oauth;
  }
  if (isUnknownArray(override.command) && commandChanged(safe.command, override.command)) {
    delete safe.environment;
    delete safe.cwd;
  }
  if (Object.hasOwn(override, "cwd") && override.cwd !== safe.cwd) {
    delete safe.environment;
  }
  return safe;
}

function commandChanged(base: unknown, next: unknown[]): boolean {
  return (
    !isUnknownArray(base) ||
    next.length !== base.length ||
    next.some((value, index) => value !== base[index])
  );
}

function mergeOpenCodeEntry(base: unknown, next: unknown): unknown {
  if (!isConfigObject(base) || !isConfigObject(next)) {
    return next;
  }
  const safe = safeOpenCodeBase(base, next);
  const merged = { ...safe, ...next };
  for (const field of ["headers", "oauth"]) {
    const baseField = safe[field];
    const nextField = next[field];
    if (isConfigObject(baseField) && isConfigObject(nextField)) {
      merged[field] = { ...baseField, ...nextField };
    }
  }
  return merged;
}

export function mergeOpenCodeConfigs(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const mergedMcp: Record<string, unknown> = isConfigObject(base.mcp) ? { ...base.mcp } : {};
  if (isConfigObject(next.mcp)) {
    for (const [name, entry] of Object.entries(next.mcp)) {
      setOwnRecordValue(
        mergedMcp,
        name,
        mergeOpenCodeEntry(getOwnRecordValue(mergedMcp, name), entry),
      );
    }
  }
  return { ...base, ...next, mcp: mergedMcp };
}

function openCodeRedirectUri(oauth: Record<string, unknown>): string | undefined {
  if (typeof oauth.redirectUri === "string" && oauth.redirectUri !== "") {
    return oauth.redirectUri;
  }
  // Pre-registered clients use OpenCode v1's registered loopback URI.
  const port =
    oauth.callbackPort ??
    (typeof oauth.clientId === "string" && oauth.clientId !== "" ? 19876 : undefined);
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535
    ? `http://127.0.0.1:${port}/mcp/oauth/callback`
    : undefined;
}

function mapRemoteEntry(raw: Record<string, unknown>, url: string): ServerEntry {
  const headers = toSafeStringRecord(raw.headers);
  const mapped: ServerEntry = { url, ...(headers ? { headers } : {}) };
  if (raw.oauth === false) {
    mapped.oauth = false;
  } else if (isConfigObject(raw.oauth)) {
    const oauth = raw.oauth;
    const redirectUri = openCodeRedirectUri(oauth);
    mapped.auth = "oauth";
    mapped.oauth = {
      ...(typeof oauth.clientId === "string" ? { clientId: oauth.clientId } : {}),
      ...(typeof oauth.clientSecret === "string" ? { clientSecret: oauth.clientSecret } : {}),
      ...(typeof oauth.scope === "string" ? { scope: oauth.scope } : {}),
      ...(redirectUri !== undefined ? { redirectUri } : {}),
    };
  }
  return mapped;
}

export function mapOpenCodeEntry(raw: unknown): ServerEntry | undefined {
  if (!isConfigObject(raw)) {
    return undefined;
  }
  if (raw.type === "remote" && typeof raw.url === "string") {
    return mapRemoteEntry(raw, raw.url);
  }
  if (raw.type !== "local" || !isStringArray(raw.command)) {
    return undefined;
  }
  const [command] = raw.command;
  if (command === undefined) {
    return undefined;
  }
  const env = toSafeStringRecord(raw.environment);
  return {
    command,
    args: raw.command.slice(1),
    ...(env ? { env } : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
  };
}
