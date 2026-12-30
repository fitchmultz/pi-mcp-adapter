import type { Theme } from "@earendil-works/pi-coding-agent";
import { fuzzyMatch, replaceControlCharacters } from "@earendil-works/pi-tui";
import {
  sanitizeTerminalText,
  stripOscSequences,
  stripTerminalEscapeSequences,
  TERMINAL_ESCAPE_SEQUENCE,
} from "./utils.ts";

export type PanelThemeInput = Pick<Theme, "fg" | "bold" | "italic" | "inverse">;

export function allocateRowGroups(
  groups: readonly (readonly string[])[],
  budget: number,
): { groups: string[][]; remaining: number } {
  let remaining = Math.max(0, budget);
  const allocated = groups.map((rows) => {
    const count = Math.min(rows.length, remaining);
    remaining -= count;
    return rows.slice(0, count);
  });
  return { groups: allocated, remaining };
}

interface PanelTheme {
  border: string;
  title: string;
  selected: string;
  direct: string;
  needsAuth: string;
  placeholder: string;
  description: string;
  hint: string;
  confirm: string;
  cancel: string;
}

export const DEFAULT_THEME: PanelTheme = {
  border: "2",
  title: "2",
  selected: "36",
  direct: "32",
  needsAuth: "33",
  placeholder: "2;3",
  description: "2",
  hint: "2",
  confirm: "32",
  cancel: "31",
};

export function fg(code: string, text: string): string {
  if (code.length === 0) {
    return text;
  }
  return `\x1b[${code}m${text}\x1b[0m`;
}

function fallbackColor(code: string, text: string): string {
  const noColor = process.env["NO_COLOR"];
  return noColor !== undefined && noColor !== "" ? text : fg(code, text);
}

const RAINBOW_COLORS = [
  "38;2;178;129;214",
  "38;2;215;135;175",
  "38;2;254;188;56",
  "38;2;228;192;15",
  "38;2;137;210;129",
  "38;2;0;175;175",
  "38;2;23;143;185",
];

export function rainbowProgress(filled: number, total: number): string {
  const dots: string[] = [];
  for (let i = 0; i < total; i++) {
    const color = RAINBOW_COLORS[i % RAINBOW_COLORS.length];
    if (color === undefined || color.length === 0) {
      continue;
    }
    dots.push(fallbackColor(color, i < filled ? "●" : "○"));
  }
  return dots.join(" ");
}

export interface PanelStyler {
  border: (text: string) => string;
  title: (text: string) => string;
  selected: (text: string) => string;
  direct: (text: string) => string;
  needsAuth: (text: string) => string;
  placeholder: (text: string) => string;
  description: (text: string) => string;
  hint: (text: string) => string;
  confirm: (text: string) => string;
  cancel: (text: string) => string;
  bold: (text: string) => string;
  italic: (text: string) => string;
  inverse: (text: string) => string;
  progressBar: (filled: number, total: number) => string;
}

export function createPanelStyler(theme?: PanelThemeInput): PanelStyler {
  if (theme) {
    return {
      border: (text) => theme.fg("borderMuted", text),
      title: (text) => theme.fg("accent", theme.bold(text)),
      selected: (text) => theme.fg("accent", text),
      direct: (text) => theme.fg("success", text),
      needsAuth: (text) => theme.fg("warning", text),
      placeholder: (text) => theme.fg("muted", theme.italic(text)),
      description: (text) => theme.fg("muted", text),
      hint: (text) => theme.fg("dim", text),
      confirm: (text) => theme.fg("success", text),
      cancel: (text) => theme.fg("error", text),
      bold: (text) => theme.bold(text),
      italic: (text) => theme.italic(text),
      inverse: (text) => theme.inverse(text),
      progressBar: (filled, total) => {
        const dots: string[] = [];
        for (let i = 0; i < total; i++) {
          dots.push(i < filled ? theme.fg("accent", "●") : theme.fg("dim", "○"));
        }
        return dots.join(" ");
      },
    };
  }
  return {
    border: (text) => fg(DEFAULT_THEME.border, text),
    title: (text) => fg(DEFAULT_THEME.title, text),
    selected: (text) => fallbackColor(DEFAULT_THEME.selected, text),
    direct: (text) => fallbackColor(DEFAULT_THEME.direct, text),
    needsAuth: (text) => fallbackColor(DEFAULT_THEME.needsAuth, text),
    placeholder: (text) => fg(DEFAULT_THEME.placeholder, text),
    description: (text) => fg(DEFAULT_THEME.description, text),
    hint: (text) => fg(DEFAULT_THEME.hint, text),
    confirm: (text) => fallbackColor(DEFAULT_THEME.confirm, text),
    cancel: (text) => fallbackColor(DEFAULT_THEME.cancel, text),
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    italic: (text) => `\x1b[3m${text}\x1b[23m`,
    inverse: (text) => `\x1b[7m${text}\x1b[27m`,
    progressBar: rainbowProgress,
  };
}

