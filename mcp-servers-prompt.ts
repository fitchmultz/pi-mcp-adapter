import { isDeepStrictEqual } from "node:util";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ToolInfo,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { isStringArray } from "./config-validation.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  applyMcpServersSection,
  MAX_CODEMODE_SUMMARY_CHARS,
  MAX_SERVERS_SECTION_CHARS,
  MCP_ADAPTER_SERVERS_SECTION,
  MCP_SERVERS_SECTION,
  mcpCodemodeSummary,
  mcpServerSummary,
  renderMcpServersSectionWith,
} from "./mcp-servers-prompt-render.ts";
import { isServerCacheUsable, type MetadataCache } from "./metadata-cache.ts";
import type { McpExtensionState } from "./state.ts";
import {
  enabledServerPrefixes,
  getServerPrefix,
  guessOwnerByPrefix,
  resolveToolPrefix,
} from "./tool-names.ts";
import { isServerDisabled, type McpConfig, type ServerEntry } from "./types.ts";
import { truncateAtWord } from "./utils.ts";

export {
  applyMcpServersSection,
  MAX_CODEMODE_SUMMARY_CHARS,
  MAX_SERVERS_SECTION_CHARS,
  MCP_ADAPTER_SERVERS_SECTION,
  MCP_SERVERS_SECTION,
  mcpCodemodeSummary,
  mcpServerSummary,
};

function cachedServerInstructions(
  server: string,
  definition: ServerEntry | undefined,
  cache: MetadataCache | null,
): string | undefined {
  const entry = cache?.servers[server];
  return definition && entry && isServerCacheUsable(entry, definition)
    ? entry.instructions
    : undefined;
}

/**
 * Render a cache-stable `<mcp_servers>` prompt section listing enabled servers not already
 * represented by active codemode namespaces. Sort by name and show a one-line description or
 * instructions summary. Omit connection status, tool counts, and timestamps.
 */
export function renderMcpServersSection(
  config: McpConfig,
  instructions: ReadonlyMap<string, string>,
  cache: MetadataCache | null,
  represented?: ReadonlySet<string>,
): string | undefined {
  return renderMcpServersSectionWith(
    config,
    instructions,
    cache ? (server, definition) => cachedServerInstructions(server, definition, cache) : undefined,
    represented,
  );
}

interface SurfaceOptions {
  readonly serverForTool: (name: string) => string | undefined;
  readonly instructionsFor: (server: string) => string | undefined;
  readonly surfaced: Set<string>;
  readonly disableProxyTool: boolean;
}

/** Surface instructions once per server for direct loads and inline codemode declarations. */
function surfaceLoadedServerInstructions(
  tools: readonly string[],
  options: SurfaceOptions,
): string {
  const servers = new Set<string>();
  for (const name of tools) {
    const server = options.serverForTool(name);
    if (server !== undefined && !options.surfaced.has(server)) {
      servers.add(server);
    }
  }
  const blocks: string[] = [];
  for (const server of [...servers].sort((left, right) => left.localeCompare(right))) {
    const text = options.instructionsFor(server)?.trim();
    if (text === undefined || text === "") {
      continue;
    }
    const preview = truncateAtWord(text, MAX_SERVERS_SECTION_CHARS);
    const more =
      preview !== text && !options.disableProxyTool
        ? `\nUse mcp({ action: "instructions", server: ${JSON.stringify(server)} }) for the full text.`
        : "";
    blocks.push(`Server instructions (${server}):\n${preview}${more}`);
    options.surfaced.add(server);
  }
  return blocks.join("\n\n");
}

interface PromptContext {
  readonly state: McpExtensionState | null;
  readonly fallbackConfig: McpConfig;
  readonly startupCache: MetadataCache | null;
}

interface SearchPromptContext extends PromptContext {
  readonly serverForTool: (name: string) => string | undefined;
  readonly pi: PromptTools;
}

const UNKNOWN_SEARCH_PREFIX = "No tool or server in this session has ";
const UNKNOWN_SEARCH_SUFFIX = " in its name.";

