import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpExtensionState } from "./state.ts";
import { isPiRuntimeActive } from "./host-contract.ts";
import { isServerDisabled, startsAtBoot } from "./types.ts";
import {
  createMcpRuntimeOwner,
  combineAbortSignals,
  type McpRuntimeOwner,
  waitForInitialization,
} from "./runtime-owner.ts";
import { createInitialState, type McpInitializationOptions } from "./init-state.ts";
import { verifiedCatalogCache } from "./host-catalog.ts";
import { loadMetadataCache } from "./metadata-cache.ts";
import {
  reportStartupConfigErrors,
  type McpStartup,
  type StartupCacheWindow,
  registerServers,
  connectStartupServers,
  bootstrapDirectTools,
  bindLifecycle,
} from "./init-startup.ts";
import { restoreReloadedServerSkills } from "./mcp-skills-reload.ts";
import { publishMcpStatusSnapshot } from "./mcp-status.ts";
import { formatTerminalError } from "./utils.ts";
import { logger } from "./logger.ts";
import { getMetadataCacheUpdates } from "./init-metadata.ts";

async function flushPendingCache(state: McpExtensionState): Promise<void> {
  const updates = getMetadataCacheUpdates(state);
  if (updates.entries.size === 0) {
    return;
  }
  try {
    await updates.saveAsync(state);
  } catch (error) {
    logger.warn(`MCP: metadata cache update failed: ${String(error)}`);
  }
}

export { MAX_CONCURRENT_SERVER_CONNECTS } from "./utils.ts";
export {
  clearFailure,
  recordFailure,
  updateStatusBar,
  getFailureAgeSeconds,
  getFailureRemainingSeconds,
  getFailureMessage,
  lazyConnect,
} from "./init-status.ts";
export {
  applyConnectionMetadata,
  markKeepAliveAfterConnect,
  updateServerMetadata,
  updateMetadataCache,
  notifyToolMetadataUpdated,
  flushMetadataCache,
} from "./init-metadata.ts";

async function connectInitialServers(
  state: McpExtensionState,
  startupServers: Array<[string, McpExtensionState["config"]["mcpServers"][string]]>,
  startup: McpStartup,
  backgroundEager: boolean,
): Promise<void> {
  const { coldPins, lazyPins, completion } = connectStartupServers(state, startupServers, startup);
  const lazy = bootstrapDirectTools(state, lazyPins, startup);
  // Slow peers continue independently, owned by this session, never by a tool call.
  const report = (error: unknown) => {
    if (startup.isCurrent()) {
      logger.warn(`MCP startup discovery failed: ${formatTerminalError(error)}`);
    }
  };
  const discovery = completion.catch(report);
  const pins = Promise.allSettled([...coldPins, lazy.catch(report)]);
  // Retain only the completion signal, not every startup connection, until shutdown.
  const finished = Promise.all([discovery, pins]).then(() => undefined);
  state.owner.addCleanup(() => finished);
  const discoveryWait = backgroundEager ? waitForInitialization(discovery, 1000) : undefined;
  if (discoveryWait) {
    const cacheFlush = (async () => {
      await discoveryWait;
      startup.cacheWindow?.expire();
      if (!startup.isCurrent()) {
        return;
      }
      await flushPendingCache(state);
    })();
    state.owner.addCleanup(() => cacheFlush);
  }
  // Every cold pin, including queued lazy servers, shares the same startup budget.
  // Only the host's eager discovery gets the shorter fast-return window.
  await Promise.all([discoveryWait ?? completion, waitForInitialization(pins)]);
  if (!discoveryWait) {
    startup.cacheWindow?.expire();
    if (startup.isCurrent()) {
      await flushPendingCache(state);
    }
  }
}

export async function initializeMcp(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  owner: McpRuntimeOwner = createMcpRuntimeOwner(),
  options: McpInitializationOptions = {},
): Promise<McpExtensionState> {
  // Capture host getters before the first await; Pi invalidates them on reload.
  // ctx.signal is the current agent run's signal (undefined between runs): it scopes per-run
  // startup work below. Session-scoped background work binds to owner.signal alone.
  const initialSignal = ctx.signal;
  const runtimeSignal = combineAbortSignals(owner.signal, initialSignal);
  const state = createInitialState(pi, ctx, owner, options);
  reportStartupConfigErrors(state, options.catalogPublished);
  const allServerEntries = Object.entries(state.config.mcpServers);
  const serverEntries = allServerEntries.filter(([, definition]) => !isServerDisabled(definition));
  if (serverEntries.length === 0) {
    publishMcpStatusSnapshot(state);
    return state;
  }
  const cache = await verifiedCatalogCache(
    state.config,
    options.catalogCache === undefined
      ? loadMetadataCache(state.metadataCacheEnabled, state.config, state.agentDir)
      : options.catalogCache,
  );
  owner.throwIfInactive();
  registerServers(state, serverEntries, cache);
  if (options.reloadedSkills && options.reloadedSkills.size > 0) {
    restoreReloadedServerSkills(state, options.reloadedSkills);
  }
  const startupServers = serverEntries.filter(([, definition]) => startsAtBoot(definition));
  if (options.catalogPublished !== true) {
    let windowExpired = false;
    const cacheWindow: StartupCacheWindow = {
      isExpired: () => windowExpired,
      expire: () => {
        windowExpired = true;
      },
    };
    await connectInitialServers(
      state,
      startupServers,
      {
        cache,
        initial: initialSignal,
        runtime: runtimeSignal,
        isCurrent: () => owner.isActive() && isPiRuntimeActive(pi),
        cacheWindow,
      },
      options.backgroundEager === true,
    );
    owner.throwIfInactive();
  }
  if (!isPiRuntimeActive(pi)) {
    // Preserve completed discovery, but don't leave transports or health checks
    // running for a host that can no longer take ownership.
    await owner.stop("Pi runtime invalidated during MCP startup");
    return state;
  }
  bindLifecycle(state, owner.signal);
  publishMcpStatusSnapshot(state);
  return state;
}