/** Panel search acceptance; pi-tui's matcher keeps behavior consistent with Pi's own pickers. */
export function matchesFuzzy(query: string, text: string): boolean {
  return fuzzyMatch(query, text).matches;
}

export function sanitizeDisplayText(text: string | null | undefined): string {
  return sanitizeTerminalText(text ?? "");
}

/** Strip terminal escapes and control characters while preserving printable spacing in paths/labels. */
export function sanitizePathText(text: string | null | undefined): string {
  return sanitizeRowContent(stripTerminalEscapeSequences(text ?? ""));
}

const ALLOWED_ROW_ESCAPE = /^(?:\x1b_pi:(?:c|\/?fc)\x07|\x1b\[[0-9;]*m)/;

function consumeRowEscape(
  rest: string,
): { readonly emit: string; readonly length: number } | undefined {
  const allowed = rest.match(ALLOWED_ROW_ESCAPE);
  if (allowed) {
    return { emit: allowed[0], length: allowed[0].length };
  }
  const stripped = rest.match(TERMINAL_ESCAPE_SEQUENCE);
  if (stripped) {
    return { emit: "", length: stripped[0].length };
  }
  return undefined;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface BracketedPasteState {
  inPaste: boolean;
}

function sanitizePastePayload(payload: string): string {
  return replaceControlCharacters(stripTerminalEscapeSequences(payload));
}

export function sanitizeBracketedPaste(data: string, state?: BracketedPasteState): string {
  let inPaste = state?.inPaste ?? false;
  if (!inPaste && !data.includes(PASTE_START)) {
    return data;
  }
  let result = "";
  let cursor = 0;
  while (cursor < data.length) {
    if (inPaste) {
      const endIndex = data.indexOf(PASTE_END, cursor);
      if (endIndex === -1) {
        result += sanitizePastePayload(data.slice(cursor));
        cursor = data.length;
      } else {
        result += sanitizePastePayload(data.slice(cursor, endIndex)) + PASTE_END;
        cursor = endIndex + PASTE_END.length;
        inPaste = false;
      }
    } else {
      const startIndex = data.indexOf(PASTE_START, cursor);
      if (startIndex === -1) {
        result += data.slice(cursor);
        cursor = data.length;
      } else {
        result += data.slice(cursor, startIndex) + PASTE_START;
        cursor = startIndex + PASTE_START.length;
        inPaste = true;
      }
    }
  }
  if (state) {
    state.inPaste = inPaste;
  }
  return result;
}

export function sanitizeRowContent(content: string): string {
  const withoutOsc = stripOscSequences(content);
  let result = "";
  let pendingSpace = false;
  for (let i = 0; i < withoutOsc.length; i++) {
    const escapeToken = consumeRowEscape(withoutOsc.slice(i));
    if (escapeToken) {
      result += escapeToken.emit;
      i += escapeToken.length - 1;
      continue;
    }

    const ch = withoutOsc.charAt(i);
    if (replaceControlCharacters(ch) !== ch) {
      pendingSpace = true;
      continue;
    }

    if (pendingSpace && result.length > 0 && !result.endsWith(" ")) {
      result += " ";
    }
    pendingSpace = false;
    result += ch;
  }
  return result;
}
