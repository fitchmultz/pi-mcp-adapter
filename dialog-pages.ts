import { sanitizeTerminalDisplayText } from "./utils.ts";

// Fitch fullscreen reserves the transcript's one-row minimum and the footer's cwd,
// stats, and extension status rows around the editor slot that hosts selectors.
const FULLSCREEN_HOST_CHROME_ROWS = 1 + 3;
// Headless fallback when the host selector cannot render: borders, spacers, and hint.
const SELECTOR_FIXED_ROWS = 7;

function dimension(actual: number, env: string | undefined, fallback: number): number {
  if (actual > 0) {
    return actual;
  }
  const configured = Number.parseInt(env ?? "", 10);
  return configured > 0 ? configured : fallback;
}

function wrapPlainText(text: string, columns: number): string[] {
  const segments = new Intl.Segmenter();
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let start = 0;
    let width = 0;
    for (const { index } of segments.segment(line)) {
      if (width === columns) {
        rows.push(line.slice(start, index));
        start = index;
        width = 0;
      }
      width++;
    }
    rows.push(line.slice(start));
  }
  return rows;
}

type WrapText = (text: string, width: number) => string[];

let tuiWrapper: Promise<WrapText | undefined> | undefined;

function loadTuiWrapper(): Promise<WrapText | undefined> {
  tuiWrapper ??= import("@earendil-works/pi-tui")
    .then((tui) => tui.wrapTextWithAnsi)
    .catch(() => undefined);
  return tuiWrapper;
}

async function wrapRows(text: string, columns: number): Promise<string[]> {
  const wrapText = await loadTuiWrapper();
  return wrapText ? wrapText(text, columns) : wrapPlainText(text, columns);
}

type SelectorComponent = {
  render: (width: number) => readonly string[];
  dispose?: () => void;
};
type SelectorComponentConstructor = new (
  title: string,
  options: string[],
  onSelect: (option: string) => void,
  onCancel: () => void,
) => SelectorComponent;

let selectorConstructor: Promise<SelectorComponentConstructor | undefined> | undefined;

function isSelectorConstructor(value: unknown): value is SelectorComponentConstructor {
  return typeof value === "function";
}

function loadSelectorConstructor(): Promise<SelectorComponentConstructor | undefined> {
  selectorConstructor ??= import("@earendil-works/pi-coding-agent")
    .then((host) =>
      isSelectorConstructor(host.ExtensionSelectorComponent)
        ? host.ExtensionSelectorComponent
        : undefined,
    )
    .catch(() => undefined);
  return selectorConstructor;
}

const noop = (): void => undefined;

function terminalSize(): { columns: number; rows: number } {
  return {
    columns: Math.max(1, dimension(process.stdout.columns, process.env.COLUMNS, 80)),
    rows: Math.max(1, dimension(process.stdout.rows, process.env.LINES, 24)),
  };
}

async function selectorRows(
  title: string,
  actions: readonly string[],
  columns: number,
): Promise<number> {
  const Selector = await loadSelectorConstructor();
  if (Selector !== undefined) {
    try {
      const selector = new Selector(title, [...actions], noop, noop);
      const rows = selector.render(columns).length;
      selector.dispose?.();
      return rows;
    } catch {
      // The host selector needs its theme; headless callers use the fixed-row fallback.
    }
  }
  const contentWidth = Math.max(1, columns - 2);
  const titleRows = (await wrapRows(title, contentWidth)).length;
  let optionRows = 0;
  for (const action of actions) {
    optionRows += (await wrapRows(`  ${action}`, contentWidth)).length;
  }
  return SELECTOR_FIXED_ROWS + titleRows + optionRows;
}

export async function dialogFits(title: string, actions: readonly string[]): Promise<boolean> {
  const { columns, rows } = terminalSize();
  return (await selectorRows(title, actions, columns)) + FULLSCREEN_HOST_CHROME_ROWS <= rows;
}

export async function wrapDialogText(text: string): Promise<string[]> {
  const { columns } = terminalSize();
  const body = sanitizeTerminalDisplayText(text.replace(/\r\n?/g, "\n"));
  return wrapRows(body, Math.max(1, columns - 2));
}

