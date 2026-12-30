import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type * as Toml from "smol-toml";
import stripJsonComments from "strip-json-comments";
import type { ConfigSourceSpec } from "./config-contracts.ts";
import type { NativeServerPolicy } from "./config-native-pi-exposure.ts";
import {
  readNativePiGlobalConfig,
  readNativePiProjectConfig,
  resolveNativeCwd,
} from "./config-native-pi.ts";
import {
  canonicalPath,
  configPathExists,
  findProjectRoot,
  getProjectPiConfigPath,
  importPaths,
  isPathInsideProject,
} from "./config-paths.ts";
import { copyServerDefinitionScope, setGlobalServerDefinition } from "./config-server-scope.ts";
import { validateConfigWithDiagnostics } from "./config-diagnostics.ts";
import type {
  McpConfig,
  McpConfigValidationError,
  ServerEntry,
  ImportKind,
} from "./config-types.ts";
import type { ServerProvenance } from "./types.ts";
import {
  getOwnRecordValue,
  isConfigObject,
  isImportKind,
  isServerEntry,
  setOwnRecordValue,
} from "./config-validation.ts";
import { mergeOpenCodeConfigs, mapOpenCodeEntry } from "./config-opencode.ts";
import { writeTerminalWarn } from "./logger.ts";

export interface ImportedConfig {
  readonly path: string;
  readonly value: unknown;
  readonly projectServers?: ReadonlySet<string> | "all";
  readonly projectRoot?: string;
}

