import {
  resolveToolPrefix,
  type McpConfig,
  type McpPanelCallbacks,
  type McpPanelConnectionStatus,
  type ServerEntry,
  type ServerProvenance,
  type ToolPrefix,
} from "./types.ts";
import {
  isServerCacheUsable,
  reconstructToolMetadata,
  type MetadataCache,
  type ServerCacheEntry,
} from "./metadata-cache.ts";
import { estimateToolTokens } from "./tool-metadata.ts";
import { matchesFuzzy } from "./mcp-panel-text.ts";
import { isMcpToolDemoted } from "./mcp-tool-demotion.ts";
import { resolveToolExposure } from "./tool-names.ts";

/** The panel adds its local reconnect transition to the reported connection status. */
type ConnectionStatus = McpPanelConnectionStatus | "connecting";

export interface ToolState {
  name: string;
  description: string;
  isDirect: boolean;
  wasDirect: boolean;
  exposureLocked: boolean;
  estimatedTokens: number;
}

export interface ServerState {
  name: string;
  expanded: boolean;
  source: "user" | "project" | "import";
  importKind?: string;
  definition: ServerEntry;
  toolFilter: true | string[] | false;
  resourceCount: number;
  demotedToolCount: number;
  connectionStatus: ConnectionStatus;
  failureMessage?: string | null;
  tools: ToolState[];
  hasCachedData: boolean;
}

export interface VisibleItem {
  type: "server" | "tool";
  serverIndex: number;
  toolIndex?: number;
}

export class PanelServer {
  readonly data: ServerState;
  private readonly prefix: ToolPrefix;
  constructor(data: ServerState, prefix: ToolPrefix) {
    this.data = data;
    this.prefix = prefix;
  }
  setConnectionStatus(status: ConnectionStatus): void {
    this.data.connectionStatus = status;
  }
  refreshConnection(callbacks: McpPanelCallbacks): void {
    this.data.connectionStatus = callbacks.getConnectionStatus(this.data.name);
    this.data.failureMessage = callbacks.getFailureMessage?.(this.data.name) ?? null;
  }
  rebuildTools(entry: ServerCacheEntry): void {
    if (!isServerCacheUsable(entry, this.data.definition)) {
      return;
    }
    const existingState = new Map(this.data.tools.map((tool) => [tool.name, tool]));
    const metadata = reconstructToolMetadata(
      this.data.name,
      entry,
      this.prefix,
      this.data.definition,
    );
    this.data.resourceCount = metadata.filter((tool) => tool.resourceUri !== undefined).length;
    this.data.demotedToolCount = metadata.filter((tool) =>
      isMcpToolDemoted(tool, this.data.definition),
    ).length;
    this.data.tools = metadata
      .filter((tool) => tool.resourceUri === undefined)
      .map((tool) => {
        const previous = existingState.get(tool.originalName);
        const exposure = resolveToolExposure(tool.originalName, this.data.definition.toolExposure);
        const exposureLocked = exposure !== undefined;
        const pinned = exposureLocked
          ? exposure === "direct"
          : this.data.toolFilter === true ||
            (Array.isArray(this.data.toolFilter) &&
              this.data.toolFilter.includes(tool.originalName));
        return {
          name: tool.originalName,
          description: tool.description,
          isDirect: exposureLocked ? pinned : (previous?.isDirect ?? pinned),
          wasDirect: exposureLocked ? pinned : (previous?.wasDirect ?? pinned),
          exposureLocked,
          estimatedTokens: estimateToolTokens(tool),
        };
      });
    this.data.hasCachedData = true;
  }
}
interface PanelServersInput {
  config: McpConfig;
  cache: MetadataCache | null;
  provenance: Map<string, ServerProvenance>;
  callbacks: McpPanelCallbacks;
  authOnly: boolean;
}

function panelServerDefaults(
  config: McpConfig,
  definition: ServerEntry,
): { toolFilter: ServerState["toolFilter"]; prefix: ToolPrefix } {
  return {
    toolFilter: definition.directTools ?? config.settings?.directTools ?? false,
    prefix: resolveToolPrefix(definition, config.settings?.toolPrefix),
  };
}

