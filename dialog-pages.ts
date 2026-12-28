import stringWidth from "string-width";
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

function normalizeDialogLine(text: string): string {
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

async function fitLineWidth(text: string, width: number): Promise<string> {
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

type DialogActionSelect = (title: string, actions: string[]) => Promise<string | undefined>;

interface DialogActionPages {
  readonly titles: string[];
  readonly actions: string[][];
  readonly nextPage: string;
  readonly previousPage: string;
  readonly displayToChoice?: readonly (ReadonlyMap<string, string> | undefined)[];
}

const SELECTOR_VISIBLE_ACTIONS = 10;

interface DialogActionPagination {
  readonly columns: number;
  readonly terminalRows: number;
  readonly previousPage: string;
  readonly nextPage: string;
  readonly chromeRows: Map<string, number>;
}

interface ActionPageContext {
  readonly leading: readonly string[];
  readonly trailing: readonly string[];
}

interface ActionPage {
  readonly title: string;
  readonly actions: string[];
  readonly displayToChoice?: ReadonlyMap<string, string>;
}

interface FittedActionPage {
  readonly actions: string[];
  readonly count: number;
}

interface ActionRowMetrics {
  readonly rows: readonly number[];
  readonly prefixSums: readonly number[];
  readonly suffixMaxWindow: readonly number[];
}

interface OptionRowsWindow {
  recentRows: number[];
  totalRows: number;
  maxInteriorRows: number;
  actionCount: number;
}

function uniqueDialogAction(label: string, used: ReadonlySet<string>): string {
  let unique = label;
  while (used.has(unique)) {
    unique += "…";
  }
  return unique;
}

function sumRows(rows: readonly number[]): number {
  let total = 0;
  for (const rowsCount of rows) {
    total += rowsCount;
  }
  return total;
}

async function measureOptionRows(
  labels: readonly string[],
  columns: number,
  rowCache: Map<string, number>,
): Promise<Map<string, number>> {
  const wrapText = await loadTuiWrapper();
  const width = Math.max(1, columns - 2);
  const measured = new Map<string, number>();
  for (const label of labels) {
    if (measured.has(label)) {
      continue;
    }
    const key = `${columns}\u0000${label}`;
    const cached = rowCache.get(key);
    if (cached !== undefined) {
      measured.set(label, cached);
      continue;
    }
    const text = `  ${label}`;
    const rows = (wrapText ? wrapText(text, width) : wrapPlainText(text, width)).length;
    rowCache.set(key, rows);
    measured.set(label, rows);
  }
  return measured;
}

async function fitFallbackOptionLabel(
  choice: string,
  maxRows: number,
  columns: number,
  avoid: readonly string[],
): Promise<string> {
  const wrapText = await loadTuiWrapper();
  const width = Math.max(1, columns - 2);
  const renderedRows = (label: string): number =>
    (wrapText ? wrapText(`  ${label}`, width) : wrapPlainText(`  ${label}`, width)).length;
  const normalized = normalizeDialogLine(choice);
  if (renderedRows(normalized) <= maxRows && !avoid.includes(normalized)) {
    return normalized;
  }
  const characters = Array.from(normalized);
  const truncated = (kept: number): string => {
    const headCount = Math.round(kept * 0.6);
    const tailCount = kept - headCount;
    const head = characters.slice(0, headCount).join("");
    const tail = characters.slice(characters.length - tailCount).join("");
    return `${head}…${tail}`;
  };
  let low = 0;
  let high = characters.length - 1;
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (renderedRows(truncated(mid)) <= maxRows) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  for (let kept = best; kept >= Math.max(0, best - avoid.length); kept--) {
    const candidate = truncated(kept);
    if (!avoid.includes(candidate)) {
      return candidate;
    }
  }
  return truncated(0);
}

function actionRowCounts(
  actions: readonly string[],
  rowsByLabel: ReadonlyMap<string, number>,
): number[] {
  return actions.map((action) => rowsByLabel.get(action) ?? 1);
}

function createActionRowMetrics(rows: readonly number[]): ActionRowMetrics {
  const count = rows.length;
  const prefixSums = Array.from({ length: count + 1 }, () => 0);
  for (let index = 0; index < count; index++) {
    prefixSums[index + 1] = (prefixSums[index] ?? 0) + (rows[index] ?? 0);
  }
  const suffixMaxWindow = Array.from({ length: count + 1 }, () => 0);
  let nextMax = 0;
  for (let index = count - 1; index >= 0; index--) {
    const end = Math.min(count, index + SELECTOR_VISIBLE_ACTIONS);
    const windowSum = (prefixSums[end] ?? 0) - (prefixSums[index] ?? 0);
    nextMax = Math.max(nextMax, windowSum);
    suffixMaxWindow[index] = nextMax;
  }
  return { rows, prefixSums, suffixMaxWindow };
}

async function actionAvailableOptionRows(
  title: string,
  pagination: DialogActionPagination,
): Promise<number> {
  const key = `${pagination.columns}\u0000${title}`;
  let chromeRows = pagination.chromeRows.get(key);
  if (chromeRows === undefined) {
    chromeRows = (await selectorRows(title, ["x"], pagination.columns)) - 1;
    pagination.chromeRows.set(key, chromeRows);
  }
  return pagination.terminalRows - FULLSCREEN_HOST_CHROME_ROWS - chromeRows;
}

function actionRowsFit(rows: readonly number[], availableOptionRows: number): boolean {
  if (rows.length === 0) {
    return availableOptionRows >= 0;
  }
  if (rows.length <= SELECTOR_VISIBLE_ACTIONS) {
    return sumRows(rows) <= availableOptionRows;
  }
  let windowSum = 0;
  for (let index = 0; index < SELECTOR_VISIBLE_ACTIONS; index++) {
    windowSum += rows[index] ?? 0;
  }
  let maxRows = windowSum;
  for (let index = SELECTOR_VISIBLE_ACTIONS; index < rows.length; index++) {
    windowSum += (rows[index] ?? 0) - (rows[index - SELECTOR_VISIBLE_ACTIONS] ?? 0);
    if (windowSum > maxRows) {
      maxRows = windowSum;
    }
  }
  return maxRows + 1 <= availableOptionRows;
}

async function actionTitleFits(
  title: string,
  actions: readonly string[],
  rowsByLabel: ReadonlyMap<string, number>,
  pagination: DialogActionPagination,
): Promise<boolean> {
  const availableOptionRows = await actionAvailableOptionRows(title, pagination);
  return actionRowsFit(actionRowCounts(actions, rowsByLabel), availableOptionRows);
}

async function actionPageTitle(
  title: string,
  pageIndex: number,
  pageCount: number,
  minimumActions: readonly string[],
  rowsByLabel: ReadonlyMap<string, number>,
  pagination: DialogActionPagination,
): Promise<string> {
  const suffix = pageCount > 1 ? ` (Page ${pageIndex + 1} of ${pageCount})` : "";
  const combined = `${title}${suffix}`;
  if (await actionTitleFits(combined, minimumActions, rowsByLabel, pagination)) {
    return combined;
  }
  const characters = Array.from(title);
  let low = 0;
  let high = characters.length;
  let fitted: string | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = `${characters.slice(0, mid).join("")}…${suffix}`;
    if (await actionTitleFits(candidate, minimumActions, rowsByLabel, pagination)) {
      fitted = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (fitted !== undefined) {
    return fitted;
  }
  const width = Math.max(1, pagination.columns - 2);
  if ((await wrapRows(combined, width)).length <= 1) {
    return combined;
  }
  return `${await fitLineWidth(title, Math.max(1, width - stringWidth(suffix)))}${suffix}`;
}

function tailActionRowsFit(
  leadingRows: readonly number[],
  metrics: ActionRowMetrics,
  offset: number,
  trailingRows: readonly number[],
  availableOptionRows: number,
): boolean {
  const choiceCount = metrics.rows.length - offset;
  const totalActions = leadingRows.length + choiceCount + trailingRows.length;
  if (totalActions === 0) {
    return availableOptionRows >= 0;
  }
  if (totalActions <= SELECTOR_VISIBLE_ACTIONS) {
    const choicesSum =
      (metrics.prefixSums[metrics.rows.length] ?? 0) - (metrics.prefixSums[offset] ?? 0);
    return sumRows(leadingRows) + choicesSum + sumRows(trailingRows) <= availableOptionRows;
  }
  const maxStart = totalActions - SELECTOR_VISIBLE_ACTIONS;
  let maxRows = 0;
  const rowAt = (index: number): number => {
    if (index < leadingRows.length) {
      return leadingRows[index] ?? 0;
    }
    const choiceIndex = offset + index - leadingRows.length;
    if (choiceIndex < metrics.rows.length) {
      return metrics.rows[choiceIndex] ?? 0;
    }
    const trailingIndex = index - leadingRows.length - choiceCount;
    return trailingRows[trailingIndex] ?? 0;
  };
  const windowSum = (start: number): number => {
    let total = 0;
    for (let index = start; index < start + SELECTOR_VISIBLE_ACTIONS; index++) {
      total += rowAt(index);
    }
    return total;
  };
  const leadingStarts = Math.min(leadingRows.length, maxStart + 1);
  for (let start = 0; start < leadingStarts; start++) {
    maxRows = Math.max(maxRows, windowSum(start));
  }
  if (choiceCount >= SELECTOR_VISIBLE_ACTIONS) {
    maxRows = Math.max(maxRows, metrics.suffixMaxWindow[offset] ?? 0);
  }
  if (trailingRows.length > 0) {
    const choicesEnd = leadingRows.length + choiceCount;
    const firstTrailingStart = Math.max(0, choicesEnd - (SELECTOR_VISIBLE_ACTIONS - 1));
    for (let start = firstTrailingStart; start <= maxStart; start++) {
      maxRows = Math.max(maxRows, windowSum(start));
    }
  }
  return maxRows + 1 <= availableOptionRows;
}

function createOptionRowsWindow(): OptionRowsWindow {
  return { recentRows: [], totalRows: 0, maxInteriorRows: 0, actionCount: 0 };
}

function pushOptionRows(window: OptionRowsWindow, rows: number): void {
  window.actionCount += 1;
  window.totalRows += rows;
  window.recentRows.push(rows);
  if (window.recentRows.length > SELECTOR_VISIBLE_ACTIONS) {
    window.recentRows.shift();
  }
  if (window.actionCount >= SELECTOR_VISIBLE_ACTIONS) {
    const sum = sumRows(window.recentRows);
    if (sum > window.maxInteriorRows) {
      window.maxInteriorRows = sum;
    }
  }
}

function optionRowsWindowFits(
  window: OptionRowsWindow,
  trailingRows: readonly number[],
  availableOptionRows: number,
): boolean {
  const totalActions = window.actionCount + trailingRows.length;
  if (totalActions === 0) {
    return availableOptionRows >= 0;
  }
  if (totalActions <= SELECTOR_VISIBLE_ACTIONS) {
    return window.totalRows + sumRows(trailingRows) <= availableOptionRows;
  }
  let maxRows = window.maxInteriorRows;
  if (trailingRows.length > 0) {
    const boundary = [...window.recentRows, ...trailingRows];
    const firstStart = Math.max(0, window.recentRows.length - (SELECTOR_VISIBLE_ACTIONS - 1));
    const lastStart = window.recentRows.length + trailingRows.length - SELECTOR_VISIBLE_ACTIONS;
    for (let start = firstStart; start <= lastStart; start++) {
      let sum = 0;
      for (let index = start; index < start + SELECTOR_VISIBLE_ACTIONS; index++) {
        sum += boundary[index] ?? 0;
      }
      if (sum > maxRows) {
        maxRows = sum;
      }
    }
  }
  return maxRows + 1 <= availableOptionRows;
}

function fitFinalPage(
  choices: readonly string[],
  metrics: ActionRowMetrics,
  offset: number,
  context: ActionPageContext,
  rowsByLabel: ReadonlyMap<string, number>,
  availableOptionRows: number,
): FittedActionPage | undefined {
  const remainingCount = choices.length - offset;
  if (remainingCount < 1) {
    return undefined;
  }
  const leadingRows = actionRowCounts(context.leading, rowsByLabel);
  const trailingRows = actionRowCounts(context.trailing, rowsByLabel);
  if (!tailActionRowsFit(leadingRows, metrics, offset, trailingRows, availableOptionRows)) {
    return undefined;
  }
  return {
    actions: [...context.leading, ...choices.slice(offset, choices.length), ...context.trailing],
    count: remainingCount,
  };
}

function fitContinuingPage(
  choices: readonly string[],
  metrics: ActionRowMetrics,
  offset: number,
  context: ActionPageContext,
  rowsByLabel: ReadonlyMap<string, number>,
  availableOptionRows: number,
): FittedActionPage | undefined {
  const remainingCount = choices.length - offset;
  if (remainingCount < 1) {
    return undefined;
  }
  const window = createOptionRowsWindow();
  for (const rows of actionRowCounts(context.leading, rowsByLabel)) {
    pushOptionRows(window, rows);
  }
  const trailingRows = actionRowCounts(context.trailing, rowsByLabel);
  let fitted = 0;
  for (let count = 1; count <= remainingCount; count++) {
    pushOptionRows(window, metrics.rows[offset + count - 1] ?? 1);
    if (!optionRowsWindowFits(window, trailingRows, availableOptionRows)) {
      break;
    }
    fitted = count;
  }
  if (fitted === 0) {
    return undefined;
  }
  return {
    actions: [...context.leading, ...choices.slice(offset, offset + fitted), ...context.trailing],
    count: fitted,
  };
}

function finalActionContexts(
  pinned: readonly string[],
  navigation: readonly string[],
): ActionPageContext[] {
  if (pinned.length > 0) {
    return [{ leading: pinned, trailing: navigation }];
  }
  return [{ leading: [], trailing: navigation }];
}

function continuingActionContexts(
  pageIndex: number,
  pinned: readonly string[],
  previous: readonly string[],
  nextPage: string,
): ActionPageContext[] {
  const contexts: ActionPageContext[] = [];
  if (pageIndex === 0) {
    if (pinned.length > 0) {
      contexts.push({ leading: pinned, trailing: [nextPage] });
    }
    contexts.push({ leading: [], trailing: [nextPage] });
    return contexts;
  }
  if (pinned.length > 0) {
    contexts.push({ leading: pinned, trailing: [...previous, nextPage] });
  }
  contexts.push({ leading: [], trailing: [...previous, nextPage] });
  contexts.push({ leading: [], trailing: [nextPage] });
  return contexts;
}

function findFinalPage(
  choices: readonly string[],
  metrics: ActionRowMetrics,
  offset: number,
  pinned: readonly string[],
  navigation: readonly string[],
  rowsByLabel: ReadonlyMap<string, number>,
  availableOptionRows: number,
): FittedActionPage | undefined {
  for (const context of finalActionContexts(pinned, navigation)) {
    const fitted = fitFinalPage(
      choices,
      metrics,
      offset,
      context,
      rowsByLabel,
      availableOptionRows,
    );
    if (fitted !== undefined) {
      return fitted;
    }
  }
  return undefined;
}

function findContinuingPage(
  choices: readonly string[],
  metrics: ActionRowMetrics,
  offset: number,
  contexts: readonly ActionPageContext[],
  rowsByLabel: ReadonlyMap<string, number>,
  availableOptionRows: number,
): FittedActionPage | undefined {
  for (const context of contexts) {
    const fitted = fitContinuingPage(
      choices,
      metrics,
      offset,
      context,
      rowsByLabel,
      availableOptionRows,
    );
    if (fitted !== undefined) {
      return fitted;
    }
  }
  return undefined;
}

function pagesIncludeActions(pages: readonly ActionPage[], pinned: readonly string[]): boolean {
  return pages.some((page) => pinned.every((action) => page.actions.includes(action)));
}

function minimumPageActions(
  choices: readonly string[],
  offset: number,
  navigation: readonly string[],
): string[] {
  const choice = choices[offset];
  return choice === undefined ? [...navigation] : [choice, ...navigation];
}

function minimumPageNavigation(
  pageIndex: number,
  finalNavigation: readonly string[],
  nextPage: string,
): readonly string[] {
  return pageIndex > 0 ? finalNavigation : [nextPage];
}

async function fitFallbackActionPage(
  choice: string,
  remainingCount: number,
  pageIndex: number,
  pinned: readonly string[],
  rowsByLabel: ReadonlyMap<string, number>,
  availableOptionRows: number,
  pagination: DialogActionPagination,
): Promise<string[]> {
  const pageActions =
    remainingCount > 1 || pageIndex > 0 || pinned.length > 0
      ? [choice, pagination.nextPage]
      : [choice];
  const hasNextPage = pageActions.includes(pagination.nextPage);
  const nextPageRows = rowsByLabel.get(pagination.nextPage) ?? 1;
  const reservedNavRows = hasNextPage ? nextPageRows : 0;
  const maxChoiceRows = Math.max(1, availableOptionRows - reservedNavRows);
  if ((rowsByLabel.get(choice) ?? 1) <= maxChoiceRows) {
    return pageActions;
  }
  const displayedChoice = await fitFallbackOptionLabel(choice, maxChoiceRows, pagination.columns, [
    pagination.nextPage,
    pagination.previousPage,
  ]);
  return pageActions.map((action) => (action === choice ? displayedChoice : action));
}

async function layoutActionPages(
  title: string,
  choices: readonly string[],
  pinned: readonly string[],
  pageCount: number,
  pagination: DialogActionPagination,
  metrics: ActionRowMetrics,
  rowsByLabel: Map<string, number>,
): Promise<ActionPage[]> {
  const pages: ActionPage[] = [];
  let offset = 0;
  let pageIndex = 0;
  let droppedPrevious = false;
  while (offset < choices.length) {
    const remainingCount = choices.length - offset;
    const previous = pageIndex > 0 ? [pagination.previousPage] : [];
    const finalNavigation = droppedPrevious ? [pagination.nextPage] : previous;
    let pageTitle = await actionPageTitle(
      title,
      pageIndex,
      pageCount,
      minimumPageActions(
        choices,
        offset,
        minimumPageNavigation(pageIndex, finalNavigation, pagination.nextPage),
      ),
      rowsByLabel,
      pagination,
    );
    const availableOptionRows = await actionAvailableOptionRows(pageTitle, pagination);
    let fitted = findFinalPage(
      choices,
      metrics,
      offset,
      pinned,
      finalNavigation,
      rowsByLabel,
      availableOptionRows,
    );
    fitted ??= findContinuingPage(
      choices,
      metrics,
      offset,
      continuingActionContexts(pageIndex, pinned, previous, pagination.nextPage),
      rowsByLabel,
      availableOptionRows,
    );
    let pageActions: string[];
    let pageChoiceCount = 1;
    let displayToChoice: Map<string, string> | undefined;
    if (fitted === undefined) {
      const choice = choices[offset];
      if (choice === undefined) {
        break;
      }
      pageActions = await fitFallbackActionPage(
        choice,
        remainingCount,
        pageIndex,
        pinned,
        rowsByLabel,
        availableOptionRows,
        pagination,
      );
      const shortened = pageActions.find((a) => a !== choice && a !== pagination.nextPage);
      if (shortened !== undefined) {
        displayToChoice = new Map([[shortened, choice]]);
        rowsByLabel.set(
          shortened,
          (await wrapRows(`  ${shortened}`, Math.max(1, pagination.columns - 2))).length,
        );
        pageTitle = await actionPageTitle(
          title,
          pageIndex,
          pageCount,
          pageActions,
          rowsByLabel,
          pagination,
        );
      }
    } else {
      pageActions = fitted.actions;
      pageChoiceCount = fitted.count;
    }
    if (pageIndex > 0 && !pageActions.includes(pagination.previousPage)) {
      droppedPrevious = true;
    }
    pages.push({
      title: pageTitle,
      actions: pageActions,
      ...(displayToChoice ? { displayToChoice } : {}),
    });
    offset += pageChoiceCount;
    pageIndex += 1;
  }
  if (pinned.length > 0 && !pagesIncludeActions(pages, pinned)) {
    const pageTitle = await actionPageTitle(
      title,
      pages.length,
      pageCount,
      [...pinned, pagination.nextPage],
      rowsByLabel,
      pagination,
    );
    pages.push({ title: pageTitle, actions: [...pinned, pagination.nextPage] });
  }
  return pages;
}

async function paginateDialogActions(
  title: string,
  choices: readonly string[],
  pinned: readonly string[],
  pagination: DialogActionPagination,
  rowCache: Map<string, number>,
): Promise<DialogActionPages> {
  const rowsByLabel = await measureOptionRows(
    [...pinned, ...choices, pagination.previousPage, pagination.nextPage],
    pagination.columns,
    rowCache,
  );
  const metrics = createActionRowMetrics(choices.map((choice) => rowsByLabel.get(choice) ?? 1));
  const availableOptionRows = await actionAvailableOptionRows(title, pagination);
  if (
    tailActionRowsFit(actionRowCounts(pinned, rowsByLabel), metrics, 0, [], availableOptionRows)
  ) {
    return {
      titles: [title],
      actions: [[...pinned, ...choices]],
      nextPage: pagination.nextPage,
      previousPage: pagination.previousPage,
    };
  }
  if (choices.length === 0) {
    return {
      titles: [await fitDialogLine(title)],
      actions: [[...pinned]],
      nextPage: pagination.nextPage,
      previousPage: pagination.previousPage,
    };
  }
  let pageCount = 2;
  let pages: ActionPage[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    pages = await layoutActionPages(
      title,
      choices,
      pinned,
      pageCount,
      pagination,
      metrics,
      rowsByLabel,
    );
    const nextPageCount = Math.max(1, pages.length);
    if (nextPageCount === pageCount) {
      break;
    }
    pageCount = nextPageCount;
  }
  return {
    titles: pages.map((page) => page.title),
    actions: pages.map((page) => page.actions),
    nextPage: pagination.nextPage,
    previousPage: pagination.previousPage,
    displayToChoice: pages.map((page) => page.displayToChoice),
  };
}

function resolveSelectedAction(
  pages: DialogActionPages,
  pageIndex: number,
  selected: string,
): string {
  return pages.displayToChoice?.[pageIndex]?.get(selected) ?? selected;
}

export async function selectPagedDialogAction(
  select: DialogActionSelect,
  title: string,
  choices: readonly string[],
  options: {
    readonly pinnedActions?: readonly string[];
    readonly pageIndex?: number;
    readonly rowCache?: Map<string, number>;
  } = {},
): Promise<{ readonly action: string | undefined; readonly pageIndex: number }> {
  const pinned = options.pinnedActions ?? [];
  const rowCache = options.rowCache ?? new Map<string, number>();
  const used = new Set([...pinned, ...choices]);
  const nextPage = uniqueDialogAction("Next page", used);
  used.add(nextPage);
  const previousPage = uniqueDialogAction("Previous page", used);
  const { columns, rows: terminalRows } = terminalSize();
  const pages = await paginateDialogActions(
    title,
    choices,
    pinned,
    {
      columns,
      terminalRows,
      previousPage,
      nextPage,
      chromeRows: new Map(),
    },
    rowCache,
  );
  let pageIndex = Math.min(
    Math.max(0, Math.floor(options.pageIndex ?? 0)),
    pages.actions.length - 1,
  );
  while (true) {
    const selected = await select(pages.titles[pageIndex] ?? title, [
      ...(pages.actions[pageIndex] ?? []),
    ]);
    if (selected === undefined) {
      return { action: undefined, pageIndex };
    }
    if (selected === nextPage && pages.actions.length > 1) {
      pageIndex = (pageIndex + 1) % pages.actions.length;
      continue;
    }
    if (selected === previousPage && pageIndex > 0) {
      pageIndex--;
      continue;
    }
    return { action: resolveSelectedAction(pages, pageIndex, selected), pageIndex };
  }
}
