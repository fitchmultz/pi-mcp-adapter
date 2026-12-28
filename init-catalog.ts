import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HostSession } from "./host-session.ts";
import { logger } from "./logger.ts";
import { isPiRuntimeActive } from "./host-contract.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpExtensionState, McpInitializationOptions } from "./state.ts";
export { createOAuthRuntime, hasAnyPendingAuth } from "./mcp-oauth-runtime.ts";
export { HostSkillsTracker } from "./mcp-skills-store.ts";
export {
  buildHostInitOptions,
  stopStaleInitState,
  stopPreviousSessionForStart,
  finalizeRuntimeShutdown,
} from "./host-state-cleanup.ts";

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

export function bindHostMetadataUpdates(input: {
  session: HostSession;
  owner: McpRuntimeOwner;
  syncPrompts: () => void;
  syncSkills: (state: McpExtensionState) => void;
  syncTools: () => void;
  syncDeferred?: () => void;
  isFrozen: () => boolean;
}): void {
  const state = input.session.currentState;
  if (!state) {
    return;
  }
  state.onToolMetadataUpdated = (server, reason) => {
    if (input.session.currentState !== state || !input.owner.isActive()) {
      return;
    }
    input.syncPrompts();
    input.syncSkills(state);
    if (input.isFrozen()) {
      input.syncDeferred?.();
      logger.debug(
        `MCP: metadata update for ${server} (${reason}) refreshed deferred catalog — directTools frozen`,
      );
      return;
    }
    input.syncTools();
  };
}

export async function initializeMcp(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  owner: McpRuntimeOwner,
  options: McpInitializationOptions,
): Promise<McpExtensionState> {
  const live = await import("./init.ts");
  owner.throwIfInactive();
  if (!isPiRuntimeActive(pi)) {
    throw new Error("Pi runtime invalidated during MCP startup");
  }
  return live.initializeMcp(pi, ctx, owner, {
    ...options,
    backgroundEager: options.backgroundEager ?? true,
  });
}
