import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ImportKind } from "./types.ts";
import type { McpDiscoverySummary } from "./config.ts";
import type {
  Action,
  SetupPanelCallbacks,
  SetupPanelOptions,
  Screen,
} from "./mcp-setup-contract.ts";
import { getDetectedPaths } from "./mcp-setup-actions.ts";
import {
  SetupPreview,
  firstChangedPreviewLine,
  wrapSetupText as wrapText,
} from "./mcp-setup-preview.ts";
import {
  allocateRowGroups,
  createPanelStyler,
  sanitizeDisplayText,
  sanitizePathText,
  sanitizeRowContent,
  type PanelStyler,
} from "./mcp-panel-text.ts";
import type { PanelKeys } from "./panel-keys.ts";

const COMPACT_WIDTH = 60;
export const COMPACT_ACTION_ROWS = 7;
const DESKTOP_PREVIEW_WIDTH = 74;

export interface SetupViewState {
  keyLabels: ReturnType<PanelKeys["labels"]>;
  discovery: McpDiscoverySummary;
  actions: Action[];
  callbacks: SetupPanelCallbacks;
  options: SetupPanelOptions;
  screen: Screen;
  actionCursor: number;
  importCursor: number;
  pathCursor: number;
  selectedImports: ReadonlySet<ImportKind>;
  notice: { text: string; tone: "success" | "warning" | "muted" } | null;
  previewScroll: number | null;
  previewScrollHint: string | null;
  maxRows?: number;
}

export interface SetupViewResult {
  lines: string[];
  itemRows: ReadonlyMap<number, number>;
  pageSize: number;
  previewScroll: number;
  previewMaxScroll: number;
  previewPageStep: number;
  previewRange?: { start: number; end: number };
}

interface PreviewRenderInfo {
  scroll: number;
  maxScroll: number;
  pageStep: number;
  range?: { start: number; end: number };
}

interface ScreenRenderResult extends PreviewRenderInfo {
  lines: string[];
  pageSize: number;
}

type SetupScreenData =
  | { kind: "actions"; actions: Action[]; cursor: number; previewLines: string[] }
  | {
      kind: "imports";
      imports: McpDiscoverySummary["imports"];
      cursor: number;
      previewLines: string[];
    }
  | { kind: "paths"; paths: string[]; cursor: number; previewLines: string[] };

export class SetupView {
  private readonly s: PanelStyler;
  private readonly preview: SetupPreview;
  private readonly state: SetupViewState;
  private readonly itemRows = new Map<number, number>();
  private panelW = 1;
  constructor(state: SetupViewState) {
    this.state = state;
    this.preview = new SetupPreview(state);
    this.s = createPanelStyler(state.options.theme);
  }
  render(width: number): SetupViewResult {
    this.itemRows.clear();
    const totalBudget = this.totalRowBudget();
    const panelW = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
    this.panelW = panelW;
    const innerW = Math.max(0, panelW - 2);
    const contentW = this.contentWidth(innerW);
    const screen = this.prepareScreen(innerW);
    const errors = this.configErrorLines(contentW);
    const notices = this.noticeLines(innerW, contentW);
    const feedback = [...notices, ...errors.map((line) => this.padLine(line, innerW))];
    const fullHeader = this.renderHeaderLines(innerW, contentW, feedback);
    const compactTitle = this.padLine(this.s.title("MCP setup"), innerW);
    const fullHints = this.hintLines(this.screenHint(screen.kind), innerW);
    const bottom = this.horizontalBorder("└", "┘", innerW);
    let header: string[];
    let footer: string[];
    let bodyBudget: number | undefined;
    let scrollErrors = false;
    if (totalBudget === undefined) {
      header = fullHeader;
      footer = [...fullHints, bottom];
    } else {
      let minBodyRows = this.minimumBodyRows(screen);
      const fullChromeRows = fullHeader.length + fullHints.length + 1 + minBodyRows;
      if (fullChromeRows <= totalBudget) {
        header = fullHeader;
        footer = [...fullHints, bottom];
      } else {
        scrollErrors = errors.length > 0 && feedback.length + 1 + minBodyRows > totalBudget;
        if (scrollErrors) {
          screen.previewLines = [...errors, ...screen.previewLines];
          minBodyRows = this.minimumBodyRows(screen);
        }
        const compactFeedback = scrollErrors
          ? [...notices, this.configErrorSummaryLine(innerW)]
          : feedback;
        const allocation = allocateRowGroups(
          [fullHints.slice(0, 1), compactFeedback, fullHints.slice(1), [compactTitle]],
          totalBudget - minBodyRows,
        );
        const [
          selectedEssentialHint = [],
          selectedFeedback = [],
          selectedHints = [],
          selectedTitle = [],
        ] = allocation.groups;
        header = [...selectedTitle, ...selectedFeedback];
        footer = [
          ...selectedEssentialHint,
          ...selectedHints,
          ...(allocation.remaining > 0 ? [bottom] : []),
        ];
      }
      bodyBudget = Math.max(0, totalBudget - header.length - footer.length);
    }
    const body = this.renderScreenBody(screen, innerW, bodyBudget, header.length, scrollErrors);
    return {
      lines: [...header, ...body.lines, ...footer],
      itemRows: this.itemRows,
      pageSize: body.pageSize,
      previewScroll: body.scroll,
      previewMaxScroll: body.maxScroll,
      previewPageStep: body.pageStep,
      ...(body.range !== undefined ? { previewRange: body.range } : {}),
    };
  }

