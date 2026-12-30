import { diskCatalog, verifiedCatalogEntry } from "./catalog-auth.ts";
import { getMissingConfiguredDirectToolServers } from "./direct-tools.ts";
import type { ReloadedServerSkills } from "./mcp-skills.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpCatalog, McpExtensionState, McpInitializationOptions } from "./state.ts";
import {
  isServerDisabled,
  startsAtBoot,
  type McpConfig,
  type ServerDefinition,
  type ToolPrefix,
} from "./types.ts";
import {
  isServerCacheUsable,
  isServerCacheValid,
  reconstructToolMetadata,
  reconstructPromptMetadata,
  type MetadataCache,
  type ServerCacheEntry,
} from "./metadata-cache.ts";
import { isUiResourceUri } from "./tool-metadata.ts";
import { formatMcpStatus } from "./utils.ts";
import { publishMcpStatusSnapshot } from "./mcp-status.ts";

/** Verify identities before exposing cached definitions or deciding which pins need discovery. */
export async function verifiedCatalogCache(
  config: McpConfig,
  cache: MetadataCache | null,
): Promise<MetadataCache | null> {
  if (!cache) {
    return null;
  }
  const entries = await Promise.all(
    Object.entries(config.mcpServers).map(async ([name, definition]) => {
      const entry = cache.servers[name];
      if (isServerDisabled(definition) || !entry || !isServerCacheUsable(entry, definition)) {
        return;
      }
      const verified = await verifiedCatalogEntry(name, definition, entry);
      return verified !== undefined && verified !== "retry"
        ? ([name, verified] as const)
        : undefined;
    }),
  );
  return Object.freeze({
    version: cache.version,
    servers: Object.freeze(Object.fromEntries(entries.filter((item) => item !== undefined))),
  });
}

// Publish an idle catalog without linking any live session or transport owners.
function canDefer(config: McpConfig): boolean {
  return !Object.values(config.mcpServers).some(
    (def) => !isServerDisabled(def) && startsAtBoot(def),
  );
}

export function startupMode(
  host: { envRaw: string | undefined; envDirectToolOverride: string[] | undefined },
  resolved: { config: McpConfig; loaded: MetadataCache | null },
  reloadedSkills: ReloadedServerSkills | undefined,
): { missingDirectTools: boolean; deferred: boolean } {
  const missingDirectTools =
    host.envRaw !== "__none__" &&
    getMissingConfiguredDirectToolServers(
      resolved.config,
      resolved.loaded,
      host.envDirectToolOverride,
    ).length > 0;
  const deferred =
    !missingDirectTools && (reloadedSkills?.size ?? 0) === 0 && canDefer(resolved.config);
  return { missingDirectTools, deferred };
}

export function publishCatalog(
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
  if (alreadyReported || !state.ui || state.owner?.isActive() === false) {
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
  } else {
    state.resourceCounts.delete(name);
  }
  if (Array.isArray(cachedEntry.resourceTemplates)) {
    state.resourceTemplates.set(
      name,
      expose
        ? cachedEntry.resourceTemplates.filter((template) => !isUiResourceUri(template.uriTemplate))
        : [],
    );
  } else {
    state.resourceTemplates.delete(name);
  }
}
function recordServerCacheFreshness(
  state: McpCatalog,
  name: string,
  definition: ServerDefinition,
  cachedEntry: ServerCacheEntry,
): void {
  state.toolCatalogs?.set(name, diskCatalog(cachedEntry));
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
  if (cachedEntry.prompts !== undefined) {
    state.promptMetadata.set(
      name,
      reconstructPromptMetadata(name, cachedEntry.prompts, prefix, definition),
    );
  } else {
    state.promptMetadata.delete(name);
  }
  if (cachedEntry.instructions !== undefined && cachedEntry.instructions.length > 0) {
    state.serverInstructions.set(name, cachedEntry.instructions);
  } else {
    state.serverInstructions.delete(name);
  }
}

export function updateStatusBar(state: McpCatalog): void {
  publishMcpStatusSnapshot(state);
  const ui = state.ui;
  if (!ui || state.owner?.isActive() === false) {
    return;
  }
  const entries = Object.entries(state.config.mcpServers);
  const disabledCount = entries.filter(([, definition]) => isServerDisabled(definition)).length;
  const enabledCount = entries.length - disabledCount;
  if (entries.length === 0) {
    ui.setStatus("mcp", undefined);
    return;
  }
  const connectedCount = state.manager
    ? [...state.manager.getAllConnections()].filter(([name, connection]) => {
        const definition = state.config.mcpServers[name];
        return (
          connection.status === "connected" &&
          definition !== undefined &&
          !isServerDisabled(definition)
        );
      }).length
    : 0;
  const footerStatus = state.config.settings?.mcpFooterStatus ?? "compact";
  if (footerStatus === "off") {
    ui.setStatus("mcp", undefined);
    return;
  }

  const status = statusText(footerStatus, { connectedCount, enabledCount, disabledCount });
  const formattedStatus =
    footerStatus === "compact" ? status : formatMcpStatus(state.config, status);
  if (formattedStatus === undefined) {
    ui.setStatus("mcp", undefined);
    return;
  }
  if (ui.theme === undefined) {
    ui.setStatus("mcp", formattedStatus);
    return;
  }
  ui.setStatus("mcp", ui.theme.fg("accent", formattedStatus));
}

function statusText(
  footerStatus: NonNullable<
    NonNullable<McpExtensionState["config"]["settings"]>["mcpFooterStatus"]
  >,
  {
    connectedCount,
    enabledCount,
    disabledCount,
  }: { connectedCount: number; enabledCount: number; disabledCount: number },
): string {
  let status =
    footerStatus === "compact"
      ? `MCP ${connectedCount}/${enabledCount}`
      : `${enabledCount} ${enabledCount === 1 ? "server" : "servers"} enabled`;
  if (footerStatus === "full") {
    if (connectedCount > 0) {
      status += ` (${connectedCount} connected)`;
    }
    if (disabledCount > 0) {
      status += ` (${disabledCount} disabled)`;
    }
  }
  return status;
}
