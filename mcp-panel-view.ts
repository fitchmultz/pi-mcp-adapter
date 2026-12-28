import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ServerState, ToolState, VisibleItem } from "./mcp-panel-model.ts";
import {
  allocateRowGroups,
  createPanelStyler,
  sanitizeDisplayText,
  sanitizeRowContent,
  type PanelStyler,
  type PanelThemeInput,
} from "./mcp-panel-text.ts";
import { formatTokenCount } from "./tool-metadata.ts";
import { mcpSchemaDemotionNote } from "./mcp-tool-demotion.ts";
import type { PanelKeys } from "./panel-keys.ts";

export const PANEL_PAGE_SIZE = 12;

export interface PanelViewState {
  keyLabels: ReturnType<PanelKeys["labels"]>;
  servers: readonly ServerState[];
  visibleItems: readonly VisibleItem[];
  cursorIndex: number;
  noticeLines: readonly string[];
  authOnly: boolean;
  searchLines: readonly string[];
  descriptionSearchActive: boolean;
  importNotice: string | null;
  authNotice: string | null;
  authInFlight: string | null;
  confirmingDiscard: boolean;
  discardSelected: number;
  dirty: boolean;
  theme?: PanelThemeInput;
}

class PanelLayout {
  readonly innerW: number;
  private readonly s: PanelStyler;
  constructor(width: number, styler: PanelStyler) {
    this.innerW = Math.max(2, Math.floor(width) - 2);
    this.s = styler;
  }
  row(content: string): string {
    const sanitized = sanitizeRowContent(content);
    return (
      this.s.border("│") +
      truncateToWidth(" " + sanitized, this.innerW, "…", true) +
      this.s.border("│")
    );
  }
  emptyRow(): string {
    return this.s.border("│") + " ".repeat(this.innerW) + this.s.border("│");
  }
  divider(): string {
    return this.s.border("├" + "─".repeat(this.innerW) + "┤");
  }
  title(text: string): string {
    const fitted = truncateToWidth(text, this.innerW, "…");
    const borderLen = Math.max(0, this.innerW - visibleWidth(fitted));
    const left = Math.floor(borderLen / 2);
    const right = borderLen - left;
    return (
      this.s.border("╭" + "─".repeat(left)) +
      this.s.title(fitted) +
      this.s.border("─".repeat(right) + "╮")
    );
  }
  bottom(): string {
    return this.s.border("╰" + "─".repeat(this.innerW) + "╯");
  }
}
interface FooterParts {
  statusRows: string[];
  hintRows: string[];
}

export class PanelView {
  private readonly s: PanelStyler;
  private readonly state: PanelViewState;
  private readonly itemRows = new Map<number, number>();
  constructor(state: PanelViewState) {
    this.state = state;
    this.s = createPanelStyler(state.theme);
  }

  render(
    width: number,
    maxRows?: number,
  ): { lines: string[]; itemRows: ReadonlyMap<number, number>; pageSize: number } {
    const layout = new PanelLayout(width, this.s);
    this.itemRows.clear();
    const header = this.renderHeader(layout);
    const footerParts = this.renderFooterParts(layout);
    const limit = this.rowLimit(maxRows);
    if (limit === undefined) {
      const footer = this.renderFooterLines(layout, footerParts);
      const body = this.renderBody(layout, undefined, header.length);
      return {
        lines: [...header, ...body.lines, ...footer],
        itemRows: this.itemRows,
        pageSize: body.pageSize,
      };
    }
    const minBodyRows = this.minimumBodyRows();
    const fullFooter = this.renderFooterLines(layout, footerParts);
    let finalHeader = header;
    let footer: string[];
    if (header.length + fullFooter.length + minBodyRows <= limit) {
      footer = fullFooter;
    } else {
      const compact = this.compactChrome(layout, limit - minBodyRows, footerParts);
      finalHeader = compact.header;
      footer = compact.footer;
    }
    const bodyBudget = Math.max(0, limit - finalHeader.length - footer.length);
    const body = this.renderBody(layout, bodyBudget, finalHeader.length);
    return {
      lines: [...finalHeader, ...body.lines, ...footer],
      itemRows: this.itemRows,
      pageSize: body.pageSize,
    };
  }