  private totalRowBudget(): number | undefined {
    const maxRows = this.state.maxRows;
    if (maxRows === undefined || !Number.isFinite(maxRows)) {
      return undefined;
    }
    return Math.max(1, Math.floor(maxRows));
  }

  private prepareScreen(innerW: number): SetupScreenData {
    if (this.state.screen === "imports") {
      const imports = this.state.discovery.imports;
      const cursor = Math.max(
        0,
        Math.min(this.state.importCursor, Math.max(0, imports.length - 1)),
      );
      return {
        kind: "imports",
        imports,
        cursor,
        previewLines: this.previewOrError((width) => this.preview.getImportPreview(width), innerW),
      };
    }
    if (this.state.screen === "paths") {
      const paths = getDetectedPaths(this.state.discovery);
      const cursor = Math.max(0, Math.min(this.state.pathCursor, Math.max(0, paths.length - 1)));
      return { kind: "paths", paths, cursor, previewLines: [] };
    }
    const actions = this.state.actions;
    const cursor = Math.max(0, Math.min(this.state.actionCursor, Math.max(0, actions.length - 1)));
    return {
      kind: "actions",
      actions,
      cursor,
      previewLines: this.previewOrError(
        (width) => this.preview.getActionPreview(actions[cursor], width),
        innerW,
      ),
    };
  }

  private listSize(screen: SetupScreenData): number {
    let listCount: number;
    if (screen.kind === "actions") {
      listCount = screen.actions.length;
    } else if (screen.kind === "imports") {
      listCount = screen.imports.length;
    } else {
      listCount = screen.paths.length;
    }
    return listCount;
  }

  private minimumBodyRows(screen: SetupScreenData): number {
    const listCount = this.listSize(screen);
    let previewRows = 0;
    if (screen.previewLines.length > 1) {
      previewRows = 2;
    } else if (screen.previewLines.length > 0) {
      previewRows = 1;
    }
    return (listCount > 0 ? 1 : 0) + previewRows;
  }

  private screenHint(kind: SetupScreenData["kind"]): string {
    if (kind === "imports") {
      return this.shortcutHint("save", ["Space toggle imports"]);
    }
    if (kind === "paths") {
      return this.shortcutHint("open path");
    }
    return this.shortcutHint("select");
  }

  private horizontalBorder(left: string, right: string, innerW: number): string {
    if (this.panelW < 4) {
      return this.s.border("─".repeat(this.panelW));
    }
    return this.s.border(`${left}${"─".repeat(innerW)}${right}`);
  }

