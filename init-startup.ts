import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpCatalog, McpExtensionState } from "./state.ts";
import { isServerDisabled, type ServerDefinition, type ToolPrefix } from "./types.ts";
import {
  loadMetadataCache,
  isServerCacheUsable,
  isServerCacheValid,
  reconstructToolMetadata,
  reconstructPromptMetadata,
  getMissingConfiguredDirectToolServers,
  type ServerCacheEntry,
} from "./metadata-cache.ts";
import { isUiResourceUri, totalToolCount } from "./tool-metadata.ts";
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

function formatStartupConfigErrorLine(error: {
  severity: string;
  filePath: string;
  serverName?: string;
  field?: string;
  message: string;
}): string {
  const scope = [error.serverName, error.field].filter(Boolean).join(".");
  const location = scope.length > 0 ? `${error.filePath} (${scope})` : error.filePath;
  return `  • [${error.severity}] ${location}: ${error.message}`;
}

export function reportStartupConfigErrors(state: McpCatalog, alreadyReported = false): void {
  if (alreadyReported || !state.ui) {
    return;
  }
  const definitions = Object.values(state.config.mcpServers);
  if (definitions.length > 0 && definitions.every(isServerDisabled)) {
    state.ui.notify(`MCP: All ${definitions.length} server(s) are disabled`, "info");
  }
  const errors = state.configErrors;
  if (!errors || errors.length === 0) {
    return;
  }
  const preview = errors.slice(0, 5).map(formatStartupConfigErrorLine);
  const overflow =
    errors.length > 5 ? [`  … and ${errors.length - 5} more (run /mcp doctor for details)`] : [];
  const header = `MCP configuration validation (${errors.length} ${errors.length === 1 ? "issue" : "issues"}):`;
  state.ui.notify([header, ...preview, ...overflow].join("\n"), "warning");
}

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

export function registerServers(state: McpExtensionState, serverEntries: ServerEntry[]): void {
  const { config } = state;
  state.lifecycle.setGlobalIdleTimeout(config.settings?.idleTimeout ?? 10);
  const cache = loadMetadataCache(state.metadataCacheEnabled);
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
function restoreCachedResources(
  state: McpCatalog,
  name: string,
  definition: ServerDefinition,
  cachedEntry: ServerCacheEntry,
): void {
  const expose = definition.exposeResources !== false;
  if (Array.isArray(cachedEntry.resources)) {
    const count = expose
      ? cachedEntry.resources.filter((resource) => !isUiResourceUri(resource.uri)).length
      : 0;
    state.resourceCounts.set(name, count);
  }
  if (Array.isArray(cachedEntry.resourceTemplates)) {
    state.resourceTemplates.set(
      name,
      expose
        ? cachedEntry.resourceTemplates.filter((template) => !isUiResourceUri(template.uriTemplate))
        : [],
    );
  }
}
function recordServerCacheFreshness(
  state: McpCatalog,
  name: string,
  definition: ServerDefinition,
  cachedEntry: ServerCacheEntry,
): void {
  if (isServerCacheValid(cachedEntry, definition)) {
    state.staleCachedServers?.delete(name);
  } else {
    state.staleCachedServers?.add(name);
  }
}

export function restoreCachedMetadata(
  state: McpCatalog,
  input: {
    name: string;
    definition: ServerDefinition;
    prefix?: ToolPrefix | undefined;
    cachedEntry: ServerCacheEntry | undefined;
  },
): void {
  const { name, definition, prefix, cachedEntry } = input;
  if (!cachedEntry || !isServerCacheUsable(cachedEntry, definition)) {
    return;
  }
  recordServerCacheFreshness(state, name, definition, cachedEntry);
  state.toolMetadata.set(name, reconstructToolMetadata(name, cachedEntry, prefix, definition));
  restoreCachedResources(state, name, definition, cachedEntry);
  if ((cachedEntry.prompts?.length ?? 0) > 0) {
    state.promptMetadata.set(
      name,
      reconstructPromptMetadata(name, cachedEntry.prompts ?? [], prefix, definition),
    );
  }
  if (cachedEntry.instructions !== undefined && cachedEntry.instructions.length > 0) {
    state.serverInstructions.set(name, cachedEntry.instructions);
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
    const currentCache = loadMetadataCache(state.metadataCacheEnabled);
    const envDirectToolOverride = envDirect
      ?.split(",")
      .map((selector) => selector.trim())
      .filter(Boolean);
    const missingCacheServers = getMissingConfiguredDirectToolServers(
      config,
      currentCache,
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