  private compactChrome(
    layout: PanelLayout,
    rowBudget: number,
    footerParts: FooterParts,
  ): { header: string[]; footer: string[] } {
    const titleRow = layout.title(this.state.authOnly ? " MCP OAuth " : " MCP Servers ");
    const searchRows = this.state.searchLines.map((line) => layout.row(line));
    const feedbackRows = this.headerNoticeRows(layout);
    if (this.state.confirmingDiscard) {
      return this.compactDiscardChrome(layout, rowBudget, {
        titleRow,
        searchRows,
        feedbackRows,
        hintRows: footerParts.hintRows,
      });
    }
    const hintRows = footerParts.hintRows;
    const allocation = allocateRowGroups(
      [
        searchRows,
        hintRows.slice(0, 1),
        feedbackRows,
        hintRows.slice(1),
        footerParts.statusRows,
        [titleRow],
      ],
      rowBudget,
    );
    const [
      selectedSearch = [],
      selectedEssentialHint = [],
      selectedFeedback = [],
      selectedPrimary = [],
      selectedSecondary = [],
      selectedTitle = [],
    ] = allocation.groups;
    return {
      header: [...selectedTitle, ...selectedSearch, ...selectedFeedback],
      footer: [
        ...selectedEssentialHint,
        ...selectedPrimary,
        ...selectedSecondary,
        ...(allocation.remaining > 0 ? [layout.bottom()] : []),
      ],
    };
  }

  private compactDiscardChrome(
    layout: PanelLayout,
    rowBudget: number,
    rows: {
      readonly titleRow: string;
      readonly searchRows: readonly string[];
      readonly feedbackRows: readonly string[];
      readonly hintRows: readonly string[];
    },
  ): { header: string[]; footer: string[] } {
    const promptRows = this.renderDiscardPrompt(layout, true);
    const allocation = allocateRowGroups(
      [
        promptRows.slice(0, 2),
        rows.hintRows.slice(0, 1),
        rows.searchRows,
        promptRows.slice(2),
        rows.hintRows.slice(1),
        rows.feedbackRows,
        [rows.titleRow],
      ],
      rowBudget,
    );
    const [
      selectedPromptLead = [],
      selectedNavigationHint = [],
      selectedSearch = [],
      selectedPromptRest = [],
      selectedHintRest = [],
      selectedFeedback = [],
      selectedTitle = [],
    ] = allocation.groups;
    return {
      header: [...selectedTitle, ...selectedSearch, ...selectedFeedback],
      footer: [
        ...selectedPromptLead,
        ...selectedPromptRest,
        ...selectedNavigationHint,
        ...selectedHintRest,
        ...(allocation.remaining > 0 ? [layout.bottom()] : []),
      ],
    };
  }

  private rowLimit(maxRows: number | undefined): number | undefined {
    if (maxRows === undefined || !Number.isFinite(maxRows)) {
      return undefined;
    }
    return Math.max(1, Math.floor(maxRows));
  }

  private minimumBodyRows(): number {
    const selected = this.selectedItem();
    const server = this.selectedServer();
    const hasBodyNotice =
      (this.state.authNotice ?? "").length > 0 || (this.state.importNotice ?? "").length > 0;
    const hasFailureDetail =
      this.state.visibleItems.length > 0 &&
      selected?.type === "server" &&
      server?.connectionStatus === "failed" &&
      (server.failureMessage ?? "").length > 0;
    return 1 + (hasFailureDetail ? 1 : 0) + (hasBodyNotice ? 2 : 0);
  }

  private renderHeader(layout: PanelLayout): string[] {
    const lines = [
      layout.title(this.state.authOnly ? " MCP OAuth " : " MCP Servers "),
      layout.emptyRow(),
      ...this.state.searchLines.map((line) => layout.row(line)),
      layout.emptyRow(),
    ];
    const noticeRows = this.headerNoticeRows(layout);
    if (noticeRows.length > 0) {
      lines.push(...noticeRows, layout.emptyRow());
    }
    lines.push(layout.divider());
    return lines;
  }