  private renderHeaderLines(innerW: number, contentW: number, feedback: string[]): string[] {
    const lines: string[] = [];
    lines.push(this.horizontalBorder("┌", "┐", innerW));
    lines.push(this.padLine(this.s.title("MCP setup"), innerW));
    lines.push(...feedback);
    const summary = this.discoverySummary();
    const summaryStyle = summary.tone === "warning" ? this.s.needsAuth : this.s.hint;
    for (const line of wrapText(sanitizeDisplayText(summary.text), contentW)) {
      lines.push(this.padLine(summaryStyle(line), innerW));
    }
    for (const line of wrapText(sanitizeDisplayText(this.secondarySummaryLine()), contentW)) {
      lines.push(this.padLine(this.s.description(line), innerW));
    }
    lines.push(this.padLine("", innerW));
    lines.push(this.horizontalBorder("├", "┤", innerW));
    return lines;
  }

  private configErrorLines(contentW: number): string[] {
    const lines: string[] = [];
    const configErrors = this.state.options.configErrors ?? [];
    for (const error of configErrors) {
      const scope = [error.serverName, error.field].filter(Boolean).join(".");
      const location = scope.length > 0 ? `${error.filePath} (${scope})` : error.filePath;
      const text = `Config ${error.severity}: ${sanitizeDisplayText(location)} — ${sanitizeDisplayText(error.message)}`;
      const style = error.severity === "warning" ? this.s.needsAuth : this.s.cancel;
      for (const line of wrapText(text, contentW)) {
        lines.push(style(line));
      }
    }
    return lines;
  }

  private configErrorSummaryLine(innerW: number): string {
    const configErrors = this.state.options.configErrors ?? [];
    const errors = configErrors.filter((error) => error.severity === "error").length;
    const warnings = configErrors.length - errors;
    const parts: string[] = [];
    if (errors > 0) {
      parts.push(`${errors} config error${errors === 1 ? "" : "s"}`);
    }
    if (warnings > 0) {
      parts.push(`${warnings} config warning${warnings === 1 ? "" : "s"}`);
    }
    const summary = parts.join(", ");
    const style = errors > 0 ? this.s.cancel : this.s.needsAuth;
    return this.padLine(style(summary), innerW);
  }

  private noticeLines(innerW: number, contentW: number): string[] {
    const lines: string[] = [];
    if (!this.state.notice) {
      return lines;
    }
    const tones = {
      success: this.s.direct,
      warning: this.s.needsAuth,
      muted: this.s.hint,
    };
    const tone = tones[this.state.notice.tone];
    for (const line of wrapText(sanitizeDisplayText(this.state.notice.text), contentW)) {
      lines.push(this.padLine(tone(line), innerW));
    }
    return lines;
  }

  private hintLines(hint: string, innerW: number): string[] {
    const width = this.contentWidth(innerW);
    return wrapText(hint, width).map((line) => this.padLine(this.s.hint(line), innerW));
  }

  private renderScreenBody(
    screen: SetupScreenData,
    innerW: number,
    bodyBudget: number | undefined,
    rowOffset: number,
    scrollErrors: boolean,
  ): ScreenRenderResult {
    const lines: string[] = [];
    let previewInfo: PreviewRenderInfo = { scroll: 0, maxScroll: 0, pageStep: 1 };
    const listCount = this.listSize(screen);
    const previewCount = screen.previewLines.length;
    let listBudget: number;
    let previewRows: number;
    if (bodyBudget === undefined) {
      listBudget =
        screen.kind === "actions" && innerW < COMPACT_WIDTH
          ? Math.min(listCount, COMPACT_ACTION_ROWS)
          : listCount;
      previewRows = previewCount;
    } else {
      const listLines =
        listCount +
        (screen.kind === "actions" &&
        screen.actions.some((action) => action.id === "add-known-server")
          ? 1
          : 0);
      const allocation = this.allocateSplit(bodyBudget, listLines, previewCount);
      listBudget = allocation.listRows;
      previewRows = allocation.previewRows;
    }
    let pageSize: number;
    if (screen.kind === "actions") {
      pageSize = this.renderActionsBody(screen, innerW, listBudget, bodyBudget, lines, rowOffset);
    } else {
      pageSize = this.renderSourceRows(screen, innerW, listBudget, bodyBudget, lines, rowOffset);
    }
    if (previewRows > 0) {
      previewInfo = this.renderPreviewBlock(
        screen.previewLines,
        previewRows,
        innerW,
        lines,
        rowOffset,
        scrollErrors,
      );
    }
    return { lines, pageSize, ...previewInfo };
  }

