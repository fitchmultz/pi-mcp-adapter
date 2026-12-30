import {
  Input,
  matchesKey,
  type Component,
  type Focusable,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { createPanelKeys, type PanelKeybindings, type PanelKeys } from "./panel-keys.ts";
import type { McpConfig, McpPanelCallbacks, McpPanelResult, ServerProvenance } from "./types.ts";
import type { MetadataCache, ServerCacheEntry } from "./metadata-cache.ts";
import { PanelConnections } from "./mcp-panel-connections.ts";
import {
  type PanelServer,
  buildPanelServers,
  buildVisibleItems,
  type VisibleItem,
} from "./mcp-panel-model.ts";
import {
  type BracketedPasteState,
  createPanelStyler,
  sanitizeBracketedPaste,
  sanitizeDisplayText,
  type PanelThemeInput,
} from "./mcp-panel-text.ts";
import { PANEL_PAGE_SIZE, PanelView } from "./mcp-panel-view.ts";

interface McpPanelInput {
  config: McpConfig;
  cache: MetadataCache | null;
  provenance: Map<string, ServerProvenance>;
  callbacks: McpPanelCallbacks;
  tui: Pick<TUI, "requestRender"> & {
    readonly terminal?: { readonly rows: number; readonly columns?: number };
  };
  done: (result: McpPanelResult) => void;
  options?: {
    noticeLines?: string[];
    authOnly?: boolean;
    keybindings?: PanelKeybindings;
    theme?: PanelThemeInput;
  };
}

/**
 * What the next keypress edits. Name filtering is orthogonal: it stays applied while browsing and
 * while searching descriptions.
 */
type PanelInputMode =
  | { kind: "browse" }
  | { kind: "description-search" }
  | { kind: "confirm-discard"; selected: number };

class McpPanel implements Component, Focusable {
  private readonly noticeLines: string[];
  private readonly servers: PanelServer[];
  private readonly nameInput: Input;
  private readonly descInput: Input;
  private readonly inputPasteState = new WeakMap<Input, BracketedPasteState>();
  private cursorIndex = 0;
  private mode: PanelInputMode = { kind: "browse" };
  private _focused = false;
  private dirty = false;
  private phase: "open" | "closing" | "disposed" = "open";
  private importNotice: string | null = null;
  private inactivityTimeout: ReturnType<typeof setTimeout> | null = null;
  private visibleItems: VisibleItem[] = [];
  private itemRows: ReadonlyMap<number, number> | undefined;
  private pageSize = PANEL_PAGE_SIZE;
  private readonly authOnly: boolean;
  private readonly keys: PanelKeys;
  private readonly theme: PanelThemeInput | undefined;
  private readonly tui: Pick<TUI, "requestRender"> & {
    readonly terminal?: { readonly rows: number; readonly columns?: number };
  };

  private static readonly INACTIVITY_MS = 60_000;

  private readonly connections: PanelConnections;
  private readonly done: (result: McpPanelResult) => void;

  constructor(input: McpPanelInput) {
    const { config, cache, provenance, callbacks, tui, done, options = {} } = input;
    this.connections = new PanelConnections({
      callbacks,
      tui,
      refreshTools: (server, entry) => this.rebuildServerTools(server, entry),
      onBusyChange: () => this.resetInactivityTimeout(),
    });
    this.done = done;
    this.noticeLines = options.noticeLines ?? [];
    this.authOnly = options.authOnly === true;
    this.keys = createPanelKeys(options.keybindings);
    this.theme = options.theme;
    this.tui = tui;
    const styler = createPanelStyler(this.theme);
    const searchIcon = styler.border("◎");
    this.nameInput = new Input({
      prompt: `${searchIcon}  `,
      placeholder: "search...",
      placeholderStyle: (text) => styler.placeholder(text),
    });
    this.descInput = new Input({
      prompt: `${searchIcon}  ${styler.needsAuth("desc:")} `,
    });

    this.servers = buildPanelServers({
      config,
      cache,
      provenance,
      callbacks,
      authOnly: this.authOnly,
    });
    this.rebuildVisibleItems();
    this.resetInactivityTimeout();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncInputFocus();
  }

  private syncInputFocus(): void {
    const active = this._focused && this.phase === "open";
    this.nameInput.focused = active && this.mode.kind === "browse";
    this.descInput.focused = active && this.mode.kind === "description-search";
  }

  private setMode(mode: PanelInputMode): void {
    this.mode = mode;
    this.syncInputFocus();
  }

  private shouldPauseInactivityTimeout(): boolean {
    return this.dirty || this.connections.hasInFlight();
  }

  private resetInactivityTimeout(): void {
    if (this.inactivityTimeout) {
      clearTimeout(this.inactivityTimeout);
      this.inactivityTimeout = null;
    }
    if (this.phase !== "open" || this.shouldPauseInactivityTimeout()) {
      return;
    }
    this.inactivityTimeout = setTimeout(() => {
      if (this.phase === "open" && !this.shouldPauseInactivityTimeout()) {
        this.closeCancelled();
      }
    }, McpPanel.INACTIVITY_MS);
  }

  private cleanup(): void {
    this.connections.dispose();
    if (this.inactivityTimeout) {
      clearTimeout(this.inactivityTimeout);
      this.inactivityTimeout = null;
    }
  }

  private rebuildVisibleItems(): void {
    this.visibleItems = buildVisibleItems({
      servers: this.servers,
      descSearchActive: this.mode.kind === "description-search",
      descQuery: this.descInput.getValue(),
      nameQuery: this.nameInput.getValue(),
      authOnly: this.authOnly,
    });
  }

  private updateDirty(): void {
    this.dirty = this.servers.some((s) =>
      s.data.tools.some((t) => !t.exposureLocked && t.isDirect !== t.wasDirect),
    );
    this.resetInactivityTimeout();
  }

  private buildResult(): McpPanelResult {
    const changes = new Map<string, true | string[] | false>();
    for (const server of this.servers) {
      const unlocked = server.data.tools.filter((t) => !t.exposureLocked);
      const changed = unlocked.some((t) => t.isDirect !== t.wasDirect);
      if (!changed) {
        continue;
      }
      const directTools = unlocked.filter((t) => t.isDirect);
      if (
        unlocked.length === server.data.tools.length &&
        directTools.length === server.data.tools.length &&
        server.data.tools.length > 0
      ) {
        changes.set(server.data.name, true);
      } else if (directTools.length === 0) {
        changes.set(server.data.name, false);
      } else {
        changes.set(
          server.data.name,
          directTools.map((t) => t.name),
        );
      }
    }
    return { changes, cancelled: false };
  }

  handleInput(data: string): void {
    if (this.phase !== "open") {
      return;
    }
    this.resetInactivityTimeout();
    this.importNotice = null;
    if (!this.connections.hasInFlight()) {
      this.connections.notice = null;
    }
    if (this.keys.quit(data)) {
      this.closeCancelled();
      return;
    }
    if (this.mode.kind === "confirm-discard") {
      this.handleDiscardInput(data);
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      this.complete(this.buildResult());
      return;
    }
    if (this.mode.kind === "description-search") {
      this.handleDescriptionInput(data);
      return;
    }
    this.handleBrowseInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      return this.handleWheel(event.wheelDelta);
    }

    if (
      !this.canNavigate ||
      event.button !== "left" ||
      (event.type !== "press" && event.type !== "click")
    ) {
      return undefined;
    }
    const index = this.itemRows?.get(event.y);
    if (index === undefined || index < 0 || index >= this.visibleItems.length) {
      return undefined;
    }
    this.resetInactivityTimeout();
    if (event.type === "press") {
      // Pi dispatches a component click after the component handles the press.
      return { handled: true, render: false };
    }
    const changed = this.cursorIndex !== index;
    this.cursorIndex = index;
    return { handled: true, focus: true, render: changed };
  }

  private get canNavigate(): boolean {
    return this.phase === "open" && this.mode.kind !== "confirm-discard";
  }

  private handleWheel(wheelDelta: number | undefined): TuiMouseEventResult {
    this.resetInactivityTimeout();
    const previous = this.cursorIndex;
    if (this.canNavigate && wheelDelta !== undefined && wheelDelta !== 0) {
      this.moveCursor(wheelDelta < 0 ? -1 : 1);
    }
    return { handled: true, render: this.cursorIndex !== previous };
  }

  private closeCancelled(): void {
    this.complete({ cancelled: true, changes: new Map() });
  }

  private complete(result: McpPanelResult): void {
    if (this.phase !== "open") {
      return;
    }
    this.phase = "closing";
    this.syncInputFocus();
    this.cleanup();
    this.done(result);
  }
  private refreshSelection(): void {
    this.rebuildVisibleItems();
    this.itemRows = undefined;
    this.cursorIndex = Math.min(this.cursorIndex, Math.max(0, this.visibleItems.length - 1));
  }
  private handleNavigation(data: string): boolean {
    if (this.keys.selectUp(data)) {
      this.moveCursor(-1);
      return true;
    }
    if (this.keys.selectDown(data)) {
      this.moveCursor(1);
      return true;
    }
    const paged = this.keys.selectPage(
      data,
      this.cursorIndex,
      this.visibleItems.length,
      this.pageSize,
    );
    if (paged !== undefined) {
      this.cursorIndex = paged;
      return true;
    }
    return false;
  }
  private forwardInput(input: Input, data: string): void {
    const previous = input.getValue();
    let pasteState = this.inputPasteState.get(input);
    if (!pasteState) {
      pasteState = { inPaste: false };
      this.inputPasteState.set(input, pasteState);
    }
    input.handleInput(sanitizeBracketedPaste(data, pasteState));
    if (input.getValue() !== previous) {
      this.refreshSelection();
    }
  }
  private handleDescriptionInput(data: string): void {
    if (this.keys.back(data) || this.keys.selectConfirm(data)) {
      this.descInput.setValue("");
      this.setMode({ kind: "browse" });
      this.refreshSelection();
      return;
    }
    if (this.handleNavigation(data)) {
      return;
    }
    if (matchesKey(data, "space")) {
      // Toggle even while in desc search
      const item = this.visibleItems[this.cursorIndex];
      if (item) {
        this.toggleItem(item);
      }
      return;
    }
    this.forwardInput(this.descInput, data);
  }
  private handleBrowseInput(data: string): void {
    if (this.keys.back(data)) {
      this.handleBack();
      return;
    }
    if (this.handleNavigation(data)) {
      return;
    }
    if (matchesKey(data, "space")) {
      const item = this.visibleItems[this.cursorIndex];
      if (item && !this.authOnly) {
        this.toggleItem(item);
      }
      return;
    }
    if (this.keys.selectConfirm(data)) {
      this.confirmSelection();
      return;
    }
    if (this.handleBrowseAction(data)) {
      return;
    }
    this.forwardInput(this.nameInput, data);
  }
  private handleBack(): void {
    if (this.nameInput.getValue().length > 0) {
      this.nameInput.setValue("");
      this.refreshSelection();
      return;
    }
    if (this.dirty) {
      this.setMode({ kind: "confirm-discard", selected: 1 });
      return;
    }
    this.closeCancelled();
  }
  private isServerLocked(server: PanelServer): boolean {
    return server.data.connectionStatus === "disabled";
  }

  private confirmSelection(): void {
    const item = this.visibleItems[this.cursorIndex];
    const server = item ? this.servers[item.serverIndex] : undefined;
    if (!item || !server || this.isServerLocked(server)) {
      return;
    }
    if (item.type === "server") {
      if (this.authOnly || server.data.connectionStatus === "needs-auth") {
        this.connections.authenticate(server);
        return;
      }
      server.data.expanded = !server.data.expanded;
      this.refreshSelection();
      return;
    }
    if (item.toolIndex !== undefined) {
      this.toggleTool(item.serverIndex, item.toolIndex);
      this.updateDirty();
    }
  }
  private copySelectedError(): void {
    const item = this.visibleItems[this.cursorIndex];
    const server = item === undefined ? undefined : this.servers[item.serverIndex];
    if (server) {
      this.connections.copyError(server);
    }
  }

  private handleBrowseAction(data: string): boolean {
    if (matchesKey(data, "ctrl+a")) {
      this.authenticateSelectedServer();
      return true;
    }
    if (matchesKey(data, "ctrl+r")) {
      this.reconnectSelectedServer();
      return true;
    }
    if (matchesKey(data, "ctrl+y")) {
      this.copySelectedError();
      return true;
    }
    if (matchesKey(data, "?")) {
      if (!this.authOnly) {
        this.descInput.setValue("");
        this.setMode({ kind: "description-search" });
        this.refreshSelection();
      }
      return true;
    }
    return false;
  }

  private selectedServer(): PanelServer | undefined {
    const item = this.visibleItems[this.cursorIndex];
    return item === undefined ? undefined : this.servers[item.serverIndex];
  }

  private reconnectSelectedServer(): void {
    const server = this.selectedServer();
    if (server) {
      this.connections.reconnect(server);
    }
  }

  private authenticateSelectedServer(): void {
    const server = this.selectedServer();
    if (server) {
      this.connections.authenticate(server);
    }
  }

  private toggleTool(serverIndex: number, toolIndex: number): void {
    const server = this.servers[serverIndex];
    const tool = server?.data.tools[toolIndex];
    if (!tool) {
      return;
    }
    if (tool.exposureLocked) {
      this.importNotice = `${sanitizeDisplayText(tool.name)} exposure is locked by toolExposure config.`;
      return;
    }
    tool.isDirect = !tool.isDirect;
    if (tool.isDirect && server.data.source === "import") {
      this.importNotice = "Only tool selections save to Pi config.";
    }
  }

  private toggleItem(item: VisibleItem): void {
    if (this.authOnly) {
      return;
    }
    const server = this.servers[item.serverIndex];
    if (!server || server.data.connectionStatus === "disabled") {
      return;
    }
    if (item.type === "server") {
      const unlocked = server.data.tools.filter((t) => !t.exposureLocked);
      if (unlocked.length === 0) {
        if (server.data.tools.length > 0) {
          this.importNotice = `All tools on ${sanitizeDisplayText(server.data.name)} are locked by toolExposure config.`;
        }
        return;
      }
      const newState = !unlocked.every((t) => t.isDirect);
      if (server.data.source === "import" && newState) {
        this.importNotice = "Only tool selections save to Pi config.";
      }
      for (const t of unlocked) {
        t.isDirect = newState;
      }
    } else if (item.toolIndex !== undefined) {
      this.toggleTool(item.serverIndex, item.toolIndex);
    }
    this.updateDirty();
  }

  private handleDiscardInput(data: string): void {
    if (this.mode.kind !== "confirm-discard") {
      return;
    }
    if (this.keys.back(data) || data.toLowerCase() === "n") {
      this.setMode({ kind: "browse" });
      return;
    }
    if (this.keys.selectConfirm(data)) {
      if (this.mode.selected === 0) {
        this.closeCancelled();
      } else {
        this.complete(this.buildResult());
      }
      return;
    }
    if (data.toLowerCase() === "y") {
      this.closeCancelled();
      return;
    }
    this.handleDiscardNavigation(data);
  }

  private handleDiscardNavigation(data: string): void {
    if (this.mode.kind !== "confirm-discard") {
      return;
    }
    if (matchesKey(data, "left") || matchesKey(data, "right") || matchesKey(data, "tab")) {
      this.setMode({ kind: "confirm-discard", selected: this.mode.selected === 0 ? 1 : 0 });
    }
  }

  private moveCursor(delta: number): void {
    if (this.visibleItems.length === 0) {
      return;
    }
    this.cursorIndex = Math.max(
      0,
      Math.min(this.visibleItems.length - 1, this.cursorIndex + delta),
    );
  }

  private rebuildServerTools(server: PanelServer, entry: ServerCacheEntry): void {
    const previous = this.visibleItems[this.cursorIndex];
    const previousToolName =
      previous?.type === "tool" && previous.toolIndex !== undefined
        ? this.servers[previous.serverIndex]?.data.tools[previous.toolIndex]?.name
        : undefined;
    server.rebuildTools(entry);
    this.rebuildVisibleItems();
    this.itemRows = undefined;
    this.restoreSelectionAfterRebuild(previous, previousToolName);
    this.updateDirty();
  }

  private restoreSelectionAfterRebuild(
    previous: VisibleItem | undefined,
    previousToolName: string | undefined,
  ): void {
    if (previous === undefined) {
      this.refreshSelection();
      return;
    }
    if (previous.type === "tool" && previousToolName !== undefined) {
      const toolItem = this.visibleItems.findIndex(
        (item) =>
          item.type === "tool" &&
          item.serverIndex === previous.serverIndex &&
          item.toolIndex !== undefined &&
          this.servers[item.serverIndex]?.data.tools[item.toolIndex]?.name === previousToolName,
      );
      if (toolItem >= 0) {
        this.cursorIndex = toolItem;
        return;
      }
    }
    const serverItem = this.visibleItems.findIndex(
      (item) => item.type === "server" && item.serverIndex === previous.serverIndex,
    );
    if (serverItem >= 0) {
      this.cursorIndex = serverItem;
      return;
    }
    this.cursorIndex = Math.min(this.cursorIndex, Math.max(0, this.visibleItems.length - 1));
  }

  render(width: number): string[] {
    const searchWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width) - 4) : 1;
    const searchLines: string[] = [];
    if (this.mode.kind === "description-search") {
      if (this.nameInput.getValue().length > 0) {
        const [nameLine = ""] = this.nameInput.render(searchWidth);
        searchLines.push(nameLine);
      }
      const [descLine = ""] = this.descInput.render(searchWidth);
      searchLines.push(descLine);
    } else {
      const [searchLine = ""] = this.nameInput.render(searchWidth);
      searchLines.push(searchLine);
    }
    const { lines, itemRows, pageSize } = new PanelView({
      keyLabels: this.keys.labels(),
      servers: this.servers.map((server) => server.data),
      visibleItems: this.visibleItems,
      cursorIndex: this.cursorIndex,
      noticeLines: this.noticeLines,
      authOnly: this.authOnly,
      searchLines,
      descriptionSearchActive: this.mode.kind === "description-search",
      importNotice: this.importNotice,
      authNotice: this.connections.notice,
      authInFlight: this.connections.inFlight,
      confirmingDiscard: this.mode.kind === "confirm-discard",
      discardSelected: this.mode.kind === "confirm-discard" ? this.mode.selected : 1,
      dirty: this.dirty,
      ...(this.theme !== undefined ? { theme: this.theme } : {}),
    }).render(width, this.tui.terminal?.rows);
    this.itemRows = itemRows;
    this.pageSize = pageSize;
    return lines;
  }
  invalidate(): void {
    this.nameInput.invalidate();
    this.descInput.invalidate();
  }

  /** Pi owns this panel; disposal releases its inactivity timer even without an answer. */
  dispose(): void {
    this.phase = "disposed";
    this.syncInputFocus();
    this.cleanup();
  }
}

export function createMcpPanel(input: McpPanelInput): McpPanel {
  return new McpPanel(input);
}