  private renderFooterLines(layout: PanelLayout, parts: FooterParts): string[] {
    return [
      layout.divider(),
      layout.emptyRow(),
      ...parts.statusRows,
      layout.emptyRow(),
      ...parts.hintRows,
      layout.bottom(),
    ];
  }

  private headerNoticeRows(layout: PanelLayout): string[] {
    const width = Math.max(1, layout.innerW - 4);
    const rows: string[] = [];
    for (const notice of this.state.noticeLines) {
      for (const line of this.wrapText(sanitizeDisplayText(notice), width)) {
        rows.push(layout.row(this.s.hint(this.s.italic(line))));
      }
    }
    return rows;
  }

  private renderBody(
    layout: PanelLayout,
    budget: number | undefined,
    rowOffset: number,
  ): { lines: string[]; pageSize: number } {
    const noticeRows = this.buildNoticeRows(layout);
    if (this.state.servers.length === 0) {
      const message = this.state.authOnly
        ? "No OAuth-capable MCP servers configured."
        : "No MCP servers configured.";
      return { lines: this.renderMessageBody(layout, message, budget, noticeRows), pageSize: 1 };
    }
    const total = this.state.visibleItems.length;
    if (total === 0) {
      const back = this.state.keyLabels.back;
      const clear =
        back.length > 0 ? `Press ${back} to clear search.` : "Clear the search to show all items.";
      const message = `No matching ${this.state.authOnly ? "OAuth servers" : "MCP servers"}. ${clear}`;
      return { lines: this.renderMessageBody(layout, message, budget, noticeRows), pageSize: 1 };
    }
    return this.renderBodyRows(
      layout,
      budget ?? Number.POSITIVE_INFINITY,
      rowOffset,
      total,
      noticeRows,
    );
  }

  private renderBodyRows(
    layout: PanelLayout,
    budget: number,
    rowOffset: number,
    total: number,
    noticeRows: readonly string[],
  ): { lines: string[]; pageSize: number } {
    const lines: string[] = [];
    const available = Math.max(0, budget);
    if (available === 0) {
      return { lines, pageSize: 1 };
    }
    const selectedExtra = this.selectedExtraLines(layout);
    const noticeReserve =
      noticeRows.length > 0
        ? Math.min(noticeRows.length, Math.max(1, Math.floor(available / 4)))
        : 0;
    const itemAndDetailBudget = Math.max(1, available - noticeReserve);
    const detailCap =
      itemAndDetailBudget >= 2 ? Math.max(1, Math.floor((itemAndDetailBudget - 1) / 2)) : 0;
    const selectedDetailLimit = Math.min(selectedExtra, detailCap);
    const pageSize = Math.max(
      1,
      Math.min(total, PANEL_PAGE_SIZE, itemAndDetailBudget - selectedDetailLimit),
    );
    let remaining = Math.max(0, available - pageSize - selectedDetailLimit);
    let progressRows = 0;
    if (total > pageSize && remaining >= 2 + noticeReserve) {
      progressRows = 2;
      remaining -= 2;
    }
    let outerRows = 0;
    if (remaining >= 2 + noticeReserve && available >= 6) {
      outerRows = 2;
      remaining -= 2;
    }
    const start = Math.max(
      0,
      Math.min(this.state.cursorIndex - Math.floor(pageSize / 2), total - pageSize),
    );
    const end = Math.min(start + pageSize, total);
    if (outerRows > 0) {
      lines.push(layout.emptyRow());
    }
    for (let index = start; index < end; index++) {
      const item = this.state.visibleItems[index];
      if (!item) {
        continue;
      }
      const isSelected = index === this.state.cursorIndex;
      const itemLines = this.renderItem(
        item,
        isSelected,
        layout,
        isSelected ? selectedDetailLimit : undefined,
      );
      if (itemLines.length > 0) {
        this.itemRows.set(rowOffset + lines.length, index);
        lines.push(...itemLines);
      }
    }
    if (outerRows > 0) {
      lines.push(layout.emptyRow());
    }
    if (progressRows === 2) {
      lines.push(...this.renderProgress(layout, total));
    }
    lines.push(...noticeRows.slice(0, Math.min(noticeRows.length, remaining)));
    return { lines, pageSize };
  }

