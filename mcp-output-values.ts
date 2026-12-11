function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Inspect object properties without trusting their values. Arrays retain their indexed keys. */
export function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return isObjectRecord(value) ? value : undefined;
}

export function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** Split a string into bounded pieces without separating a complete Unicode code point. */
export function* textChunks(value: string, chunkSize: number): Generator<string> {
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + chunkSize, value.length);
    if (end < value.length && (value.codePointAt(end - 1) ?? 0) > 0xffff) {
      end++;
    }
    yield value.slice(start, end);
    start = end;
  }
}
