import {
  matchesKey,
  type Component,
  type KeyId,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { createPanelKeys, type PanelKeys } from "./panel-keys.ts";
import type { ImportKind } from "./types.ts";
import type { McpDiscoverySummary } from "./config.ts";
import type {
  Action,
  Screen,
  SetupPanelCallbacks,
  SetupPanelOptions,
} from "./mcp-setup-contract.ts";
import { getSetupActions, getDetectedPaths } from "./mcp-setup-actions.ts";
import { COMPACT_ACTION_ROWS, SetupView } from "./mcp-setup-view.ts";
export type { SetupPanelCallbacks, SetupPanelOptions } from "./mcp-setup-contract.ts";

interface McpSetupPanelInput {
  discovery: McpDiscoverySummary;
  callbacks: SetupPanelCallbacks;
  options: SetupPanelOptions;
  tui: Pick<TUI, "requestRender"> & {
    readonly terminal?: { readonly rows: number; readonly columns?: number };
  };
  done: () => void;
}

type SetupCursor = "actionCursor" | "importCursor" | "pathCursor";

export class McpSetupPanel implements Component {
  private screen: Screen = "actions";
  private actionCursor = 0;
  private importCursor = 0;
  private pathCursor = 0;
  private renderedItems: { screen: Screen; itemRows: ReadonlyMap<number, number> } | undefined;
  private renderedPageSize: number | undefined;
  private previewScroll: number | null = null;
  private lastPreviewScroll = 0;
  private previewMaxScroll = 0;
  private previewPageStep = 1;
  private renderedPreviewRange: { start: number; end: number } | undefined;
  private readonly selectedImports = new Set<ImportKind>();
  private readonly committedImports = new Set<ImportKind>();
  private busy = false;
  private closed = false;
  private actions: Action[];
  private notice: { text: string; tone: "success" | "warning" | "muted" } | null = null;
  private readonly tui: Pick<TUI, "requestRender"> & {
    readonly terminal?: { readonly rows: number; readonly columns?: number };
  };
  private readonly keys: PanelKeys;
  private readonly previewScrollUp: KeyId | null;
  private readonly previewScrollDown: KeyId | null;
  private inactivityTimeout: ReturnType<typeof setTimeout> | null = null;
  private static readonly INACTIVITY_MS = 60_000;

  private discovery: McpDiscoverySummary;
  private readonly callbacks: SetupPanelCallbacks;
  private readonly options: SetupPanelOptions;
  private readonly done: () => void;

  constructor(input: McpSetupPanelInput) {
    const { discovery, callbacks, options, tui, done } = input;
    this.discovery = discovery;
    this.actions = getSetupActions(discovery);
    this.callbacks = callbacks;
    this.options = options;
    this.done = done;
    this.tui = tui;
    this.keys = createPanelKeys(options.keybindings);
    this.previewScrollUp = this.previewScrollKey("ctrl+u", "ctrl+b");
    this.previewScrollDown = this.previewScrollKey("ctrl+d", "ctrl+f");
    for (const entry of discovery.imports) {
      this.selectedImports.add(entry.kind);
      this.committedImports.add(entry.kind);
    }
    this.resetInactivityTimeout();
  }

  private importSelectionsDirty(): boolean {
    if (this.selectedImports.size !== this.committedImports.size) {
      return true;
    }
    for (const kind of this.committedImports) {
      if (!this.selectedImports.has(kind)) {
        return true;
      }
    }
    return false;
  }

  private refreshDiscoveryAfterWrite(): void {
    const next = this.callbacks.refreshDiscovery?.();
    if (!next) {
      return;
    }
    const previousKinds = new Set(this.discovery.imports.map((entry) => entry.kind));
    const selected = this.getSelectedAction();
    this.discovery = next;
    this.actions = getSetupActions(next);
    const index = this.actions.findIndex(
      (action) => action.id === selected?.id && action.preset?.id === selected.preset?.id,
    );
    if (index >= 0) {
      this.actionCursor = index;
    } else {
      this.actionCursor = Math.max(0, Math.min(this.actionCursor, this.actions.length - 1));
      this.resetPreviewScroll();
    }
    this.importCursor = Math.max(0, Math.min(this.importCursor, next.imports.length - 1));
    this.pathCursor = Math.max(0, Math.min(this.pathCursor, getDetectedPaths(next).length - 1));
    this.renderedItems = undefined;
    const available = new Set(next.imports.map((entry) => entry.kind));
    for (const kind of this.selectedImports) {
      if (!available.has(kind)) {
        this.selectedImports.delete(kind);
      }
    }
    for (const kind of this.committedImports) {
      if (!available.has(kind)) {
        this.committedImports.delete(kind);
      }
    }
    for (const kind of available) {
      if (!previousKinds.has(kind)) {
        this.selectedImports.add(kind);
        this.committedImports.add(kind);
      }
    }
  }

  private shouldPauseInactivityTimeout(): boolean {
    return this.busy || this.importSelectionsDirty();
  }

  private resetInactivityTimeout(): void {
    if (this.closed) {
      return;
    }
    if (this.inactivityTimeout) {
      clearTimeout(this.inactivityTimeout);
      this.inactivityTimeout = null;
    }
    if (this.shouldPauseInactivityTimeout()) {
      return;
    }
    this.inactivityTimeout = setTimeout(() => {
      this.inactivityTimeout = null;
      if (this.shouldPauseInactivityTimeout()) {
        this.resetInactivityTimeout();
        return;
      }
      this.close();
    }, McpSetupPanel.INACTIVITY_MS);
  }

  private close(): void {
    if (!this.closed) {
      this.markClosed();
      this.done();
    }
  }

  dispose(): void {
    this.markClosed();
  }

  private markClosed(): void {
    this.closed = true;
    if (this.inactivityTimeout) {
      clearTimeout(this.inactivityTimeout);
      this.inactivityTimeout = null;
    }
  }

  private previewScrollKey(primary: KeyId, fallback: KeyId): KeyId | null {
    if (!this.keys.claimsKey(primary)) {
      return primary;
    }
    return this.keys.claimsKey(fallback) ? null : fallback;
  }

  private previewScrollHint(): string | null {
    const keys = [this.previewScrollUp, this.previewScrollDown].filter(
      (key): key is KeyId => key !== null,
    );
    return keys.length > 0 ? `${keys.join("/")} scroll` : null;
  }

  private getSelectedAction(): Action | undefined {
    return this.actions[this.actionCursor];
  }

  private resetPreviewScroll(): void {
    this.previewScroll = null;
  }

  private advanceReferencePreview(): void {
    if (this.previewMaxScroll <= 0) {
      return;
    }
    const base = this.previewScroll ?? this.lastPreviewScroll;
    this.previewScroll =
      base >= this.previewMaxScroll
        ? 0
        : Math.min(this.previewMaxScroll, base + this.previewPageStep);
  }

  private changeScreen(screen: Screen): void {
    this.screen = screen;
    this.renderedItems = undefined;
    this.renderedPageSize = undefined;
    this.renderedPreviewRange = undefined;
    this.resetPreviewScroll();
  }

  handleInput(data: string): void {
    if (this.closed) {
      return;
    }
    this.resetInactivityTimeout();
    if (!this.busy) {
      this.notice = null;
    }

    if (this.keys.quit(data)) {
      this.close();
      return;
    }

    if (this.keys.back(data)) {
      if (this.screen === "imports" || this.screen === "paths") {
        if (this.busy) {
          return;
        }
        this.changeScreen("actions");
        this.tui.requestRender();
        return;
      }
      this.close();
      return;
    }

    if (this.busy) {
      return;
    }

    if (this.screen === "imports") {
      this.handleImportsInput(data);
    } else if (this.screen === "paths") {
      this.handlePathsInput(data);
    } else {
      this.handleActionInput(data);
    }

    if (this.handlePreviewScrollInput(data)) {
      return;
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed) {
      return;
    }
    if (event.type === "wheel") {
      return this.handleMouseWheel(event);
    }
    return this.handleMouseClick(event);
  }

  private handleMouseWheel(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (
      this.renderedPreviewRange !== undefined &&
      event.y >= this.renderedPreviewRange.start &&
      event.y < this.renderedPreviewRange.end &&
      this.previewMaxScroll > 0
    ) {
      return this.scrollPreview(event.wheelDelta);
    }
    return this.handleWheel(event.wheelDelta);
  }

  private handleMouseClick(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (
      this.busy ||
      this.renderedItems?.screen !== this.screen ||
      event.button !== "left" ||
      (event.type !== "press" && event.type !== "click")
    ) {
      return undefined;
    }
    const index = this.renderedItems.itemRows.get(event.y);
    const active = this.activeList();
    if (index === undefined || index < 0 || index >= active.count) {
      return undefined;
    }
    this.resetInactivityTimeout();
    if (event.type === "press") {
      // Pi dispatches a component click after the component handles the press.
      return { handled: true, render: false };
    }
    return { handled: true, focus: true, render: this.selectItem(active.cursor, index) };
  }

  private handleWheel(wheelDelta: number | undefined): TuiMouseEventResult | undefined {
    if (this.closed) {
      return;
    }
    this.resetInactivityTimeout();
    if (this.busy || wheelDelta === undefined || wheelDelta === 0) {
      return { handled: true, render: false };
    }
    const { cursor, count } = this.activeList();
    const delta = wheelDelta < 0 ? -1 : 1;
    const index = Math.max(0, Math.min(count - 1, this[cursor] + delta));
    return { handled: true, render: this.selectItem(cursor, index) };
  }

  private handlePreviewScrollInput(data: string): boolean {
    if (this.previewMaxScroll <= 0) {
      return false;
    }
    let direction = 0;
    if (this.previewScrollUp !== null && matchesKey(data, this.previewScrollUp)) {
      direction = -1;
    } else if (this.previewScrollDown !== null && matchesKey(data, this.previewScrollDown)) {
      direction = 1;
    }
    if (direction === 0) {
      return false;
    }
    const base = this.previewScroll ?? this.lastPreviewScroll;
    const next = Math.max(
      0,
      Math.min(this.previewMaxScroll, base + direction * this.previewPageStep),
    );
    this.previewScroll = next;
    this.tui.requestRender();
    return true;
  }

  private scrollPreview(wheelDelta: number | undefined): TuiMouseEventResult | undefined {
    if (this.closed) {
      return;
    }
    this.resetInactivityTimeout();
    if (this.busy || wheelDelta === undefined || wheelDelta === 0 || this.previewMaxScroll <= 0) {
      return { handled: true, render: false };
    }
    const base = this.previewScroll ?? this.lastPreviewScroll;
    const delta = wheelDelta > 0 ? 1 : -1;
    const next = Math.max(0, Math.min(this.previewMaxScroll, base + delta));
    const changed = next !== this.lastPreviewScroll;
    this.previewScroll = next;
    return { handled: true, render: changed };
  }

  private activeList(): { cursor: SetupCursor; count: number } {
    if (this.screen === "imports") {
      return { cursor: "importCursor", count: this.discovery.imports.length };
    }
    if (this.screen === "paths") {
      return { cursor: "pathCursor", count: getDetectedPaths(this.discovery).length };
    }
    return { cursor: "actionCursor", count: this.actions.length };
  }

  private selectItem(cursor: SetupCursor, index: number): boolean {
    const changed = this[cursor] !== index;
    this[cursor] = index;
    if (changed && cursor === "actionCursor") {
      this.resetPreviewScroll();
    }
    return changed;
  }

  private pageSizeFor(defaultPageSize: number): number {
    return this.renderedItems?.screen === this.screen && this.renderedPageSize !== undefined
      ? this.renderedPageSize
      : defaultPageSize;
  }

  private handleActionInput(data: string): void {
    const actions = this.actions;
    const moved = this.moveListCursor(
      data,
      this.actionCursor,
      actions.length,
      this.pageSizeFor(COMPACT_ACTION_ROWS),
    );
    if (moved !== undefined) {
      if (moved !== this.actionCursor) {
        this.actionCursor = moved;
        this.resetPreviewScroll();
      }
      this.tui.requestRender();
      return;
    }
    if (this.keys.selectConfirm(data)) {
      const selected = this.getSelectedAction();
      if (selected) {
        this.runAction(selected).catch((error: unknown) => this.reportError(error));
      }
    }
  }

  private handleImportsInput(data: string): void {
    const imports = this.discovery.imports;
    const moved = this.moveListCursor(
      data,
      this.importCursor,
      imports.length,
      this.pageSizeFor(Math.max(1, imports.length - 1)),
    );
    if (moved !== undefined) {
      this.importCursor = moved;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "space")) {
      const current = imports[this.importCursor];
      if (!current) {
        return;
      }
      if (this.selectedImports.has(current.kind)) {
        this.selectedImports.delete(current.kind);
      } else {
        this.selectedImports.add(current.kind);
      }
      this.resetPreviewScroll();
      this.resetInactivityTimeout();
      this.tui.requestRender();
      return;
    }
    if (this.keys.selectConfirm(data)) {
      this.applySelectedImports().catch((error: unknown) => this.reportError(error));
    }
  }

  private handlePathsInput(data: string): void {
    const paths = getDetectedPaths(this.discovery);
    const moved = this.moveListCursor(
      data,
      this.pathCursor,
      paths.length,
      this.pageSizeFor(Math.max(1, paths.length - 1)),
    );
    if (moved !== undefined) {
      this.pathCursor = moved;
      this.tui.requestRender();
      return;
    }
    if (this.keys.selectConfirm(data)) {
      const selected = paths[this.pathCursor];
      if (selected === undefined || selected.length === 0) {
        return;
      }
      this.runBusy(async () => {
        await this.callbacks.openPath(selected);
        if (this.closed) {
          return;
        }
        this.notice = { text: `Opened ${selected}`, tone: "success" };
      }).catch((error: unknown) => this.reportError(error));
    }
  }

  private moveListCursor(
    data: string,
    cursor: number,
    count: number,
    pageSize: number,
  ): number | undefined {
    if (this.keys.selectUp(data)) {
      return Math.max(0, Math.min(count - 1, cursor - 1));
    }
    if (this.keys.selectDown(data)) {
      return Math.max(0, Math.min(count - 1, cursor + 1));
    }
    return this.keys.selectPage(data, cursor, count, pageSize);
  }

  private async runAction(action: Action): Promise<void> {
    if (action.id === "adopt-imports") {
      this.changeScreen("imports");
      this.importCursor = 0;
      this.tui.requestRender();
      return;
    }
    if (action.id === "open-paths") {
      this.changeScreen("paths");
      this.pathCursor = 0;
      this.tui.requestRender();
      return;
    }
    if (action.id === "view-example" || action.id === "show-precedence") {
      this.advanceReferencePreview();
      this.tui.requestRender();
      return;
    }
    if (action.id === "scaffold-project") {
      await this.runBusy(async () => {
        const result = await this.callbacks.scaffoldProjectConfig();
        if (this.closed) {
          return;
        }
        this.callbacks.markSetupCompleted();
        this.refreshDiscoveryAfterWrite();
        this.notice = {
          text: `Wrote starter config to ${result.path}. Pi will reload after this panel closes.`,
          tone: "success",
        };
      });
      return;
    }
    if (action.id === "add-repoprompt") {
      await this.runBusy(async () => {
        const result = await this.callbacks.addRepoPrompt();
        if (this.closed) {
          return;
        }
        this.callbacks.markSetupCompleted();
        this.refreshDiscoveryAfterWrite();
        this.notice = {
          text: `Added ${result.serverName} to ${result.path}. Pi will reload after this panel closes.`,
          tone: "success",
        };
      });
      return;
    }
    if (action.id === "add-known-server" && action.preset) {
      const preset = action.preset;
      await this.runBusy(async () => {
        const result = await this.callbacks.addKnownServer(preset);
        if (this.closed) {
          return;
        }
        this.callbacks.markSetupCompleted();
        this.refreshDiscoveryAfterWrite();
        this.notice = {
          text: `Added ${result.serverName} to ${result.path}. Pi will reload after this panel closes.`,
          tone: "success",
        };
      });
      return;
    }
    if (action.id === "close") {
      this.close();
    }
  }

  private async applySelectedImports(): Promise<void> {
    const selected = this.discovery.imports
      .filter((entry) => this.selectedImports.has(entry.kind))
      .map((entry) => entry.kind);
    if (selected.length === 0) {
      this.notice = { text: "Select at least one compatibility import first.", tone: "warning" };
      this.tui.requestRender();
      return;
    }

    await this.runBusy(async () => {
      const result = await this.callbacks.adoptImports(selected);
      if (this.closed) {
        return;
      }
      this.callbacks.markSetupCompleted();
      this.notice =
        result.added.length > 0
          ? {
              text: `Added ${result.added.join(", ")} to ${result.path}. Pi will reload after this panel closes.`,
              tone: "success",
            }
          : { text: `No changes needed in ${result.path}.`, tone: "muted" };
      this.committedImports.clear();
      for (const kind of selected) {
        this.committedImports.add(kind);
      }
      this.changeScreen("actions");
      this.refreshDiscoveryAfterWrite();
    });
  }

  private reportError(error: unknown): void {
    if (this.closed) {
      return;
    }
    this.notice = { text: error instanceof Error ? error.message : String(error), tone: "warning" };
    this.tui.requestRender();
  }

  private async runBusy(fn: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.resetInactivityTimeout();
    this.notice = { text: "Working...", tone: "muted" };
    this.tui.requestRender();
    try {
      await fn();
    } catch (error) {
      if (this.closed) {
        return;
      }
      this.notice = {
        text: error instanceof Error ? error.message : String(error),
        tone: "warning",
      };
    } finally {
      this.busy = false;
      if (!this.closed) {
        this.resetInactivityTimeout();
        this.tui.requestRender();
      }
    }
  }

  render(width: number): string[] {
    const rendered = new SetupView({
      keyLabels: this.keys.labels(),
      discovery: this.discovery,
      actions: this.actions,
      callbacks: this.callbacks,
      options: this.options,
      screen: this.screen,
      actionCursor: this.actionCursor,
      importCursor: this.importCursor,
      pathCursor: this.pathCursor,
      selectedImports: this.selectedImports,
      notice: this.notice,
      previewScroll: this.previewScroll,
      previewScrollHint: this.previewScrollHint(),
      ...(this.tui.terminal?.rows !== undefined ? { maxRows: this.tui.terminal.rows } : {}),
    }).render(width);
    this.renderedItems = { screen: this.screen, itemRows: rendered.itemRows };
    this.renderedPageSize = rendered.pageSize;
    this.renderedPreviewRange = rendered.previewRange;
    this.lastPreviewScroll = rendered.previewScroll;
    this.previewMaxScroll = rendered.previewMaxScroll;
    this.previewPageStep = rendered.previewPageStep;
    return rendered.lines;
  }

  invalidate(): void {
    // The hit targets are replaced along with the lines on the next render.
  }
}

export function createMcpSetupPanel(input: McpSetupPanelInput): McpSetupPanel {
  return new McpSetupPanel(input);
}