  private selectedExtraLines(layout: PanelLayout): number {
    const selectedItem = this.state.visibleItems[this.state.cursorIndex];
    if (!selectedItem) {
      return 0;
    }
    return Math.max(0, this.renderItem(selectedItem, true, layout).length - 1);
  }

  private renderMessageBody(
    layout: PanelLayout,
    message: string,
    budget: number | undefined,
    noticeRows: readonly string[],
  ): string[] {
    const wrapped = this.wrapText(message, Math.max(1, layout.innerW - 4)).map((line) =>
      layout.row(this.s.hint(this.s.italic(line))),
    );
    if (budget === undefined) {
      return [layout.emptyRow(), ...wrapped, layout.emptyRow(), ...noticeRows];
    }
    const available = Math.max(0, budget);
    if (available === 0) {
      return [];
    }
    if (noticeRows.length > 0) {
      const messageLines = wrapped.slice(0, 1);
      const noticeCapacity = Math.max(0, available - messageLines.length);
      const noticeLines = noticeRows.slice(0, Math.min(noticeRows.length, noticeCapacity));
      const remaining = available - messageLines.length - noticeLines.length;
      return [...messageLines, ...noticeLines, ...wrapped.slice(1, 1 + remaining)];
    }
    return this.renderMessageLines(layout, wrapped, available);
  }

  private renderMessageLines(
    layout: PanelLayout,
    wrapped: readonly string[],
    available: number,
  ): string[] {
    if (available < 3) {
      return wrapped.slice(0, available);
    }
    const messageRows = wrapped.slice(0, Math.max(1, available - 2));
    return [layout.emptyRow(), ...messageRows, layout.emptyRow()].slice(0, available);
  }

  private renderProgress(layout: PanelLayout, total: number): string[] {
    const progress = Math.round(((this.state.cursorIndex + 1) / total) * 10);
    return [
      layout.row(
        `${this.s.progressBar(progress, 10)}  ${this.s.hint(`${this.state.cursorIndex + 1}/${total}`)}`,
      ),
      layout.emptyRow(),
    ];
  }

  private buildNoticeRows(layout: PanelLayout): string[] {
    const notices = [this.state.authNotice, this.state.importNotice].filter(
      (notice): notice is string => (notice ?? "").length > 0,
    );
    if (notices.length === 0) {
      return [];
    }
    const rows: string[] = [];
    const width = Math.max(1, layout.innerW - 4);
    for (const notice of notices) {
      for (const line of this.wrapText(sanitizeDisplayText(notice), width)) {
        rows.push(layout.row(this.s.needsAuth(this.s.italic(line))));
      }
      rows.push(layout.emptyRow());
    }
    return rows;
  }

  private renderItem(
    item: VisibleItem,
    selected: boolean,
    layout: PanelLayout,
    detailLimit?: number,
  ): string[] {
    const server = this.state.servers[item.serverIndex];
    if (!server) {
      return [];
    }
    if (item.type === "server") {
      return this.renderServerDetails(server, selected, layout, detailLimit);
    }
    const tool = item.toolIndex === undefined ? undefined : server.tools[item.toolIndex];
    return tool ? [layout.row(this.renderToolRow(tool, selected, layout.innerW))] : [];
  }

  private renderServerDetails(
    server: ServerState,
    selected: boolean,
    layout: PanelLayout,
    detailLimit?: number,
  ): string[] {
    const lines = [layout.row(this.renderServerRow(server, selected))];
    const details = this.serverDetailRows(server, selected, layout);
    return [...lines, ...this.limitDetailRows(details, detailLimit, layout)];
  }

  private serverDetailRows(server: ServerState, selected: boolean, layout: PanelLayout): string[] {
    const details: string[] = [];
    if (!selected) {
      return details;
    }
    const width = Math.max(1, layout.innerW - 6);
    if (server.connectionStatus === "failed" && (server.failureMessage ?? "").length > 0) {
      for (const line of this.wrapText(sanitizeDisplayText(server.failureMessage), width)) {
        details.push(layout.row(`    ${this.s.cancel(line)}`));
      }
    }
    if (server.connectionStatus !== "disabled" && server.demotedToolCount > 0) {
      for (const line of this.wrapText(mcpSchemaDemotionNote(server.demotedToolCount), width)) {
        details.push(layout.row(`    ${this.s.hint(line)}`));
      }
    }
    if (!this.state.authOnly && server.resourceCount > 0) {
      details.push(layout.row(this.s.hint("    Resources: mcp actions resources / read-resource")));
    }
    return details;
  }

