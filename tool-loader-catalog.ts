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
  type McpConfig,
  type ServerEntry,
  type ToolMetadata,
} from "./types.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import { isMcpToolDemoted } from "./mcp-tool-demotion.ts";
import { resolveToolExposure } from "./tool-names.ts";
import { normalizeDirectToolInputSchema } from "./utils.ts";
import { mcpCodemodeSummary } from "./mcp-servers-prompt.ts";

export type Selection = { server: string; tool: string };
export type UnpinnedToolExposure = "deferred" | "codemode";
export type CatalogTool = {
  spec: DirectToolSpec;
  source: ToolMetadata;
  selection: Selection;
  name: string;
  /** A configured pin stays deferred until its cached schema is verified. */
  exposure: "pinned" | "pending" | UnpinnedToolExposure;
  demoted: boolean;
  description?: string | undefined;
};
export type LoaderDependencies = {
  getState: () => McpExtensionState | null;
  getInitPromise: () => Promise<McpExtensionState> | null;
  getFailureMessage?: (() => string | null) | undefined;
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
): "pinned" | UnpinnedToolExposure {
  const configured = envActive
    ? undefined
    : resolveToolExposure(originalName, definition.toolExposure);
  if (configured === "direct") {
    return "pinned";
  }
  if (configured === "codemode" || configured === "deferred") {
    return configured;
  }
  const pinned =
    selection === true || (Array.isArray(selection) && selection.includes(originalName));
  return pinned ? "pinned" : "deferred";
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
    let exposure: CatalogTool["exposure"] = resolveCatalogToolExposure(
      tool.originalName,
      selection,
      definition,
      envActive,
    );
    const demoted = isMcpToolDemoted(tool, envActive ? undefined : definition);
    if (demoted) {
      exposure = "codemode";
    } else if (exposure === "pinned" && !allowPins) {
      exposure = "pending";
    }
    specs.push({
      spec: { ...tool, prefixedName: name, serverName: server },
      source,
      selection: { server, tool: tool.originalName },
      name,
      exposure,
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
): {
  specs: CatalogTool[];
  pendingPinServers: Set<string>;
  serverTools: Map<string, readonly ToolMetadata[]>;
} {
  const specs: CatalogTool[] = [];
  const pendingPinServers = new Set<string>();
  const serverTools = new Map<string, readonly ToolMetadata[]>();
  if (env === null) {
    return { specs, pendingPinServers, serverTools };
  }
  const state = getState();
  for (const [server, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const { tools, allowPins } = serverMetadata(server, config, cache, state);
    serverTools.set(server, tools);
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
  return { specs, pendingPinServers, serverTools };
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

export function catalogNamespace(
  serverName: string,
  description: string | undefined,
  instructions: string | undefined,
  summary = mcpCodemodeSummary(description, instructions),
): NonNullable<ToolDefinition["namespace"]> {
  const aliases = [serverName];
  Object.freeze(aliases);
  return Object.freeze({
    name: `mcp_${serverName}`,
    aliases,
    ...(summary !== "" ? { description: summary } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
  });
}

const HIDDEN_TOOL_PARAMETERS = Type.Unsafe<Record<string, unknown>>({
  type: "object",
  properties: {},
});

/** Minimal hidden tool definition built on demand when withdrawing or renaming a tool. */
export function hiddenCatalogDefinition(
  name: string,
  serverName: string,
  originalName: string,
  dependencies: LoaderDependencies,
): ToolDefinition<
  ReturnType<typeof Type.Unsafe<Record<string, unknown>>>,
  Record<string, unknown>
> {
  return {
    name,
    exposure: "hidden",
    ...(dependencies.beforeExecute ? { executionMode: "sequential" } : {}),
    label: `MCP: ${originalName}`,
    description: "(unavailable)",
    parameters: HIDDEN_TOOL_PARAMETERS,
    execute: createDirectToolExecutor(
      dependencies.getState,
      dependencies.getInitPromise,
      { serverName, prefixedName: name, originalName, description: "" },
      {
        beforeExecute: dependencies.beforeExecute,
        syncWorkingDirectory: dependencies.syncWorkingDirectory,
        getFailureMessage: dependencies.getFailureMessage,
      },
    ),
    renderCall: createMcpDirectToolCallRenderer(name),
    renderResult: renderMcpToolResult,
  };
}

/**
 * Pinned tools are direct tools that the loader activates itself (see `Loader.activatePins`). Other
 * catalog tools register with deferred exposure: Pi lists them for tool_search and codemode and
 * declares them to the model only once loaded.
 */
export function catalogDefinition(
  item: CatalogTool,
  instructions: string | undefined,
  dependencies: LoaderDependencies,
  namespace?: NonNullable<ToolDefinition["namespace"]>,
): ToolDefinition<
  ReturnType<typeof Type.Unsafe<Record<string, unknown>>>,
  Record<string, unknown>
> {
  const { spec, exposure, description } = item;
  return {
    name: spec.prefixedName,
    namespace: namespace ?? catalogNamespace(spec.serverName, description, instructions),
    outputSchema: nativeMcpOutputSchema(spec.outputSchema),
    ...(spec.annotations ? { annotations: nativeAnnotations(spec.annotations) } : {}),
    ...(exposure === "pinned"
      ? { defaultActive: false }
      : { exposure: exposure === "pending" ? "deferred" : exposure }),
    ...(dependencies.beforeExecute ? { executionMode: "sequential" } : {}),
    label: spec.title ?? `MCP: ${spec.originalName}`,
    description: catalogDescription(spec),
    parameters: Type.Unsafe<Record<string, unknown>>(
      normalizeDirectToolInputSchema(spec.inputSchema),
    ),
    execute: createDirectToolExecutor(dependencies.getState, dependencies.getInitPromise, spec, {
      beforeExecute: dependencies.beforeExecute,
      syncWorkingDirectory: dependencies.syncWorkingDirectory,
      getFailureMessage: dependencies.getFailureMessage,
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
