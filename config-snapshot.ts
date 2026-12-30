import { resolve } from "node:path";
import type {
  ConfigSourceSpec,
  LoadMcpConfigOptions,
  McpConfigSnapshot,
} from "./config-contracts.ts";
import {
  buildDiscoverySummary,
  buildImportsSummary,
  buildSourceReports,
  inspectBlockedProjectSources,
  type ImportReader,
  type LoadedConfigSource,
} from "./config-discovery.ts";
import {
  addInheritedProvenance,
  addSourceServerProvenance,
  applySourceConfigTransforms,
  extractImportedServers,
  isProjectImportedServer,
  loadImportedConfig,
  projectConfigRoot,
  readConfigSourceWithDiagnostics,
  readValidatedConfigWithDiagnostics,
  resolveProjectConfigCwds,
  type ImportedConfig,
  type LoadedSourceConfig,
  type NativePiConfigSource,
} from "./config-imports.ts";
import {
  expandImports,
  hasConfiguredTransport,
  deduplicateConfigErrors,
  mergeConfigs,
  pruneOrphanOverrideEntries,
} from "./config-merge.ts";
import { diagnoseEffectiveTransportConflicts } from "./config-diagnostics.ts";
import {
  updateNativePolicyTracking,
  type NativeServerPolicy,
} from "./config-native-pi-exposure.ts";
import {
  findProjectRoot,
  importPaths,
  getConfigSources,
  getProjectPiConfigPath,
  withConfigPaths,
  getPiGlobalWriteTarget,
  isProjectConfigSource,
} from "./config-paths.ts";
import { cloneMcpConfig, setGlobalServerDefinition } from "./config-server-scope.ts";
export { cloneMcpConfig };
import type {
  HostConfigDiscovery,
  ImportKind,
  McpConfig,
  McpConfigValidationError,
  ServerEntry,
} from "./config-types.ts";
import { isImportKind } from "./config-validation.ts";
import type { ServerProvenance } from "./types.ts";

export class ConfigReadCache implements ImportReader {
  private readonly cwd: string;
  private readonly includeProject: boolean;
  private readonly validatedByPath = new Map<
    string,
    { config: McpConfig | null; errors: McpConfigValidationError[] }
  >();
  private readonly importsByKind = new Map<ImportKind, ImportedConfig | null>();

  constructor(cwd: string, includeProject: boolean) {
    this.cwd = cwd;
    this.includeProject = includeProject;
  }

  readValidated(
    filePath: string,
    label: string,
  ): { config: McpConfig | null; errors: McpConfigValidationError[] } {
    const cached = this.validatedByPath.get(filePath);
    if (cached) {
      return cached;
    }
    const result = readValidatedConfigWithDiagnostics(filePath, label);
    this.validatedByPath.set(filePath, result);
    return result;
  }

  readImport(kind: ImportKind, warningPrefix?: string): ImportedConfig | null {
    if (this.importsByKind.has(kind)) {
      return this.importsByKind.get(kind) ?? null;
    }
    const loaded = loadImportedConfig(
      kind,
      this.cwd,
      warningPrefix ?? `Failed to import MCP config from ${kind}:`,
      this.includeProject,
    );
    this.importsByKind.set(kind, loaded);
    return loaded;
  }
}

function classifyExcludedSource(
  source: ConfigSourceSpec,
  options: {
    cwd: string;
    includeProject: boolean;
    includeNativePi: boolean;
    includeNativePiProject: boolean;
    sourceFilter: ((source: ConfigSourceSpec) => boolean) | undefined;
  },
): string | undefined {
  if (!options.includeProject && isProjectConfigSource(source, options.cwd)) {
    return "Project is not trusted";
  }
  if (!options.includeNativePi && source.id === "native-pi-global") {
    return "Native Pi user config disabled";
  }
  if (!options.includeNativePiProject && source.id === "native-pi-project") {
    return "Native Pi project config disabled";
  }
  return options.sourceFilter && !options.sourceFilter(source)
    ? "Excluded by host source filter"
    : undefined;
}

