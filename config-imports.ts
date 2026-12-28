import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import { configPathExists, isPathInsideProject, importPaths } from "./config-paths.ts";
import { setGlobalServerDefinition } from "./config-server-scope.ts";
import { validateConfigWithDiagnostics } from "./config-diagnostics.ts";
import type {
  McpConfig,
  McpConfigValidationError,
  ServerEntry,
  ImportKind,
} from "./config-types.ts";
import type { ServerProvenance } from "./types.ts";
import { isConfigObject, isImportKind, isServerEntry } from "./config-validation.ts";
import { mergeOpenCodeConfigs, mapOpenCodeEntry } from "./config-opencode.ts";
import { writeTerminalWarn } from "./logger.ts";

export interface ImportedConfig {
  readonly path: string;
  readonly value: unknown;
  readonly projectServers?: ReadonlySet<string> | "all";
}

function openCodeProjectPath(cwd: string): string {
  const start = resolve(cwd);
  let current = start;
  let gitRoot: string | undefined;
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
  if (gitRoot === undefined) {
    return join(start, "opencode.json");
  }
  current = start;
  while (true) {
    const projectConfig = join(current, "opencode.json");
    if (configPathExists(projectConfig) || current === gitRoot) {
      return projectConfig;
    }
    current = dirname(current);
  }
}

function resolveImportCandidates(
  importKind: ImportKind,
  cwd: string,
  includeProject: boolean,
): string[] {
  const candidates = importPaths()[importKind];
  return candidates
    .map((candidate) => {
      if (importKind === "opencode" && candidate === "./opencode.json") {
        return openCodeProjectPath(cwd);
      }
      return candidate.startsWith(".") ? resolve(cwd, candidate) : candidate;
    })
    .filter((candidate) => includeProject || !isPathInsideProject(candidate, cwd));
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
  return JSON.parse(stripJsonComments(raw, { trailingCommas: true }));
}
function isTomlParser(value: unknown): value is Pick<typeof Toml, "parse"> {
  return isConfigObject(value) && typeof value.parse === "function";
}

function readImportedConfig(path: string): unknown {
  return parseImportedConfig(path, readFileSync(path, "utf-8"));
}

export function parseImportedConfig(path: string, raw: string): unknown {
  if (!path.endsWith(".toml")) {
    return parseJsonConfig(raw);
  }
  // Configuration loading is synchronous. Load the parser only for a real TOML source.
  const toml: unknown = createRequire(import.meta.url)("smol-toml");
  if (!isTomlParser(toml)) {
    throw new Error("Missing TOML parser");
  }
  return toml.parse(raw);
}

function isProjectImport(kind: ImportKind, path: string, cwd: string): boolean {
  return !importPaths()[kind].includes(path) || isPathInsideProject(path, cwd);
}

function loadOpenCodeConfig(
  paths: string[],
  cwd: string,
  warningPrefix: string,
): ImportedConfig | null {
  let merged: Record<string, unknown> = {};
  let highestPrecedencePath: string | undefined;
  const projectServers = new Set<string>();
  for (const path of paths) {
    if (!configPathExists(path)) {
      continue;
    }
    try {
      const value = readImportedConfig(path);
      if (!isConfigObject(value)) {
        continue;
      }
      merged = mergeOpenCodeConfigs(merged, value);
      highestPrecedencePath = path;
      if (!isProjectImport("opencode", path, cwd) || !isConfigObject(value.mcp)) {
        continue;
      }
      for (const name of Object.keys(value.mcp)) {
        projectServers.add(name);
      }
    } catch (error) {
      writeTerminalWarn(warningPrefix, error);
    }
  }
  return highestPrecedencePath !== undefined
    ? { path: highestPrecedencePath, value: merged, projectServers }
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
      return {
        path,
        value,
        ...(isProjectImport(importKind, path, cwd) && { projectServers: "all" }),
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
  readonly errors?: readonly McpConfigValidationError[];
}

export interface ReadConfigSourceResult {
  readonly loaded: LoadedSourceConfig | null;
  readonly errors: readonly McpConfigValidationError[];
}

function projectConfigRoot(source: ConfigSourceSpec): string | undefined {
  if (source.id === "shared-project") {
    return dirname(source.readPath);
  }
  if (source.id === "pi-project") {
    return dirname(dirname(dirname(source.readPath)));
  }
  return undefined;
}

function resolveProjectConfigCwds(config: McpConfig, projectRoot: string): McpConfig {
  let changed = false;
  const mcpServers: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (typeof entry.cwd === "string" && entry.cwd !== "") {
      const resolved = resolveNativeCwd(entry.cwd, projectRoot);
      if (resolved !== entry.cwd) {
        mcpServers[name] = { ...entry, cwd: resolved };
        changed = true;
        continue;
      }
    }
    mcpServers[name] = entry;
  }
  return changed ? { ...config, mcpServers } : config;
}

