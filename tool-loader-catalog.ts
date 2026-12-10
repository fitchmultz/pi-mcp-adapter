import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createDirectToolExecutor, directToolSelection } from "./direct-tools.ts";
import {
  isServerCacheUsable,
  isServerCacheValid,
  reconstructToolMetadata,
  type MetadataCache,
} from "./metadata-cache.ts";
import type { McpExtensionState } from "./state.ts";
import type { McpAdapterHost } from "./host-contract.ts";
import { createMcpDirectToolCallRenderer, renderMcpToolResult } from "./tool-result-renderer.ts";
import { nativeMcpOutputSchema } from "./mcp-script-output.ts";
import { logger } from "./logger.ts";
import {
  disambiguateToolName,
  isServerDisabled,
  type DirectToolSpec,
  type McpAdapterOptions,
  type McpConfig,
  type ServerEntry,
  type ToolMetadata,
} from "./types.ts";
import { isMcpToolDemoted } from "./mcp-tool-demotion.ts";
import { resolveToolExposure } from "./tool-names.ts";
import { normalizeDirectToolInputSchema } from "./utils.ts";
import { mcpServerSummary } from "./mcp-servers-prompt.ts";

export type Selection = { server: string; tool: string };
export type UnpinnedToolExposure = "deferred" | "codemode";
export type CatalogTool = {
  spec: DirectToolSpec;
  source: ToolMetadata;
  selection: Selection;
  name: string;
  pinned: boolean;
  unpinnedExposure: UnpinnedToolExposure;
  demoted: boolean;
  description?: string | undefined;
};
export type LoaderDependencies = {
  getState: () => McpExtensionState | null;
  getInitPromise: () => Promise<McpExtensionState> | null;
  beforeExecute?: McpAdapterOptions["beforeExecute"];
  syncWorkingDirectory?: McpAdapterHost["syncWorkingDirectory"] | undefined;
  /** Whether the current branch's recorded tool loadout ends with this tool removed. */
  removedOnBranch?: ((name: string) => boolean) | undefined;
  prepareSavedToolNames?: ((config: McpConfig) => void) | undefined;
  readonly savedToolNames?: ReadonlyMap<string, string | null> | undefined;
};

function cachedServerMetadata(
  server: string,
  config: McpConfig,
  definition: ServerEntry | undefined,
  entry: MetadataCache["servers"][string] | undefined,
): { readonly tools: readonly ToolMetadata[]; readonly allowPins: boolean } {
  if (!definition || !entry || !isServerCacheUsable(entry, definition)) {
    return { tools: [], allowPins: false };
  }
  return {
    tools: reconstructToolMetadata(server, entry, config.settings?.toolPrefix, definition),
    allowPins: isServerCacheValid(entry, definition),
  };
}

function serverMetadata(
  server: string,
  config: McpConfig,
  cache: MetadataCache | null,
  state: McpExtensionState | null,
): { readonly tools: readonly ToolMetadata[]; readonly allowPins: boolean } {
  const definition = config.mcpServers[server];
  const entry = cache?.servers[server];
  const live = state?.toolMetadata.get(server);
  if (live === undefined) {
    return cachedServerMetadata(server, config, definition, entry);
  }
  const allowPins = state?.staleCachedServers?.has(server) !== true;
  return { tools: live, allowPins };
}

function resolveCatalogToolExposure(
  originalName: string,
  selection: true | string[] | false,
  definition: ServerEntry,
  envActive: boolean,
): { readonly pinned: boolean; readonly unpinnedExposure: UnpinnedToolExposure } {
  const configured = envActive
    ? undefined
    : resolveToolExposure(originalName, definition.toolExposure);
  if (configured === "direct") {
    return { pinned: true, unpinnedExposure: "deferred" };
  }
  if (configured === "codemode") {
    return { pinned: false, unpinnedExposure: "codemode" };
  }
  if (configured === "deferred") {
    return { pinned: false, unpinnedExposure: "deferred" };
  }
  const pinned =
    selection === true || (Array.isArray(selection) && selection.includes(originalName));
  return { pinned, unpinnedExposure: "deferred" };
}