function extractUnknownSearchTokens(content: ToolResultEvent["content"]): string[] {
  const tokens: string[] = [];
  for (const block of content) {
    if (block.type !== "text") {
      continue;
    }
    for (const line of block.text.split("\n")) {
      if (!line.startsWith(UNKNOWN_SEARCH_PREFIX) || !line.endsWith(UNKNOWN_SEARCH_SUFFIX)) {
        continue;
      }
      tokens.push(
        ...line
          .slice(UNKNOWN_SEARCH_PREFIX.length, -UNKNOWN_SEARCH_SUFFIX.length)
          .split(" or ")
          .filter((word) => word !== ""),
      );
    }
  }
  return tokens;
}

function extractQueryTokens(input: unknown): string[] {
  const query = asObjectRecord(input)?.["query"];
  if (typeof query !== "string" || query.trim() === "") {
    return [];
  }
  return query.trim().split(/\s+/).filter(Boolean);
}

function resolveSearchCandidates(
  event: ToolResultEvent,
  details: Record<string, unknown>,
): string[] {
  const unknownTokens = extractUnknownSearchTokens(event.content);
  if (unknownTokens.length > 0) {
    return unknownTokens;
  }
  const hasLoadedOrInline =
    (isStringArray(details["loaded"]) && details["loaded"].length > 0) ||
    (isStringArray(details["inline"]) && details["inline"].length > 0);
  // On Fitch Pi, match only tokens from the explicit unknown-name line (not inactive notOffered tools).
  // On official Pi (which only returns details.loaded and omits Fitch Pi's active/listed/unavailable
  // fields), inspect query tokens when nothing matched.
  if (
    details["unavailable"] === undefined &&
    details["active"] === undefined &&
    details["listed"] === undefined &&
    !hasLoadedOrInline
  ) {
    return extractQueryTokens(event.input);
  }
  return [];
}

function matchUndiscoveredServer(
  token: string,
  undiscovered: readonly (readonly [string, ServerEntry])[],
  toolPrefix: NonNullable<McpConfig["settings"]>["toolPrefix"],
  prefixes: ReadonlyMap<string, string>,
): string | undefined {
  const name = token.replace(/^\+/, "");
  if (name === "") {
    return undefined;
  }
  const exact = undiscovered.find(([server]) => server === name);
  if (exact) {
    return exact[0];
  }
  const normalized = getServerPrefix(name, "server").toLowerCase();
  // Avoid lossy punctuation/non-ASCII collisions (e.g. two distinct CJK names both becoming "__").
  if (/[a-z0-9]/i.test(normalized)) {
    const fuzzy = undiscovered.find(([server, definition]) => {
      const prefix = resolveToolPrefix(definition, toolPrefix);
      const serverKey = getServerPrefix(server, "server").toLowerCase();
      const prefixKey = getServerPrefix(server, prefix).toLowerCase();
      return (
        (/[a-z0-9]/i.test(serverKey) && serverKey === normalized) ||
        (/[a-z0-9]/i.test(prefixKey) && prefixKey === normalized)
      );
    });
    if (fuzzy) {
      return fuzzy[0];
    }
  }
  // Match the provider name as written: hyphens in the tool segment are significant.
  // Even a loaded server can share a prefix with an undiscovered one.
  const owner = guessOwnerByPrefix(name, prefixes);
  if (owner !== undefined) {
    return undiscovered.find(([server]) => server === owner)?.[0];
  }
  return undefined;
}

function connectionHint(
  server: string,
  gateway: ToolInfo | undefined,
  active: readonly string[],
): string {
  const name = JSON.stringify(server);
  const status = `${name} is configured, but its tool catalog is not loaded in this session.`;
  if (!gateway || gateway.exposure === "hidden") {
    return status;
  }
  const call = `mcp({ action: "connect", server: ${name} })`;
  if (active.includes("mcp")) {
    return `${status} Use ${call} to load it.`;
  }
  if (gateway.exposure === "deferred" || gateway.exposure === "codemode") {
    const search = `${status} Use tool_search({ query: "mcp" })`;
    return active.includes("codemode")
      ? `${search}. Follow the result: call ${call} if loaded, or run await tools.${call} in codemode if inline.`
      : `${search}, then ${call} to load it.`;
  }
  return status;
}