  private renderActionsBody(
    screen: Extract<SetupScreenData, { kind: "actions" }>,
    innerW: number,
    listBudget: number,
    bodyBudget: number | undefined,
    lines: string[],
    rowOffset: number,
  ): number {
    if (bodyBudget === undefined) {
      const listCount = screen.actions.length;
      let range = { start: 0, end: listCount, above: 0, below: 0 };
      if (listBudget < listCount) {
        range = this.visibleActionRange(listCount, screen.cursor, listBudget);
      }
      if (range.above > 0) {
        lines.push(this.padLine(this.s.description(`… ${range.above} more above`), innerW));
      }
      this.renderActionRows({
        actions: screen.actions,
        cursor: screen.cursor,
        start: range.start,
        end: range.end,
        innerW,
        lines,
        rowOffset,
      });
      if (range.below > 0) {
        lines.push(this.padLine(this.s.description(`… ${range.below} more below`), innerW));
      }
      return Math.max(1, Math.min(COMPACT_ACTION_ROWS, listCount));
    }
    const windowState = this.actionWindowWithHeading(screen.actions, screen.cursor, listBudget);
    if (windowState.range.above > 0) {
      lines.push(
        this.padLine(this.s.description(`… ${windowState.range.above} more above`), innerW),
      );
    }
    this.renderActionRows({
      actions: screen.actions,
      cursor: screen.cursor,
      start: windowState.range.start,
      end: windowState.range.end,
      innerW,
      lines,
      includeHeadings: windowState.showHeading,
      rowOffset,
    });
    if (windowState.range.below > 0) {
      lines.push(
        this.padLine(this.s.description(`… ${windowState.range.below} more below`), innerW),
      );
    }
    return Math.min(
      COMPACT_ACTION_ROWS,
      Math.max(1, windowState.range.end - windowState.range.start),
    );
  }

  private renderSourceRows(
    screen: Extract<SetupScreenData, { kind: "imports" | "paths" }>,
    innerW: number,
    listBudget: number,
    bodyBudget: number | undefined,
    lines: string[],
    rowOffset: number,
  ): number {
    const count = this.listSize(screen);
    const range = this.windowRangeOrEmpty(count, screen.cursor, listBudget);
    if (range.above > 0) {
      lines.push(this.padLine(this.s.description(`… ${range.above} more above`), innerW));
    }
    for (let index = range.start; index < range.end; index++) {
      if (screen.kind === "paths") {
        this.renderPathRow(screen.paths[index], index, screen.cursor, innerW, lines, rowOffset);
        continue;
      }
      this.renderImportRow(
        screen.imports[index]?.kind,
        screen.imports[index]?.path,
        index,
        screen.cursor,
        innerW,
        lines,
        rowOffset,
      );
    }
    if (range.below > 0) {
      lines.push(this.padLine(this.s.description(`… ${range.below} more below`), innerW));
    }
    if (bodyBudget === undefined) {
      return Math.max(1, count - 1);
    }
    return Math.max(1, range.end - range.start);
  }

  private allocateSplit(
    bodyBudget: number,
    listLines: number,
    previewCount: number,
  ): { listRows: number; previewRows: number } {
    if (bodyBudget <= 0) {
      return { listRows: 0, previewRows: 0 };
    }
    if (previewCount === 0) {
      return { listRows: Math.min(listLines, bodyBudget), previewRows: 0 };
    }
    if (listLines === 0) {
      const previewRows =
        previewCount > 1 && bodyBudget < 2 ? 0 : Math.min(previewCount, bodyBudget);
      return { listRows: 0, previewRows };
    }
    if (bodyBudget === 1) {
      return { listRows: 1, previewRows: 0 };
    }
    if (previewCount === 1) {
      const listRows = Math.min(listLines, bodyBudget - 1);
      return { listRows, previewRows: 1 };
    }
    if (bodyBudget < 3) {
      return { listRows: Math.min(listLines, bodyBudget), previewRows: 0 };
    }
    const share = Math.floor((bodyBudget * listLines) / (listLines + previewCount));
    const previewReserve = Math.min(previewCount, 2);
    const listRows = Math.max(1, Math.min(listLines, bodyBudget - previewReserve, share));
    const previewRows = Math.min(previewCount, bodyBudget - listRows);
    return { listRows: Math.min(listLines, bodyBudget - previewRows), previewRows };
  }