function createPanelServer(
  input: PanelServersInput,
  name: string,
  definition: ServerEntry,
): PanelServer {
  const provenance = input.provenance.get(name);
  const defaults = panelServerDefaults(input.config, definition);
  return new PanelServer(
    {
      name,
      expanded: false,
      source: provenance?.kind ?? "user",
      ...(provenance?.importKind !== undefined ? { importKind: provenance.importKind } : {}),
      definition,
      toolFilter: defaults.toolFilter,
      resourceCount: 0,
      demotedToolCount: 0,
      connectionStatus: input.callbacks.getConnectionStatus(name),
      failureMessage: input.callbacks.getFailureMessage?.(name) ?? null,
      tools: [],
      hasCachedData: false,
    },
    defaults.prefix,
  );
}

export function buildPanelServers(input: PanelServersInput): PanelServer[] {
  const servers: PanelServer[] = [];
  for (const [name, definition] of Object.entries(input.config.mcpServers)) {
    if (input.authOnly && !input.callbacks.canAuthenticate(name)) {
      continue;
    }
    const cache = input.cache?.servers[name];
    const server = createPanelServer(input, name, definition);
    servers.push(server);
    if (cache && !input.authOnly) {
      server.rebuildTools(cache);
    }
  }
  return servers;
}

interface PanelQuery {
  name: string;
  desc: string;
  descActive: boolean;
}

function matchesTool(tool: ToolState, serverName: string, query: PanelQuery): boolean {
  if (
    query.name.length > 0 &&
    !matchesFuzzy(query.name, tool.name) &&
    !matchesFuzzy(query.name, serverName)
  ) {
    return false;
  }
  if (query.descActive && query.desc.length > 0 && !matchesFuzzy(query.desc, tool.description)) {
    return false;
  }
  return true;
}

function hasActiveQuery(query: PanelQuery): boolean {
  return query.name.length > 0 || (query.descActive && query.desc.length > 0);
}

function getServerItems(
  server: ServerState,
  serverIndex: number,
  query: PanelQuery,
  authOnly: boolean,
): VisibleItem[] {
  if (authOnly) {
    return query.name.length === 0 || matchesFuzzy(query.name, server.name)
      ? [{ type: "server", serverIndex }]
      : [];
  }
  const items: VisibleItem[] = [{ type: "server", serverIndex }];
  if (server.expanded || hasActiveQuery(query)) {
    server.tools.forEach((tool, toolIndex) => {
      if (matchesTool(tool, server.name, query)) {
        items.push({ type: "tool", serverIndex, toolIndex });
      }
    });
  }
  return items;
}

function serverMatchesSearchWithoutTools(server: ServerState, query: PanelQuery): boolean {
  const keepsWithoutMatchingTools =
    !server.hasCachedData ||
    server.tools.length === 0 ||
    server.connectionStatus === "failed" ||
    server.connectionStatus === "needs-auth";
  if (!keepsWithoutMatchingTools) {
    return false;
  }
  if (query.name.length > 0 && !matchesFuzzy(query.name, server.name)) {
    return false;
  }
  if (!query.descActive || query.desc.length === 0) {
    return true;
  }
  const extra = [server.definition.description ?? "", server.failureMessage ?? ""].join(" ");
  return matchesFuzzy(query.desc, server.name) || matchesFuzzy(query.desc, extra);
}

export function buildVisibleItems(input: {
  servers: readonly PanelServer[];
  descSearchActive: boolean;
  descQuery: string;
  nameQuery: string;
  authOnly: boolean;
}): VisibleItem[] {
  const query: PanelQuery = {
    name: input.nameQuery,
    desc: input.descSearchActive && !input.authOnly ? input.descQuery : "",
    descActive: input.descSearchActive && !input.authOnly,
  };
  const items = input.servers.flatMap((server, index) =>
    getServerItems(server.data, index, query, input.authOnly),
  );
  if (!hasActiveQuery(query) || input.authOnly) {
    return items;
  }
  const matchingServers = new Set(
    items.filter((item) => item.type === "tool").map((item) => item.serverIndex),
  );
  return items.filter((item) => {
    if (item.type !== "server") {
      return true;
    }
    if (matchingServers.has(item.serverIndex)) {
      return true;
    }
    const server = input.servers[item.serverIndex];
    return server !== undefined && serverMatchesSearchWithoutTools(server.data, query);
  });
}
