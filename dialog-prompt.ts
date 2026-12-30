import { abortable } from "./abort.ts";
import { uniqueAction, uniqueLabels } from "./elicitation-form-values.ts";
import { sanitizeTerminalDisplayText, sanitizeTerminalText } from "./utils.ts";

export type DialogBlockedKind = "permission" | "question" | "auth";
export type DialogBlockedStatus = { kind: DialogBlockedKind; message: string };

type DialogKeybinding =
  | "tui.select.up"
  | "tui.select.down"
  | "tui.select.pageUp"
  | "tui.select.pageDown"
  | "tui.select.confirm"
  | "tui.select.cancel";

export interface DialogKeybindings {
  matches?: (data: string, keybinding: DialogKeybinding) => boolean;
  getKeys?: (action: DialogKeybinding) => readonly string[];
}

export interface DialogComponent {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  invalidate: () => void;
  dispose?: () => void;
}

export type DialogTui = {
  terminal?: { rows?: number };
  requestRender?: () => void;
};

type DialogCustomOptions = {
  overlay?: boolean;
  overlayOptions?: { anchor?: "center"; width?: number };
  blocked?: DialogBlockedStatus;
};

export type DialogCustomFn = <T>(
  factory: (
    tui: DialogTui,
    theme: unknown,
    keybindings: DialogKeybindings,
    done: (result: T) => void,
  ) => DialogComponent | Promise<DialogComponent>,
  options?: DialogCustomOptions,
) => Promise<T>;

export type DialogSelectFn = (
  title: string,
  options: string[],
  opts?: { signal?: AbortSignal; timeout?: number },
) => Promise<string | undefined>;

export interface DialogUI {
  select: DialogSelectFn;
  custom?: DialogCustomFn;
}

export type DialogSelectOptions = {
  title: string;
  body?: string | undefined;
  actions: readonly string[];
  initialIndex?: number | undefined;
  signal?: AbortSignal | undefined;
  blocked?: DialogBlockedStatus | undefined;
};
export type DialogMultiSelectOptions = Omit<DialogSelectOptions, "actions" | "initialIndex"> & {
  choices: readonly { value: string; label: string }[];
  initialSelected?: readonly string[] | undefined;
};
type Range = { start: number; end: number };
type Input = DialogSelectOptions | DialogMultiSelectOptions;
type Done = (value: string | string[] | undefined) => void;
type DialogTuiKeyId =
  | "escape"
  | "ctrl+c"
  | "enter"
  | "space"
  | "up"
  | "down"
  | "pageUp"
  | "pageDown"
  | "["
  | "]"
  | "j"
  | "k"
  | "x"
  | "tab";
type DialogTuiApi = {
  Key: {
    readonly escape: "escape";
    readonly enter: "enter";
    readonly space: "space";
    readonly up: "up";
    readonly down: "down";
    readonly pageUp: "pageUp";
    readonly pageDown: "pageDown";
    readonly leftbracket: "[";
    readonly rightbracket: "]";
  };
  matchesKey: (data: string, keyId: DialogTuiKeyId) => boolean;
  truncateToWidth: (text: string, maxWidth: number, ellipsis?: string, pad?: boolean) => string;
  visibleWidth: (text: string) => number;
  wrapTextWithAnsi: (text: string, width: number) => string[];
};
type DialogAction =
  | { kind: "cancel" }
  | { kind: "confirm" }
  | { kind: "page"; delta: -1 | 1 }
  | { kind: "move"; delta: -1 | 1 };
