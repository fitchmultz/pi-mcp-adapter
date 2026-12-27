import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { restoreCachedMetadata } from "./host-catalog.ts";
export { restoreCachedMetadata, reportStartupConfigErrors } from "./host-catalog.ts";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type MetadataCache, type ServerDefinition } from "./types.ts";
import { sharedCatalogEntry } from "./catalog-auth.ts";
import {
  loadMetadataCache,
  isServerCacheValid,
  getMissingConfiguredDirectToolServers,
} from "./metadata-cache.ts";
import { totalToolCount } from "./tool-metadata.ts";
import {
  parallelLimit,
  MAX_CONCURRENT_SERVER_CONNECTS,
  formatMcpStatus,
  sanitizeTerminalText,
} from "./utils.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { logger, writeTerminalError } from "./logger.ts";
import {
  type MetadataCacheUpdates,
  getMetadataCacheUpdates,
  collectMetadataCacheUpdate,
  notifyToolMetadataUpdated,
  markKeepAliveAfterConnect,
  updateServerMetadata,
  applyServerMetadata,
  applyConnectionMetadata,
} from "./init-metadata.ts";
import {
  recordFailure,
  clearFailure,
  updateStatusBar,
  getEffectiveIdleTimeoutMinutes,
} from "./init-status.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";

export function configureRequests(
  manager: McpServerManager,
  ctx: ExtensionContext,
  state: McpExtensionState,
  options?: { readonly clearWhenDisabled?: boolean },
): void {
  const clearWhenDisabled = options?.clearWhenDisabled === true;
  const { owner, config, ui, recordSamplingUsage } = state;
  const samplingAutoApprove = config.settings?.samplingAutoApprove === true;
  if (config.settings?.sampling !== false && (ctx.hasUI || samplingAutoApprove)) {
    manager.setSamplingConfig({
      autoApprove: samplingAutoApprove,
      ...(ui !== undefined ? { ui } : {}),
      modelRegistry: ctx.modelRegistry,
      recordUsage: recordSamplingUsage,
      getCurrentModel: () => (owner.isActive() ? ctx.model : undefined),
      getSignal: () =>
        owner.isActive() ? combineAbortSignals(owner.signal, ctx.signal) : owner.signal,
    });
  } else if (clearWhenDisabled) {
    manager.setSamplingConfig(undefined);
  }
  manager.setExposeSkills(config.settings?.exposeSkills !== false);
  configureElicitation(manager, ctx, state, clearWhenDisabled);
}

function configureElicitation(
  manager: McpServerManager,
  ctx: ExtensionContext,
  { config, owner, ui, openBrowser }: McpExtensionState,
  clearWhenDisabled: boolean,
): void {
  if (config.settings?.elicitation !== false && ctx.hasUI && ui) {
    manager.setElicitationConfig({
      ui,
      allowUrl: ctx.mode === "tui" || ctx.mode === "rpc",
      openBrowser,
      signal: owner.signal,
    });
  } else if (clearWhenDisabled) {
    manager.setElicitationConfig(undefined);
  }
}

type ServerEntry = [string, ServerDefinition];
export interface McpStartup {
  readonly cache?: MetadataCache | null;
  readonly initial: AbortSignal | undefined;
  readonly runtime: AbortSignal | undefined;
  readonly isCurrent: () => boolean;
}

type StartupResult = {
  name: string;
  definition: ServerDefinition;
  connection: ServerConnection | null;
  error: string | null;
};

function sharedCatalogCache(state: McpExtensionState): MetadataCache | null {
  const disk = loadMetadataCache(state.metadataCacheEnabled, state.config);
  if (!disk) {
    return null;
  }
  const servers = Object.entries(disk.servers).flatMap(([name, entry]) => {
    const definition = state.config.mcpServers[name];
    const shared = definition && sharedCatalogEntry(name, definition, entry);
    return shared ? [[name, shared] as const] : [];
  });
  return { version: disk.version, servers: Object.fromEntries(servers) };
}