function trimmedDescription(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

function collectServerCatalog(input: {
  server: string;
  definition: ServerEntry;
  tools: readonly ToolMetadata[];
  allowPins: boolean;
  selection: ReturnType<typeof directToolSelection>;
  envActive: boolean;
  description: string | undefined;
}): CatalogTool[] {
  const { server, definition, tools, allowPins, selection, envActive, description } = input;
  const specs: CatalogTool[] = [];
  for (const source of tools) {
    const { name, ...tool } = source;
    if (tool.resourceUri !== undefined && tool.resourceUri !== "") {
      continue;
    }
    const exposure = resolveCatalogToolExposure(
      tool.originalName,
      selection,
      definition,
      envActive,
    );
    const demoted = isMcpToolDemoted(tool, envActive ? undefined : definition);
    specs.push({
      spec: { ...tool, prefixedName: name, serverName: server },
      source,
      selection: { server, tool: tool.originalName },
      name,
      pinned: !demoted && allowPins && exposure.pinned,
      unpinnedExposure: demoted ? "codemode" : exposure.unpinnedExposure,
      demoted,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return specs;
}

export function collectCatalog(
  config: McpConfig,
  cache: MetadataCache | null,
  env: string[] | null | undefined,
  getState: LoaderDependencies["getState"],
): { specs: CatalogTool[]; pendingPinServers: Set<string> } {
  const specs: CatalogTool[] = [];
  const pendingPinServers = new Set<string>();
  if (env === null) {
    return { specs, pendingPinServers };
  }
  const state = getState();
  for (const [server, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const { tools, allowPins } = serverMetadata(server, config, cache, state);
    if (!allowPins) {
      pendingPinServers.add(server);
    }
    specs.push(
      ...collectServerCatalog({
        server,
        definition,
        tools,
        allowPins,
        selection: directToolSelection(config, server, env),
        envActive: env !== undefined,
        description: trimmedDescription(definition.description),
      }),
    );
  }
  return { specs, pendingPinServers };
}

function nativeAnnotations(
  annotations: NonNullable<DirectToolSpec["annotations"]>,
): NonNullable<ToolDefinition["annotations"]> {
  return {
    ...(typeof annotations.readOnlyHint === "boolean"
      ? { readOnlyHint: annotations.readOnlyHint }
      : {}),
    ...(typeof annotations.destructiveHint === "boolean"
      ? { destructiveHint: annotations.destructiveHint }
      : {}),
    ...(typeof annotations.idempotentHint === "boolean"
      ? { idempotentHint: annotations.idempotentHint }
      : {}),
    ...(typeof annotations.openWorldHint === "boolean"
      ? { openWorldHint: annotations.openWorldHint }
      : {}),
  };
}

function catalogDescription(spec: DirectToolSpec): string {
  return spec.description === "" ? "(no description)" : spec.description;
}

function catalogNamespace(
  serverName: string,
  description: string | undefined,
  instructions: string | undefined,
): NonNullable<ToolDefinition["namespace"]> {
  const summary = mcpServerSummary(description, instructions);
  return {
    name: `mcp_${serverName}`,
    aliases: [serverName],
    ...(summary !== "" ? { description: summary } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
  };
}

/**
 * Pinned tools are direct tools that the loader activates itself (see `Loader.activatePins`). Other
 * catalog tools register with deferred exposure: Pi lists them for tool_search and codemode and
 * declares them to the model only once loaded.
 */
export function catalogDefinition(
  spec: DirectToolSpec,
  instructions: string | undefined,
  dependencies: LoaderDependencies,
  options: {
    pinned: boolean;
    unpinnedExposure?: UnpinnedToolExposure;
    description?: string | undefined;
  },
): ToolDefinition<
  ReturnType<typeof Type.Unsafe<Record<string, unknown>>>,
  Record<string, unknown>
> {
  const { pinned, unpinnedExposure = "deferred", description } = options;
  return {
    name: spec.prefixedName,
    namespace: catalogNamespace(spec.serverName, description, instructions),
    outputSchema: nativeMcpOutputSchema(spec.outputSchema),
    ...(spec.annotations ? { annotations: nativeAnnotations(spec.annotations) } : {}),
    ...(pinned ? { defaultActive: false } : { exposure: unpinnedExposure }),
    ...(dependencies.beforeExecute ? { executionMode: "sequential" } : {}),
    label: spec.title ?? `MCP: ${spec.originalName}`,
    description: catalogDescription(spec),
    parameters: Type.Unsafe<Record<string, unknown>>(
      normalizeDirectToolInputSchema(spec.inputSchema),
    ),
    execute: createDirectToolExecutor(dependencies.getState, dependencies.getInitPromise, spec, {
      beforeExecute: dependencies.beforeExecute,
      syncWorkingDirectory: dependencies.syncWorkingDirectory,
    }),
    renderCall: createMcpDirectToolCallRenderer(spec.prefixedName),
    renderResult: renderMcpToolResult,
  };
}

const RESERVED_TOOL_NAMES = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "mcp",
]);

function collisionName(item: CatalogTool, attempt = 0): string {
  const identity = `${item.selection.server}\0${item.selection.tool}`;
  return disambiguateToolName(item.name, attempt === 0 ? identity : `${identity}\0${attempt}`);
}

function uniqueCatalogName(
  item: CatalogTool,
  blocked: ReadonlySet<string>,
  assigned: ReadonlySet<string>,
): string {
  let candidate = collisionName(item);
  let attempt = 1;
  while (blocked.has(candidate) || assigned.has(candidate)) {
    candidate = collisionName(item, attempt);
    attempt += 1;
  }
  return candidate;
}

function reserveCatalogNames(
  specs: readonly CatalogTool[],
  blocked: Set<string>,
  savedToolNames: ReadonlyMap<string, string | null> | undefined,
): Map<CatalogTool, string> {
  const reserved = new Map<CatalogTool, string>();
  if (savedToolNames === undefined || savedToolNames.size === 0) {
    return reserved;
  }
  // Keep the branch's spelling when a colliding catalog is now missing or newly present.
  for (const candidate of [(item: CatalogTool) => item.name, collisionName]) {
    for (const item of specs) {
      const name = candidate(item);
      if (
        !reserved.has(item) &&
        !blocked.has(name) &&
        savedToolNames.get(name) === item.selection.server
      ) {
        reserved.set(item, name);
        blocked.add(name);
      }
    }
  }
  // An absent owner still keeps its reserved name out of other servers' catalogs.
  for (const name of savedToolNames.keys()) {
    blocked.add(name);
  }
  return reserved;
}

/**
 * Resolve unique, provider-safe catalog names without overwriting reserved or foreign tools.
 * Colliding tools receive deterministic hash suffixes instead of being dropped.
 */
export function resolveCatalogNames(
  specs: readonly CatalogTool[],
  foreignNames: ReadonlySet<string>,
  savedToolNames?: ReadonlyMap<string, string | null>,
): CatalogTool[] {
  const blocked = new Set<string>([...RESERVED_TOOL_NAMES, ...foreignNames]);
  const reserved = reserveCatalogNames(specs, blocked, savedToolNames);
  const counts = new Map<string, number>();
  for (const item of specs) {
    if (!reserved.has(item)) {
      counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
    }
  }
  const assigned = new Set<string>(
    specs
      .filter(({ name }) => !blocked.has(name) && counts.get(name) === 1)
      .map(({ name }) => name),
  );
  const resolved: CatalogTool[] = [];
  for (const item of specs) {
    const collides = blocked.has(item.name) || (counts.get(item.name) ?? 0) > 1;
    const renamed =
      reserved.get(item) ?? (collides ? uniqueCatalogName(item, blocked, assigned) : item.name);
    if (renamed === item.name) {
      resolved.push(item);
      continue;
    }
    assigned.add(renamed);
    logger.debug(
      `MCP: disambiguated catalog tool "${item.selection.tool}" on ${item.selection.server} (${item.name} -> ${renamed})`,
    );
    resolved.push({ ...item, name: renamed, spec: { ...item.spec, prefixedName: renamed } });
  }
  return resolved;
}
