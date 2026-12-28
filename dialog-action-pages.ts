import stringWidth from "string-width";
import { createChoiceAffixLookup, type ChoiceAffixLookup } from "./dialog-choice-affixes.ts";
import {
  FULLSCREEN_HOST_CHROME_ROWS,
  fitDialogLine,
  fitLineWidth,
  loadTuiWrapper,
  normalizeDialogLine,
  selectorRows,
  terminalSize,
  wrapPlainText,
  wrapRows,
} from "./dialog-pages.ts";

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
  readonly choiceAffixes: ChoiceAffixLookup;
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

function maxFittingKept(max: number, fits: (kept: number) => boolean): number {
  let low = 0;
  let high = max;
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function chooseAvoidingLabel(
  best: number,
  build: (kept: number) => string,
  avoid: readonly string[],
): { kept: number; label: string } {
  for (let kept = best; kept >= Math.max(0, best - avoid.length); kept -= 1) {
    const label = build(kept);
    if (!avoid.includes(label)) {
      return { kept, label };
    }
  }
  return { kept: 0, label: build(0) };
}

function fitDistinguishedOptionLabel(
  characters: readonly string[],
  uniqueStart: number,
  uniqueEnd: number,
  renderedRows: (label: string) => number,
  maxRows: number,
  avoid: readonly string[],
): string | undefined {
  const unique = characters.slice(uniqueStart, uniqueEnd).join("");
  const prefixLength = uniqueStart;
  const suffixLength = characters.length - uniqueEnd;
  const build = (context: number): string => {
    let prefixKept = Math.min(prefixLength, Math.floor(context / 2));
    const suffixKept = Math.min(suffixLength, context - prefixKept);
    prefixKept = Math.min(prefixLength, context - suffixKept);
    const prefix = characters.slice(uniqueStart - prefixKept, uniqueStart).join("");
    const suffix = characters.slice(uniqueEnd, uniqueEnd + suffixKept).join("");
    const leading = prefixKept < prefixLength ? "…" : "";
    const trailing = suffixKept < suffixLength ? "…" : "";
    return `${leading}${prefix}${unique}${suffix}${trailing}`;
  };
  if (renderedRows(build(0)) > maxRows) {
    return fitAnchorPairOptionLabel(
      characters,
      uniqueStart,
      uniqueEnd,
      renderedRows,
      maxRows,
      avoid,
    );
  }
  const best = maxFittingKept(
    prefixLength + suffixLength,
    (context) => renderedRows(build(context)) <= maxRows,
  );
  return chooseAvoidingLabel(best, build, avoid).label;
}

function anchorPairLabel(
  characters: readonly string[],
  leftAnchor: number,
  rightAnchor: number,
  budget: number,
): string {
  if (budget <= 0) {
    return "…";
  }
  const length = characters.length;
  const leftSize = Math.ceil(budget / 2);
  const rightSize = budget - leftSize;
  const leftStart = Math.min(Math.max(0, leftAnchor - Math.floor(leftSize / 2)), length - leftSize);
  const leftEnd = leftStart + leftSize;
  const rightStart =
    rightSize > 0
      ? Math.min(Math.max(0, rightAnchor - Math.floor(rightSize / 2)), length - rightSize)
      : rightAnchor;
  const rightEnd = rightStart + rightSize;
  const leading = leftStart > 0 ? "…" : "";
  if (rightSize === 0) {
    const trailing = leftEnd < length ? "…" : "";
    return `${leading}${characters.slice(leftStart, leftEnd).join("")}${trailing}`;
  }
  const trailing = rightEnd < length ? "…" : "";
  if (leftEnd >= rightStart) {
    return `${leading}${characters.slice(leftStart, rightEnd).join("")}${trailing}`;
  }
  const leftText = characters.slice(leftStart, leftEnd).join("");
  const rightText = characters.slice(rightStart, rightEnd).join("");
  return `${leading}${leftText}…${rightText}${trailing}`;
}

function fitAnchorPairOptionLabel(
  characters: readonly string[],
  leftAnchor: number,
  rightAnchor: number,
  renderedRows: (label: string) => number,
  maxRows: number,
  avoid: readonly string[],
): string | undefined {
  const length = characters.length;
  const left = Math.min(Math.max(leftAnchor, 0), length);
  const right = Math.min(Math.max(rightAnchor, left), length);
  const build = (kept: number): string => anchorPairLabel(characters, left, right, kept);
  if (renderedRows(build(0)) > maxRows) {
    return undefined;
  }
  const best = maxFittingKept(length, (kept) => renderedRows(build(kept)) <= maxRows);
  return chooseAvoidingLabel(best, build, avoid).label;
}

async function fitFallbackOptionLabel(
  choice: string,
  maxRows: number,
  columns: number,
  avoid: readonly string[],
  affixLookup: ChoiceAffixLookup,
): Promise<string> {
  const wrapText = await loadTuiWrapper();
  const width = Math.max(1, columns - 2);
  const fullRows = (label: string): number =>
    (wrapText ? wrapText(`  ${label}`, width) : wrapPlainText(`  ${label}`, width)).length;
  const normalized = normalizeDialogLine(choice);
  if (fullRows(normalized) <= maxRows && !avoid.includes(normalized)) {
    return normalized;
  }
  const statusPrefix = normalized.startsWith("✓ ") ? "✓ " : "";
  const body = statusPrefix === "" ? normalized : normalized.slice(statusPrefix.length);
  const renderedRows = (label: string): number => {
    const wrapped = wrapText
      ? wrapText(`  ${statusPrefix}${label}`, width)
      : wrapPlainText(`  ${statusPrefix}${label}`, width);
    if (statusPrefix !== "" && wrapped.length > 1 && wrapped[0]?.trim() === "✓") {
      return maxRows + 1;
    }
    return wrapped.length;
  };
  const avoidBody = avoid
    .filter((item) => item.startsWith(statusPrefix))
    .map((item) => item.slice(statusPrefix.length));
  const characters = Array.from(body);
  const plainBuild = (kept: number): string => {
    const headCount = Math.round(kept * 0.6);
    const tailCount = kept - headCount;
    const head = characters.slice(0, headCount).join("");
    const tail = characters.slice(characters.length - tailCount).join("");
    return `${head}…${tail}`;
  };
  const plain = chooseAvoidingLabel(
    maxFittingKept(characters.length - 1, (kept) => renderedRows(plainBuild(kept)) <= maxRows),
    plainBuild,
    avoidBody,
  );
  const affixes = affixLookup(choice);
  const uniqueStart = Math.min(affixes.prefix, characters.length);
  const suffixBoundary = characters.length - Math.min(affixes.suffix, characters.length);
  const uniqueEnd = Math.max(uniqueStart, suffixBoundary);
  if (uniqueEnd === uniqueStart) {
    return `${statusPrefix}${
      fitAnchorPairOptionLabel(
        characters,
        suffixBoundary,
        uniqueStart,
        renderedRows,
        maxRows,
        avoidBody,
      ) ?? plain.label
    }`;
  }
  const headCount = Math.round(plain.kept * 0.6);
  const tailCount = plain.kept - headCount;
  if (uniqueEnd <= headCount || uniqueStart >= characters.length - tailCount) {
    return `${statusPrefix}${plain.label}`;
  }
  return `${statusPrefix}${
    fitDistinguishedOptionLabel(
      characters,
      uniqueStart,
      uniqueEnd,
      renderedRows,
      maxRows,
      avoidBody,
    ) ?? plain.label
  }`;
}

function actionRowCounts(
  actions: readonly string[],
  rowsByLabel: ReadonlyMap<string, number>,
): number[] {
  return actions.map((action) => rowsByLabel.get(action) ?? 1);
}

function createActionRowMetrics(
  choices: readonly string[],
  rows: readonly number[],
): ActionRowMetrics {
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
  return {
    rows,
    prefixSums,
    suffixMaxWindow,
    choiceAffixes: createChoiceAffixLookup(choices),
  };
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
  return fitFinalPage(
    choices,
    metrics,
    offset,
    { leading: pinned, trailing: navigation },
    rowsByLabel,
    availableOptionRows,
  );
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

interface FallbackActionPageContext {
  readonly pinned: readonly string[];
  readonly rowsByLabel: ReadonlyMap<string, number>;
  readonly availableOptionRows: number;
  readonly pagination: DialogActionPagination;
  readonly choiceAffixes: ChoiceAffixLookup;
  readonly droppedPrevious: boolean;
  readonly pinnedPlaced: boolean;
}

function fallbackTrailingAction(
  remainingCount: number,
  pageIndex: number,
  droppedPrevious: boolean,
  spillsPinnedForward: boolean,
  pagination: DialogActionPagination,
): string | undefined {
  if (remainingCount > 1 || spillsPinnedForward) {
    return pagination.nextPage;
  }
  if (pageIndex > 0) {
    return droppedPrevious ? pagination.nextPage : pagination.previousPage;
  }
  return undefined;
}

async function fitFallbackActionPage(
  choice: string,
  remainingCount: number,
  pageIndex: number,
  context: FallbackActionPageContext,
): Promise<string[]> {
  const {
    pinned,
    rowsByLabel,
    availableOptionRows,
    pagination,
    choiceAffixes,
    droppedPrevious,
    pinnedPlaced,
  } = context;
  const pinnedRows = sumRows(pinned.map((action) => rowsByLabel.get(action) ?? 1));
  const pinnedTrailing = fallbackTrailingAction(
    remainingCount,
    pageIndex,
    droppedPrevious,
    false,
    pagination,
  );
  const pinnedTrailingRows =
    pinnedTrailing === undefined ? 0 : (rowsByLabel.get(pinnedTrailing) ?? 1);
  const includePinned =
    pinned.length > 0 && availableOptionRows >= pinnedRows + pinnedTrailingRows + 1;
  const spillsPinnedForward = pinned.length > 0 && !includePinned && !pinnedPlaced;
  const trailingAction = fallbackTrailingAction(
    remainingCount,
    pageIndex,
    droppedPrevious,
    spillsPinnedForward,
    pagination,
  );
  const trailingRows = trailingAction === undefined ? 0 : (rowsByLabel.get(trailingAction) ?? 1);
  const maxChoiceRows = Math.max(
    1,
    availableOptionRows - trailingRows - (includePinned ? pinnedRows : 0),
  );
  let displayedChoice = choice;
  if ((rowsByLabel.get(choice) ?? 1) > maxChoiceRows) {
    displayedChoice = await fitFallbackOptionLabel(
      choice,
      maxChoiceRows,
      pagination.columns,
      [pagination.nextPage, pagination.previousPage],
      choiceAffixes,
    );
  }
  return [
    ...(includePinned ? pinned : []),
    displayedChoice,
    ...(trailingAction === undefined ? [] : [trailingAction]),
  ];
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
  let pinnedPlaced = false;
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
      pageActions = await fitFallbackActionPage(choice, remainingCount, pageIndex, {
        pinned,
        rowsByLabel,
        availableOptionRows,
        pagination,
        choiceAffixes: metrics.choiceAffixes,
        droppedPrevious,
        pinnedPlaced,
      });
      const shortened = pageActions.find(
        (action) =>
          action !== choice &&
          action !== pagination.nextPage &&
          action !== pagination.previousPage &&
          !pinned.includes(action),
      );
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
    if (pinned.length > 0 && pinned.every((action) => pageActions.includes(action))) {
      pinnedPlaced = true;
    }
    offset += pageChoiceCount;
    pageIndex += 1;
  }
  if (pinned.length > 0 && !pinnedPlaced) {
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
  const metrics = createActionRowMetrics(
    choices,
    choices.map((choice) => rowsByLabel.get(choice) ?? 1),
  );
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
