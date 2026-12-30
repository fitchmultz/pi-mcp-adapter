import { isDeepStrictEqual } from "node:util";
import type {
  ImportKind,
  McpConfig,
  McpConfigValidationError,
  ServerEntry,
} from "./config-types.ts";
import {
  loadImportedConfig,
  extractImportedServers,
  type ImportedConfig,
} from "./config-imports.ts";
import { isGlobalServerDefinition, setGlobalServerDefinition } from "./config-server-scope.ts";
import {
  configuredTransportFields,
  getOwnRecordValue,
  setOwnRecordValue,
} from "./config-validation.ts";

export function deduplicateConfigErrors(
  errors: readonly McpConfigValidationError[],
): McpConfigValidationError[] {
  const seen = new Set<string>();
  const result: McpConfigValidationError[] = [];
  for (const error of errors) {
    const key = `${error.severity}\0${error.kind}\0${error.filePath}\0${error.serverName ?? ""}\0${error.field ?? ""}\0${error.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(error);
    }
  }
  return result;
}

function mergeConfigErrors(
  left: readonly McpConfigValidationError[] | undefined,
  right: readonly McpConfigValidationError[] | undefined,
): McpConfigValidationError[] | undefined {
  const combined = [...(left ?? []), ...(right ?? [])];
  if (combined.length === 0) {
    return undefined;
  }
  return deduplicateConfigErrors(combined);
}

export function hasConfiguredTransport(entry: ServerEntry): boolean {
  return configuredTransportFields(entry).length > 0;
}

/** True for adapter override stubs (such as `{ directTools: true }`) whose backing transport was removed. */
export function isOrphanOverrideEntry(entry: ServerEntry): boolean {
  if (hasConfiguredTransport(entry) || entry.disabled === true) {
    return false;
  }
  const keys = Object.keys(entry);
  return (
    keys.length > 0 &&
    keys.every((key) => key === "directTools" || key === "toolExposure" || key === "disabled")
  );
}

export function pruneOrphanOverrideEntries(config: McpConfig): McpConfig {
  let changed = false;
  const mcpServers: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (isOrphanOverrideEntry(entry)) {
      changed = true;
      continue;
    }
    setOwnRecordValue(mcpServers, name, entry);
  }
  return changed ? { ...config, mcpServers } : config;
}

export function mergeConfigs(
  base: McpConfig,
  next: McpConfig,
  options?: { readonly replaceServers?: ReadonlySet<string> },
): McpConfig {
  const imports = mergeImports(base.imports, next.imports);
  const settings = next.settings ? { ...base.settings, ...next.settings } : base.settings;
  const configErrors = mergeConfigErrors(base.configErrors, next.configErrors);
  return {
    mcpServers: mergeServerMaps(base.mcpServers, next.mcpServers, options?.replaceServers),
    ...(imports !== undefined ? { imports } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(configErrors !== undefined ? { configErrors } : {}),
  };
}

// Credential-bearing fields whose value is bound to a specific server `url`.
// When a higher-precedence config source repoints an existing server at a
// different url, these MUST NOT be inherited from the lower-precedence entry —
// otherwise the original endpoint's credentials would be shipped to the new
// url. Explicit replacement credentials are applied after inherited fields are stripped.
const URL_BOUND_AUTH_FIELDS = ["headers", "bearerToken", "bearerTokenEnv"] as const;

function mergeServerMaps(
  base: Record<string, ServerEntry>,
  next: Record<string, ServerEntry>,
  replaceServers?: ReadonlySet<string>,
): Record<string, ServerEntry> {
  const merged = { ...base };
  for (const [name, definition] of Object.entries(next)) {
    if (replaceServers?.has(name) === true) {
      setOwnRecordValue(merged, name, definition);
      continue;
    }
    const existing = getOwnRecordValue(merged, name);
    setOwnRecordValue(
      merged,
      name,
      setGlobalServerDefinition(
        { ...inheritableServerFields(existing, definition), ...definition },
        isGlobalServerDefinition(definition) &&
          (existing === undefined || isGlobalServerDefinition(existing)),
      ),
    );
  }
  return merged;
}

// Bind inherited credentials and stdio environment to their original endpoint/program.
function inheritableServerFields(
  existing: ServerEntry | undefined,
  definition: ServerEntry,
): ServerEntry {
  const base = transportBase(existing, definition);
  if (!existing) {
    return base;
  }
  if (
    base.url !== existing.url ||
    (definition.url !== undefined && definition.url !== existing.url)
  ) {
    for (const field of URL_BOUND_AUTH_FIELDS) {
      delete base[field];
    }
    if (base.oauth !== false) {
      delete base.oauth;
    }
  }
  if (
    existing.command !== undefined &&
    existing.command !== "" &&
    stdioProgramChanged(existing, definition)
  ) {
    delete base.env;
  }
  return base;
}

function transportBase(existing: ServerEntry | undefined, definition: ServerEntry): ServerEntry {
  const base: ServerEntry = { ...existing };
  if (!existing) {
    return base;
  }
  const nextTransports = new Set(configuredTransportFields(definition));
  if (nextTransports.size === 0) {
    return base;
  }
  if (!nextTransports.has("command")) {
    for (const field of ["command", "args", "env", "cwd"] as const) {
      delete base[field];
    }
  }
  if (!nextTransports.has("url")) {
    for (const field of [
      "url",
      "headers",
      "auth",
      "bearerToken",
      "bearerTokenEnv",
      "oauth",
    ] as const) {
      delete base[field];
    }
  }
  if (!nextTransports.has("socket")) {
    delete base.socket;
  }
  return base;
}

function stdioProgramChanged(existing: ServerEntry, definition: ServerEntry): boolean {
  return (
    (definition.command !== undefined && definition.command !== existing.command) ||
    (definition.args !== undefined && !isDeepStrictEqual(definition.args, existing.args ?? [])) ||
    (definition.cwd !== undefined && definition.cwd !== existing.cwd)
  );
}

function mergeImports(
  left: ImportKind[] | undefined,
  right: ImportKind[] | undefined,
): ImportKind[] | undefined {
  const merged = [...(left ?? []), ...(right ?? [])];
  if (merged.length === 0) {
    return undefined;
  }
  return [...new Set(merged)];
}

export function expandImports(
  config: McpConfig,
  cwd: string,
  includeProject: boolean,
  readImport?: (importKind: ImportKind) => ImportedConfig | null,
  serverPaths?: Map<string, string>,
): McpConfig {
  if (config.imports === undefined || config.imports.length === 0) {
    return config;
  }

  const importedServers: Record<string, ServerEntry> = {};
  const importErrors: McpConfigValidationError[] = [];
  for (const importKind of config.imports) {
    const imported = readImport
      ? readImport(importKind)
      : loadImportedConfig(
          importKind,
          cwd,
          `Failed to import MCP config from ${importKind}:`,
          includeProject,
        );
    if (!imported) {
      continue;
    }

    const servers = extractImportedServers(imported, importKind, importErrors);
    for (const [name, definition] of Object.entries(servers)) {
      if (getOwnRecordValue(importedServers, name) === undefined) {
        setOwnRecordValue(importedServers, name, definition);
        if (hasConfiguredTransport(definition)) {
          serverPaths?.set(name, imported.path);
        }
      }
    }
  }

  const configErrors = mergeConfigErrors(config.configErrors, importErrors);
  return {
    imports: config.imports,
    ...(config.settings !== undefined ? { settings: config.settings } : {}),
    ...(configErrors !== undefined ? { configErrors } : {}),
    mcpServers: mergeServerMaps(importedServers, config.mcpServers),
  };
}
