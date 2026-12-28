/** Remove OSC control strings, including payloads that have no terminator. */
export function stripOscSequences(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const isEscOsc = text.charCodeAt(index) === 0x1b && text[index + 1] === "]";
    const isC1Osc = text.charCodeAt(index) === 0x9d;
    if (!isEscOsc && !isC1Osc) {
      result += text.charAt(index++);
      continue;
    }

    index += isEscOsc ? 2 : 1;
    index = oscEnd(text, index);
  }
  return result;
}

function oscEnd(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index++);
    if (code === 0x07 || code === 0x9c) {
      break;
    }
    if (code === 0x1b && text[index] === "\\") {
      index++;
      break;
    }
  }
  return index;
}

export const TERMINAL_ESCAPE_SEQUENCE =
  /^(?:\x1b_[\s\S]*?(?:\x07|\x1b\\|$)|\x1b[P^X][\s\S]*?(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_])/;
const TERMINAL_ESCAPE_SEQUENCE_GLOBAL = new RegExp(TERMINAL_ESCAPE_SEQUENCE.source.slice(1), "g");

export function stripTerminalEscapeSequences(text: string): string {
  return stripOscSequences(text).replace(TERMINAL_ESCAPE_SEQUENCE_GLOBAL, "");
}

export function sanitizeTerminalText(text: string): string {
  return stripTerminalEscapeSequences(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strip terminal escapes and controls while keeping indentation, tabs and newlines. */
export function sanitizeTerminalDisplayText(text: string): string {
  return stripTerminalEscapeSequences(text).replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    "",
  );
}