export async function dialogBodyRows(
  headerLines: readonly string[],
  actions: readonly string[],
): Promise<number> {
  const { columns, rows } = terminalSize();
  const height = await selectorRows([...headerLines, "x"].join("\n"), actions, columns);
  return Math.max(1, rows - FULLSCREEN_HOST_CHROME_ROWS - (height - 1));
}

export interface PaginateDialogOptions {
  headerLines: (pageIndex: number, pageCount: number) => readonly string[];
  suffixLines?: (pageIndex: number, pageCount: number) => readonly string[];
  actions: (pageIndex: number, pageCount: number) => readonly string[];
  compactHeaderLines?: (pageIndex: number, pageCount: number) => readonly string[];
}

export interface PaginatedDialog {
  readonly titles: string[];
  readonly actions: string[][];
  readonly pageCount: number;
  readonly fits: boolean;
}

export function pagerDialogActions(pageIndex: number, pageCount: number): string[] {
  return [
    ...(pageIndex > 0 ? ["Previous page"] : []),
    ...(pageIndex < pageCount - 1 ? ["Next page"] : []),
    "Back",
  ];
}

export function compactHeaderLine(lines: readonly string[]): string {
  return lines.filter((line) => line !== "").join(" - ");
}

function representativePageIndexes(pageCount: number): number[] {
  if (pageCount === 1) {
    return [0];
  }
  if (pageCount === 2) {
    return [0, 1];
  }
  return [0, Math.floor(pageCount / 2), pageCount - 1];
}

export async function paginateDialogRows(
  text: string,
  options: PaginateDialogOptions,
): Promise<PaginatedDialog> {
  const { columns, rows: terminalRows } = terminalSize();
  const rows = await wrapDialogText(text);
  const titleFor = (compact: boolean, pageIndex: number, pageCount: number, body: string): string =>
    compact
      ? [
          ...(options.compactHeaderLines?.(pageIndex, pageCount) ??
            options.headerLines(pageIndex, pageCount)),
          body,
        ].join("\n")
      : [
          ...options.headerLines(pageIndex, pageCount),
          body,
          ...(options.suffixLines?.(pageIndex, pageCount) ?? []),
        ].join("\n");
  let compact = false;
  let pageCount = 1;
  while (true) {
    const pageIndexes = representativePageIndexes(pageCount);
    let fixedRows = 0;
    for (const pageIndex of pageIndexes) {
      const height = await selectorRows(
        titleFor(compact, pageIndex, pageCount, "x"),
        options.actions(pageIndex, pageCount),
        columns,
      );
      fixedRows = Math.max(fixedRows, height - 1);
    }
    const available = terminalRows - FULLSCREEN_HOST_CHROME_ROWS - fixedRows;
    if (available < 1) {
      if (!compact && options.compactHeaderLines !== undefined) {
        compact = true;
        pageCount = 1;
        continue;
      }
      const pages = rows.length === 0 ? [""] : rows;
      const actualPageCount = pages.length;
      return {
        titles: pages.map((page, pageIndex) => titleFor(compact, pageIndex, actualPageCount, page)),
        actions: pages.map((_, pageIndex) => options.actions(pageIndex, actualPageCount).slice()),
        pageCount: actualPageCount,
        fits: false,
      };
    }
    const nextPageCount = Math.max(1, Math.ceil(rows.length / available));
    if (nextPageCount === pageCount) {
      const pages: string[] = [];
      for (let start = 0; start < rows.length; start += available) {
        pages.push(rows.slice(start, start + available).join("\n"));
      }
      const actualPageCount = pages.length;
      return {
        titles: pages.map((page, pageIndex) => titleFor(compact, pageIndex, actualPageCount, page)),
        actions: pages.map((_, pageIndex) => options.actions(pageIndex, actualPageCount).slice()),
        pageCount: actualPageCount,
        fits: true,
      };
    }
    pageCount = nextPageCount;
  }
}