  private actionWindowWithHeading(
    actions: Action[],
    cursor: number,
    listBudget: number,
  ): {
    range: { start: number; end: number; above: number; below: number; lineCount: number };
    showHeading: boolean;
  } {
    const range = this.windowRangeOrEmpty(actions.length, cursor, listBudget);
    if (!this.needsActionHeading(actions, range)) {
      return { range, showHeading: false };
    }
    if (range.lineCount + 1 <= listBudget) {
      return { range, showHeading: true };
    }
    if (listBudget <= 1) {
      return { range, showHeading: false };
    }
    const adjusted = this.windowRangeOrEmpty(actions.length, cursor, listBudget - 1);
    if (this.needsActionHeading(actions, adjusted)) {
      return { range: adjusted, showHeading: true };
    }
    return { range, showHeading: false };
  }

  private needsActionHeading(actions: Action[], range: { start: number; end: number }): boolean {
    return actions.slice(range.start, range.end).some((action) => action.id === "add-known-server");
  }

  private windowRangeOrEmpty(
    total: number,
    cursor: number,
    budget: number,
  ): { start: number; end: number; above: number; below: number; lineCount: number } {
    if (budget <= 0) {
      return { start: 0, end: 0, above: 0, below: 0, lineCount: 0 };
    }
    return this.windowRange(total, cursor, budget);
  }

  private renderImportRow(
    kind: ImportKind | undefined,
    path: string | undefined,
    index: number,
    cursor: number,
    innerW: number,
    lines: string[],
    rowOffset: number,
  ): void {
    if (kind === undefined) {
      return;
    }
    const selected = this.state.selectedImports.has(kind) ? "[x]" : "[ ]";
    const cursorLabel = index === cursor ? this.s.selected("›") : " ";
    this.itemRows.set(rowOffset + lines.length, index);
    lines.push(
      this.padLine(
        `${cursorLabel} ${selected} ${sanitizeDisplayText(kind)}  ${sanitizePathText(path)}`,
        innerW,
      ),
    );
  }

  private renderPathRow(
    path: string | undefined,
    index: number,
    cursor: number,
    innerW: number,
    lines: string[],
    rowOffset: number,
  ): void {
    if (path === undefined) {
      return;
    }
    const cursorLabel = index === cursor ? this.s.selected("›") : " ";
    this.itemRows.set(rowOffset + lines.length, index);
    lines.push(this.padLine(`${cursorLabel} ${sanitizePathText(path)}`, innerW));
  }

  private renderPreviewBlock(
    previewLines: readonly string[],
    rows: number,
    innerW: number,
    lines: string[],
    rowOffset: number,
    scrollErrors: boolean,
  ): PreviewRenderInfo {
    if (previewLines.length === 0 || rows <= 0) {
      return { scroll: 0, maxScroll: 0, pageStep: 1 };
    }
    const startRow = rowOffset + lines.length;
    if (previewLines.length <= rows) {
      for (const line of previewLines) {
        lines.push(this.padLine(line, innerW));
      }
      return {
        scroll: 0,
        maxScroll: 0,
        pageStep: 1,
        range: { start: startRow, end: rowOffset + lines.length },
      };
    }
    const hint = this.state.previewScrollHint;
    const visibleHint = hint !== null && rows >= 2 ? hint : null;
    const usable = Math.max(1, rows - (visibleHint !== null ? 1 : 0));
    const maxScroll = Math.max(0, previewLines.length - usable);
    const firstChange = scrollErrors ? -1 : firstChangedPreviewLine(previewLines);
    const autoScroll = firstChange >= 0 ? Math.max(0, firstChange - Math.floor(usable / 2)) : 0;
    const requested = this.state.previewScroll ?? autoScroll;
    const scroll = Math.max(0, Math.min(maxScroll, requested));
    const shown = previewLines.slice(scroll, scroll + usable);
    for (const line of shown) {
      lines.push(this.padLine(line, innerW));
    }
    if (visibleHint !== null) {
      lines.push(this.padLine(this.s.hint(visibleHint), innerW));
    }
    return {
      scroll,
      maxScroll,
      pageStep: Math.max(1, Math.floor(usable / 2)),
      range: { start: startRow, end: rowOffset + lines.length },
    };
  }

