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
  const stack = [value];
  const seen = new Set<object>();
  const toFreeze: object[] = [];
  while (stack.length > 0) {
    const current = stack.pop();
    // A valid JSON number such as 1e999 can still overflow in JavaScript.
    if (typeof current === "number" && !Number.isFinite(current)) {
      return false;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      isFrozenMetadata(current) ||
      seen.has(current)
    ) {
      continue;
    }
    seen.add(current);
    toFreeze.push(current);
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value")) {
        return false;
      }
      stack.push(descriptor.value);
    }
  }
  for (const current of toFreeze) {
    Object.freeze(current);
    frozenMetadata.add(current);
  }
  return true;
}
