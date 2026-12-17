import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPiRuntimeActive } from "./host-contract.ts";
import { updateStatusBar } from "./init-status.ts";
import { reportStartupConfigErrors, restoreCachedMetadata } from "./init-startup.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpCatalog, McpExtensionState, McpInitializationOptions } from "./state.ts";
import { isServerDisabled, startsAtBoot, type McpConfig } from "./types.ts";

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

// The host publishes cached surfaces before live services are needed. Return
// a starter, not a pending promise: idle sessions have no work to drain.
export function initializeMcp(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  owner: McpRuntimeOwner,
  options: McpInitializationOptions & {
    startupCache: MetadataCache | null;
    missingDirectTools: boolean;
  },
): Promise<McpExtensionState> | (() => Promise<McpExtensionState>) {
  const config = options.config ?? options.resolvedConfig;
  const deferred =
    config !== undefined &&
    !options.missingDirectTools &&
    options.reloadedSkills === undefined &&
    !Object.values(config.mcpServers).some((def) => !isServerDisabled(def) && startsAtBoot(def));
  const start = async () => {
    const live = await import("./init.ts");
    owner.throwIfInactive();
    if (!isPiRuntimeActive(pi)) {
      throw new Error("Pi runtime invalidated during MCP startup");
    }
    return live.initializeMcp(pi, ctx, owner, { ...options, catalogPublished: deferred });
  };
  if (!deferred) {
    return start();
  }
  publishCatalog(config, ctx, options);
  return start;
}

function publishCatalog(
  config: McpConfig,
  ctx: ExtensionContext,
  options: McpInitializationOptions & { startupCache: MetadataCache | null },
): void {
  const catalog: McpCatalog = {
    config,
    toolMetadata: new Map(),
    resourceCounts: new Map(),
    resourceTemplates: new Map(),
    staleCachedServers: new Set<string>(),
    promptMetadata: new Map(),
    serverInstructions: new Map(),
    failureTracker: new Map(),
    ...(options.statusEvents ? { statusEvents: options.statusEvents } : {}),
    ...(ctx.hasUI ? { ui: ctx.ui } : {}),
    configErrors: config.configErrors,
  };
  reportStartupConfigErrors(catalog);
  const enabled = Object.entries(config.mcpServers).filter(([, def]) => !isServerDisabled(def));
  for (const [name, definition] of enabled) {
    restoreCachedMetadata(catalog, {
      name,
      definition,
      prefix: config.settings?.toolPrefix,
      cachedEntry: options.startupCache?.servers[name],
    });
  }
  updateStatusBar(catalog);
}