export function applySourceConfigTransforms(
  source: ConfigSourceSpec,
  config: McpConfig,
  errors: readonly McpConfigValidationError[],
): LoadedSourceConfig {
  const projectRoot = projectConfigRoot(source);
  const resolved =
    projectRoot !== undefined ? resolveProjectConfigCwds(config, projectRoot) : config;
  return {
    config: resolved,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

export function readConfigSourceWithDiagnostics(
  source: ConfigSourceSpec,
  cwd: string,
  existingServers?: Readonly<Record<string, ServerEntry>>,
  nativePolicies?: ReadonlyMap<string, NativeServerPolicy>,
): ReadConfigSourceResult {
  if (source.id === "native-pi-global") {
    const loaded = readNativePiGlobalConfig(source.readPath, cwd);
    return { loaded, errors: loaded?.config.configErrors ?? [] };
  }
  if (source.id === "native-pi-project") {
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
  const { config, errors } = readValidatedConfigWithDiagnostics(
    source.readPath,
    `MCP config from ${source.readPath}`,
  );
  if (!config) {
    return { loaded: null, errors };
  }
  return { loaded: applySourceConfigTransforms(source, config, errors), errors };
}

function importedServers(config: Record<string, unknown>, kind: ImportKind): unknown {
  switch (kind) {
    case "claude-desktop":
    case "claude-code":
      return config.mcpServers;
    case "codex":
      return config.mcp_servers ?? config.mcpServers;
    case "cursor":
    case "windsurf":
    case "vscode":
      return config.mcpServers ?? config["mcp-servers"];
    case "opencode":
      return config.mcp;
  }
}

function mapCodexEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const mapped = { ...entry };
  if (typeof mapped.bearer_token_env_var === "string") {
    mapped.bearerTokenEnv = mapped.bearer_token_env_var;
    if (mapped.auth === undefined) {
      mapped.auth = "bearer";
    }
  }
  if (isConfigObject(mapped.http_headers)) {
    mapped.headers = {
      ...(isConfigObject(mapped.headers) ? mapped.headers : {}),
      ...mapped.http_headers,
    };
  }
  if (isConfigObject(mapped.env_http_headers)) {
    const headers = { ...(isConfigObject(mapped.headers) ? mapped.headers : {}) };
    for (const [header, envVar] of Object.entries(mapped.env_http_headers)) {
      if (typeof envVar === "string" && headers[header] === undefined) {
        headers[header] = `$env:${envVar}`;
      }
    }
    mapped.headers = headers;
  }
  delete mapped.bearer_token_env_var;
  delete mapped.http_headers;
  delete mapped.env_http_headers;
  return mapped;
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
  if (kind === "opencode" && isConfigObject(raw) && raw.enabled === false) {
    return;
  }
  const entry = kind === "opencode" ? mapOpenCodeEntry(raw) : mapImportedEntry(raw, kind);
  if (entry !== undefined) {
    mapped[name] = entry;
    return;
  }
  errors?.push({
    severity: "warning",
    kind: "invalid_server",
    filePath: filePath ?? kind,
    serverName: name,
    message: `Skipped invalid ${kind} server entry "${name}"`,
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
  const { projectServers } = imported;
  for (const [name, definition] of Object.entries(servers)) {
    setGlobalServerDefinition(
      definition,
      projectServers !== "all" && projectServers?.has(name) !== true,
    );
  }
  return servers;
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
): Generator<{ importKind: ImportKind; path: string; names: string[] }> {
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
  },
): void {
  const { userPath, cwd, readImport } = target;
  for (const imported of importedServerSources(importKinds, cwd, readImport)) {
    for (const name of imported.names) {
      if (!provenance.has(name)) {
        provenance.set(name, { path: userPath, kind: "import", importKind: imported.importKind });
      }
    }
  }
}