  private limitDetailRows(
    details: readonly string[],
    detailLimit: number | undefined,
    layout: PanelLayout,
  ): string[] {
    if (detailLimit !== undefined && details.length > detailLimit) {
      if (detailLimit <= 0) {
        return [];
      }
      if (detailLimit === 1) {
        const first = details[0];
        return first === undefined ? [] : [first];
      }
      return [...details.slice(0, detailLimit - 1), layout.row(this.s.hint("    …"))];
    }
    return [...details];
  }

  private renderFooterParts(layout: PanelLayout): FooterParts {
    const statusRows: string[] = [];
    if (this.state.confirmingDiscard) {
      statusRows.push(...this.renderDiscardPrompt(layout));
    } else if (this.state.authOnly) {
      statusRows.push(layout.row(this.s.description("select a server to authenticate")));
    } else {
      statusRows.push(
        layout.row(this.renderStatistics()),
        layout.row(this.s.hint("Pins load at startup; the rest load through tool_search.")),
      );
    }
    return { statusRows, hintRows: this.renderHints(layout) };
  }

  private renderDiscardControls(): { discard: string; keep: string } {
    return {
      discard:
        this.state.discardSelected === 0
          ? this.s.inverse(this.s.bold(this.s.cancel("  Discard  ")))
          : this.s.hint("  Discard  "),
      keep:
        this.state.discardSelected === 1
          ? this.s.inverse(this.s.bold(this.s.confirm("  Keep & Close  ")))
          : this.s.hint("  Keep & Close  "),
    };
  }

  private renderDiscardChoices(layout: PanelLayout, selectedFirst: boolean): string[] {
    const { discard, keep } = this.renderDiscardControls();
    const maxWidth = Math.max(1, layout.innerW - 2);
    const choices = `${discard}   ${keep}`;
    if (visibleWidth(choices) <= maxWidth) {
      return [layout.row(`  ${choices}`)];
    }
    const discardRow = layout.row(`  ${discard}`);
    const keepRow = layout.row(`  ${keep}`);
    if (selectedFirst && this.state.discardSelected === 1) {
      return [keepRow, discardRow];
    }
    return [discardRow, keepRow];
  }

  private renderDiscardPrompt(layout: PanelLayout, selectedFirst = false): string[] {
    const { discard, keep } = this.renderDiscardControls();
    const question = "Discard unsaved changes?";
    const maxWidth = Math.max(1, layout.innerW - 2);
    const inline = `${question}  ${discard}   ${keep}`;
    if (visibleWidth(inline) <= maxWidth) {
      return [layout.row(inline)];
    }
    return [layout.row(question), ...this.renderDiscardChoices(layout, selectedFirst)];
  }

  private renderStatistics(): string {
    const allTools = this.state.servers.flatMap((server) => server.tools);
    const direct = allTools.filter((tool) => tool.isDirect);
    const directTokens = direct.reduce((sum, tool) => sum + tool.estimatedTokens, 0);
    const totalTokens = allTools.reduce((sum, tool) => sum + tool.estimatedTokens, 0);
    let stats: string;
    if (direct.length > 0) {
      stats = `${direct.length} pinned (~${formatTokenCount(directTokens)} tok) / ${allTools.length} total (~${formatTokenCount(totalTokens)} tok)`;
    } else if (allTools.length > 0) {
      stats = `no pinned tools (~${formatTokenCount(totalTokens)} tok total)`;
    } else {
      stats = "no pinned tools";
    }
    return this.s.description(stats + (this.state.dirty ? this.s.needsAuth("  (unsaved)") : ""));
  }

  private selectedItem(): VisibleItem | undefined {
    return this.state.visibleItems[this.state.cursorIndex];
  }

  private selectedServer(): ServerState | undefined {
    const item = this.selectedItem();
    return item === undefined ? undefined : this.state.servers[item.serverIndex];
  }