  private windowRange(
    total: number,
    cursor: number,
    blockBudget: number,
  ): { start: number; end: number; above: number; below: number; lineCount: number } {
    if (total === 0 || blockBudget <= 0) {
      return { start: 0, end: 0, above: 0, below: 0, lineCount: 0 };
    }
    if (total <= blockBudget) {
      return { start: 0, end: total, above: 0, below: 0, lineCount: total };
    }
    const indicatorBudget = blockBudget >= 3 ? 2 : 0;
    const visible = Math.max(1, blockBudget - indicatorBudget);
    const start = Math.min(
      Math.max(0, cursor - Math.floor(visible / 2)),
      Math.max(0, total - visible),
    );
    const end = Math.min(total, start + visible);
    const above = indicatorBudget > 0 ? start : 0;
    const below = indicatorBudget > 0 ? total - end : 0;
    return {
      start,
      end,
      above,
      below,
      lineCount: end - start + (above > 0 ? 1 : 0) + (below > 0 ? 1 : 0),
    };
  }

  private renderActionRows(input: {
    actions: Action[];
    cursor: number;
    start: number;
    end: number;
    innerW: number;
    lines: string[];
    includeHeadings?: boolean;
    rowOffset: number;
  }): void {
    const {
      actions,
      cursor: selectedIndex,
      start,
      end,
      innerW,
      lines,
      includeHeadings = true,
      rowOffset,
    } = input;
    for (let index = start; index < end; index++) {
      const action = actions[index];
      if (!action) {
        continue;
      }
      if (
        includeHeadings &&
        action.id === "add-known-server" &&
        (index === start || actions[index - 1]?.id !== "add-known-server")
      ) {
        lines.push(this.padLine(this.s.title("Add a known server"), innerW));
      }
      const selected = index === selectedIndex;
      const cursor = selected ? this.s.selected("›") : " ";
      const rawLabel =
        action.id === "add-known-server" && !includeHeadings ? `Add ${action.label}` : action.label;
      const label = sanitizePathText(rawLabel);
      this.itemRows.set(rowOffset + lines.length, index);
      lines.push(
        this.padLine(
          `${cursor} ${truncateToWidth(label, Math.max(1, this.contentWidth(innerW) - 2))}`,
          innerW,
        ),
      );
    }
  }

  private discoverySummary(): { text: string; tone: "warning" | "hint" } {
    if (!this.state.discovery.hasAnyConfig) {
      return {
        text: this.state.options.onboardingState.setupCompleted
          ? "No MCP servers are active right now."
          : "No MCP config is active yet.",
        tone: "warning",
      };
    }
    if (
      this.state.discovery.totalServerCount === 0 &&
      (this.state.discovery.imports.length > 0 ||
        Boolean(this.state.discovery.repoPrompt.executablePath))
    ) {
      return {
        text: "Pi found MCP-related setup options, but none are active in Pi yet.",
        tone: "warning",
      };
    }
    const shared = this.state.discovery.sources.filter(
      (source) => source.kind === "shared" && source.serverCount > 0,
    ).length;
    const piOwned = this.state.discovery.sources.filter(
      (source) => source.kind === "pi" && source.serverCount > 0,
    ).length;
    return {
      text: `Detected ${this.state.discovery.totalServerCount} configured servers across ${shared} shared and ${piOwned} Pi-owned source${shared + piOwned === 1 ? "" : "s"}.`,
      tone: "hint",
    };
  }