function partitionConfigSources(input: {
  overridePath: string | undefined;
  cwd: string;
  loadOptions?: LoadMcpConfigOptions;
  sourceFilter?: ((source: ConfigSourceSpec) => boolean) | undefined;
}): {
  allSources: ConfigSourceSpec[];
  filteredSources: ConfigSourceSpec[];
  excludedReasons: Map<string, string>;
} {
  const loadOptions = input.loadOptions ?? {};
  const includeProject = loadOptions.includeProject !== false;
  const includeNativePi = loadOptions.includeNativePi !== false;
  const includeNativePiProject = includeNativePi && loadOptions.includeNativePiProject !== false;
  const allSources = getConfigSources(input.overridePath, input.cwd);
  const filteredSources: ConfigSourceSpec[] = [];
  const excludedReasons = new Map<string, string>();
  for (const source of allSources) {
    const reason = classifyExcludedSource(source, {
      cwd: input.cwd,
      includeProject,
      includeNativePi,
      includeNativePiProject,
      sourceFilter: input.sourceFilter,
    });
    if (reason === undefined) {
      filteredSources.push(source);
    } else {
      excludedReasons.set(source.readPath, reason);
    }
  }
  return { allSources, filteredSources, excludedReasons };
}

function resolveHostConfigDiscovery(
  filteredSources: readonly ConfigSourceSpec[],
  cache: ConfigReadCache,
): HostConfigDiscovery {
  let configured: HostConfigDiscovery = "off";
  for (const source of filteredSources) {
    if (source.id === "native-pi-global" || source.id === "native-pi-project") {
      continue;
    }
    const { config } = cache.readValidated(source.readPath, `MCP config from ${source.readPath}`);
    const value = config?.settings?.hostConfigDiscovery;
    if (value === "off" || value === "on") {
      configured = value;
    }
  }
  return configured;
}

function loadDiscoveredHostLayer(
  cache: ConfigReadCache,
  serverPaths: Map<string, string>,
  provenance: Map<string, ServerProvenance> | undefined,
  writePath: string,
  projectWritePath: string,
): McpConfig {
  let config: McpConfig = { mcpServers: {} };
  for (const importKind of Object.keys(importPaths()).filter(isImportKind)) {
    const imported = cache.readImport(
      importKind,
      `Failed to discover imported MCP config from ${importKind}:`,
    );
    if (!imported) {
      continue;
    }
    const importErrors: McpConfigValidationError[] = [];
    const servers = extractImportedServers(imported, importKind, importErrors);
    for (const [name, definition] of Object.entries(servers)) {
      if (hasConfiguredTransport(definition)) {
        serverPaths.set(name, imported.path);
      }
      provenance?.set(
        name,
        isProjectImportedServer(imported, name)
          ? { path: projectWritePath, kind: "project", importKind }
          : { path: writePath, kind: "import", importKind },
      );
    }
    config = mergeConfigs(config, {
      mcpServers: servers,
      ...(importErrors.length > 0 ? { configErrors: importErrors } : {}),
    });
  }
  return config;
}

function collectReplacedServers(
  replacedServers: ReadonlySet<string> | undefined,
  expanded: McpConfig,
  remainingBaseServers: Set<string>,
): ReadonlySet<string> | undefined {
  if (remainingBaseServers.size === 0) {
    return replacedServers;
  }
  const combined = new Set(replacedServers ?? []);
  for (const [name, entry] of Object.entries(expanded.mcpServers)) {
    if (hasConfiguredTransport(entry) && remainingBaseServers.has(name)) {
      combined.add(name);
      remainingBaseServers.delete(name);
    }
  }
  return combined.size > 0 ? combined : undefined;
}