  private renderHints(layout: PanelLayout): string[] {
    const hints: string[] = [];
    const addHint = (key: string, action: string): void => {
      if (key.length > 0) {
        hints.push(this.s.italic(key) + " " + action);
      }
    };
    const { navigate, confirm, back, quit } = this.state.keyLabels;
    if (this.state.confirmingDiscard) {
      hints.push(this.s.italic("←/→") + " switch");
      addHint(confirm, "choose");
      addHint(back, "cancel");
      addHint(quit, "quit");
      return this.wrapHints(layout, hints);
    }
    if (this.state.descriptionSearchActive) {
      addHint(confirm, "exit description search");
      addHint(back, "clear/exit search");
      if (!this.state.authOnly) {
        addHint("space", "pin/unpin");
        addHint("ctrl+s", "save");
      }
      addHint(navigate, "navigate");
      addHint(quit, "quit");
      return this.wrapHints(layout, hints);
    }
    if (this.state.authOnly) {
      addHint(confirm, "auth");
      addHint("ctrl+a", "auth");
      addHint("ctrl+r", "reconnect");
      if (this.selectedServerHasFailureMessage()) {
        addHint("ctrl+y", "copy error");
      }
      addHint(navigate, "navigate");
      addHint(back, "clear/close");
      addHint(quit, "quit");
      return this.wrapHints(layout, hints);
    }
    const item = this.selectedItem();
    const server = this.selectedServer();
    if (item?.type === "tool") {
      addHint(confirm, "toggle pin");
    } else if (server?.connectionStatus === "disabled") {
      hints.push(`${this.s.italic("/mcp enable")} ${sanitizeDisplayText(server.name)}`);
    } else {
      addHint(confirm, "expand/auth");
    }
    addHint("space", "pin/unpin");
    addHint("ctrl+s", "save");
    addHint(back, "clear/close");
    addHint(quit, "quit");
    addHint("ctrl+a", "auth");
    addHint("ctrl+r", "reconnect");
    if (this.selectedServerHasFailureMessage()) {
      addHint("ctrl+y", "copy error");
    }
    addHint("?", "desc search");
    addHint(navigate, "navigate");
    return this.wrapHints(layout, hints);
  }

  private wrapHints(layout: PanelLayout, hints: readonly string[]): string[] {
    const lines: string[] = [];
    const maxWidth = Math.max(1, layout.innerW - 2);
    let current = "";
    let currentWidth = 0;
    for (const hint of hints) {
      const width = visibleWidth(hint);
      const needed = currentWidth === 0 ? width : 2 + width;
      if (currentWidth > 0 && currentWidth + needed > maxWidth) {
        lines.push(layout.row(this.s.hint(current)));
        current = hint;
        currentWidth = width;
      } else {
        current += (currentWidth > 0 ? "  " : "") + hint;
        currentWidth += needed;
      }
    }
    if (current.length > 0) {
      lines.push(layout.row(this.s.hint(current)));
    }
    return lines;
  }

  private renderUncachedServerRow(
    prefix: string,
    server: ServerState,
    labels: { nameStr: string; importLabel: string; statusLabel: string },
  ): string {
    const locked = server.connectionStatus === "disabled";
    const suffix = locked ? "" : `  ${this.s.description("(undiscovered)")}`;
    return `${prefix}   ${labels.nameStr}${labels.importLabel}${labels.statusLabel}${suffix}`;
  }

  private renderServerRow(server: ServerState, isCursor: boolean): string {
    const expandIcon = server.expanded ? "▾" : "▸";
    let prefix = this.s.border("·");
    if (isCursor) {
      prefix = this.s.selected(expandIcon);
    } else if (server.expanded) {
      prefix = this.s.border(expandIcon);
    }

    const serverName = sanitizeDisplayText(server.name);
    const importKind = sanitizeDisplayText(server.importKind ?? "import");
    const nameStr = isCursor ? this.s.bold(this.s.selected(serverName)) : serverName;
    const importLabel = server.source === "import" ? this.s.description(` (${importKind})`) : "";
    const statusLabel = this.renderConnectionStatus(server);

    if (!server.hasCachedData && !this.state.authOnly) {
      return this.renderUncachedServerRow(prefix, server, { nameStr, importLabel, statusLabel });
    }

    const directCount = server.tools.filter((tool) => tool.isDirect).length;
    const totalCount = server.tools.length;
    const toggleIcon = this.serverToggleIcon(server, totalCount, directCount);

    const toolInfo = this.serverToolInfo(server, totalCount, directCount);

    return `${prefix} ${toggleIcon} ${nameStr}${importLabel}${statusLabel}  ${toolInfo}`;
  }

