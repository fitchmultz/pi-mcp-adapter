import { hash } from "node:crypto";
import { catalogGrantId, type StoredTokens } from "./auth-record-types.ts";
import type { ServerCacheEntry, ServerDefinition } from "./types.ts";
import { freezeMetadata } from "./metadata-freeze.ts";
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
    !supportsOAuth(definition) &&
    definition.auth !== "bearer"
  ) {
    return undefined;
  }
  return hash(
    "sha256",
    JSON.stringify([
      name,
      serverUrl,
      headers,
      bearer,
      tokens?.issuer,
      tokens && { grant: catalogGrantId(tokens), scope: tokens.scope },
    ]),
  );
}

// An outage is local to this reader, never a property of the persisted catalog.
const pendingAuth = new WeakSet<ServerCacheEntry>();

export function diskCatalog(entry: ServerCacheEntry): {
  source: "disk";
  fetchedAt: number;
  authPending: boolean;
} {
  return {
    source: "disk",
    fetchedAt: entry.toolsFetchedAt ?? entry.cachedAt,
    authPending: pendingAuth.has(entry),
  };
}

// cacheScope belongs to tools/list alone. Never carry other responses across identities.
function publicTools(entry: ServerCacheEntry, retryAuth = false): ServerCacheEntry | undefined {
  const {
    toolsCacheScope,
    configHash,
    cachedAt,
    tools,
    toolsFetchedAt,
    toolsTtlMs,
    authContextHash,
  } = entry;
  if (toolsCacheScope !== "public") {
    return;
  }
  const projected = {
    configHash,
    cachedAt,
    tools,
    toolsCacheScope,
    ...(toolsFetchedAt !== undefined ? { toolsFetchedAt } : {}),
    ...(toolsTtlMs !== undefined ? { toolsTtlMs } : {}),
    ...(authContextHash !== undefined ? { authContextHash } : {}),
    resources: [],
    resourceTemplates: [],
    prompts: [],
  };
  freezeMetadata(projected);
  if (retryAuth) {
    pendingAuth.add(projected);
  }
  return projected;
}

/** Synchronous readers cannot verify a stored OAuth grant. */
export function sharedCatalogEntry(
  name: string,
  definition: ServerDefinition,
  entry: ServerCacheEntry,
): ServerCacheEntry | undefined {
  if (hasServerUrl(definition) && safeResolveServerUrl(definition) === undefined) {
    return;
  }
  if (supportsOAuth(definition)) {
    return entry.authContextHash === undefined ? undefined : publicTools(entry);
  }
  return entry.authContextHash === catalogAuthHash(name, definition) ? entry : publicTools(entry);
}

export async function verifiedCatalogEntry(
  name: string,
  definition: ServerDefinition,
  entry: ServerCacheEntry,
): Promise<ServerCacheEntry | "retry" | undefined> {
  if (!supportsOAuth(definition)) {
    return sharedCatalogEntry(name, definition, entry);
  }
  const serverUrl = safeResolveServerUrl(definition);
  // An unmarked entry can predate identity tracking, even when signed out now.
  if (serverUrl === undefined || entry.authContextHash === undefined) {
    return;
  }
  const { inspectAuthForUrl } = await import("./mcp-auth.ts");
  const auth = await inspectAuthForUrl({ serverName: name, serverUrl });
  if (auth.status === "unavailable") {
    return publicTools(entry, true) ?? "retry";
  }
  const tokens = auth.status === "present" ? auth.entry.tokens : undefined;
  const currentHash = catalogAuthHash(name, definition, tokens);
  return entry.authContextHash === currentHash ? entry : publicTools(entry);
}
