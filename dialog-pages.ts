import stringWidth from "string-width";
import { sanitizeTerminalDisplayText } from "./utils.ts";

// Fitch fullscreen reserves the transcript's one-row minimum and the footer's cwd,
// stats, and extension status rows around the editor slot that hosts selectors.
export const FULLSCREEN_HOST_CHROME_ROWS = 1 + 3;
// Headless fallback when the host selector cannot render: borders, spacers, and hint.
const SELECTOR_FIXED_ROWS = 7;

function dimension(actual: number, env: string | undefined, fallback: number): number {
  if (actual > 0) {
    return actual;
  }
  const configured = Number.parseInt(env ?? "", 10);
  return configured > 0 ? configured : fallback;
}

export function wrapPlainText(text: string, columns: number): string[] {
  const segments = new Intl.Segmenter();
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let start = 0;
    let width = 0;
    for (const { index, segment } of segments.segment(line)) {
      let segmentWidth = segment === "\t" ? 8 - (width % 8) : stringWidth(segment);
      if (width > 0 && width + segmentWidth > columns) {
        rows.push(line.slice(start, index));
        start = index;
        width = 0;
        segmentWidth = segment === "\t" ? 8 : segmentWidth;
      }
      width += segmentWidth;
    }
    rows.push(line.slice(start));
  }
  return rows;
}

export type WrapText = (text: string, width: number) => string[];

let tuiWrapper: Promise<WrapText | undefined> | undefined;

export function loadTuiWrapper(): Promise<WrapText | undefined> {
  tuiWrapper ??= import("@earendil-works/pi-tui")
    .then((tui) => tui.wrapTextWithAnsi)
    .catch(() => undefined);
  return tuiWrapper;
}

export async function wrapRows(text: string, columns: number): Promise<string[]> {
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

export function terminalSize(): { columns: number; rows: number } {
  return {
    columns: Math.max(1, dimension(process.stdout.columns, process.env.COLUMNS, 80)),
    rows: Math.max(1, dimension(process.stdout.rows, process.env.LINES, 24)),
  };
}

export async function selectorRows(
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

export function normalizeDialogLine(text: string): string {
  return sanitizeTerminalDisplayText(text.replace(/\r\n?/g, "\n")).replace(/\s+/g, " ").trim();
}

export async function fitDialogLine(text: string): Promise<string> {
  const single = normalizeDialogLine(text);
  if ((await wrapDialogText(single)).length <= 1) {
    return single;
  }
  let characters = Array.from(single);
  while (characters.length > 0) {
    characters = characters.slice(0, -1);
    const candidate = `${characters.join("")}…`;
    if ((await wrapDialogText(candidate)).length <= 1) {
      return candidate;
    }
  }
  return "…";
}

export async function fitLineWidth(text: string, width: number): Promise<string> {
  if (width <= 0) {
    return "";
  }
  const single = normalizeDialogLine(text);
  if ((await wrapRows(single, width)).length <= 1) {
    return single;
  }
  let characters = Array.from(single).slice(0, width);
  while (characters.length > 0) {
    characters = characters.slice(0, -1);
    const candidate = `${characters.join("")}…`;
    if ((await wrapRows(candidate, width)).length <= 1) {
      return candidate;
    }
  }
  return "…";
}

export async function fitDialogPair(
  left: string,
  separator: string,
  right: string,
): Promise<string> {
  const combined = `${left}${separator}${right}`;
  if ((await wrapDialogText(combined)).length <= 1) {
    return combined;
  }
  const { columns } = terminalSize();
  const limit = Math.max(1, columns - 2);
  const gap = Array.from(separator).length;
  const budget = Math.max(1, limit - gap);
  const leftCount = Array.from(left).length;
  const rightCount = Array.from(right).length;
  const rightWidth = Math.min(rightCount, Math.ceil(budget / 2));
  const leftWidth = Math.min(leftCount, Math.max(0, budget - rightWidth));
  const rightRemaining = Math.max(0, budget - leftWidth);
  const fittedLeft = await fitLineWidth(left, leftWidth);
  const fittedRight = await fitLineWidth(right, Math.min(rightCount, rightRemaining));
  return `${fittedLeft}${separator}${fittedRight}`;
}

export async function dialogBodyRows(
  headerLines: readonly string[],
  actions: readonly string[],
): Promise<number> {
  const { columns, rows } = terminalSize();
  const height = await selectorRows([...headerLines, "x"].join("\n"), actions, columns);
  return Math.max(1, rows - FULLSCREEN_HOST_CHROME_ROWS - (height - 1));
}

type HeaderLines = (
  pageIndex: number,
  pageCount: number,
) => readonly string[] | Promise<readonly string[]>;

export interface PaginateDialogOptions {
  headerLines: HeaderLines;
  suffixLines?: (pageIndex: number, pageCount: number) => readonly string[];
  actions: (pageIndex: number, pageCount: number) => readonly string[];
  compactHeaderLines?: HeaderLines;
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
  const titleFor = async (
    compact: boolean,
    pageIndex: number,
    pageCount: number,
    body: string,
  ): Promise<string> => {
    if (compact) {
      const header = await (options.compactHeaderLines?.(pageIndex, pageCount) ??
        options.headerLines(pageIndex, pageCount));
      return [...header, body].join("\n");
    }
    return [
      ...(await options.headerLines(pageIndex, pageCount)),
      body,
      ...(options.suffixLines?.(pageIndex, pageCount) ?? []),
    ].join("\n");
  };
  let compact = false;
  let pageCount = 1;
  while (true) {
    const pageIndexes = representativePageIndexes(pageCount);
    let fixedRows = 0;
    for (const pageIndex of pageIndexes) {
      const height = await selectorRows(
        await titleFor(compact, pageIndex, pageCount, "x"),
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
        titles: await Promise.all(
          pages.map((page, pageIndex) => titleFor(compact, pageIndex, actualPageCount, page)),
        ),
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
        titles: await Promise.all(
          pages.map((page, pageIndex) => titleFor(compact, pageIndex, actualPageCount, page)),
        ),
        actions: pages.map((_, pageIndex) => options.actions(pageIndex, actualPageCount).slice()),
        pageCount: actualPageCount,
        fits: true,
      };
    }
    pageCount = nextPageCount;
  }
}
