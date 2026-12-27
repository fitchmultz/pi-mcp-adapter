import { hash } from "node:crypto";
import type { StoredTokens } from "./auth-record-types.ts";
import type { ServerCacheEntry, ServerDefinition } from "./types.ts";
import { hasServerUrl, interpolateEnvRecord, resolveBearerToken, supportsOAuth } from "./utils.ts";
import { safeResolveServerUrl } from "./prior-discovery.ts";

/** Bind private catalogs to the credentials used for discovery, never their plaintext. */
export function catalogAuthHash(
  name: string,
  definition: ServerDefinition,
  tokens?: StoredTokens,
): string | undefined {
  const serverUrl = safeResolveServerUrl(definition);
  if (serverUrl === undefined) {
    return undefined;
  }
  const headers = Object.entries(interpolateEnvRecord(definition.headers) ?? {}).toSorted(
    ([a], [b]) => a.localeCompare(b),
  );
  const bearer = resolveBearerToken(definition);
  if (
    !tokens &&
    headers.length === 0 &&
    bearer === undefined &&
    definition.auth !== "oauth" &&
    definition.auth !== "bearer"
  ) {
    return undefined;
  }
  return hash(
    "sha256",
    JSON.stringify([name, serverUrl, headers, bearer, tokens?.issuer, tokens?.accessToken]),
  );
}

export function isSharedCatalog(
  name: string,
  definition: ServerDefinition,
  entry: ServerCacheEntry,
): boolean {
  return (
    entry.toolsCacheScope === "public" ||
    (!supportsOAuth(definition) &&
      entry.authContextHash === undefined &&
      catalogAuthHash(name, definition) === undefined)
  );
}

export async function canAdoptTools(
  name: string,
  definition: ServerDefinition,
  entry: ServerCacheEntry,
): Promise<boolean | undefined> {
  const serverUrl = safeResolveServerUrl(definition);
  if (hasServerUrl(definition) && serverUrl === undefined) {
    return false;
  }
  if (entry.toolsCacheScope === "public") {
    return true;
  }
  if (serverUrl === undefined || !supportsOAuth(definition)) {
    return entry.authContextHash === catalogAuthHash(name, definition);
  }
  const { inspectAuthForUrl } = await import("./mcp-auth.ts");
  const auth = await inspectAuthForUrl({ serverName: name, serverUrl });
  if (auth.status === "unavailable") {
    return;
  }
  const tokens = auth.status === "present" ? auth.entry.tokens : undefined;
  const currentHash = catalogAuthHash(name, definition, tokens);
  return (
    (tokens !== undefined || definition.auth !== "oauth") && entry.authContextHash === currentHash
  );
}
