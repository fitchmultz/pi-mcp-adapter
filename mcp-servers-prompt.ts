import { isDeepStrictEqual } from "node:util";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ToolInfo,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { mcpServerSummary as normalizeMcpServerSummary } from "@earendil-works/pi-mcp";
import { isStringArray } from "./config-validation.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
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

/** System prompt section tag matching Pi's built-in MCP extension. */
export const MCP_SERVERS_SECTION = "mcp_servers";
/** Adapter-owned section tag when Pi's built-in MCP extension also writes `mcp_servers`. */
export const MCP_ADAPTER_SERVERS_SECTION = "mcp_adapter_servers";

/** Character cap per server summary in `<mcp_servers>`, matching Pi and Codex deferred namespaces. */
const MAX_SERVER_SUMMARY_CHARS = 250;

/** Character cap per server 1-line summary in `<codemode>` namespace listings. */
export const MAX_CODEMODE_SUMMARY_CHARS = 96;

/** Total character cap for `<mcp_servers>` (and per-server loaded instructions), matching Pi's built-in MCP extension. */
export const MAX_SERVERS_SECTION_CHARS = 4096;

const NON_TERMINAL_ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|min|max)\.$/i;
const TRAILING_LIST_MARKER = /(?:^|\s)\d+\.$/;
const DELIMITER_DELTA: Readonly<Record<string, readonly [number, number]>> = {
  "(": [1, 0],
  ")": [-1, 0],
  "[": [0, 1],
  "]": [0, -1],
};