function openCodeProjectConfigPaths(cwd: string): string[] {
  const start = canonicalPath(cwd);
  let gitRoot: string | undefined;
  let current = start;
  while (true) {
    if (configPathExists(join(current, ".git"))) {
      gitRoot = current;
      break;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  const candidatesIn = (directory: string): string[] => [
    join(directory, "opencode.json"),
    join(directory, "opencode.jsonc"),
    join(directory, ".opencode", "opencode.json"),
    join(directory, ".opencode", "opencode.jsonc"),
  ];
  current = start;
  while (true) {
    const existing = candidatesIn(current).filter(configPathExists);
    if (existing.length > 0) {
      return existing;
    }
    if (gitRoot === undefined || current === gitRoot) {
      return [join(gitRoot ?? start, "opencode.json")];
    }
    current = dirname(current);
  }
}

function resolveOpenCodeCandidates(cwd: string, includeProject: boolean): string[] {
  const candidates = includeProject
    ? [...importPaths().opencode, ...openCodeProjectConfigPaths(cwd)]
    : importPaths().opencode;
  return candidates.filter((candidate) => includeProject || !isPathInsideProject(candidate, cwd));
}

function resolveImportCandidates(
  importKind: ImportKind,
  cwd: string,
  includeProject: boolean,
): string[] {
  if (importKind === "opencode") {
    return resolveOpenCodeCandidates(cwd, includeProject);
  }
  const candidates: string[] = [];
  for (const rawCandidate of importPaths()[importKind]) {
    const projectRelative = rawCandidate.startsWith(".");
    if (!includeProject && projectRelative) {
      continue;
    }
    const candidate = projectRelative ? resolve(cwd, rawCandidate) : rawCandidate;
    if (includeProject || !isPathInsideProject(candidate, cwd)) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

/** Locate host files for CLI init without parsing their contents. */
export function findAvailableImports(cwd = process.cwd()): { kind: ImportKind; paths: string[] }[] {
  const found = [];
  for (const kind of Object.keys(importPaths()).filter(isImportKind)) {
    const paths = [];
    for (const path of new Set(resolveImportCandidates(kind, cwd, true))) {
      if (!configPathExists(path)) {
        continue;
      }
      paths.push(path);
      // Only OpenCode merges all sources rather than picking the first match.
      if (kind !== "opencode") {
        break;
      }
    }
    if (paths.length > 0) {
      found.push({ kind, paths });
    }
  }
  return found;
}

export function parseJsonConfig(raw: string): unknown {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return JSON.parse(stripJsonComments(text, { trailingCommas: true }));
}
function isTomlParser(value: unknown): value is Pick<typeof Toml, "parse"> {
  return isConfigObject(value) && typeof value["parse"] === "function";
}

function readImportedConfig(path: string): unknown {
  return parseImportedConfig(path, readFileSync(path, "utf-8"));
}

export function parseImportedConfig(path: string, raw: string): unknown {
  if (!path.endsWith(".toml")) {
    return parseJsonConfig(raw);
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  // Configuration loading is synchronous. Load the parser only for a real TOML source.
  const toml: unknown = createRequire(import.meta.url)("smol-toml");
  if (!isTomlParser(toml)) {
    throw new Error("Missing TOML parser");
  }
  return toml.parse(text);
}

function isProjectImport(kind: ImportKind, path: string, cwd: string): boolean {
  return !importPaths()[kind].includes(path) || isPathInsideProject(path, cwd);
}

function importedProjectRoot(kind: ImportKind, path: string, cwd: string): string {
  if (kind === "opencode" && !importPaths().opencode.includes(path)) {
    const parent = dirname(path);
    return basename(parent) === ".opencode" ? dirname(parent) : parent;
  }
  if (kind === "vscode" && basename(dirname(path)) === ".vscode") {
    return dirname(dirname(path));
  }
  return findProjectRoot(cwd) ?? resolve(cwd);
}

function loadOpenCodeConfig(
  paths: string[],
  cwd: string,
  warningPrefix: string,
): ImportedConfig | null {
  let merged: Record<string, unknown> = {};
  let highestPrecedencePath: string | undefined;
  let projectRoot: string | undefined;
  const projectServers = new Set<string>();
  for (const path of paths) {
    if (!configPathExists(path)) {
      continue;
    }
    try {
      const value = readImportedConfig(path);
      if (!isConfigObject(value)) {
        writeTerminalWarn(
          warningPrefix,
          new Error(`Invalid MCP config at ${path}: expected an object`),
        );
        continue;
      }
      merged = mergeOpenCodeConfigs(merged, value);
      highestPrecedencePath = path;
      if (!isProjectImport("opencode", path, cwd)) {
        continue;
      }
      projectRoot = importedProjectRoot("opencode", path, cwd);
      if (!isConfigObject(value["mcp"])) {
        continue;
      }
      for (const name of Object.keys(value["mcp"])) {
        projectServers.add(name);
      }
    } catch (error) {
      writeTerminalWarn(warningPrefix, error);
    }
  }
  return highestPrecedencePath !== undefined
    ? {
        path: highestPrecedencePath,
        value: merged,
        projectServers,
        ...(projectRoot !== undefined ? { projectRoot } : {}),
      }
    : null;
}

export function loadImportedConfig(
  importKind: ImportKind,
  cwd: string,
  warningPrefix: string,
  includeProject = true,
): ImportedConfig | null {
  const paths = resolveImportCandidates(importKind, cwd, includeProject);
  if (importKind === "opencode") {
    return loadOpenCodeConfig(paths, cwd, warningPrefix);
  }
  for (const path of paths) {
    if (!configPathExists(path)) {
      continue;
    }
    try {
      const value = readImportedConfig(path);
      if (!isConfigObject(value)) {
        writeTerminalWarn(
          warningPrefix,
          new Error(`Invalid MCP config at ${path}: expected an object`),
        );
        continue;
      }
      return {
        path,
        value,
        ...(isProjectImport(importKind, path, cwd)
          ? { projectServers: "all", projectRoot: importedProjectRoot(importKind, path, cwd) }
          : {}),
      };
    } catch (error) {
      writeTerminalWarn(warningPrefix, error);
    }
  }
  return null;
}

export function readValidatedConfigWithDiagnostics(
  path: string,
  label: string,
): { config: McpConfig | null; errors: McpConfigValidationError[] } {
  if (!configPathExists(path)) {
    return { config: null, errors: [] };
  }
  try {
    const parsed = parseJsonConfig(readFileSync(path, "utf-8"));
    const { config, errors } = validateConfigWithDiagnostics(parsed, path);
    if (errors.length > 0) {
      const firstError = errors.find((entry) => entry.severity === "error") ?? errors[0];
      writeTerminalWarn(
        `Config validation issues in ${label}: ${errors.map((entry) => entry.message).join("; ")}`,
        new Error(firstError?.message ?? "Config validation warning"),
      );
    }
    return { config, errors };
  } catch (error) {
    writeTerminalWarn(`Failed to load ${label}:`, error);
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: null,
      errors: [{ severity: "error", kind: "parse_error", filePath: path, message }],
    };
  }
}

export interface LoadedSourceConfig {
  readonly config: McpConfig;
  readonly replacedServers?: ReadonlySet<string>;
  readonly nativePolicies?: ReadonlyMap<string, NativeServerPolicy>;
}

export interface ReadConfigSourceResult {
  readonly loaded: LoadedSourceConfig | null;
  readonly errors: readonly McpConfigValidationError[];
}

export function projectConfigRoot(source: ConfigSourceSpec): string | undefined {
  if (source.id === "shared-project") {
    return dirname(source.readPath);
  }
  if (source.id === "pi-project") {
    return dirname(dirname(dirname(source.readPath)));
  }
  return undefined;
}

export function resolveProjectConfigCwds(config: McpConfig, projectRoot: string): McpConfig {
  let changed = false;
  const mcpServers: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (typeof entry.cwd === "string" && entry.cwd !== "") {
      const resolved = resolveNativeCwd(entry.cwd, projectRoot);
      if (resolved !== entry.cwd) {
        const nextEntry = { ...entry, cwd: resolved };
        copyServerDefinitionScope(nextEntry, entry);
        setOwnRecordValue(mcpServers, name, nextEntry);
        changed = true;
        continue;
      }
    }
    setOwnRecordValue(mcpServers, name, entry);
  }
  return changed ? { ...config, mcpServers } : config;
}

export function applySourceConfigTransforms(
  source: ConfigSourceSpec,
  config: McpConfig,
): LoadedSourceConfig {
  const projectRoot = projectConfigRoot(source);
  const resolved =
    projectRoot !== undefined ? resolveProjectConfigCwds(config, projectRoot) : config;
  return { config: resolved };
}

export type NativePiConfigSource = ConfigSourceSpec & {
  readonly id: "native-pi-global" | "native-pi-project";
};

export function readConfigSourceWithDiagnostics(
  source: NativePiConfigSource,
  cwd: string,
  existingServers?: Readonly<Record<string, ServerEntry>>,
  nativePolicies?: ReadonlyMap<string, NativeServerPolicy>,
): ReadConfigSourceResult {
  if (source.id === "native-pi-global") {
    const loaded = readNativePiGlobalConfig(source.readPath, cwd);
    return { loaded, errors: loaded?.config.configErrors ?? [] };
  }
  // Resolve relative stdio `cwd` against the project root owning `.pi/mcp.json`.
  const projectRoot = dirname(dirname(source.readPath));
  const loaded = readNativePiProjectConfig(
    source.readPath,
    projectRoot,
    existingServers,
    nativePolicies,
  );
  return { loaded, errors: loaded?.config.configErrors ?? [] };
}

function importedServers(config: Record<string, unknown>, kind: ImportKind): unknown {
  switch (kind) {
    case "claude-desktop":
    case "claude-code":
      return config["mcpServers"];
    case "codex":
      return config["mcp_servers"] ?? config["mcpServers"];
    case "cursor":
    case "windsurf":
      return config["mcpServers"] ?? config["mcp-servers"];
    case "vscode":
      return isConfigObject(config["servers"])
        ? config["servers"]
        : (config["mcpServers"] ?? config["mcp-servers"]);
    case "opencode":
      return config["mcp"];
  }
}

function mapCodexEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const mapped = { ...entry };
  if (typeof mapped["bearer_token_env_var"] === "string" && mapped["bearer_token_env_var"] !== "") {
    mapped["bearerTokenEnv"] = mapped["bearer_token_env_var"];
    mapped["auth"] = "bearer";
  }
  if (isConfigObject(mapped["http_headers"])) {
    mapped["headers"] = {
      ...(isConfigObject(mapped["headers"]) ? mapped["headers"] : {}),
      ...mapped["http_headers"],
    };
  }
  if (isConfigObject(mapped["env_http_headers"])) {
    const headers = { ...(isConfigObject(mapped["headers"]) ? mapped["headers"] : {}) };
    for (const [header, envVar] of Object.entries(mapped["env_http_headers"])) {
      if (typeof envVar === "string" && getOwnRecordValue(headers, header) === undefined) {
        setOwnRecordValue(headers, header, `$env:${envVar}`);
      }
    }
    mapped["headers"] = headers;
  }
  delete mapped["bearer_token_env_var"];
  delete mapped["http_headers"];
  delete mapped["env_http_headers"];
  return mapped;
}

function invalidImportedEntryMessage(raw: unknown, kind: ImportKind, name: string): string {
  if (kind === "codex" && isConfigObject(raw) && raw["auth"] === "chatgpt") {
    const hasBearer =
      typeof raw["bearer_token_env_var"] === "string" && raw["bearer_token_env_var"] !== "";
    if (!hasBearer) {
      return `Skipped ${kind} server entry "${name}": auth "chatgpt" uses a ChatGPT session and is not supported by Fitch MCP Adapter; use OAuth or bearer_token_env_var instead`;
    }
  }
  return `Skipped invalid ${kind} server entry "${name}"`;
}

function collectExtractedServer(input: {
  mapped: Record<string, ServerEntry>;
  name: string;
  raw: unknown;
  kind: ImportKind;
  filePath: string | undefined;
  errors: McpConfigValidationError[] | undefined;
}): void {
  const { mapped, name, raw, kind, filePath, errors } = input;
  if (kind === "opencode" && isConfigObject(raw) && raw["enabled"] === false) {
    return;
  }
  const entry = kind === "opencode" ? mapOpenCodeEntry(raw) : mapImportedEntry(raw, kind);
  if (entry !== undefined) {
    setOwnRecordValue(mapped, name, entry);
    return;
  }
  errors?.push({
    severity: "warning",
    kind: "invalid_server",
    filePath: filePath ?? kind,
    serverName: name,
    message: invalidImportedEntryMessage(raw, kind, name),
  });
}

export function extractServers(
  config: unknown,
  kind: ImportKind,
  filePath?: string,
  errors?: McpConfigValidationError[],
): Record<string, ServerEntry> {
  if (!isConfigObject(config)) {
    return {};
  }
  const servers = importedServers(config, kind);
  if (!isConfigObject(servers)) {
    return {};
  }
  const mapped: Record<string, ServerEntry> = {};
  for (const [name, raw] of Object.entries(servers)) {
    collectExtractedServer({ mapped, name, raw, kind, filePath, errors });
  }
  return mapped;
}

export function extractImportedServers(
  imported: ImportedConfig,
  kind: ImportKind,
  errors: McpConfigValidationError[],
): Record<string, ServerEntry> {
  const servers = extractServers(imported.value, kind, imported.path, errors);
  const { projectRoot } = imported;
  for (const [name, definition] of Object.entries(servers)) {
    const projectScoped = isProjectImportedServer(imported, name);
    let effective = definition;
    if (
      projectScoped &&
      projectRoot !== undefined &&
      typeof definition.cwd === "string" &&
      definition.cwd !== ""
    ) {
      const resolved = resolveNativeCwd(definition.cwd, projectRoot);
      if (resolved !== definition.cwd) {
        effective = { ...definition, cwd: resolved };
        setOwnRecordValue(servers, name, effective);
      }
    }
    setGlobalServerDefinition(effective, !projectScoped);
  }
  return servers;
}

export function isProjectImportedServer(imported: ImportedConfig, name: string): boolean {
  return imported.projectServers === "all" || imported.projectServers?.has(name) === true;
}

function mapImportedEntry(raw: unknown, kind: ImportKind): ServerEntry | undefined {
  const entry = kind === "codex" && isConfigObject(raw) ? mapCodexEntry(raw) : raw;
  return isServerEntry(entry) ? entry : undefined;
}

export function addSourceServerProvenance(
  provenance: Map<string, ServerProvenance>,
  source: ConfigSourceSpec,
  serverNames: readonly string[],
): void {
  for (const name of serverNames) {
    provenance.set(name, {
      path: source.writePath,
      kind: source.kind,
      ...(source.importKind !== undefined ? { importKind: source.importKind } : {}),
    });
  }
}

export function* importedServerSources(
  importKinds: ImportKind[],
  cwd: string,
  readImport?: (importKind: ImportKind) => ImportedConfig | null,
): Generator<{
  importKind: ImportKind;
  path: string;
  names: string[];
  projectServers?: ReadonlySet<string> | "all";
}> {
  for (const importKind of importKinds) {
    const imported = readImport
      ? readImport(importKind)
      : loadImportedConfig(
          importKind,
          cwd,
          `Failed to inspect imported MCP config from ${importKind}:`,
        );
    if (imported) {
      yield {
        importKind,
        path: imported.path,
        names: Object.keys(extractServers(imported.value, importKind)),
        ...(imported.projectServers !== undefined
          ? { projectServers: imported.projectServers }
          : {}),
      };
    }
  }
}

export function addInheritedProvenance(
  provenance: Map<string, ServerProvenance>,
  importKinds: ImportKind[],
  target: {
    userPath: string;
    cwd: string;
    readImport?: (importKind: ImportKind) => ImportedConfig | null;
    source?: ConfigSourceSpec;
  },
): void {
  const { userPath, cwd, readImport, source } = target;
  const projectPath = getProjectPiConfigPath(cwd);
  const seenThisCall = new Set<string>();
  for (const imported of importedServerSources(importKinds, cwd, readImport)) {
    for (const name of imported.names) {
      if (seenThisCall.has(name)) {
        continue;
      }
      seenThisCall.add(name);
      const project =
        source?.kind === "project" ||
        imported.projectServers === "all" ||
        imported.projectServers?.has(name) === true;
      provenance.set(
        name,
        project
          ? { path: projectPath, kind: "project", importKind: imported.importKind }
          : { path: userPath, kind: "import", importKind: imported.importKind },
      );
    }
  }
}