function clarifyUndiscoveredServers(
  event: ToolResultEvent,
  details: Record<string, unknown>,
  config: McpConfig,
  context: SearchPromptContext,
): ToolResultEvent["content"] | undefined {
  const candidates = resolveSearchCandidates(event, details);
  if (candidates.length === 0) {
    return undefined;
  }
  const { state } = context;
  // Another session can populate the shared cache without registering tools in this one.
  const tools = context.pi.getAllTools();
  const registered = new Set(tools.map(({ name }) => context.serverForTool(name)));
  const isUndiscovered = (server: string, definition: ServerEntry) =>
    !isServerDisabled(definition) &&
    state?.toolMetadata.has(server) !== true &&
    !registered.has(server) &&
    !isServerCacheUsable(context.startupCache?.servers[server], definition);
  const undiscovered = Object.entries(config.mcpServers).filter(([server, definition]) =>
    isUndiscovered(server, definition),
  );
  if (undiscovered.length === 0) {
    return undefined;
  }
  const corrected = new Map<string, string>();
  const prefixes = enabledServerPrefixes(config);
  for (const token of candidates) {
    const matched = matchUndiscoveredServer(
      token,
      undiscovered,
      config.settings?.toolPrefix,
      prefixes,
    );
    if (matched !== undefined) {
      corrected.set(token, matched);
    }
  }
  if (corrected.size === 0) {
    return undefined;
  }

  const updated = event.content.flatMap<ToolResultEvent["content"][number]>((block) => {
    if (block.type !== "text") {
      return [block];
    }
    // Pi puts both unknown query words and known-but-unavailable tools in details.unavailable.
    // Rewrite only the line that names unknown words; leave the rest of the result intact.
    const text = block.text
      .split("\n")
      .flatMap((line) => {
        if (!line.startsWith(UNKNOWN_SEARCH_PREFIX) || !line.endsWith(UNKNOWN_SEARCH_SUFFIX)) {
          return [line];
        }
        const remaining = line
          .slice(UNKNOWN_SEARCH_PREFIX.length, -UNKNOWN_SEARCH_SUFFIX.length)
          .split(" or ")
          .filter((word) => !corrected.has(word));
        return remaining.length > 0
          ? [`${UNKNOWN_SEARCH_PREFIX}${remaining.join(" or ")}${UNKNOWN_SEARCH_SUFFIX}`]
          : [];
      })
      .join("\n");
    if (text === block.text) {
      return [block];
    }
    return text === "" ? [] : [{ ...block, text }];
  });
  const gateway =
    config.settings?.disableProxyTool === true
      ? undefined
      : tools.find(({ name }) => name === "mcp");
  const active = context.pi.getActiveTools();
  const text = [...new Set(corrected.values())]
    .map((server) => connectionHint(server, gateway, active))
    .join("\n");
  return [...updated, { type: "text", text }];
}

const EMPTY_INSTRUCTIONS: ReadonlyMap<string, string> = new Map();

type PromptTools = Pick<ExtensionAPI, "getActiveTools" | "getAllTools">;

const EMPTY_NAMESPACES: ReadonlySet<string> = new Set();

function scanCodemodeNamespaces(pi: PromptTools): ReadonlySet<string> {
  const tools = pi.getAllTools();
  if (!tools.some((tool) => tool.name === "codemode" && tool.reachesTools !== undefined)) {
    return EMPTY_NAMESPACES;
  }
  const namespaces = new Set<string>();
  for (const { exposure, namespace } of tools) {
    if ((exposure === "codemode" || exposure === "deferred") && namespace !== undefined) {
      namespaces.add(namespace.name);
    }
  }
  return namespaces;
}

