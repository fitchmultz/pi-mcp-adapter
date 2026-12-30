import { basename, dirname, join } from "node:path";
import type { McpConfig, ServerEntry, ImportKind } from "./config-types.ts";
import type { ServerProvenance } from "./types.ts";
import type { ConfigWritePreview } from "./config-contracts.ts";
import { getPiGlobalWriteTarget, getProjectConfigPath } from "./config-paths.ts";
import {
  readRawConfigSource,
  createRawConfigObject,
  withConfigWrite,
  getServersObject,
  withServersObject,
  buildConfigWritePreview,
  previewRawConfigUpdate,
  writeRawConfigUpdate,
  type RawConfigEdit,
  type RawConfigSource,
} from "./config-file.ts";
import {
  getOwnRecordValue,
  isConfigObject,
  isUnknownArray,
  setOwnRecordValue,
} from "./config-validation.ts";

function readImportsList(raw: Record<string, unknown>): string[] {
  return isUnknownArray(raw["imports"])
    ? raw["imports"].filter((value): value is string => typeof value === "string")
    : [];
}

function compatibilityImportsUpdate(
  source: RawConfigSource,
  targetPath: string,
  importKinds: ImportKind[],
): {
  added: ImportKind[];
  nextRaw: Record<string, unknown>;
  edits: RawConfigEdit[];
} {
  const raw = source.raw;
  const currentImports = readImportsList(raw);
  const added = [...new Set(importKinds)].filter((kind) => !currentImports.includes(kind));
  if (added.length === 0) {
    return { added, nextRaw: raw, edits: [] };
  }
  const rawImports = isUnknownArray(raw["imports"]) ? raw["imports"] : undefined;
  let merged: unknown[];
  const edits: RawConfigEdit[] = [];
  if (rawImports !== undefined) {
    merged = [...rawImports, ...added];
    let index = rawImports.length;
    for (const kind of added) {
      edits.push({ path: ["imports", index], value: kind, isArrayInsertion: true });
      index++;
    }
  } else {
    merged = [...new Set([...currentImports, ...importKinds])];
    edits.push({ path: ["imports"], value: merged });
  }
  const servers = getServersObject(raw, targetPath);
  return {
    added,
    nextRaw: withServersObject({ ...raw, imports: merged }, servers),
    edits,
  };
}

function sharedServerUpdate(
  source: RawConfigSource,
  filePath: string,
  serverName: string,
  entry: ServerEntry,
): {
  nextRaw: Record<string, unknown>;
  edits: RawConfigEdit[];
} {
  const raw = source.raw;
  const servers = getServersObject(raw, filePath);
  const nextServers: Record<string, unknown> = { ...servers };
  setOwnRecordValue(nextServers, serverName, entry);
  return {
    nextRaw: withServersObject(raw, nextServers),
    edits: [{ path: ["mcpServers", serverName], value: entry }],
  };
}

export function previewCompatibilityImports(
  importKinds: ImportKind[],
  overridePath?: string,
  cwd = process.cwd(),
): ConfigWritePreview {
  const { writePath: targetPath } = getPiGlobalWriteTarget(overridePath, cwd);
  const source = readRawConfigSource(targetPath);
  const update = compatibilityImportsUpdate(source, targetPath, importKinds);
  return previewRawConfigUpdate(targetPath, source, update.nextRaw, update.edits);
}

export function ensureCompatibilityImports(
  importKinds: ImportKind[],
  overridePath?: string,
  cwd = process.cwd(),
): { path: string; added: ImportKind[] } {
  const { writePath: targetPath } = getPiGlobalWriteTarget(overridePath, cwd);
  return withConfigWrite(targetPath, () => updateCompatibilityImports(targetPath, importKinds));
}

function updateCompatibilityImports(
  targetPath: string,
  importKinds: ImportKind[],
): { path: string; added: ImportKind[] } {
  const source = readRawConfigSource(targetPath);
  const update = compatibilityImportsUpdate(source, targetPath, importKinds);
  if (update.added.length === 0) {
    return { path: targetPath, added: [] };
  }
  writeRawConfigUpdate(targetPath, source, update.nextRaw, update.edits);
  return { path: targetPath, added: update.added };
}