  private secondarySummaryLine(): string {
    const hostNote =
      this.state.discovery.hostConfigs.length > 0
        ? ` Host discovery is ${sanitizeDisplayText(this.state.discovery.hostConfigDiscovery)}; ${this.state.discovery.hostConfigs.length} host source${this.state.discovery.hostConfigs.length === 1 ? "" : "s"} detected.`
        : "";
    const conflictNote =
      this.state.discovery.conflicts.length > 0
        ? ` ${this.state.discovery.conflicts.length} same-name conflict${this.state.discovery.conflicts.length === 1 ? "" : "s"} reported.`
        : "";
    const actions = this.state.actions;
    if (!this.state.discovery.hasAnyConfig) {
      return sanitizeDisplayText(`${this.firstRunGuidance(actions)}${hostNote}${conflictNote}`);
    }
    if (this.state.discovery.totalServerCount === 0 && this.state.discovery.imports.length > 0) {
      const available = actions
        .filter((action) => action.id === "adopt-imports" || action.id === "open-paths")
        .map((action) => sanitizeDisplayText(action.label));
      const guidance =
        available.length > 0
          ? `Choose ${available.join(" or ")}.`
          : "Inspect the detected config files.";
      return sanitizeDisplayText(
        `Detected ${this.state.discovery.imports.length} compatibility import source${this.state.discovery.imports.length === 1 ? "" : "s"}. ${guidance}${hostNote}${conflictNote}`,
      );
    }
    return sanitizeDisplayText(
      `Shared MCP files are preferred. Pi-owned files are only for compatibility imports and adapter-specific overrides.${hostNote}${conflictNote}`,
    );
  }

  private firstRunGuidance(actions: Action[]): string {
    const nextSteps = actions
      .filter(
        (action) =>
          action.id === "adopt-imports" ||
          action.id === "scaffold-project" ||
          action.id === "add-repoprompt",
      )
      .map((action) => action.label);
    if (nextSteps.length === 0) {
      return "No setup actions were detected. View the example `.mcp.json` or add a known server below, then reload Pi.";
    }
    return `Available next steps: ${nextSteps.join(", ")}.`;
  }

  private shortcutHint(action: string, extra: readonly string[] = []): string {
    const { navigate, confirm, back, quit } = this.state.keyLabels;
    return [
      ...(confirm === "" ? [] : [`${confirm} ${action}`]),
      ...(back === "" ? [] : [`${back} back`]),
      ...extra,
      `${quit} quit`,
      ...(navigate === "" ? [] : [`${navigate} navigate`]),
    ].join(" · ");
  }

  private visibleActionRange(
    total: number,
    cursor: number,
    maxRows: number,
  ): { start: number; end: number; above: number; below: number } {
    if (total <= maxRows) {
      return { start: 0, end: total, above: 0, below: 0 };
    }
    const half = Math.floor(maxRows / 2);
    const start = Math.min(Math.max(0, cursor - half), Math.max(0, total - maxRows));
    return {
      start,
      end: Math.min(total, start + maxRows),
      above: start,
      below: total - Math.min(total, start + maxRows),
    };
  }

  private contentWidth(innerW: number): number {
    return Math.max(8, innerW - 4);
  }

  private previewWidth(innerW: number): number {
    return Math.max(12, Math.min(DESKTOP_PREVIEW_WIDTH, this.contentWidth(innerW)));
  }

  private previewOrError(preview: (width: number) => string[], innerW: number): string[] {
    const width = this.previewWidth(innerW);
    try {
      return preview(width);
    } catch (error) {
      return this.preview.formatPreview(
        [`Cannot preview write: ${error instanceof Error ? error.message : String(error)}`],
        width,
      );
    }
  }

  private padLine(text: string, innerW: number): string {
    const sanitized = sanitizeRowContent(text);
    if (this.panelW < 4) {
      return truncateToWidth(sanitized, this.panelW, this.panelW > 1 ? "…" : "", true);
    }
    const inset = innerW <= 4 ? 0 : 2;
    const contentW = Math.max(0, innerW - inset * 2);
    const fitted = truncateToWidth(sanitized, contentW, contentW > 1 ? "…" : "", true);
    const plainWidth = visibleWidth(fitted);
    const padding = Math.max(0, contentW - plainWidth);
    return `│${" ".repeat(inset)}${fitted}${" ".repeat(padding)}${" ".repeat(inset)}│`;
  }
}
