function stringSequenceEnd(text: string, start: number, allowBel: boolean): number {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index++);
    if ((allowBel && code === 0x07) || code === 0x9c) {
      return index;
    }
    if (code === 0x1b && text.charCodeAt(index) === 0x5c) {
      return index + 1;
    }
  }
  return index;
}

function csiSequenceEnd(text: string, start: number): number | undefined {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < 0x30 || code > 0x3f) {
      break;
    }
    index++;
  }
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code > 0x2f) {
      break;
    }
    index++;
  }
  if (index < text.length) {
    const final = text.charCodeAt(index);
    if (final >= 0x40 && final <= 0x7e) {
      return index + 1;
    }
  }
  return undefined;
}

function escSequenceEnd(text: string, index: number): number | undefined {
  if (index + 1 >= text.length) {
    return undefined;
  }
  const next = text.charCodeAt(index + 1);
  if (next === 0x5d || next === 0x5f) {
    return stringSequenceEnd(text, index + 2, true);
  }
  if (next === 0x50 || next === 0x58 || next === 0x5e) {
    return stringSequenceEnd(text, index + 2, false);
  }
  if (next === 0x5b) {
    return csiSequenceEnd(text, index + 2);
  }
  if ((next >= 0x40 && next <= 0x5a) || next === 0x5c) {
    return index + 2;
  }
  return undefined;
}

function c1SequenceEnd(text: string, index: number, code: number): number | undefined {
  if (code === 0x9d || code === 0x9f) {
    return stringSequenceEnd(text, index + 1, true);
  }
  if (code === 0x90 || code === 0x98 || code === 0x9e) {
    return stringSequenceEnd(text, index + 1, false);
  }
  if (code === 0x9b) {
    return csiSequenceEnd(text, index + 1);
  }
  return undefined;
}

function escapeSequenceEnd(text: string, index: number): number | undefined {
  const code = text.charCodeAt(index);
  if (code === 0x1b) {
    return escSequenceEnd(text, index);
  }
  return c1SequenceEnd(text, index, code);
}

/** Remove OSC control strings, including payloads that have no terminator. */
export function stripOscSequences(text: string): string {
  let result = "";
  let chunkStart = 0;
  let index = 0;
  while (index < text.length) {
    const isEscOsc = text.charCodeAt(index) === 0x1b && text.charCodeAt(index + 1) === 0x5d;
    const isC1Osc = text.charCodeAt(index) === 0x9d;
    if (!isEscOsc && !isC1Osc) {
      index++;
      continue;
    }
    if (index > chunkStart) {
      result += text.slice(chunkStart, index);
    }
    index = stringSequenceEnd(text, index + (isEscOsc ? 2 : 1), true);
    chunkStart = index;
  }
  if (chunkStart === 0) {
    return text;
  }
  if (chunkStart < text.length) {
    result += text.slice(chunkStart);
  }
  return result;
}

export const TERMINAL_ESCAPE_SEQUENCE =
  /^(?:\x1b[\]_][\s\S]*?(?:\x07|\x9c|\x1b\\|$)|\x1b[P^X][\s\S]*?(?:\x9c|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x9d\x9f][\s\S]*?(?:\x07|\x9c|\x1b\\|$)|[\x90\x98\x9e][\s\S]*?(?:\x9c|\x1b\\|$)|\x9b[0-?]*[ -/]*[@-~])/;

export function stripTerminalEscapeSequences(text: string): string {
  let result = "";
  let chunkStart = 0;
  let index = 0;
  while (index < text.length) {
    const end = escapeSequenceEnd(text, index);
    if (end === undefined) {
      index++;
      continue;
    }
    if (index > chunkStart) {
      result += text.slice(chunkStart, index);
    }
    index = end;
    chunkStart = end;
  }
  if (chunkStart === 0) {
    return text;
  }
  if (chunkStart < text.length) {
    result += text.slice(chunkStart);
  }
  return result;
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