function extractFirstSentence(line: string): string {
  for (const match of line.matchAll(/[.!?]+['")\]]*(?=\s|$)/g)) {
    const end = match.index + match[0].length;
    const prefix = line.slice(0, end);
    if (!NON_TERMINAL_ABBREVIATION.test(prefix) && !TRAILING_LIST_MARKER.test(prefix)) {
      return prefix;
    }
  }
  return line;
}

function hasBalancedDelimiters(prefix: string): boolean {
  let parens = 0;
  let brackets = 0;
  let backticks = 0;
  for (const ch of prefix) {
    if (ch === "`") {
      backticks ^= 1;
      continue;
    }
    const delta = DELIMITER_DELTA[ch];
    if (delta) {
      parens = Math.max(0, parens + delta[0]);
      brackets = Math.max(0, brackets + delta[1]);
    }
  }
  return parens === 0 && brackets === 0 && backticks === 0;
}

function findClauseCut(text: string, maxChars: number, pattern: RegExp, maxEnd: number): number {
  const minClause = Math.floor(maxChars * 0.4);
  let best = -1;
  for (const match of text.slice(0, maxChars + 2).matchAll(pattern)) {
    if (match.index >= minClause && match.index <= maxEnd) {
      if (hasBalancedDelimiters(text.slice(0, match.index))) {
        best = match.index;
      }
    }
  }
  return best;
}

function truncateAtWordOrCodeBoundary(text: string, maxChars: number): string {
  let window = text.slice(0, maxChars - 1);
  if ((window.match(/`/g)?.length ?? 0) % 2 === 1) {
    const openTick = window.lastIndexOf("`");
    if (openTick > Math.floor(maxChars * 0.4)) {
      const beforeTick = window
        .slice(0, openTick)
        .replace(/[,;:\-—–\s]+$/, "")
        .trimEnd();
      if (beforeTick !== "") {
        return `${beforeTick}…`;
      }
    }
  }
  const lastSpace = window.lastIndexOf(" ");
  if (lastSpace > 0) {
    const clean = window
      .slice(0, lastSpace)
      .replace(/[,;:\-—–]+$/, "")
      .trimEnd();
    if (clean !== "") {
      return `${clean}…`;
    }
  }
  if (/[\uD800-\uDBFF]$/.test(window)) {
    window = window.slice(0, -1);
  }
  return `${window.trimEnd()}…`;
}

function truncateSummary(text: string, maxChars: number): string {
  if (maxChars <= 1) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  const strongCut = findClauseCut(text, maxChars, /(?::|;|\s[—–])\s/g, maxChars);
  if (strongCut !== -1) {
    return text.slice(0, strongCut).trimEnd();
  }
  const commaCut = findClauseCut(text, maxChars, /,\s/g, maxChars - 1);
  if (commaCut !== -1) {
    return `${text.slice(0, commaCut).trimEnd()}…`;
  }
  return truncateAtWordOrCodeBoundary(text, maxChars);
}

function truncateLine(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return maxChars <= 1 ? "" : `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

export function mcpServerSummary(
  description: string | undefined,
  instructions: string | undefined,
): string {
  return truncateLine(
    normalizeMcpServerSummary(description, instructions),
    MAX_SERVER_SUMMARY_CHARS,
  );
}

export function mcpCodemodeSummary(
  description: string | undefined,
  instructions: string | undefined,
): string {
  const raw = normalizeMcpServerSummary(description, instructions)
    .replace(/\s+/g, " ")
    .replace(/^#+\s+/, "")
    .trim();
  if (raw === "") {
    return "";
  }
  if (raw.length <= MAX_CODEMODE_SUMMARY_CHARS) {
    return raw;
  }
  return truncateSummary(extractFirstSentence(raw), MAX_CODEMODE_SUMMARY_CHARS);
}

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

function serverSummary(
  serverName: string,
  definition: ServerEntry,
  instructions: ReadonlyMap<string, string>,
  cache: MetadataCache | null,
): string {
  const live = instructions.get(serverName)?.trim() ?? "";
  return mcpServerSummary(
    definition.description,
    live === "" ? cachedServerInstructions(serverName, definition, cache) : live,
  );
}

function serversSectionIntro(disableProxyTool: boolean): string {
  if (disableProxyTool) {
    return "Configured MCP servers. Load deferred tools with `tool_search` or call them from `codemode`.";
  }
  return "Configured MCP servers. Load deferred tools with `tool_search`, call them from `codemode`, or inspect servers with `mcp`.";
}

function omittedLine(count: number): string[] {
  return count > 0
    ? [`- … ${count} more server${count === 1 ? "" : "s"}; find their tools with \`tool_search\``]
    : [];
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
  const listed = Object.entries(config.mcpServers)
    .filter(
      ([name, definition]) =>
        !isServerDisabled(definition) && represented?.has(`mcp_${name}`) !== true,
    )
    .sort(([left], [right]) => left.localeCompare(right));
  if (listed.length === 0) {
    return undefined;
  }

  const intro = serversSectionIntro(config.settings?.disableProxyTool === true);
  const heads = listed.map(([name]) => `- ${name}`);
  const size = (kept: number) =>
    [intro, ...heads.slice(0, kept), ...omittedLine(listed.length - kept)].join("\n").length;

  let kept = listed.length;
  while (kept > 0 && size(kept) > MAX_SERVERS_SECTION_CHARS) {
    kept -= 1;
  }

  // Reserve two characters per line for the ": " separator before each summary.
  const perServer =
    kept === 0
      ? 0
      : Math.min(
          MAX_SERVER_SUMMARY_CHARS,
          Math.floor((MAX_SERVERS_SECTION_CHARS - size(kept)) / kept) - 2,
        );

  const lines = listed.slice(0, kept).map(([name, definition], index) => {
    const head = heads[index] ?? `- ${name}`;
    if (perServer <= 0) {
      return head;
    }
    const summary = truncateLine(serverSummary(name, definition, instructions, cache), perServer);
    return summary !== "" ? `${head}: ${summary}` : head;
  });

  return [intro, ...lines, ...omittedLine(listed.length - kept)].join("\n");
}

/**
 * Write or clear `sections.mcp_servers` on a `before_agent_start` event while preserving
 * any built-in Pi MCP section when both extensions coexist.
 */
export function applyMcpServersSection(
  event: { readonly systemPromptOptions?: { readonly sections?: Record<string, string> } },
  section: string | undefined,
  builtinActive: boolean,
): void {
  const sections = event.systemPromptOptions?.sections;
  if (!sections) {
    return;
  }
  const key = builtinActive ? MCP_ADAPTER_SERVERS_SECTION : MCP_SERVERS_SECTION;
  if (section !== undefined) {
    sections[key] = section;
    if (!builtinActive) {
      delete sections[MCP_ADAPTER_SERVERS_SECTION];
    }
    return;
  }
  delete sections[key];
  if (!builtinActive) {
    delete sections[MCP_ADAPTER_SERVERS_SECTION];
  }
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
  const query = asObjectRecord(input)?.query;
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
    (isStringArray(details.loaded) && details.loaded.length > 0) ||
    (isStringArray(details.inline) && details.inline.length > 0);
  // On Fitch Pi, match only tokens from the explicit unknown-name line (not inactive notOffered tools).
  // On official Pi (which only returns details.loaded and omits Fitch Pi's active/listed/unavailable
  // fields), inspect query tokens when nothing matched.
  if (
    details.unavailable === undefined &&
    details.active === undefined &&
    details.listed === undefined &&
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
  // Match the provider name as written: hyphens in the tool segment are significant.
  // Even a loaded server can share a prefix with an undiscovered one.
  const owner = guessOwnerByPrefix(name, prefixes);
  if (owner !== undefined) {
    return undiscovered.find(([server]) => server === owner)?.[0];
  }
  const normalized = getServerPrefix(name, "server").toLowerCase();
  // Avoid lossy punctuation/non-ASCII collisions (e.g. two distinct CJK names both becoming "__").
  if (!/[a-z0-9]/i.test(normalized)) {
    return undefined;
  }
  const fuzzy = undiscovered.find(([server, definition]) => {
    const prefix = resolveToolPrefix(definition, toolPrefix);
    const serverKey = getServerPrefix(server, "server").toLowerCase();
    const prefixKey = getServerPrefix(server, prefix).toLowerCase();
    return (
      (/[a-z0-9]/i.test(serverKey) && serverKey === normalized) ||
      (/[a-z0-9]/i.test(prefixKey) && prefixKey === normalized)
    );
  });
  return fuzzy?.[0];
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
      this.frozenSnapshot = { section };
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
