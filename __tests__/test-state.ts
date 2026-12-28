import { getAgentDir } from "../agent-dir.ts";
import { ConsentManager } from "../consent-manager.ts";
import { McpLifecycleManager } from "../lifecycle.ts";
import { createOAuthRuntime, hasPendingAuth } from "../mcp-oauth-runtime.ts";
import { McpServerManager } from "../server-manager.ts";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import type { McpExtensionState } from "../state.ts";
import { UiResourceHandler } from "../ui-resource-handler.ts";

/**
 * Build a complete McpExtensionState for tests. Overrides must satisfy the
 * same field contracts as the production state.
 */
export function createTestState(overrides: Partial<McpExtensionState> = {}): McpExtensionState {
  const owner = overrides.owner ?? createMcpRuntimeOwner();
  const manager = overrides.manager ?? new McpServerManager();
  const oauthRuntime = overrides.oauthRuntime ?? createOAuthRuntime(owner.signal);
  const state: McpExtensionState = {
    agentDir: getAgentDir(),
    configRevision: 0,
    serverRevisions: new Map(),
    owner,
    manager,
    lifecycle: new McpLifecycleManager(manager, (serverName) =>
      hasPendingAuth(serverName, oauthRuntime),
    ),
    toolMetadata: new Map(),
    resourceCounts: new Map(),
    resourceTemplates: new Map(),
    promptMetadata: new Map(),
    promptMetadataLive: new Set(),
    staleCachedServers: new Set(),
    serverInstructions: new Map(),
    config: { mcpServers: {}, settings: {} },
    oauthRuntime,
    metadataCacheEnabled: false,
    failureTracker: new Map(),
    failureMessages: new Map(),
    approvedToolCalls: new Map(),
    uiResourceHandler: new UiResourceHandler(manager),
    consentManager: new ConsentManager(),
    uiServer: null,
    completedUiSessions: [],
    activeScripts: 0,
    openBrowser: async () => {
      // Test fixture has no external browser.
    },
    ...overrides,
  };
  return state;
}