export function registerServers(
  state: McpExtensionState,
  serverEntries: ServerEntry[],
  cache = sharedCatalogCache(state),
): void {
  const { config } = state;
  state.lifecycle.setGlobalIdleTimeout(config.settings?.idleTimeout ?? 10);
  const prefix = config.settings?.toolPrefix;
  for (const [name, definition] of serverEntries) {
    registerLifecycle(state, name, definition);
    const cachedEntry = cache?.servers[name];
    restoreCachedMetadata(state, { name, definition, prefix, cachedEntry });
    if (cachedEntry?.priorDiscovery !== undefined && isServerCacheValid(cachedEntry, definition)) {
      state.manager.seedPriorDiscovery(name, definition, cachedEntry.priorDiscovery);
    }
  }
}
export function registerLifecycle(
  state: McpExtensionState,
  name: string,
  definition: ServerDefinition,
): void {
  const lifecycleMode = definition.lifecycle ?? "lazy";
  const persistent = lifecycleMode === "eager" || lifecycleMode === "lazy-keep-alive";
  const idleOverride = definition.idleTimeout ?? (persistent ? 0 : undefined);
  state.lifecycle.registerServer(
    name,
    definition,
    idleOverride !== undefined ? { idleTimeout: idleOverride } : undefined,
  );
  if (lifecycleMode === "keep-alive") {
    state.lifecycle.markKeepAlive(name, definition);
  }
}
async function connectStartup(
  state: McpExtensionState,
  entry: ServerEntry,
  startup: McpStartup,
): Promise<StartupResult> {
  const [name, definition] = entry;
  if (!startup.isCurrent()) {
    return { name, definition, connection: null, error: null };
  }
  const runtimeSignal = startup.runtime;
  try {
    const connection = await state.manager.connect(name, definition, runtimeSignal);
    if (connection.status === "needs-auth") {
      return {
        name,
        definition,
        connection: null,
        error: `OAuth authentication required. Run /mcp-auth ${name}.`,
      };
    }
    return { name, definition, connection, error: null };
  } catch (error) {
    if (isAbortError(error, runtimeSignal)) {
      if (state.owner.signal.aborted) {
        throw error;
      }
      return { name, definition, connection: null, error: null };
    }
    return {
      name,
      definition,
      connection: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function acceptStartupResult(
  state: McpExtensionState,
  result: StartupResult,
  cache: MetadataCacheUpdates,
  startup: McpStartup,
): void {
  const { name, connection, error } = result;
  const { owner, ui } = state;
  owner.throwIfInactive();
  if (error !== null || !connection) {
    if (startup.initial?.aborted === true || !startup.isCurrent()) {
      return;
    }
    reportStartupFailure(state, result, cache);
    return;
  }
  const failedToolCount = updateServerMetadataFromConnection(state, result);
  collectMetadataCacheUpdate(state, name, cache);
  notifyToolMetadataUpdated(state, name, "startup");
  markKeepAliveAfterConnect(state, name);
  if (failedToolCount > 0 && ui && startup.isCurrent()) {
    cache.save(state);
    ui.notify(`MCP: ${name} - ${failedToolCount} tools skipped`, "warning");
  }
}

export async function connectStartupServers(
  state: McpExtensionState,
  startupServers: ServerEntry[],
  startup: McpStartup,
): Promise<Set<string>> {
  if (state.ui && startupServers.length > 0) {
    state.ui.setStatus(
      "mcp",
      formatMcpStatus(state.config, `connecting to ${startupServers.length} servers...`),
    );
  }
  const results = await parallelLimit(startupServers, MAX_CONCURRENT_SERVER_CONNECTS, (entry) =>
    connectStartup(state, entry, startup),
  );
  state.owner.throwIfInactive();
  const cache = getMetadataCacheUpdates(state);
  try {
    for (const result of results) {
      acceptStartupResult(state, result, cache, startup);
    }
  } finally {
    if (cache.entries.size > 0) {
      await cache.saveAsync(state);
    }
  }
  const connected = results.filter((result) => result.connection !== null);
  const failedCount = results.filter(
    (result) => result.error !== null && result.error.length > 0,
  ).length;
  if (state.ui && connected.length > 0 && startup.isCurrent()) {
    const count =
      failedCount > 0 ? `${connected.length}/${startupServers.length}` : String(connected.length);
    state.ui.notify(`MCP: ${count} servers connected (${totalToolCount(state)} tools)`, "info");
  }
  return new Set(connected.map((result) => result.name));
}

export async function bootstrapDirectTools(
  state: McpExtensionState,
  includeServer: (name: string) => boolean,
  startup: McpStartup,
): Promise<void> {
  const { config, manager, owner, ui } = state;
  const runtimeSignal = startup.runtime;
  const envDirect = process.env.MCP_DIRECT_TOOLS;
  if (envDirect !== "__none__") {
    const envDirectToolOverride = envDirect
      ?.split(",")
      .map((selector) => selector.trim())
      .filter(Boolean);
    const missingCacheServers = getMissingConfiguredDirectToolServers(
      config,
      startup.cache ?? null,
      envDirectToolOverride,
    ).filter(includeServer);

    if (missingCacheServers.length > 0) {
      const bootstrapResults = await parallelLimit(
        missingCacheServers,
        MAX_CONCURRENT_SERVER_CONNECTS,
        async (name) => {
          if (!startup.isCurrent()) {
            return { name, ok: false };
          }
          try {
            const definition = config.mcpServers[name];
            if (!definition) {
              throw new Error(`MCP server "${name}" is not configured`);
            }
            const connection = await manager.connect(name, definition, runtimeSignal);
            if (connection.status === "needs-auth") {
              return { name, ok: false };
            }
            applyConnectionMetadata(state, {
              serverName: name,
              connection,
              definition,
              reason: "direct-tools-bootstrap",
              deferCacheSave: true,
            });
            return { name, ok: true };
          } catch (error) {
            if (isAbortError(error, runtimeSignal)) {
              if (owner.signal.aborted) {
                throw error;
              }
              return { name, ok: false };
            }
            const message = error instanceof Error ? error.message : String(error);
            recordFailure(state, name, message);
            logger.debug(
              `MCP: direct-tools bootstrap failed for ${name}: ${sanitizeTerminalText(message)}`,
            );
            return { name, ok: false };
          }
        },
      );
      const updates = getMetadataCacheUpdates(state);
      if (updates.entries.size > 0) {
        await updates.saveAsync(state);
      }
      const bootstrapped = bootstrapResults.filter((r) => r.ok).map((r) => r.name);
      owner.throwIfInactive();
      if (bootstrapped.length > 0 && ui && startup.isCurrent()) {
        ui.notify(`MCP: tools discovered for ${bootstrapped.join(", ")}`, "info");
      }
    }
  }
}

export function bindLifecycle(state: McpExtensionState, runtimeSignal?: AbortSignal): void {
  const { owner, lifecycle, ui, config } = state;
  lifecycle.setReconnectCallback((serverName) => {
    if (!owner.isActive()) {
      return;
    }
    const connection = state.manager.getConnection(serverName);
    const definition = state.config.mcpServers[serverName];
    if (connection?.status === "connected" && definition && !isServerDisabled(definition)) {
      applyConnectionMetadata(state, {
        serverName,
        connection,
        definition,
        reason: "lifecycle-reconnect",
      });
    } else {
      updateServerMetadata(state, serverName);
      clearFailure(state, serverName);
    }
    updateStatusBar(state);
  });

  lifecycle.setReconnectFailureCallback((serverName, error) => {
    if (!owner.isActive()) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    recordFailure(state, serverName, message);
    updateStatusBar(state);
  });

  lifecycle.setIdleShutdownCallback((serverName) => {
    if (!owner.isActive()) {
      return;
    }
    const idleMinutes = getEffectiveIdleTimeoutMinutes(state, serverName);
    logger.debug(`${serverName} shut down (idle ${idleMinutes}m)`);
    updateStatusBar(state);
  });

  owner.throwIfInactive();
  lifecycle.startHealthChecks(runtimeSignal);
  if (config.settings?.mcpFooterStatus === "off") {
    ui?.setStatus("mcp", undefined);
  }
}

function updateServerMetadataFromConnection(
  state: McpExtensionState,
  { name, definition, connection }: StartupResult,
): number {
  if (!connection) {
    return 0;
  }
  return applyServerMetadata(state, { serverName: name, connection, definition });
}

function reportStartupFailure(
  state: McpExtensionState,
  { name, error }: StartupResult,
  cache: MetadataCacheUpdates,
): void {
  const ui = state.ui;
  cache.save(state);
  if (error !== null && error.length > 0) {
    recordFailure(state, name, error);
  }
  const displayError = sanitizeTerminalText(error ?? "Unknown connection failure");
  if (ui) {
    ui.notify(`MCP: Failed to connect to ${name}: ${displayError}`, "error");
  } else {
    writeTerminalError(`MCP: Failed to connect to ${name}: ${displayError}`);
  }
}
