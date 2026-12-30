import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { restoreCachedMetadata } from "./host-catalog.ts";
export { restoreCachedMetadata, reportStartupConfigErrors } from "./host-catalog.ts";
import type { McpExtensionState } from "./state.ts";
import {
  isServerDisabled,
  startsAtBoot,
  type MetadataCache,
  type ServerDefinition,
} from "./types.ts";
import { sharedCatalogEntry } from "./catalog-auth.ts";
import { isMissingDirectToolPin } from "./direct-tools.ts";
import {
  loadMetadataCache,
  isServerCacheValid,
  getMissingConfiguredDirectToolServers,
} from "./metadata-cache.ts";
import { totalToolCount } from "./tool-metadata.ts";
import { parseEnvDirectToolOverride } from "./tool-names.ts";
import {
  parallelLimit,
  normalizeRequestTimeoutMs,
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
import { connectionFingerprint } from "./config-server-scope.ts";
import { getOwnRecordValue } from "./config-validation.ts";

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
  readonly cacheWindow?: StartupCacheWindow;
}

export interface StartupCacheWindow {
  isExpired: () => boolean;
  expire: () => void;
}

type StartupResult = {
  name: string;
  definition: ServerDefinition;
  connection: ServerConnection | null;
  error: string | null;
  timedOut?: boolean;
  nonRetryable?: true;
};

export type StartupPolicy = "boot" | "pin" | "restore";

export type StartupRequest = {
  readonly name: string;
  readonly definition: ServerDefinition;
  readonly closeGeneration: number;
  readonly policy: StartupPolicy;
};

type StartupTask = StartupRequest & {
  readonly coldPin: boolean;
  readonly deferred: PromiseWithResolvers<StartupResult>;
};

type DirectToolTask = {
  readonly name: string;
  readonly definition: ServerDefinition | undefined;
  readonly closeGeneration: number;
  readonly policy: StartupPolicy;
};

function skippedStartupResult(name: string, definition: ServerDefinition): StartupResult {
  return { name, definition, connection: null, error: null };
}

function isPermanentStartupError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function currentStartupDefinition(
  state: McpExtensionState,
  request: StartupRequest,
): ServerDefinition | undefined {
  if (state.manager.getCloseGeneration(request.name) !== request.closeGeneration) {
    return undefined;
  }
  const current = getOwnRecordValue(state.config.mcpServers, request.name);
  if (
    !current ||
    isServerDisabled(current) ||
    !isDeepStrictEqual(connectionFingerprint(request.definition), connectionFingerprint(current))
  ) {
    return undefined;
  }
  if (request.policy === "boot") {
    if (startsAtBoot(request.definition) && !startsAtBoot(current)) {
      return undefined;
    }
    return current;
  }
  if (startsAtBoot(request.definition) && startsAtBoot(current)) {
    return current;
  }
  return sameStartupDefinition(request.definition, current) ? current : undefined;
}

function sameStartupDefinition(left: ServerDefinition, right: ServerDefinition): boolean {
  return isDeepStrictEqual(
    { ...left, lifecycle: undefined, idleTimeout: undefined },
    { ...right, lifecycle: undefined, idleTimeout: undefined },
  );
}