function resolveCodemodeNamespaces(
  pi: PromptTools,
  cached?: {
    readonly codemodeNamespaces?: () => ReadonlySet<string>;
    readonly isCodemodeReachable?: () => boolean;
  },
): ReadonlySet<string> {
  // Pi writes the section in its own before_agent_start handler, which may run after ours.
  if (!pi.getActiveTools().includes("codemode")) {
    return EMPTY_NAMESPACES;
  }
  if (cached?.codemodeNamespaces && cached.isCodemodeReachable) {
    return cached.isCodemodeReachable() ? cached.codemodeNamespaces() : EMPTY_NAMESPACES;
  }
  return scanCodemodeNamespaces(pi);
}

/**
 * Tracks cache-stable `<mcp_servers>` rendering and one-shot `tool_search` server instructions
 * across turns, session resets, and `freezeDirectTools` snapshots.
 */
export class McpServersPromptState {
  private readonly surfaced = new Set<string>();
  private frozenSnapshot: { section: string | undefined } | undefined;

  clearSurfaced(): void {
    this.surfaced.clear();
  }

  clearReconfigured(previous: McpConfig, next: McpConfig, retiring?: ReadonlySet<string>): void {
    for (const server of this.surfaced) {
      if (
        retiring?.has(server) === true ||
        !isDeepStrictEqual(previous.mcpServers[server], next.mcpServers[server])
      ) {
        this.surfaced.delete(server);
      }
    }
  }

  freezeSection(section: string | undefined): void {
    this.frozenSnapshot = { section };
  }

  resetFrozen(keepFrozen: boolean): void {
    if (!keepFrozen) {
      this.frozenSnapshot = undefined;
    }
  }

  resetAll(): void {
    this.surfaced.clear();
    this.frozenSnapshot = undefined;
  }

  applyBeforeAgentStart(
    event: BeforeAgentStartEvent,
    context: PromptContext & {
      readonly frozen: boolean;
      readonly builtinActive: boolean;
      readonly pi: PromptTools;
      readonly codemodeNamespaces?: () => ReadonlySet<string>;
      readonly isCodemodeReachable?: () => boolean;
    },
  ): void {
    const represented = resolveCodemodeNamespaces(context.pi, context);
    const section = this.resolveSection(context, represented);
    applyMcpServersSection(event, section, context.builtinActive);
  }

  private resolveSection(
    context: PromptContext & { readonly frozen: boolean },
    represented: ReadonlySet<string>,
  ): string | undefined {
    if (context.frozen && this.frozenSnapshot) {
      return this.frozenSnapshot.section;
    }
    const section = renderMcpServersSection(
      context.state?.config ?? context.fallbackConfig,
      context.state?.serverInstructions ?? EMPTY_INSTRUCTIONS,
      context.startupCache,
      represented,
    );
    if (context.frozen) {
      this.freezeSection(section);
    }
    return section;
  }

  surfaceToolResult(
    event: ToolResultEvent,
    context: SearchPromptContext,
  ): ToolResultEventResult | undefined {
    if (event.toolName !== "tool_search" || event.isError) {
      return undefined;
    }
    const details = asObjectRecord(event.details) ?? {};
    const config = context.state?.config ?? context.fallbackConfig;
    const instructions = this.surfaceSearchInstructions(details, config, context);
    const clarified = clarifyUndiscoveredServers(event, details, config, context);
    if (instructions !== "") {
      return { content: [...(clarified ?? event.content), { type: "text", text: instructions }] };
    }
    return clarified && { content: clarified };
  }

  private surfaceSearchInstructions(
    details: Record<string, unknown>,
    config: McpConfig,
    context: SearchPromptContext,
  ): string {
    const { loaded, inline } = details;
    const tools = [
      ...(isStringArray(loaded) ? loaded : []),
      ...(isStringArray(inline) ? inline : []),
    ];
    if (tools.length === 0) {
      return "";
    }
    const { state } = context;
    return surfaceLoadedServerInstructions(tools, {
      serverForTool: context.serverForTool,
      instructionsFor: (server) =>
        state?.serverInstructions.get(server) ??
        cachedServerInstructions(server, config.mcpServers[server], context.startupCache),
      surfaced: this.surfaced,
      disableProxyTool: config.settings?.disableProxyTool === true,
    });
  }
}
