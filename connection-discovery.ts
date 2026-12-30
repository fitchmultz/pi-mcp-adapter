import type { Client, RequestOptions } from "@modelcontextprotocol/client";
import type { ManagedClient } from "./connection-runtime.ts";
import { toolSnapshotStamp, type ToolCatalogSnapshot } from "./catalog-snapshot.ts";
import type { ServerConnection } from "./server-connection.ts";
import type { McpPrompt, McpResource, McpResourceTemplate } from "./types.ts";
import { throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { logger } from "./logger.ts";
import { isDeepStrictEqual } from "node:util";

// State keeps this small record after an idle disconnect, not the retired client or transport.
type LiveCatalog = { source: "live"; fetchedAt: number };
const liveCatalogs = new WeakMap<ServerConnection, LiveCatalog>();

export function liveCatalog(connection: ServerConnection): LiveCatalog {
  let record = liveCatalogs.get(connection);
  if (!record) {
    record = { source: "live", fetchedAt: connection.toolsFetchedAt ?? Date.now() };
    liveCatalogs.set(connection, record);
  }
  return record;
}

export function catalogVersion(meta: unknown): string | undefined {
  if (typeof meta === "object" && meta !== null) {
    for (const [key, value] of Object.entries(meta)) {
      if (
        (key === "catalogVersion" || key.endsWith("/catalogVersion")) &&
        typeof value === "string"
      ) {
        return value;
      }
    }
  }
  return undefined;
}

function validTtl(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function acceptTools(connection: ServerConnection, snapshot: ToolCatalogSnapshot): boolean {
  const { result, authContextHash, fetchedAt, monotonicAt } = snapshot;
  const { tools, ttlMs, cacheScope } = result;
  const toolsChanged = !isDeepStrictEqual(connection.tools, tools);
  const toolsTtlMs = validTtl(ttlMs);
  const toolsCacheScope =
    cacheScope === "public" || cacheScope === "private" ? cacheScope : undefined;
  const changed =
    toolsChanged ||
    connection.authContextHash !== authContextHash ||
    connection.toolsTtlMs !== toolsTtlMs ||
    connection.toolsCacheScope !== toolsCacheScope;
  const version = catalogVersion(result._meta);
  Object.assign(connection, {
    ...(toolsChanged ? { tools } : {}),
    toolsFetchedAt: fetchedAt,
    toolsMonotonicAt: monotonicAt,
    authContextHash,
    toolsTtlMs,
    toolsCacheScope,
    toolsInvalidated: false,
    catalogVersion: version,
  });
  liveCatalog(connection).fetchedAt = fetchedAt;
  return changed;
}

export function toolsAreStale(connection: ServerConnection): boolean {
  const { toolsFetchedAt, toolsMonotonicAt, toolsTtlMs } = connection;
  const now = Date.now();
  const legacyTtl = (connection.toolsSubscriptionActive === true ? 15 : 5) * 60_000;
  const ttl = Math.min(toolsTtlMs ?? legacyTtl, 86_400_000);
  return (
    ttl === 0 ||
    connection.toolsInvalidated === true ||
    toolsFetchedAt === undefined ||
    now < toolsFetchedAt ||
    now >= toolsFetchedAt + ttl ||
    toolsMonotonicAt === undefined ||
    performance.now() >= toolsMonotonicAt + ttl
  );
}

export async function fetchAllTools(
  client: Client,
  requestOptions?: RequestOptions,
): Promise<ToolCatalogSnapshot["result"]> {
  return client.listTools(undefined, { ...requestOptions, cacheMode: "refresh" });
}

export async function fetchAllPrompts(
  client: Client,
  requestOptions?: RequestOptions,
  isOAuthChallenge?: (error: unknown) => boolean,
): Promise<{ prompts: McpPrompt[]; failed: boolean }> {
  if (!client.getServerCapabilities()?.prompts) {
    return { prompts: [], failed: false };
  }
  try {
    return {
      prompts: (await client.listPrompts(undefined, { ...requestOptions, cacheMode: "refresh" }))
        .prompts,
      failed: false,
    };
  } catch (error) {
    if (requestOptions?.signal?.aborted === true) {
      throwIfAborted(requestOptions.signal);
    }
    if (isOAuthChallenge?.(error) === true) {
      throw error;
    }
    logger.debug(
      `MCP: prompts/list failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { prompts: [], failed: true };
  }
}

export async function fetchAllResources(
  client: Client,
  requestOptions?: RequestOptions,
  isOAuthChallenge?: (error: unknown) => boolean,
): Promise<McpResource[]> {
  if (!client.getServerCapabilities()?.resources) {
    return [];
  }
  try {
    return (await client.listResources(undefined, { ...requestOptions, cacheMode: "refresh" }))
      .resources;
  } catch (error) {
    if (requestOptions?.signal?.aborted === true) {
      throwIfAborted(requestOptions.signal);
    }
    if (isOAuthChallenge?.(error) === true) {
      throw error;
    }
    logger.debug(
      `MCP: resources/list failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

export async function fetchAllResourceTemplates(
  client: Client,
  requestOptions?: RequestOptions,
  isOAuthChallenge?: (error: unknown) => boolean,
): Promise<McpResourceTemplate[]> {
  if (!client.getServerCapabilities()?.resources) {
    return [];
  }
  try {
    return (
      await client.listResourceTemplates(undefined, { ...requestOptions, cacheMode: "refresh" })
    ).resourceTemplates;
  } catch (error) {
    if (requestOptions?.signal?.aborted === true) {
      throwIfAborted(requestOptions.signal);
    }
    if (isOAuthChallenge?.(error) === true) {
      throw error;
    }
    logger.debug(
      `MCP: resources/templates/list failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

export async function populateConnectionCatalogs(input: {
  readonly client: ManagedClient;
  readonly connection: ServerConnection;
  readonly requestOptions: RequestOptions | undefined;
  readonly signal: AbortSignal | undefined;
  readonly isOAuthChallenge: (error: unknown) => boolean;
  readonly getAuthError: () => Error | undefined;
  readonly authContext: () => string | undefined;
}): Promise<void> {
  const { client, connection, requestOptions, signal, isOAuthChallenge, getAuthError } = input;
  const siblingAbort = new AbortController();
  const catalogOptions = {
    ...requestOptions,
    signal:
      combineAbortSignals(signal, requestOptions?.signal, siblingAbort.signal) ??
      siblingAbort.signal,
  };
  const catalogs = [
    fetchAllTools(client, catalogOptions).then((result) => ({
      result,
      ...toolSnapshotStamp(input.authContext()),
    })),
    fetchAllResources(client, catalogOptions, isOAuthChallenge),
    fetchAllResourceTemplates(client, catalogOptions, isOAuthChallenge),
    fetchAllPrompts(client, catalogOptions, isOAuthChallenge),
  ] as const;
  const [tools, resources, resourceTemplates, promptResult] = await Promise.all(catalogs).catch(
    (error: unknown) => {
      siblingAbort.abort(error);
      throwIfAborted(signal);
      throwIfAborted(requestOptions?.signal);
      throw error;
    },
  );
  throwIfAborted(signal);
  throwIfAborted(requestOptions?.signal);
  const authError = getAuthError();
  if (authError) {
    throw authError;
  }
  acceptTools(connection, tools);
  connection.resources = resources;
  connection.resourceTemplates = resourceTemplates;
  connection.prompts = promptResult.prompts;
  connection.promptDiscoveryFailed = promptResult.failed;
}
