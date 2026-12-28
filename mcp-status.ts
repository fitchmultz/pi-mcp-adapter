import type { McpCatalog, McpExtensionState } from "./state.ts";
import type { McpStatusEventBus } from "./mcp-status-events.ts";
export type { McpStatusEventBus } from "./mcp-status-events.ts";
import {
  isServerDisabled,
  MCP_STATUS_EVENT,
  MCP_STATUS_SNAPSHOT_VERSION,
  type McpServerStatusSnapshot,
  type McpStatusSnapshot,
} from "./types.ts";
import {
  failureAgeSeconds,
  runtimeStatus,
  serverFailureBackoffMs,
  serverStage,
} from "./server-status.ts";

function getCatalogCounts(
  state: McpCatalog,
  name: string,
  connection: ReturnType<McpExtensionState["manager"]["getConnection"]>,
): {
  toolCount: number;
  resourceCount: number | undefined;
  skillCount: number | undefined;
  catalogKnown: boolean;
} {
  const metadata = state.toolMetadata.get(name);
  const connected = connection?.status === "connected";
  const toolCount =
    metadata?.filter((tool) => (tool.resourceUri ?? "").length === 0).length ??
    (connected ? connection.tools.length : 0);
  const resourceCount =
    state.resourceCounts.get(name) ?? (connected ? connection.resources.length : undefined);
  const skillCount = state.skillMetadata?.get(name)?.length;

  return {
    toolCount,
    resourceCount,
    skillCount,
    catalogKnown: metadata !== undefined || connected,
  };
}

function getServerSnapshot(state: McpCatalog, name: string): McpServerStatusSnapshot {
  const definition = state.config.mcpServers[name];
  if (isServerDisabled(definition)) {
    return { name, status: "disabled", toolCount: 0, catalogKnown: false, disabled: true };
  }
  const connection = state.manager?.getConnection(name);
  const { toolCount, resourceCount, skillCount, catalogKnown } = getCatalogCounts(
    state,
    name,
    connection,
  );
  const failedAgoSeconds = failureAgeSeconds(
    state.failureTracker.get(name),
    Date.now(),
    serverFailureBackoffMs(state, name),
  );
  const status = runtimeStatus(
    serverStage({
      definition,
      transport: connection?.status,
      failedAgoSeconds,
      catalogKnown,
    }),
  );
  return {
    name,
    status,
    toolCount,
    catalogKnown,
    ...(resourceCount !== undefined ? { resourceCount } : {}),
    ...(skillCount !== undefined && skillCount > 0 ? { skillCount } : {}),
    ...(status === "failed" && failedAgoSeconds !== null ? { failedAgoSeconds } : {}),
    disabled: false,
  };
}

/** Build a sanitized snapshot without connecting or querying any MCP server. */
export function createMcpStatusSnapshot(state: McpCatalog): McpStatusSnapshot {
  const servers = Object.keys(state.config.mcpServers).map((name) =>
    getServerSnapshot(state, name),
  );
  const totalSkills = servers.reduce((sum, server) => sum + (server.skillCount ?? 0), 0);
  return {
    version: MCP_STATUS_SNAPSHOT_VERSION,
    servers,
    totalTools: servers.reduce((sum, server) => sum + server.toolCount, 0),
    totalResources: servers.reduce((sum, server) => sum + (server.resourceCount ?? 0), 0),
    ...(totalSkills > 0 ? { totalSkills } : {}),
    connectedCount: servers.filter((server) => server.status === "connected").length,
    disabledCount: servers.filter((server) => server.disabled).length,
  };
}

export function publishMcpStatusSnapshot(state: McpCatalog, snapshot?: McpStatusSnapshot): void {
  const events = state.statusEvents;
  if (!events || state.owner?.isActive() === false) {
    return;
  }
  try {
    events.emit(MCP_STATUS_EVENT, snapshot ?? createMcpStatusSnapshot(state));
  } catch {
    // Event consumers must not be able to interrupt MCP operations.
  }
}

export function publishMcpStatusShutdown(events: McpStatusEventBus | undefined): void {
  if (!events) {
    return;
  }
  try {
    events.emit(MCP_STATUS_EVENT, {
      version: MCP_STATUS_SNAPSHOT_VERSION,
      servers: [],
      totalTools: 0,
      totalResources: 0,
      connectedCount: 0,
      disabledCount: 0,
    } satisfies McpStatusSnapshot);
  } catch {
    // Event consumers must not be able to interrupt MCP shutdown.
  }
}

export type { McpServerStatusSnapshot, McpStatusSnapshot } from "./types.ts";
export { MCP_STATUS_EVENT, MCP_STATUS_SNAPSHOT_VERSION } from "./types.ts";