const CONFIGURED_SELECT_ACTIONS: readonly (readonly [DialogKeybinding, DialogAction])[] = [
  ["tui.select.cancel", { kind: "cancel" }],
  ["tui.select.confirm", { kind: "confirm" }],
  ["tui.select.up", { kind: "move", delta: -1 }],
  ["tui.select.down", { kind: "move", delta: 1 }],
  ["tui.select.pageUp", { kind: "page", delta: -1 }],
  ["tui.select.pageDown", { kind: "page", delta: 1 }],
];
const KEY_LABELS: Readonly<Record<string, string>> = {
  enter: "Enter",
  escape: "Esc",
  up: "↑",
  down: "↓",
  pageUp: "PgUp",
  pageDown: "PgDn",
};
type KeyLabelState = {
  labels: Partial<Record<DialogKeybinding, string>>;
  claimed: ReadonlySet<string>;
};
function activeKeyLabels(keybindings: DialogKeybindings | undefined): KeyLabelState | undefined {
  if (keybindings === undefined || typeof keybindings.getKeys !== "function") {
    return undefined;
  }
  const claimed = new Set<string>();
  const labels: Partial<Record<DialogKeybinding, string>> = {};
  for (const [action] of CONFIGURED_SELECT_ACTIONS) {
    const keys = keybindings.getKeys(action);
    const key = keys.find((candidate) => !claimed.has(candidate));
    if (key !== undefined) {
      labels[action] = KEY_LABELS[key] ?? key;
    }
    for (const bound of keys) {
      claimed.add(bound);
    }
  }
  return { labels, claimed };
}
function activeKeyLabel(
  state: KeyLabelState | undefined,
  action: DialogKeybinding,
  fallback: string,
): string | undefined {
  if (state === undefined) {
    return fallback;
  }
  return state.labels[action];
}
function joinKeyLabels(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) {
    return second;
  }
  return second === undefined ? first : `${first}/${second}`;
}
function navigationKeyLabel(state: KeyLabelState | undefined): string | undefined {
  const up = activeKeyLabel(state, "tui.select.up", "↑");
  const down = activeKeyLabel(state, "tui.select.down", "↓");
  return up === "↑" && down === "↓" ? "↑↓" : joinKeyLabels(up, down);
}
function pagingKeyLabel(state: KeyLabelState | undefined): string | undefined {
  const pageUp = activeKeyLabel(state, "tui.select.pageUp", "PgUp");
  const pageDown = activeKeyLabel(state, "tui.select.pageDown", "PgDn");
  return pageUp === "PgUp" && pageDown === "PgDn" ? "PgUp/Dn" : joinKeyLabels(pageUp, pageDown);
}
const EMPTY_CLAIMED: ReadonlySet<string> = new Set();
const TOGGLE_LABELS: Readonly<Record<"space" | "x" | "tab", string>> = {
  space: "Space",
  x: "x",
  tab: "Tab",
};
function resolveToggleKey(
  state: KeyLabelState | undefined,
): { key: "space" | "x" | "tab"; label: string } | undefined {
  const claimed = state?.claimed ?? EMPTY_CLAIMED;
  const toggleKey = (["space", "x", "tab"] as const).find((k) => !claimed.has(k));
  return toggleKey === undefined ? undefined : { key: toggleKey, label: TOGGLE_LABELS[toggleKey] };
}
const NO_DIALOG = Symbol();
const dash = (n: number): string => "─".repeat(Math.max(0, n));
const topBorder = (api: DialogTuiApi, w: number, label: string): string =>
  api.truncateToWidth(`┌─${label}${dash(w - 4 - api.visibleWidth(label))}─┐`, w, "", true);
function pagingHintLabel(
  body: boolean,
  opt: boolean,
  paging: string | undefined,
): string | undefined {
  if (paging === undefined) {
    return undefined;
  }
  if (body && opt) {
    return `${paging} Choices`;
  }
  if (body) {
    return `${paging} Scroll`;
  }
  return opt ? `${paging} Choices` : undefined;
}
function footerLines(
  api: DialogTuiApi,
  inner: number,
  multi: boolean,
  body: boolean,
  opt: boolean,
  max: number,
  keys: {
    confirm: string | undefined;
    cancel: string | undefined;
    navigation: string | undefined;
    paging: string | undefined;
    toggle: string | undefined;
  },
) {
  const labels: string[] = [];
  if (body && opt) {
    labels.push("[/] Text");
  }
  const pagingHint = pagingHintLabel(body, opt, keys.paging);
  if (pagingHint !== undefined) {
    labels.push(pagingHint);
  }
  const sep = inner < 36 ? " " : "  ";
  const pack = (tokens: readonly string[]): string[] => {
    const lines: string[] = [];
    for (const token of tokens) {
      const last = lines.at(-1);
      if (last !== undefined && api.visibleWidth(`${last}${sep}${token}`) <= inner) {
        lines[lines.length - 1] = `${last}${sep}${token}`;
      } else {
        lines.push(token);
      }
    }
    return lines;
  };
  const essential = [
    ...(multi && keys.toggle !== undefined ? [keys.toggle] : []),
    ...(keys.confirm === undefined ? [] : [keys.confirm]),
    ...(keys.cancel === undefined ? [] : [keys.cancel]),
  ];
  const hints = [...(keys.navigation === undefined ? [] : [keys.navigation]), ...labels];
  const lines = pack([...hints, ...essential]);
  const packed = lines.length <= max ? lines : pack([...essential, ...hints]);
  return max === 1
    ? [api.truncateToWidth(packed[0] ?? "", inner, "…", true)]
    : packed.slice(0, max);
}
const allocate = (bodyLen: number, optLen: number, available: number) => {
  const minOpt = Math.min(optLen, 3, Math.max(1, available - 1));
  let bodyView = Math.min(bodyLen, Math.max(0, available - minOpt));
  if (available >= 10 && bodyLen > bodyView && optLen > minOpt) {
    bodyView = Math.min(bodyView, Math.floor(available / 2));
  }
  const optView = Math.min(optLen, Math.max(0, available - bodyView));
  return { bodyView: Math.min(bodyLen, Math.max(0, available - optView)), optView };
};
const OVERLAY: DialogCustomOptions = {
  overlay: true,
  overlayOptions: { anchor: "center", width: 84 },
};
const max1 = (v: number): number => Math.max(1, v);
const clampMax = (v: number, max: number): number => Math.min(Math.max(v, 0), Math.max(0, max));
const displayText = (t: string): string => sanitizeTerminalDisplayText(t.replace(/\r\n?/g, "\n"));
const dialogText = (o: Input): string =>
  displayText(o.body === undefined || o.body === "" ? o.title : `${o.title}\n\n${o.body}`);
