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

// JSON.stringify alone conflates -0 with 0, drops undefined fields and normalizes non-JSON objects.
export function roundTripsThroughJson(value: unknown, seen?: Set<object>): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (
    !isObjectRecord(value) ||
    typeof value["toJSON"] === "function" ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return false;
  }
  return isJsonContainer(value, seen);
}

function isJsonContainer(value: Record<string, unknown>, seen?: Set<object>): boolean {
  if (seen?.has(value) === true) {
    return false;
  }
  const active = seen ?? new Set<object>();
  active.add(value);
  try {
    if (isUnknownArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.keys(value).length !== value.length
      ) {
        return false;
      }
      for (const element of value) {
        if (!roundTripsThroughJson(element, active)) {
          return false;
        }
      }
      return true;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      return false;
    }
    for (const key in value) {
      if (Object.hasOwn(value, key) && !roundTripsThroughJson(value[key], active)) {
        return false;
      }
    }
    return true;
  } finally {
    active.delete(value);
  }
}

/** Slice a prefix of at most `maxLength` UTF-16 code units without splitting a surrogate pair. */
export function sliceWholeCodePoints(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return "";
  }
  let end = Math.min(text.length, maxLength);
  if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff) {
    end -= 1;
  }
  return text.slice(0, end);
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
