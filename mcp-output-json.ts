import { asObjectRecord, isUnknownArray, textChunks } from "./mcp-output-values.ts";
import { types } from "node:util";

const STRING_CHUNK_SIZE = 64 * 1024;
const WRITE_CHUNK_SIZE = 256 * 1024;

/** Compact JSON without building one potentially engine-sized string. */
export function* jsonChunks(value: unknown): Generator<string> {
  const root = jsonValue(value, "");
  if (root === undefined) {
    throw new TypeError("The result has no JSON representation");
  }
  let buffer = "";
  for (const piece of encode(root, new Set<object>())) {
    buffer += piece;
    if (buffer.length >= WRITE_CHUNK_SIZE) {
      yield buffer;
      buffer = "";
    }
  }
  if (buffer !== "") {
    yield buffer;
  }
}

function jsonValue(value: unknown, key: string): unknown {
  const record = asObjectRecord(value);
  const toJSON = record?.toJSON;
  if (typeof toJSON === "function") {
    const replacement: unknown = Reflect.apply(toJSON, value, [key]);
    return jsonProperty(replacement);
  }
  return jsonProperty(value);
}

function jsonProperty(value: unknown): unknown {
  return typeof value === "function" || typeof value === "symbol" ? undefined : value;
}

function* encode(value: unknown, ancestors: Set<object>): Generator<string> {
  if (typeof value === "string") {
    yield* encodeString(value);
    return;
  }
  const record = asObjectRecord(value);
  if (
    record === undefined ||
    types.isNumberObject(value) ||
    types.isStringObject(value) ||
    types.isBooleanObject(value) ||
    types.isBigIntObject(value)
  ) {
    yield JSON.stringify(value);
    return;
  }
  if (ancestors.has(record)) {
    throw new TypeError("The result contains a circular reference");
  }
  ancestors.add(record);
  if (isUnknownArray(value)) {
    yield* encodeArray(value, ancestors);
  } else {
    yield* encodeRecord(record, ancestors);
  }
  ancestors.delete(record);
}

function* encodeArray(value: unknown[], ancestors: Set<object>): Generator<string> {
  yield "[";
  const length = value.length;
  for (let index = 0; index < length; index++) {
    if (index > 0) {
      yield ",";
    }
    yield* encode(jsonValue(value[index], String(index)) ?? null, ancestors);
  }
  yield "]";
}

function* encodeRecord(record: Record<string, unknown>, ancestors: Set<object>): Generator<string> {
  yield "{";
  let first = true;
  for (const key of Object.keys(record)) {
    const item = jsonValue(record[key], key);
    if (item === undefined) {
      continue;
    }
    if (!first) {
      yield ",";
    }
    first = false;
    yield* encodeString(key);
    yield ":";
    yield* encode(item, ancestors);
  }
  yield "}";
}

function* encodeString(value: string): Generator<string> {
  yield '"';
  for (const piece of textChunks(value, STRING_CHUNK_SIZE)) {
    // Delegate all escaping (including unpaired surrogates) to the native encoder.
    yield JSON.stringify(piece).slice(1, -1);
  }
  yield '"';
}