function mergeLayerWithBase(
  config: McpConfig,
  next: McpConfig,
  replacedServers: ReadonlySet<string> | undefined,
  remainingBaseServers: Set<string>,
): McpConfig {
  const replaceServers = collectReplacedServers(replacedServers, next, remainingBaseServers);
  return mergeConfigs(config, next, replaceServers ? { replaceServers } : undefined);
}

function readCachedSource(
  source: ConfigSourceSpec,
  context: {
    cwd: string;
    cache: ConfigReadCache;
    existingServers: Readonly<Record<string, ServerEntry>>;
    nativePolicies: ReadonlyMap<string, NativeServerPolicy>;
  },
): { loaded: LoadedSourceConfig | null; errors: readonly McpConfigValidationError[] } {
  if (isNativePiConfigSource(source)) {
    return readConfigSourceWithDiagnostics(
      source,
      context.cwd,
      context.existingServers,
      context.nativePolicies,
    );
  }
  const { config, errors } = context.cache.readValidated(
    source.readPath,
    `MCP config from ${source.readPath}`,
  );
  if (!config) {
    return { loaded: null, errors };
  }
  return { loaded: applySourceConfigTransforms(source, config), errors };
}

function isNativePiConfigSource(source: ConfigSourceSpec): source is NativePiConfigSource {
  return source.id === "native-pi-global" || source.id === "native-pi-project";
}

interface LayerAccumulationState {
  config: McpConfig;
  readonly remainingBaseServers: Set<string>;
  readonly provenance: Map<string, ServerProvenance>;
  readonly nativePolicies: Map<string, NativeServerPolicy>;
  readonly loadedSources: LoadedConfigSource[];
  readonly allErrors: McpConfigValidationError[];
  readonly cwd: string;
  readonly includeProject: boolean;
  readonly writePath: string;
  readonly projectWritePath: string;
  readonly pruneOrphans: boolean;
  readonly collectProvenance: boolean;
  readonly cache: ConfigReadCache;
  readonly serverPaths: Map<string, string>;
  readonly readImport: (kind: ImportKind) => ImportedConfig | null;
}

function expandSourceImports(
  source: ConfigSourceSpec,
  config: McpConfig,
  {
    cwd,
    includeProject,
    readImport,
    serverPaths,
  }: Pick<LayerAccumulationState, "cwd" | "includeProject" | "readImport" | "serverPaths">,
): McpConfig {
  const global = !isProjectConfigSource(source, cwd);
  for (const definition of Object.values(config.mcpServers)) {
    setGlobalServerDefinition(definition, global);
  }
  const expanded = expandImports(config, cwd, includeProject, readImport, serverPaths);
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (hasConfiguredTransport(entry)) {
      serverPaths.set(name, source.readPath);
    }
  }
  if (!global) {
    const projectRoot = projectConfigRoot(source) ?? findProjectRoot(cwd) ?? resolve(cwd);
    const resolved = resolveProjectConfigCwds(expanded, projectRoot);
    for (const definition of Object.values(resolved.mcpServers)) {
      setGlobalServerDefinition(definition, false);
    }
    return resolved;
  }
  return expanded;
}

function applySingleSourceLayer(source: ConfigSourceSpec, acc: LayerAccumulationState): McpConfig {
  const { loaded, errors } = readCachedSource(source, {
    cwd: acc.cwd,
    cache: acc.cache,
    existingServers: acc.config.mcpServers,
    nativePolicies: acc.nativePolicies,
  });
  acc.allErrors.push(...errors);
  acc.loadedSources.push({ source, loaded });
  if (!loaded) {
    return acc.config;
  }
  const expanded = expandSourceImports(source, loaded.config, acc);
  acc.allErrors.push(...(expanded.configErrors ?? []));
  updateNativePolicyTracking(acc.nativePolicies, source.id, {
    ...(loaded.nativePolicies ? { loadedPolicies: loaded.nativePolicies } : {}),
    servers: expanded.mcpServers,
    hasTransport: hasConfiguredTransport,
  });
  let nextConfig = mergeLayerWithBase(
    acc.config,
    expanded,
    loaded.replacedServers,
    acc.remainingBaseServers,
  );
  if (acc.pruneOrphans && (source.id === "pi-global" || source.id === "pi-project")) {
    nextConfig = pruneOrphanOverrideEntries(nextConfig);
  }
  if (acc.collectProvenance) {
    addInheritedProvenance(acc.provenance, loaded.config.imports ?? [], {
      userPath: acc.writePath,
      cwd: acc.cwd,
      readImport: acc.readImport,
      source,
    });
    addSourceServerProvenance(acc.provenance, source, Object.keys(loaded.config.mcpServers));
  }
  return nextConfig;
}

