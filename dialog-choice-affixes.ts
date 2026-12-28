import { normalizeDialogLine } from "./dialog-pages.ts";

export interface ChoiceAffixes {
  readonly prefix: number;
  readonly suffix: number;
}

export type ChoiceAffixLookup = (choice: string) => ChoiceAffixes;

function compareLabels(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function commonPrefixLength(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[length] === right[length]) {
    length += 1;
  }
  return length;
}

function commonSuffixLength(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[left.length - 1 - length] === right[right.length - 1 - length]) {
    length += 1;
  }
  return length;
}

function nearestMatchLength(
  label: string,
  index: number,
  order: readonly string[],
  charactersByLabel: ReadonlyMap<string, readonly string[]>,
  matchLength: (left: readonly string[], right: readonly string[]) => number,
): number {
  const characters = charactersByLabel.get(label);
  if (characters === undefined) {
    return 0;
  }
  let best = 0;
  for (const neighbor of [order[index - 1], order[index + 1]]) {
    if (neighbor === undefined) {
      continue;
    }
    const neighborCharacters = charactersByLabel.get(neighbor);
    if (neighborCharacters !== undefined) {
      best = Math.max(best, matchLength(characters, neighborCharacters));
    }
  }
  return best;
}

function orderedMatchLengths(
  order: readonly string[],
  charactersByLabel: ReadonlyMap<string, readonly string[]>,
  matchLength: (left: readonly string[], right: readonly string[]) => number,
): Map<string, number> {
  const lengths = new Map<string, number>();
  for (const [index, label] of order.entries()) {
    lengths.set(label, nearestMatchLength(label, index, order, charactersByLabel, matchLength));
  }
  return lengths;
}

function reverseLabelOrder(
  labels: readonly string[],
  charactersByLabel: ReadonlyMap<string, readonly string[]>,
): string[] {
  const reversed = new Map<string, string>();
  for (const [label, characters] of charactersByLabel) {
    reversed.set(label, characters.slice().reverse().join(""));
  }
  return [...labels].sort((left, right) =>
    compareLabels(reversed.get(left) ?? "", reversed.get(right) ?? ""),
  );
}

function choiceAffixBody(choice: string): string {
  const normalized = normalizeDialogLine(choice);
  return normalized.startsWith("✓ ") ? normalized.slice(2) : normalized;
}

function computeChoiceAffixes(choices: readonly string[]): Map<string, ChoiceAffixes> {
  const charactersByLabel = new Map<string, readonly string[]>();
  for (const choice of choices) {
    const label = choiceAffixBody(choice);
    if (!charactersByLabel.has(label)) {
      charactersByLabel.set(label, Array.from(label));
    }
  }
  const labels = [...charactersByLabel.keys()];
  if (labels.length < 2) {
    return new Map(labels.map((label) => [label, { prefix: 0, suffix: 0 }]));
  }
  const prefixes = orderedMatchLengths(
    [...labels].sort(compareLabels),
    charactersByLabel,
    commonPrefixLength,
  );
  const suffixes = orderedMatchLengths(
    reverseLabelOrder(labels, charactersByLabel),
    charactersByLabel,
    commonSuffixLength,
  );
  const affixes = new Map<string, ChoiceAffixes>();
  for (const label of labels) {
    affixes.set(label, {
      prefix: prefixes.get(label) ?? 0,
      suffix: suffixes.get(label) ?? 0,
    });
  }
  return affixes;
}

export function createChoiceAffixLookup(choices: readonly string[]): ChoiceAffixLookup {
  let computed: Map<string, ChoiceAffixes> | undefined;
  return (choice) => {
    computed ??= computeChoiceAffixes(choices);
    return computed.get(choiceAffixBody(choice)) ?? { prefix: 0, suffix: 0 };
  };
}