function sharedCatalogCache(state: McpExtensionState): MetadataCache | null {
  const disk = loadMetadataCache(state.metadataCacheEnabled, state.config, state.agentDir);
  if (!disk) {
    return null;
  }
  const servers = Object.entries(disk.servers).flatMap(([name, entry]) => {
    const definition = getOwnRecordValue(state.config.mcpServers, name);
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
    const cachedEntry = cache ? getOwnRecordValue(cache.servers, name) : undefined;
    restoreCachedMetadata(state, { name, definition, prefix, cachedEntry });
    if (
      cachedEntry?.priorDiscovery !== undefined &&
      (state.staleCachedServers !== undefined
        ? state.toolMetadata.has(name) && !state.staleCachedServers.has(name)
        : isServerCacheValid(cachedEntry, definition))
    ) {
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
function startupTimeoutMs(state: McpExtensionState, definition: ServerDefinition): number {
  return (
    normalizeRequestTimeoutMs(
      definition.requestTimeoutMs ?? state.config.settings?.requestTimeoutMs,
    ) ?? 30_000
  );
}

function startupPinAvailable(
  state: McpExtensionState,
  request: StartupRequest,
  definition: ServerDefinition,
  startup: McpStartup,
): boolean {
  return (
    request.policy !== "pin" ||
    startsAtBoot(definition) ||
    isMissingDirectToolPin(
      state.config,
      request.name,
      startup.cache ?? null,
      process.env["MCP_DIRECT_TOOLS"],
    )
  );
}

async function connectStartup(
  state: McpExtensionState,
  request: StartupRequest,
  startup: McpStartup,
): Promise<StartupResult> {
  const { name } = request;
  if (!startup.isCurrent()) {
    return skippedStartupResult(name, request.definition);
  }
  const definition = currentStartupDefinition(state, request);
  if (!definition || !startupPinAvailable(state, request, definition, startup)) {
    return skippedStartupResult(name, request.definition);
  }
  const runtimeSignal = startup.runtime;
  const timeoutMs = startupTimeoutMs(state, definition);
  let deadline: AbortSignal | undefined;
  try {
    deadline = AbortSignal.timeout(timeoutMs);
    const connection = await state.manager.connect(
      name,
      definition,
      combineAbortSignals(runtimeSignal, deadline),
    );
    if (connection.status === "needs-auth") {
      return {
        name,
        definition,
        connection: null,
        error: `OAuth authentication required. Run /mcp-auth ${name}.`,
        nonRetryable: true,
      };
    }
    return { name, definition, connection, error: null };
  } catch (error) {
    if (deadline?.aborted === true) {
      return {
        name,
        definition,
        connection: null,
        error: `Startup timed out after ${timeoutMs} ms`,
        timedOut: true,
      };
    }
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
      ...(isPermanentStartupError(error) ? { nonRetryable: true as const } : {}),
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
    reportStartupFailure(state, result, cache, startup);
    return;
  }
  const failedToolCount = updateServerMetadataFromConnection(state, result);
  collectMetadataCacheUpdate(state, name, cache);
  scheduleStartupCache(state, startup, cache);
  notifyToolMetadataUpdated(state, name, "startup");
  markKeepAliveAfterConnect(state, name);
  if (failedToolCount > 0 && ui && startup.isCurrent()) {
    ui.notify(`MCP: ${name} - ${failedToolCount} tools skipped`, "warning");
  }
}

interface StartupCacheDrain {
  requested: boolean;
  inFlight: Promise<void> | undefined;
}

const startupCacheDrains = new WeakMap<McpStartup, StartupCacheDrain>();

/** Cohort windows batch startup writes; callers without a window or past its expiry persist per server. */
function scheduleStartupCache(
  state: McpExtensionState,
  startup: McpStartup,
  cache: MetadataCacheUpdates,
): void {
  if (startup.cacheWindow === undefined || startup.cacheWindow.isExpired()) {
    requestStartupCacheDrain(state, startup, cache);
  }
}

function requestStartupCacheDrain(
  state: McpExtensionState,
  startup: McpStartup,
  cache: MetadataCacheUpdates,
): void {
  if (cache.entries.size === 0) {
    return;
  }
  let drain = startupCacheDrains.get(startup);
  if (!drain) {
    drain = { requested: false, inFlight: undefined };
    startupCacheDrains.set(startup, drain);
  }
  const activeDrain = drain;
  activeDrain.requested = true;
  if (activeDrain.inFlight) {
    return;
  }
  const run = (async () => {
    await Promise.resolve();
    try {
      while (activeDrain.requested) {
        activeDrain.requested = false;
        if (cache.entries.size === 0) {
          continue;
        }
        await cache.saveAsync(state);
      }
    } catch (error) {
      logger.warn(`MCP: metadata cache update failed: ${String(error)}`);
    } finally {
      activeDrain.inFlight = undefined;
    }
  })();
  activeDrain.inFlight = run;
  state.owner.addCleanup(() => run);
}

export function connectStartupServers(
  state: McpExtensionState,
  startupServers: ServerEntry[],
  startup: McpStartup,
): {
  coldPins: Promise<StartupResult>[];
  lazyPins: string[];
  completion: Promise<void>;
} {
  if (state.ui && startupServers.length > 0) {
    state.ui.setStatus(
      "mcp",
      formatMcpStatus(state.config, `connecting to ${startupServers.length} servers...`),
    );
  }
  const cache = getMetadataCacheUpdates(state);
  const env = process.env["MCP_DIRECT_TOOLS"];
  const missing = new Set(
    env === "__none__" || startup.initial?.aborted === true
      ? []
      : getMissingConfiguredDirectToolServers(
          state.config,
          startup.cache ?? null,
          parseEnvDirectToolOverride(env),
        ),
  );
  const coldPins: Promise<StartupResult>[] = [];
  const tasks: StartupTask[] = startupServers.map(([name, definition]) => {
    const coldPin = missing.delete(name);
    const deferred = Promise.withResolvers<StartupResult>();
    const task: StartupTask = {
      name,
      definition,
      closeGeneration: state.manager.getCloseGeneration(name),
      policy: coldPin ? "pin" : "boot",
      coldPin,
      deferred,
    };
    if (coldPin) {
      coldPins.push(deferred.promise);
    }
    return task;
  });
  const pending = tasks.map((task) => task.deferred.promise);
  const completion = finishStartup(state, pending, cache, startup);
  async function discover(task: StartupTask): Promise<StartupResult> {
    const request: StartupRequest = task;
    const result = await connectStartup(state, request, startup);
    state.owner.throwIfInactive();
    const current = currentStartupDefinition(state, {
      ...request,
      definition: result.definition,
    });
    if (!current) {
      return skippedStartupResult(task.name, result.definition);
    }
    if (result.connection && state.manager.getConnection(task.name) !== result.connection) {
      return skippedStartupResult(task.name, current);
    }
    const settled = { ...result, definition: current };
    if (settled.connection) {
      settled.connection.definition = current;
    }
    acceptStartupResult(state, settled, cache, startup);
    const final =
      task.coldPin && startup.isCurrent() && currentStartupDefinition(state, request) !== undefined
        ? await retryFailedPin(state, settled, startup)
        : settled;
    // The host paints its initial status when it binds metadata updates.
    if (state.onToolMetadataUpdated && startup.isCurrent()) {
      updateStatusBar(state);
    }
    return final;
  }
  // Cold pins go first so a full warm queue cannot starve direct-tool discovery.
  const ordered = [
    ...tasks.filter((task) => task.coldPin),
    ...tasks.filter((task) => !task.coldPin),
  ];
  const execution = parallelLimit(ordered, MAX_CONCURRENT_SERVER_CONNECTS, async (task) => {
    try {
      task.deferred.resolve(await discover(task));
    } catch (error) {
      task.deferred.reject(error);
    }
  });
  // Task errors settle the per-server promises joined by finishStartup.
  void execution.catch(() => undefined);
  return {
    coldPins,
    lazyPins: [...missing],
    completion,
  };
}

async function finishStartup(
  state: McpExtensionState,
  pending: Promise<StartupResult>[],
  cache: MetadataCacheUpdates,
  startup: McpStartup,
): Promise<void> {
  const settled = await Promise.allSettled(pending);
  // Keep every unwinding handshake owned before propagating a startup failure.
  const results = settled.map((result) => {
    if (result.status === "rejected") {
      const reason: unknown = result.reason;
      throw reason instanceof Error ? reason : new Error(String(reason));
    }
    return result.value;
  });
  if (cache.entries.size > 0) {
    await cache.saveAsync(state);
  }
  const connected = results.filter((result) => result.connection !== null);
  const failedCount = results.filter(
    (result) => result.error !== null && result.error.length > 0,
  ).length;
  if (state.ui && connected.length > 0 && startup.isCurrent()) {
    const count =
      failedCount > 0 ? `${connected.length}/${pending.length}` : String(connected.length);
    state.ui.notify(`MCP: ${count} servers connected (${totalToolCount(state)} tools)`, "info");
  }
}

async function retryFailedPin(
  state: McpExtensionState,
  result: StartupResult,
  startup: McpStartup,
): Promise<StartupResult> {
  // Complete each server's follow-up independently, even after the host's
  // initial wait ends. Never enqueue a second attempt for a timed-out peer.
  if (
    result.error !== null &&
    result.timedOut !== true &&
    result.nonRetryable !== true &&
    startup.initial?.aborted !== true
  ) {
    const [recovered] = await bootstrapDirectTools(state, [result.name], startup, "retry");
    return recovered ?? result;
  }
  return result;
}

export async function bootstrapDirectTools(
  state: McpExtensionState,
  missingCacheServers: string[],
  startup: McpStartup,
  attempt: "initial" | "retry" = "initial",
): Promise<StartupResult[]> {
  const { owner, ui } = state;
  if (missingCacheServers.length > 0) {
    const reportFailure = (name: string, message: string) => {
      recordFailure(state, name, message);
      logger.debug(
        `MCP: direct-tools bootstrap failed for ${name}: ${sanitizeTerminalText(message)}`,
      );
      if (attempt === "initial") {
        notifyStartupFailure(state, name, message);
      }
    };
    const env = process.env["MCP_DIRECT_TOOLS"];
    const missing =
      attempt === "initial" && env !== "__none__"
        ? new Set(
            getMissingConfiguredDirectToolServers(
              state.config,
              startup.cache ?? null,
              parseEnvDirectToolOverride(env),
            ),
          )
        : undefined;
    const tasks: DirectToolTask[] = missingCacheServers.map((name) => ({
      name,
      definition: getOwnRecordValue(state.config.mcpServers, name),
      closeGeneration: state.manager.getCloseGeneration(name),
      policy: attempt === "retry" || missing?.has(name) === true ? "pin" : "restore",
    }));
    const bootstrapResults = await parallelLimit(tasks, MAX_CONCURRENT_SERVER_CONNECTS, (task) =>
      bootstrapServer(state, task, startup, reportFailure),
    );
    const updates = getMetadataCacheUpdates(state);
    if (updates.entries.size > 0) {
      await updates.saveAsync(state);
    }
    const bootstrapped = bootstrapResults.filter((result) => result !== null);
    owner.throwIfInactive();
    if (bootstrapped.length > 0 && ui && startup.isCurrent()) {
      ui.notify(
        `MCP: tools discovered for ${bootstrapped.map((result) => result.name).join(", ")}`,
        "info",
      );
    }
    return bootstrapped;
  }
  return [];
}

export function notifyStartupFailure(
  state: McpExtensionState,
  name: string,
  message: string,
): void {
  const displayError = sanitizeTerminalText(message);
  if (state.ui) {
    state.ui.notify(`MCP: Failed to connect to ${name}: ${displayError}`, "error");
  } else {
    writeTerminalError(`MCP: Failed to connect to ${name}: ${displayError}`);
  }
}

async function bootstrapServer(
  state: McpExtensionState,
  task: DirectToolTask,
  startup: McpStartup,
  reportFailure: (name: string, message: string) => void,
): Promise<StartupResult | null> {
  const { name, definition, closeGeneration } = task;
  if (!definition) {
    if (startup.isCurrent()) {
      reportFailure(name, `MCP server "${name}" is not configured`);
    }
    return null;
  }
  const request: StartupRequest = {
    name,
    definition,
    closeGeneration,
    policy: task.policy,
  };
  try {
    const result = await connectStartup(state, request, startup);
    return acceptBootstrapResult(state, request, result, startup, reportFailure);
  } catch (error) {
    if (!startup.isCurrent() || isAbortError(error, startup.runtime)) {
      // Let all workers unwind before propagating owner shutdown below.
      return null;
    }
    if (currentStartupDefinition(state, request) === undefined) {
      return null;
    }
    reportFailure(name, error instanceof Error ? error.message : String(error));
    return null;
  }
}

function acceptBootstrapResult(
  state: McpExtensionState,
  request: StartupRequest,
  result: StartupResult,
  startup: McpStartup,
  reportFailure: (name: string, message: string) => void,
): StartupResult | null {
  if (!startup.isCurrent()) {
    return null;
  }
  const current = currentStartupDefinition(state, {
    ...request,
    definition: result.definition,
  });
  if (!current) {
    return null;
  }
  if (!result.connection) {
    if (result.error !== null) {
      reportFailure(request.name, result.error);
    }
    return null;
  }
  if (state.manager.getConnection(request.name) !== result.connection) {
    return null;
  }
  applyConnectionMetadata(state, {
    serverName: request.name,
    connection: result.connection,
    definition: current,
    reason: "direct-tools-bootstrap",
    deferCacheSave: true,
  });
  return { ...result, definition: current };
}

export function bindLifecycle(state: McpExtensionState, runtimeSignal?: AbortSignal): void {
  const { owner, lifecycle, ui, config } = state;
  lifecycle.setReconnectCallback((serverName) => {
    if (!owner.isActive()) {
      return;
    }
    const connection = state.manager.getConnection(serverName);
    const definition = getOwnRecordValue(state.config.mcpServers, serverName);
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
  startup: McpStartup,
): void {
  scheduleStartupCache(state, startup, cache);
  if (error !== null && error.length > 0) {
    recordFailure(state, name, error);
  }
  notifyStartupFailure(state, name, error ?? "Unknown connection failure");
}