export interface MergeConfigLayersOptions {
  readonly overridePath?: string | undefined;
  readonly cwd?: string;
  readonly loadOptions?: LoadMcpConfigOptions;
  readonly baseConfig?: McpConfig;
  readonly baseConfigProvenance?: ReadonlyMap<string, ServerProvenance>;
  readonly sourceFilter?: (source: ConfigSourceSpec) => boolean;
  readonly includeHostDiscovery?: boolean;
  readonly pruneOrphans?: boolean;
  readonly collectProvenance?: boolean;
}

export interface MergeConfigLayersResult {
  readonly config: McpConfig;
  readonly allSources: readonly ConfigSourceSpec[];
  readonly loadedSources: LoadedConfigSource[];
  readonly excludedReasons: ReadonlyMap<string, string>;
  readonly provenance: Map<string, ServerProvenance>;
  readonly errors: McpConfigValidationError[];
  readonly hostConfigDiscovery: HostConfigDiscovery;
  readonly cache: ConfigReadCache;
}

function createLayerAccumulation(input: {
  options: MergeConfigLayersOptions;
  cwd: string;
  includeProject: boolean;
  cache: ConfigReadCache;
}): LayerAccumulationState {
  const { options, cwd, includeProject, cache } = input;
  const initialConfig: McpConfig = options.baseConfig
    ? cloneMcpConfig(options.baseConfig)
    : { mcpServers: {} };
  const collectProvenance = options.collectProvenance === true;
  const pruneOrphans = options.pruneOrphans !== false;
  const serverPaths = new Map<string, string>();
  if (options.baseConfigProvenance !== undefined) {
    for (const [name, entry] of Object.entries(initialConfig.mcpServers)) {
      if (!hasConfiguredTransport(entry)) {
        continue;
      }
      const sourcePath = options.baseConfigProvenance.get(name)?.path;
      if (sourcePath !== undefined) {
        serverPaths.set(name, sourcePath);
      }
    }
  }
  const { writePath } = getPiGlobalWriteTarget(options.overridePath, cwd);
  const importVerb = collectProvenance && !pruneOrphans ? "inspect imported" : "import";
  return {
    config: initialConfig,
    remainingBaseServers: new Set(Object.keys(initialConfig.mcpServers)),
    provenance: new Map(),
    nativePolicies: new Map(),
    loadedSources: [],
    allErrors: [...(initialConfig.configErrors ?? [])],
    cwd,
    includeProject,
    writePath,
    projectWritePath: getProjectPiConfigPath(cwd),
    pruneOrphans,
    collectProvenance,
    cache,
    serverPaths,
    readImport: (kind) =>
      cache.readImport(kind, `Failed to ${importVerb} MCP config from ${kind}:`),
  };
}

function applyDiscoveredHostLayerIfEnabled(
  hostConfigDiscovery: HostConfigDiscovery,
  acc: LayerAccumulationState,
): McpConfig {
  if (hostConfigDiscovery !== "on") {
    return acc.config;
  }
  const discovered = loadDiscoveredHostLayer(
    acc.cache,
    acc.serverPaths,
    acc.collectProvenance ? acc.provenance : undefined,
    acc.writePath,
    acc.projectWritePath,
  );
  acc.allErrors.push(...(discovered.configErrors ?? []));
  return mergeLayerWithBase(acc.config, discovered, undefined, acc.remainingBaseServers);
}