export function buildStarterProjectConfig(): McpConfig {
  return {
    mcpServers: {},
  };
}

export function previewStarterProjectConfig(cwd = process.cwd()): ConfigWritePreview {
  const targetPath = getProjectConfigPath(cwd);
  const nextRaw = { mcpServers: buildStarterProjectConfig().mcpServers };
  return buildConfigWritePreview(targetPath, nextRaw);
}

export function writeStarterProjectConfig(cwd = process.cwd()): string {
  const targetPath = getProjectConfigPath(cwd);
  const raw = { mcpServers: buildStarterProjectConfig().mcpServers };
  createRawConfigObject(targetPath, raw);
  return targetPath;
}

export function previewSharedServerEntry(
  filePath: string,
  serverName: string,
  entry: ServerEntry,
): ConfigWritePreview {
  const source = readRawConfigSource(filePath);
  const update = sharedServerUpdate(source, filePath, serverName, entry);
  return previewRawConfigUpdate(filePath, source, update.nextRaw, update.edits);
}

export function writeSharedServerEntry(
  filePath: string,
  serverName: string,
  entry: ServerEntry,
): string {
  return withConfigWrite(filePath, () => updateSharedServerEntry(filePath, serverName, entry));
}

function updateSharedServerEntry(filePath: string, serverName: string, entry: ServerEntry): string {
  const source = readRawConfigSource(filePath);
  const update = sharedServerUpdate(source, filePath, serverName, entry);
  writeRawConfigUpdate(filePath, source, update.nextRaw, update.edits);
  return filePath;
}

function resolveDirectToolsWritePath(provenance: ServerProvenance): string {
  // Never mutate a shared project `.mcp.json` with adapter-only `directTools` pins,
  // while keeping explicit user `--mcp-config` / `configPath` `.mcp.json` targets writable.
  return provenance.kind === "project" && basename(provenance.path) === ".mcp.json"
    ? join(dirname(provenance.path), ".pi", "fitch-mcp-adapter", "mcp.json")
    : provenance.path;
}

export function writeDirectToolsConfig(
  changes: Map<string, true | string[] | false>,
  provenance: Map<string, ServerProvenance>,
  /** Reports each completed file write, including writes before a later file fails. */
  onPersisted?: (serverNames: readonly string[]) => void,
): void {
  const byPath = new Map<string, { name: string; value: true | string[] | false }[]>();

  for (const [serverName, value] of changes) {
    const prov = provenance.get(serverName);
    if (!prov) {
      continue;
    }

    const targetPath = resolveDirectToolsWritePath(prov);

    const entries = byPath.get(targetPath) ?? [];
    entries.push({ name: serverName, value });
    byPath.set(targetPath, entries);
  }

  for (const [filePath, entries] of byPath) {
    withConfigWrite(filePath, () => updateDirectTools(filePath, entries));
    onPersisted?.(entries.map((entry) => entry.name));
  }
}

function updateDirectTools(
  filePath: string,
  entries: { name: string; value: true | string[] | false }[],
): void {
  const source = readRawConfigSource(filePath);
  const raw = source.raw;
  const servers = getServersObject(raw, filePath);
  const nextServers: Record<string, unknown> = { ...servers };
  const edits: RawConfigEdit[] = [];
  for (const { name, value } of entries) {
    // Keep inherited connection details in their source file.
    const existing = getOwnRecordValue(servers, name);
    if (existing !== undefined && !isConfigObject(existing)) {
      throw new Error(`Invalid MCP config at ${filePath}: server "${name}" must be an object`);
    }
    setOwnRecordValue(nextServers, name, { ...existing, directTools: value });
    edits.push({ path: ["mcpServers", name, "directTools"], value });
  }
  const nextRaw = withServersObject(raw, nextServers);
  writeRawConfigUpdate(filePath, source, nextRaw, edits);
}