  private serverToggleIcon(server: ServerState, total: number, direct: number): string {
    if (server.connectionStatus === "disabled") {
      return this.s.description("⊘");
    }
    if (direct === total && total > 0) {
      return this.s.direct("●");
    }
    return direct > 0 ? this.s.needsAuth("◐") : this.s.description("○");
  }

  private serverToolInfo(server: ServerState, totalCount: number, directCount: number): string {
    if (this.state.authOnly) {
      return "";
    }
    const resources =
      server.resourceCount > 0
        ? `, ${server.resourceCount} resource${server.resourceCount === 1 ? "" : "s"}`
        : "";
    const totalTokens = server.tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0);
    const directTokens = server.tools
      .filter((tool) => tool.isDirect)
      .reduce((sum, tool) => sum + tool.estimatedTokens, 0);
    let tokenText = "";
    if (totalCount > 0) {
      tokenText =
        directCount > 0
          ? ` (~${formatTokenCount(directTokens)}/${formatTokenCount(totalTokens)} tok)`
          : ` (~${formatTokenCount(totalTokens)} tok)`;
    }
    return this.s.description(
      `${totalCount} tool${totalCount === 1 ? "" : "s"}, ${directCount} pinned${resources}${tokenText}`,
    );
  }

  private selectedServerHasFailureMessage(): boolean {
    const server = this.selectedServer();
    return server?.connectionStatus === "failed" && Boolean(server.failureMessage);
  }

  private wrapText(text: string, width: number): string[] {
    const normalized = text.trim().replace(/\s+/g, " ");
    if (normalized.length === 0) {
      return [text];
    }
    return wrapTextWithAnsi(normalized, Math.max(1, width));
  }

  private renderConnectionStatus(server: ServerState): string {
    if (this.state.authInFlight === server.name) {
      return `  ${this.s.needsAuth("authenticating")}`;
    }
    if (server.connectionStatus === "disabled") {
      return `  ${this.s.description("disabled")}`;
    }
    if (server.connectionStatus === "needs-auth") {
      return `  ${this.s.needsAuth("needs auth")}`;
    }
    if (server.connectionStatus === "connecting") {
      return `  ${this.s.needsAuth("connecting")}`;
    }
    if (server.connectionStatus === "failed") {
      return `  ${this.s.cancel("failed")}`;
    }
    if (this.state.authOnly && server.connectionStatus === "connected") {
      return `  ${this.s.direct("connected")}`;
    }
    if (this.state.authOnly) {
      return `  ${this.s.description("idle")}`;
    }
    return "";
  }

  private renderToolRow(tool: ToolState, isCursor: boolean, innerW: number): string {
    const toggleIcon = tool.isDirect ? this.s.direct("●") : this.s.description("○");
    const cursor = isCursor ? this.s.selected("▸") : " ";
    const toolName = sanitizeDisplayText(tool.name);
    const description = sanitizeDisplayText(tool.description);
    const nameStr = isCursor ? this.s.bold(this.s.selected(toolName)) : toolName;
    const tokLabel = `~${formatTokenCount(tool.estimatedTokens)}t`;
    const tokStr = this.s.description(tokLabel);

    const prefixLen = 8 + visibleWidth(toolName) + visibleWidth(tokLabel);
    const maxDescLen = Math.max(0, innerW - prefixLen - 3);
    const descStr =
      maxDescLen > 5 && description.length > 0
        ? this.s.description("— " + truncateToWidth(description, maxDescLen, "…"))
        : "";

    return `  ${cursor} ${toggleIcon} ${nameStr} ${tokStr} ${descStr}`;
  }
}