export function mergeConfigLayers(options: MergeConfigLayersOptions = {}): MergeConfigLayersResult {
  return withConfigPaths(() => readConfigLayers(options));
}

function readConfigLayers(options: MergeConfigLayersOptions): MergeConfigLayersResult {
  const cwd = options.cwd ?? process.cwd();
  const loadOptions = options.loadOptions ?? {};
  const includeProject = loadOptions.includeProject !== false;
  const { allSources, filteredSources, excludedReasons } = partitionConfigSources({
    overridePath: options.overridePath,
    cwd,
    loadOptions,
    sourceFilter: options.sourceFilter,
  });
  const cache = new ConfigReadCache(cwd, includeProject);
  const hostConfigDiscovery =
    options.includeHostDiscovery === false
      ? "off"
      : (loadOptions.hostConfigDiscoveryOverride ??
        resolveHostConfigDiscovery(filteredSources, cache));
  const acc = createLayerAccumulation({ options, cwd, includeProject, cache });
  acc.config = applyDiscoveredHostLayerIfEnabled(hostConfigDiscovery, acc);
  for (const source of filteredSources) {
    acc.config = applySingleSourceLayer(source, acc);
  }
  if (acc.pruneOrphans) {
    acc.config = pruneOrphanOverrideEntries(acc.config);
  }
  acc.allErrors.push(
    ...diagnoseEffectiveTransportConflicts(
      acc.config,
      (name) => acc.serverPaths.get(name) ?? "baseConfig",
    ),
  );
  const errors = deduplicateConfigErrors(acc.allErrors);
  if (errors.length > 0) {
    acc.config = { ...acc.config, configErrors: errors };
  }
  return {
    config: acc.config,
    allSources,
    loadedSources: acc.loadedSources,
    excludedReasons,
    provenance: acc.provenance,
    errors,
    hostConfigDiscovery,
    cache,
  };
}

export function inspectMcpConfigSnapshot(
  overridePath?: string,
  cwd = process.cwd(),
  options: LoadMcpConfigOptions = {},
  baseConfig?: McpConfig,
): McpConfigSnapshot {
  return withConfigPaths(() => inspectSnapshot(overridePath, cwd, options, baseConfig));
}

function inspectSnapshot(
  overridePath: string | undefined,
  cwd: string,
  options: LoadMcpConfigOptions,
  baseConfig: McpConfig | undefined,
): McpConfigSnapshot {
  const merged = readConfigLayers({
    overridePath,
    cwd,
    loadOptions: options,
    ...(baseConfig !== undefined ? { baseConfig } : {}),
    collectProvenance: true,
  });
  const includeProject = options.includeProject !== false;
  const imports = buildImportsSummary(merged.cache);
  const activeImportKinds = new Set<ImportKind>(merged.config.imports ?? []);
  const discoverySummary = buildDiscoverySummary({
    loadedSources: merged.loadedSources,
    imports,
    hostConfigDiscovery: merged.hostConfigDiscovery,
    activeImportKinds,
    effectiveServerNames: new Set(Object.keys(merged.config.mcpServers)),
    cache: merged.cache,
    cwd,
  });
  const { blockedServers, blockedPaths } = inspectBlockedProjectSources(
    merged.allSources,
    cwd,
    includeProject,
    new Set(Object.keys(merged.config.mcpServers)),
  );
  return {
    config: merged.config,
    provenance: merged.provenance,
    discoverySummary,
    errors: merged.errors,
    sources: buildSourceReports({
      allSources: merged.allSources,
      loadedSources: merged.loadedSources,
      errors: merged.errors,
      blockedPaths,
      imports,
      cwd,
      excludedReasons: merged.excludedReasons,
      hostConfigDiscovery: merged.hostConfigDiscovery,
      activeImportKinds,
    }),
    blockedServers,
  };
}
