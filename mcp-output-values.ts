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
export function roundTripsThroughJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (
    !isObjectRecord(value) ||
    "toJSON" in value ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return false;
  }
  return isJsonContainer(value);
}

function isJsonContainer(value: Record<string, unknown>): boolean {
  if (isUnknownArray(value)) {
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      Object.keys(value).length !== value.length
    ) {
      return false;
    }
    for (const element of value) {
      if (!roundTripsThroughJson(element)) {
        return false;
      }
    }
    return true;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && !roundTripsThroughJson(value[key])) {
      return false;
    }
  }
  return true;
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