const alignOpt = (range: Range | undefined, opt: number, view: number, max: number): number => {
  if (range === undefined) {
    return clampMax(opt, max);
  }
  const end = opt + view;
  const fits = range.end - range.start <= view;
  if (fits && range.start < opt) {
    return clampMax(range.start, max);
  }
  if (fits && range.end > end) {
    return clampMax(range.end - view, max);
  }
  return clampMax(range.start >= end || (!fits && range.end <= opt) ? range.start : opt, max);
};
async function loadDialogTuiApi(): Promise<DialogTuiApi> {
  const tui = await import("@earendil-works/pi-tui");
  return {
    Key: tui.Key,
    matchesKey: tui.matchesKey,
    truncateToWidth: tui.truncateToWidth,
    visibleWidth: tui.visibleWidth,
    wrapTextWithAnsi: tui.wrapTextWithAnsi,
  };
}
class DialogPromptComponent implements DialogComponent {
  private readonly core: {
    tui: DialogTui;
    api: DialogTuiApi;
    keybindings: DialogKeybindings | undefined;
    input: Input;
    multi: boolean;
    done: Done;
  };
  private readonly options: readonly { value: string; label: string }[];
  private readonly titleText: string;
  private readonly bodyText: string;
  private readonly sanitizedLabels: readonly string[];
  private readonly selected: Set<string>;
  private readonly onAbort = () => this.finish(undefined);
  private readonly pos = { cursor: 0, body: 0, opt: 0, settled: false };
  private view = { bodyLines: 0, bodyViewport: 0, optView: 1 };
  private wrapped:
    | {
        inner: number;
        fullTitle: string[];
        fullBody: string[];
        lines: string[];
        ranges: Range[];
      }
    | undefined;
  constructor(
    tui: DialogTui,
    api: DialogTuiApi,
    keybindings: DialogKeybindings | undefined,
    input: Input,
    multi: boolean,
    done: Done,
  ) {
    this.core = { tui, api, keybindings, input, multi, done };
    this.titleText = displayText(input.title);
    this.bodyText = "body" in input ? displayText(input.body ?? "") : "";
    this.options =
      "actions" in input
        ? input.actions.map((value) => ({ value, label: value }))
        : input.choices.map((choice) => ({ value: choice.value, label: choice.label }));
    this.sanitizedLabels = this.options.map((option) => sanitizeTerminalText(option.label));
    this.selected = new Set(("initialSelected" in input ? input.initialSelected : undefined) ?? []);
    const initial = "initialIndex" in input ? (input.initialIndex ?? 0) : 0;
    this.pos.cursor = clampMax(initial, Math.max(0, this.options.length - 1));
    input.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (input.signal?.aborted === true) {
      queueMicrotask(this.onAbort);
    }
  }
  private get ranges(): readonly Range[] {
    return this.wrapped?.ranges ?? [];
  }
  private computeWrapped(inner: number) {
    const { api, multi } = this.core;
    const fullTitle = api.wrapTextWithAnsi(this.titleText, inner);
    const fullBody = this.bodyText === "" ? [] : api.wrapTextWithAnsi(this.bodyText, inner);
    const optionWidth = max1(inner - (multi ? 4 : 2));
    const lines: string[] = [];
    const ranges: Range[] = [];
    for (const label of this.sanitizedLabels) {
      const optionLines = api.wrapTextWithAnsi(label, optionWidth);
      ranges.push({ start: lines.length, end: lines.length + optionLines.length });
      lines.push(...optionLines);
    }
    return { inner, fullTitle, fullBody, lines, ranges };
  }
  handleInput(data: string): void {
    if (this.pos.settled) {
      return;
    }
    const { api, multi } = this.core;
    const action = this.resolveAction(data);
    if (action !== undefined) {
      this.performAction(action);
      return;
    }
    if (multi) {
      const toggle = resolveToggleKey(activeKeyLabels(this.core.keybindings));
      if (toggle !== undefined && api.matchesKey(data, toggle.key)) {
        this.toggleOption();
        return;
      }
    }
    const line =
      (api.matchesKey(data, api.Key.rightbracket) ? 1 : 0) -
      (api.matchesKey(data, api.Key.leftbracket) ? 1 : 0);
    if (line !== 0) {
      this.scroll(0, line);
    }
  }
  private resolveAction(data: string): DialogAction | undefined {
    const { api, keybindings } = this.core;
    if (api.matchesKey(data, "ctrl+c")) {
      return { kind: "cancel" };
    }
    if (keybindings !== undefined && typeof keybindings.matches === "function") {
      for (const [binding, action] of CONFIGURED_SELECT_ACTIONS) {
        if (keybindings.matches(data, binding)) {
          return action;
        }
      }
      if (api.matchesKey(data, "j")) {
        return { kind: "move", delta: 1 };
      }
      return api.matchesKey(data, "k") ? { kind: "move", delta: -1 } : undefined;
    }
    const defaults: readonly (readonly [DialogTuiKeyId, DialogAction])[] = [
      [api.Key.escape, { kind: "cancel" }],
      [api.Key.enter, { kind: "confirm" }],
      [api.Key.pageDown, { kind: "page", delta: 1 }],
      [api.Key.pageUp, { kind: "page", delta: -1 }],
      [api.Key.down, { kind: "move", delta: 1 }],
      [api.Key.up, { kind: "move", delta: -1 }],
      ["j", { kind: "move", delta: 1 }],
      ["k", { kind: "move", delta: -1 }],
    ];
    for (const [keyId, action] of defaults) {
      if (api.matchesKey(data, keyId)) {
        return action;
      }
    }
    return undefined;
  }
  private performAction(action: DialogAction): void {
    switch (action.kind) {
      case "cancel":
        this.finish(undefined);
        break;
      case "confirm":
        this.finish(this.core.multi ? [...this.selected] : this.options[this.pos.cursor]?.value);
        break;
      case "page":
        this.scroll(action.delta, 0);
        break;
      case "move":
        this.moveCursor(action.delta);
        break;
    }
  }
  private toggleOption(): void {
    const option = this.options[this.pos.cursor];
    if (option !== undefined && !this.selected.delete(option.value)) {
      this.selected.add(option.value);
    }
    this.core.tui.requestRender?.();
  }
  render(width: number): string[] {
    const { api, tui, keybindings, multi } = this.core;
    const w = max1(Math.floor(width));
    const inner = max1(w - 4);
    const maxRows = max1(Math.floor(tui.terminal?.rows ?? 24));
    let wrapped = this.wrapped;
    if (wrapped?.inner !== inner) {
      wrapped = this.computeWrapped(inner);
      this.wrapped = wrapped;
    }
    const { fullTitle, fullBody, lines, ranges } = wrapped;
    const titleRows = Math.min(fullTitle.length, 1 + Number(maxRows >= 12));
    const bodyLines = [...fullTitle.slice(titleRows), ...fullBody];
    const bodyLen = bodyLines.length;
    const optLen = lines.length;
    const maxFooter = Math.max(
      0,
      maxRows - 2 - titleRows - (bodyLen > 0 ? 1 : 0) - (optLen > 0 ? 1 : 0),
    );
    const keyState = activeKeyLabels(keybindings);
    const keys = {
      confirm: activeKeyLabel(keyState, "tui.select.confirm", "Enter"),
      cancel: activeKeyLabel(keyState, "tui.select.cancel", "Esc"),
      navigation: navigationKeyLabel(keyState),
      paging: pagingKeyLabel(keyState),
      toggle: resolveToggleKey(keyState)?.label,
    };
    let footer = footerLines(api, inner, multi, false, false, maxFooter, keys);
    let { bodyView, optView } = allocate(bodyLen, optLen, maxRows - 2 - titleRows - footer.length);
    for (let pass = 0; pass < 2; pass++) {
      footer = footerLines(
        api,
        inner,
        multi,
        bodyLen > bodyView,
        optLen > optView,
        maxFooter,
        keys,
      );
      ({ bodyView, optView } = allocate(bodyLen, optLen, maxRows - 2 - titleRows - footer.length));
    }
    this.view = { bodyLines: bodyLen, bodyViewport: bodyView, optView };
    this.pos.body = clampMax(this.pos.body, bodyLen - bodyView);
    this.pos.opt = alignOpt(ranges[this.pos.cursor], this.pos.opt, optView, optLen - optView);
    const bodyEnd = Math.min(bodyLen, this.pos.body + bodyView);
    const box = (line: string): string => {
      if (w <= 2) {
        return api.truncateToWidth(line, w, "", true);
      }
      const content = w < 5 ? line : ` ${line} `;
      return `│${api.truncateToWidth(content, w - 2, "…", true)}│`;
    };
    return [
      topBorder(
        api,
        w,
        bodyView > 0 && bodyLen > bodyView ? ` ${this.pos.body + 1}-${bodyEnd}/${bodyLen} ` : "",
      ),
      ...fullTitle.slice(0, titleRows).map(box),
      ...bodyLines.slice(this.pos.body, bodyEnd).map(box),
      ...lines
        .slice(this.pos.opt, this.pos.opt + optView)
        .map((line, offset) => {
          const index = this.pos.opt + offset;
          const owner = ranges.findIndex((r) => index >= r.start && index < r.end);
          const checked = multi && this.selected.has(this.options[owner]?.value ?? "");
          const cursor = owner === this.pos.cursor ? "> " : "  ";
          return multi ? `${cursor}${checked ? "✓ " : "  "}${line}` : `${cursor}${line}`;
        })
        .map(box),
      ...footer.map(box),
      w === 1 ? "└" : `└${dash(w - 2)}┘`,
    ].slice(0, maxRows);
  }
  invalidate(): void {
    this.wrapped = undefined;
  }
  dispose(): void {
    this.finish(undefined);
  }
  private finish(value: string | string[] | undefined): void {
    if (this.pos.settled) {
      return;
    }
    this.pos.settled = true;
    this.core.input.signal?.removeEventListener("abort", this.onAbort);
    this.core.done(value);
  }
  private scroll(page: number, line: number): void {
    if (page === 0 && line === 0) {
      return;
    }
    const optionLines = this.ranges.at(-1)?.end ?? 0;
    const { bodyLines, bodyViewport, optView } = this.view;
    const bodyOverflows = bodyViewport > 0 && bodyLines > bodyViewport;
    const optOverflows = optionLines > optView;
    if (bodyOverflows && (line !== 0 || page === 0 || !optOverflows)) {
      const step = page !== 0 ? page * max1(bodyViewport - 1) : line;
      this.pos.body = clampMax(this.pos.body + step, bodyLines - bodyViewport);
    } else if (page !== 0 && optOverflows) {
      this.scrollPage(page, optionLines - optView, this.ranges[this.pos.cursor]);
    }
    this.core.tui.requestRender?.();
  }
  private scrollPage(page: number, optMax: number, range?: Range): void {
    const step = page * max1(this.view.optView - 1);
    const end = this.pos.opt + this.view.optView;
    if (range !== undefined && (page > 0 ? range.end > end : range.start < this.pos.opt)) {
      const edge = page > 0 ? range.end - 1 : range.start;
      const target = this.pos.opt + step;
      this.pos.opt = clampMax(page > 0 ? Math.min(target, edge) : Math.max(target, edge), optMax);
      return;
    }
    const before = this.pos.opt;
    this.pos.opt = clampMax(this.pos.opt + step, optMax);
    if (page > 0 && this.pos.opt === before) {
      this.pos.cursor = this.options.length - 1;
      return;
    }
    const next = this.ranges.findIndex((r) => r.end > this.pos.opt);
    if (next === this.pos.cursor) {
      this.pos.cursor = clampMax(this.pos.cursor + page, this.options.length - 1);
      this.pos.opt = alignOpt(
        this.ranges[this.pos.cursor],
        this.pos.opt,
        this.view.optView,
        optMax,
      );
      return;
    }
    this.pos.cursor = page > 0 ? Math.max(next, this.pos.cursor) : Math.min(next, this.pos.cursor);
  }
  private moveCursor(delta: number): void {
    this.pos.cursor = clampMax(this.pos.cursor + delta, this.options.length - 1);
    const optMax = (this.ranges.at(-1)?.end ?? 0) - this.view.optView;
    this.pos.opt = alignOpt(this.ranges[this.pos.cursor], this.pos.opt, this.view.optView, optMax);
    this.core.tui.requestRender?.();
  }
}
async function runCustomDialog(ui: DialogUI, options: Input, multi: boolean) {
  const aborted = (): boolean => options.signal?.aborted === true;
  if (aborted()) {
    return;
  }
  if (typeof ui.custom !== "function") {
    return NO_DIALOG;
  }
  let api: DialogTuiApi;
  try {
    api = await loadDialogTuiApi();
  } catch {
    return NO_DIALOG;
  }
  if (aborted()) {
    return;
  }
  const opened = { value: false };
  const result = await ui.custom<string | string[] | undefined>(
    (tui, _theme, keybindings, done) => {
      if (multi && resolveToggleKey(activeKeyLabels(keybindings)) === undefined) {
        let doneCalled = false;
        const settle = (): void => {
          if (doneCalled) {
            return;
          }
          doneCalled = true;
          done(undefined);
        };
        queueMicrotask(settle);
        return {
          render: () => [],
          invalidate: () => undefined,
          dispose: settle,
        };
      }
      opened.value = true;
      return new DialogPromptComponent(tui, api, keybindings, options, multi, done);
    },
    options.blocked !== undefined ? { ...OVERLAY, blocked: options.blocked } : OVERLAY,
  );
  return opened.value ? result : NO_DIALOG;
}
const pick = async (
  ui: DialogUI,
  title: string,
  actions: string[],
  signal?: AbortSignal,
): Promise<string | undefined> => {
  const aborted = (): boolean => signal?.aborted === true;
  if (aborted()) {
    return undefined;
  }
  try {
    return await (signal === undefined
      ? ui.select(title, actions)
      : abortable(ui.select(title, actions, { signal }), signal));
  } catch (error) {
    if (aborted()) {
      return undefined;
    }
    throw error;
  }
};
export async function promptDialogSelect(
  ui: DialogUI,
  options: DialogSelectOptions,
  onFallback?: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const result = await runCustomDialog(ui, options, false);
  if (result !== NO_DIALOG) {
    return typeof result === "string" ? result : undefined;
  }
  if (onFallback !== undefined) {
    return await onFallback();
  }
  const initial = options.initialIndex ?? 0;
  const orderedOriginals = [...options.actions];
  if (initial > 0 && initial < orderedOriginals.length) {
    orderedOriginals.unshift(...orderedOriginals.splice(initial, 1));
  }
  const labels = uniqueLabels(orderedOriginals.map(sanitizeTerminalText));
  const decision = await pick(ui, dialogText(options), labels, options.signal);
  return decision === undefined ? undefined : orderedOriginals[labels.indexOf(decision)];
}
export async function promptDialogMultiSelect(
  ui: DialogUI,
  options: DialogMultiSelectOptions,
): Promise<string[] | undefined> {
  const result = await runCustomDialog(ui, options, true);
  if (result !== NO_DIALOG) {
    return Array.isArray(result) ? result : undefined;
  }
  const picked = new Set(options.initialSelected ?? []),
    items = options.choices;
  const aborted = (): boolean => options.signal?.aborted === true;
  while (true) {
    if (aborted()) {
      return undefined;
    }
    const labels = uniqueLabels(items.map((c) => (picked.has(c.value) ? `✓ ${c.label}` : c.label)));
    const done = uniqueAction("Done", labels);
    const decision = await pick(ui, dialogText(options), [done, ...labels], options.signal);
    if (aborted()) {
      return undefined;
    }
    if (decision === undefined || decision === done) {
      return decision === undefined ? undefined : [...picked];
    }
    const choice = items[labels.indexOf(decision)];
    if (choice !== undefined && !picked.delete(choice.value)) {
      picked.add(choice.value);
    }
  }
}
