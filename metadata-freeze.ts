import { asObjectRecord } from "./mcp-output-values.ts";

// Object.isFrozen only describes the root, not its nested properties or arrays.
const frozenMetadata = new WeakSet<object>();

export function isFrozenMetadata(value: object): boolean {
  return frozenMetadata.has(value);
}

// Type.Unsafe may only copy the root. Do not publish a caller's mutable schema graph.
export function snapshotSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return isFrozenMetadata(schema) ? schema : structuredClone(schema);
}

export function freezeMetadata(value: unknown): boolean {
  const record = asObjectRecord(value);
  if (!record) {
    // A valid JSON number such as 1e999 can still overflow in JavaScript.
    return typeof value !== "number" || Number.isFinite(value);
  }
  if (isFrozenMetadata(record)) {
    return true;
  }
  if (Array.isArray(record)) {
    for (const child of record) {
      if (!freezeMetadata(child)) {
        return false;
      }
    }
  } else {
    for (const key in record) {
      if (Object.hasOwn(record, key) && !freezeMetadata(record[key])) {
        return false;
      }
    }
  }
  Object.freeze(record);
  frozenMetadata.add(record);
  return true;
}
