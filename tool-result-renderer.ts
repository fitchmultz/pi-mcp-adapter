import {
  truncateToVisualLines,
  type AgentToolResult,
  type KeybindingHints,
  type Theme,
  type ToolRenderResultOptions,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { asObjectRecord } from "./mcp-output-values.ts";
import { sanitizeTerminalText, sanitizeTerminalDisplayText } from "./utils.ts";
import { getServerPrefix, resolveToolPrefix, type McpConfig } from "./types.ts";

const NATIVE_MCP_TOOL_PATTERN = /^mcp__(.+?)__(.+)$/;

function matchesConfiguredPrefix(toolName: string, config: McpConfig): boolean {
  const globalPrefix = config.settings?.toolPrefix;
  return Object.entries(config.mcpServers).some(([serverName, def]) => {
    const prefix = getServerPrefix(serverName, resolveToolPrefix(def, globalPrefix));
    return (
      prefix !== "" && toolName.startsWith(`${prefix}_`) && toolName.length > prefix.length + 1
    );
  });
}

export function resolvePreSessionToolRenderers(
  toolName: string,
  config: McpConfig,
): ToolRenderers | undefined {
  if (toolName === "mcp") {
    return {
      renderCall: (args, theme, ctx) =>
        renderMcpProxyToolCall(asObjectRecord(args) ?? {}, theme, ctx),
      renderResult: renderMcpToolResult,
    };
  }
  if (NATIVE_MCP_TOOL_PATTERN.test(toolName) || matchesConfiguredPrefix(toolName, config)) {
    const renderDirectCall = createMcpDirectToolCallRenderer(toolName);
    return {
      renderCall: (args, theme, ctx) => renderDirectCall(asObjectRecord(args) ?? {}, theme, ctx),
      renderResult: renderMcpToolResult,
    };
  }
  return undefined;
}

type McpToolResultDetails = Record<string, unknown> & { error?: unknown };
type McpToolContentBlock = AgentToolResult<McpToolResultDetails>["content"][number];

type RenderTheme = Pick<Theme, "fg" | "bold">;

const plainTheme: RenderTheme = {
  fg: (_name, text) => text,
  bold: (text) => text,
};

export interface McpProxyToolCallInput {
  tool?: string;
  prompt?: string;
  args?: string | object;
  query?: string;
  uri?: string;
  ref?: string;
  includeSchemas?: boolean;
  server?: string;
  action?: string;
}

interface McpToolRenderContext extends Pick<KeybindingHints, "keyHint"> {
  isError: boolean;
}

interface McpToolCallRenderContext extends Pick<KeybindingHints, "keyHint"> {
  expanded: boolean;
  lastComponent: Component | undefined;
}

export interface McpToolResultDisplay {
  lines: string[];
  truncated: boolean;
}

const DEFAULT_MAX_CALL_INPUT_CHARS = 1500;
const DEFAULT_MAX_COLLAPSED_LINES = 3;
const DEFAULT_MAX_COLLAPSED_CHARS = 8000;
const COLLAPSED_RENDER_CHAR_SLACK = 8;

class CollapsibleText implements Component {
  private readonly fullText: Text;
  private readonly footerText: Text;
  private collapsedCache: { width: number; lines: readonly string[] } | undefined;

  private readonly text: string;
  private readonly expanded: boolean;
  private readonly maxCollapsedLines: number;
  private readonly preTruncated: boolean;

  constructor(options: {
    text: string;
    expanded: boolean;
    maxCollapsedLines: number;
    footer: string;
    preTruncated?: boolean;
  }) {
    const { text, expanded, maxCollapsedLines, footer, preTruncated = false } = options;
    this.text = text;
    this.expanded = expanded;
    this.maxCollapsedLines = maxCollapsedLines;
    this.preTruncated = preTruncated;
    this.fullText = new Text(text, 0, 0);
    this.footerText = new Text(footer, 0, 0);
  }

  render(width: number): readonly string[] {
    if (this.expanded) {
      return this.fullText.render(width);
    }

    if (this.collapsedCache?.width !== width) {
      const safeWidth = Math.max(1, Math.floor(width));
      const charBudget = safeWidth * (this.maxCollapsedLines + 1) * COLLAPSED_RENDER_CHAR_SLACK;
      const prefix = this.text.length > charBudget ? this.text.slice(0, charBudget) : this.text;
      const preview = truncateToVisualLines(prefix, this.maxCollapsedLines, width, 0, "start");
      const previewLines = prefix.length === 0 ? [""] : preview.visualLines;
      const lines =
        !this.preTruncated && prefix === this.text && preview.skippedCount === 0
          ? previewLines
          : [...previewLines, ...this.footerText.render(width)];
      this.collapsedCache = { width, lines };
    }

    return this.collapsedCache.lines;
  }

  invalidate(): void {
    this.fullText.invalidate();
    this.footerText.invalidate();
    this.collapsedCache = undefined;
  }
}

/** The rows that end a collapsed preview: an ellipsis, then the expand hint when Pi supplies one. */
function collapsedFooter(
  theme: RenderTheme,
  context: Pick<KeybindingHints, "keyHint"> | undefined,
): string {
  const ellipsis = theme.fg("muted", "…");
  if (context === undefined) {
    return ellipsis;
  }
  // Pi injects keyHint so the hint shows the user's configured keys.
  return `${ellipsis}\n${theme.fg("muted", "(")}${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/**
 * A collapsed call: the title, then the arguments in the rows a collapsed result gets. Arguments
 * that fit in the rows of that preview and its footer are shown whole, so a collapsed call is
 * never taller than the expanded one.
 */
class CollapsedToolCall implements Component {
  private readonly title: Text;
  private readonly footer: Text;
  private readonly styledArguments: string;
  // Pi renders a card's children on every frame and reuses its own rows while they return the
  // same strings, so the arguments are wrapped once per width.
  private cache: { width: number; lines: readonly string[] } | undefined;

  constructor(styledTitle: string, styledArguments: string, footer: string) {
    this.title = new Text(styledTitle, 0, 0);
    this.footer = new Text(footer, 0, 0);
    this.styledArguments = styledArguments;
  }

  render(width: number): readonly string[] {
    if (this.cache?.width !== width) {
      const footer = this.footer.render(width);
      const preview = truncateToVisualLines(
        this.styledArguments,
        DEFAULT_MAX_COLLAPSED_LINES + footer.length,
        width,
        0,
        "start",
      );
      const argumentRows =
        preview.skippedCount === 0
          ? preview.visualLines
          : [...preview.visualLines.slice(0, DEFAULT_MAX_COLLAPSED_LINES), ...footer];
      this.cache = { width, lines: [...this.title.render(width), ...argumentRows] };
    }
    return this.cache.lines;
  }

  invalidate(): void {
    this.title.invalidate();
    this.footer.invalidate();
    this.cache = undefined;
  }
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatJsonish(value: unknown, maxChars: number): string {
  if (typeof value === "string") {
    try {
      return truncateText(JSON.stringify(JSON.parse(value), null, 2), maxChars);
    } catch {
      return truncateText(value, maxChars);
    }
  }

  try {
    return truncateText(JSON.stringify(value, null, 2), maxChars);
  } catch {
    return truncateText(String(value), maxChars);
  }
}

function hasUsefulObjectContent(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

function actionServerLabel(server: string | undefined, target: string | undefined): string {
  if (!hasText(server)) {
    return "";
  }
  return `${hasText(target) ? " @" : ""} ${server}`;
}

function actionTarget(args: McpProxyToolCallInput): string | undefined {
  return args.tool ?? args.prompt ?? args.query ?? args.uri ?? args.ref;
}

function actionCallLines(
  args: McpProxyToolCallInput,
  maxInputChars: number,
  action: string,
): string[] {
  const target = actionTarget(args);
  const targetLabel = hasText(target) ? ` ${target}` : "";
  const serverLabel = actionServerLabel(args.server, target);
  let line = `mcp ${action}${targetLabel}${serverLabel}`;
  if (action === "search" && args.includeSchemas === false) {
    line += " (schemas hidden)";
  }
  const hasPayloadArgs =
    (action === "call" || action === "get-prompt") && args.args !== undefined && args.args !== "";
  return hasPayloadArgs ? [line, formatJsonish(args.args, maxInputChars)] : [line];
}

export function formatMcpProxyToolCallLines(
  args: McpProxyToolCallInput,
  maxInputChars = DEFAULT_MAX_CALL_INPUT_CHARS,
): string[] {
  if (args.action === "ui-messages" || args.action === "status") {
    return [`mcp ${args.action}`];
  }
  if (hasText(args.action)) {
    return actionCallLines(args, maxInputChars, args.action);
  }
  return ["mcp"];
}

export function formatMcpDirectToolCallLines(
  displayName: string,
  args: Record<string, unknown>,
  maxInputChars = DEFAULT_MAX_CALL_INPUT_CHARS,
): string[] {
  if (!hasUsefulObjectContent(args)) {
    return [displayName];
  }
  return [displayName, formatJsonish(args, maxInputChars)];
}

/**
 * Whether Pi may keep this rendering of the call as the only one. Its HTML export renders each call
 * once and cannot expand it, so a first rendering must hold every argument. A terminal card renders
 * its call again before it first shows it, and passes the earlier component back each time.
 */
function isFirstRendering(context: McpToolCallRenderContext): boolean {
  return context.lastComponent === undefined;
}

function renderToolCallLines(
  lines: string[],
  theme: RenderTheme | undefined,
  context: McpToolCallRenderContext | undefined,
): Component {
  const activeTheme = theme ?? plainTheme;
  const [title = "mcp", ...rest] = lines;
  const styledTitle = activeTheme.fg("toolTitle", activeTheme.bold(title));
  const styledRest = rest.map((line) => activeTheme.fg("muted", line));
  if (
    context === undefined ||
    context.expanded ||
    isFirstRendering(context) ||
    styledRest.length === 0
  ) {
    return new Text([styledTitle, ...styledRest].join("\n"), 0, 0);
  }
  return new CollapsedToolCall(
    styledTitle,
    styledRest.join("\n"),
    collapsedFooter(activeTheme, context),
  );
}

export function renderMcpProxyToolCall(
  args: McpProxyToolCallInput,
  theme?: RenderTheme,
  context?: McpToolCallRenderContext,
): Component {
  return renderToolCallLines(formatMcpProxyToolCallLines(args), theme, context);
}

export function createMcpDirectToolCallRenderer(
  displayName: string,
): (
  args: Record<string, unknown>,
  theme?: RenderTheme,
  context?: McpToolCallRenderContext,
) => Component {
  return (args, theme, context) =>
    renderToolCallLines(formatMcpDirectToolCallLines(displayName, args), theme, context);
}

function renderedTextLines(text: string): string[] {
  const lines = sanitizeTerminalDisplayText(text).split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function blockToLines(block: McpToolContentBlock): string[] {
  if (block.type === "text") {
    return renderedTextLines(block.text);
  }
  return [`[image: ${sanitizeTerminalText(block.mimeType)}]`];
}

function hasVisibleContent(content: AgentToolResult<McpToolResultDetails>["content"]): boolean {
  return content.some((block) => {
    if (block.type === "text") {
      return renderedTextLines(block.text).some((line) => line.trim() !== "");
    }
    return true;
  });
}

class ResultPreview {
  readonly lines: string[] = [];
  truncated = false;
  private remainingChars: number;
  private readonly maxLines: number;

  constructor(maxLines: number, maxChars: number) {
    this.maxLines = maxLines;
    this.remainingChars = maxChars;
  }

  appendLine(line: string): boolean {
    if (this.lines.length >= this.maxLines || this.remainingChars <= 0) {
      this.truncated = true;
      return false;
    }
    if (line.length > this.remainingChars) {
      this.lines.push(line.slice(0, this.remainingChars));
      this.truncated = true;
      this.remainingChars = 0;
      return false;
    }
    this.lines.push(line);
    this.remainingChars -= line.length + 1;
    return true;
  }
}

function scanCollapsedText(
  text: string,
  preview: ResultPreview,
  previouslyVisible: boolean,
): boolean {
  let hasVisible = previouslyVisible;
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const isLast = newline === -1;
    const end = isLast ? text.length : newline;
    if (isLast && end === start && start > 0 && text.endsWith("\n")) {
      break;
    }
    const line = sanitizeTerminalDisplayText(text.slice(start, end));
    if (!hasVisible && line.trim() !== "") {
      hasVisible = true;
    }
    if (!preview.truncated) {
      preview.appendLine(line);
    }
    if (preview.truncated && hasVisible) {
      break;
    }
    if (isLast) {
      break;
    }
    start = end + 1;
  }
  return hasVisible;
}

function collectCollapsedResultLines(
  content: AgentToolResult<McpToolResultDetails>["content"],
  maxLines: number,
  maxChars: number,
): McpToolResultDisplay {
  if (content.length === 0) {
    return { lines: ["(empty result)"], truncated: false };
  }
  const preview = new ResultPreview(maxLines, maxChars);
  let hasVisible = false;
  for (const block of content) {
    if (block.type === "text") {
      hasVisible = scanCollapsedText(block.text, preview, hasVisible);
    } else {
      hasVisible = true;
      if (!preview.truncated) {
        preview.appendLine(`[image: ${sanitizeTerminalText(block.mimeType)}]`);
      }
    }
    if (preview.truncated && hasVisible) {
      break;
    }
  }
  if (!hasVisible) {
    return { lines: ["(empty result)"], truncated: false };
  }
  if (preview.lines.length === 0) {
    preview.lines.push("");
  }
  if (preview.truncated && preview.lines.length >= maxLines) {
    preview.lines.push("…");
  }
  return { lines: preview.lines, truncated: preview.truncated };
}

export function formatMcpToolResultIdentity(
  details: McpToolResultDetails | undefined,
): string | null {
  if (details?.mode !== "call") {
    return null;
  }
  const server = typeof details.server === "string" ? details.server : details.hintServer;
  if (typeof server !== "string" || server === "") {
    return null;
  }
  const safeServer = sanitizeTerminalText(server);
  if (safeServer === "") {
    return null;
  }
  if (typeof details.tool === "string") {
    return `MCP ${safeServer}/${sanitizeTerminalText(details.tool)}`;
  }
  if (typeof details.resourceUri === "string") {
    return `MCP ${safeServer} resource ${sanitizeTerminalText(details.resourceUri)}`;
  }
  if (typeof details.requestedTool === "string") {
    return `MCP ${safeServer}/${sanitizeTerminalText(details.requestedTool)}`;
  }
  return null;
}

export function formatMcpToolResultLines(
  result: Pick<AgentToolResult<McpToolResultDetails>, "content">,
  expanded: boolean,
  maxCollapsedLines = 3,
  maxCollapsedChars = DEFAULT_MAX_COLLAPSED_CHARS,
): McpToolResultDisplay {
  if (!expanded) {
    return collectCollapsedResultLines(result.content, maxCollapsedLines, maxCollapsedChars);
  }

  const allLines = result.content.flatMap(blockToLines);
  if (!hasVisibleContent(result.content)) {
    return { lines: ["(empty result)"], truncated: false };
  }
  return { lines: allLines, truncated: false };
}

function partialResultText(result: Pick<AgentToolResult<unknown>, "content">): string {
  const text = sanitizeTerminalText(
    result.content
      .filter(
        (block): block is Extract<McpToolContentBlock, { type: "text" }> => block.type === "text",
      )
      .map((block) => block.text)
      .join(" "),
  );
  return text === "" ? "Running MCP tool..." : text;
}

export function renderMcpToolResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme?: RenderTheme,
  context?: McpToolRenderContext,
): Component {
  const activeTheme = theme ?? plainTheme;
  if (options.isPartial) {
    return new Text(activeTheme.fg("warning", partialResultText(result)), 0, 0);
  }

  const details = asObjectRecord(result.details) ?? {};
  const hasErrorDetails = Boolean(details.error);
  const expanded = options.expanded || context?.isError === true || hasErrorDetails;
  const display = formatMcpToolResultLines(result, expanded);
  const identity = formatMcpToolResultIdentity(details);
  const identityLines =
    identity !== null && identity !== "" ? [activeTheme.fg("muted", identity)] : [];
  const output = [
    ...identityLines,
    ...display.lines.map((line) => activeTheme.fg("toolOutput", line)),
  ].join("\n");

  return new CollapsibleText({
    text: output,
    expanded,
    maxCollapsedLines: DEFAULT_MAX_COLLAPSED_LINES + identityLines.length,
    footer: collapsedFooter(activeTheme, context),
    preTruncated: display.truncated,
  });
}
