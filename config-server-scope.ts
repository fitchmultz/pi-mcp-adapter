import type { ServerEntry } from "./config-types.ts";

// In-memory provenance only: config files and caller-supplied definitions cannot assert this flag.
const globalDefinitions = new WeakSet<ServerEntry>();

export function isGlobalServerDefinition(entry: ServerEntry): boolean {
  return globalDefinitions.has(entry);
}

export function setGlobalServerDefinition(entry: ServerEntry, global: boolean): ServerEntry {
  if (global) {
    globalDefinitions.add(entry);
  } else {
    globalDefinitions.delete(entry);
  }
  return entry;
}

export function copyServerDefinitionScope(target: ServerEntry, source: ServerEntry): ServerEntry {
  return setGlobalServerDefinition(target, isGlobalServerDefinition(source));
}
