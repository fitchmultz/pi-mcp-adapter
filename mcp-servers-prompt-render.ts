import { mcpServerSummary as normalizeMcpServerSummary } from "@earendil-works/pi-mcp";
import { isServerDisabled, type McpConfig, type ServerEntry } from "./types.ts";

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
 * Render a cache-stable `<mcp_servers>` prompt section without importing metadata-cache
 * machinery when the caller has no cached instructions to resolve.
 */
export function renderMcpServersSectionWith(
  config: McpConfig,
  instructions: ReadonlyMap<string, string>,
  getCachedInstructions?: (server: string, definition: ServerEntry) => string | undefined,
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
    const live = instructions.get(name)?.trim() ?? "";
    const resolvedInstructions = live === "" ? getCachedInstructions?.(name, definition) : live;
    const summary = truncateLine(
      mcpServerSummary(definition.description, resolvedInstructions),
      perServer,
    );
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
