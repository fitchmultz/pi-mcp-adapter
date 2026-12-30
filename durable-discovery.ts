import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mergeConfigs, pruneOrphanOverrideEntries } from "./config-merge.ts";
import type { NativeServerPolicy } from "./config-native-pi-exposure.ts";
import { setGlobalServerDefinition } from "./config-server-scope.ts";
import { cloneMcpConfig, mergeConfigLayers } from "./config-snapshot.ts";
import type { McpConfig, ServerEntry } from "./config-types.ts";
import { setOwnRecordValue } from "./config-validation.ts";
import { applyPostFilterOverlay, applyPreFilterOverlay } from "./durable-overlay.ts";
import {
  applyRemoteGlobalLayers,
  assertNoRemoteDynamicSecrets,
  loadWorkerFallbackConfig,
  mergeRemoteProjectLayers,
  parseConfigTextStrict,
  readEnvFile,
  readRemoteGlobalLayers,
  reconcileSyncedRemoteGlobalLayers,
  resolveRemotePath,
  type RemoteServerSourceLayer,
} from "./durable-remote-config.ts";
import type {
  DurableConfigScope,
  DurableContext,
  DurableExecutionEnv,
  DurableMcpAdapterOptions,
  DurableMcpSettingsOverlay,
} from "./durable-types.ts";
import { writeTerminalWarn } from "./logger.ts";
import type { ServerProvenance } from "./types.ts";

export interface DurableLoadedConfigBundle {
  readonly config: McpConfig;
  readonly provenance: Map<string, string>;
}

function readLocalRoamMachineConfig(): {
  readonly config: McpConfig;
  readonly provenance: Map<string, ServerProvenance>;
} | null {
  const path = join(homedir(), ".config", "pi", "mcp.json");
  if (!existsSync(path)) {
    return null;
  }
  const resolvedPath = resolve(path);
  try {
    const parsed = parseConfigTextStrict(readFileSync(path, "utf-8"), resolvedPath, {});
    const provenance = new Map<string, ServerProvenance>();
    for (const [name, entry] of Object.entries(parsed.mcpServers)) {
      setGlobalServerDefinition(entry, true);
      provenance.set(name, { path: resolvedPath, kind: "user" });
    }
    return { config: parsed, provenance };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeTerminalWarn(`Failed to load MCP config from ${resolvedPath}:`, error);
    return {
      config: {
        mcpServers: {},
        configErrors: [
          {
            severity: "error",
            kind: "parse_error",
            filePath: resolvedPath,
            message,
          },
        ],
      },
      provenance: new Map(),
    };
  }
}

function filterManagedConfig(
  bundle: DurableLoadedConfigBundle,
  shouldManageServer: DurableMcpAdapterOptions["shouldManageServer"],
  scope?: DurableConfigScope,
): DurableLoadedConfigBundle {
  if (!shouldManageServer) {
    return bundle;
  }
  const allDefinitions: Readonly<Record<string, ServerEntry>> = { ...bundle.config.mcpServers };
  const mcpServers: Record<string, ServerEntry> = {};
  const provenance = new Map<string, string>();
  for (const [serverName, definition] of Object.entries(bundle.config.mcpServers)) {
    const sourcePath = bundle.provenance.get(serverName);
    if (!shouldManageServer(serverName, definition, sourcePath, allDefinitions, scope)) {
      continue;
    }
    setOwnRecordValue(mcpServers, serverName, definition);
    if (sourcePath !== undefined) {
      provenance.set(serverName, sourcePath);
    }
  }
  return { config: { ...bundle.config, mcpServers }, provenance };
}

export function resolveTrusted(
  projectTrusted: DurableMcpAdapterOptions["projectTrusted"],
  cwd: string,
  override?: boolean,
): boolean {
  if (override !== undefined) {
    return override;
  }
  if (typeof projectTrusted === "function") {
    return projectTrusted(cwd);
  }
  return projectTrusted ?? true;
}

function buildLocalLoadOptions(
  trusted: boolean,
  includeNativePi: boolean,
  overlay: DurableMcpSettingsOverlay | undefined,
) {
  return {
    includeProject: trusted,
    includeNativePi,
    includeNativePiProject: trusted && includeNativePi,
    ...(overlay?.hostConfigDiscovery !== undefined
      ? { hostConfigDiscoveryOverride: overlay.hostConfigDiscovery }
      : {}),
  };
}

function collectLocalProvenance(input: {
  readonly loaded: McpConfig;
  readonly rawProvenance: ReadonlyMap<string, ServerProvenance>;
  readonly roamGlobal: ReturnType<typeof readLocalRoamMachineConfig>;
  readonly cwd: string;
}): Map<string, string> {
  const provenance = new Map<string, string>();
  for (const name of Object.keys(input.loaded.mcpServers)) {
    const entry = input.rawProvenance.get(name);
    if (entry !== undefined) {
      provenance.set(name, resolve(input.cwd, entry.path));
    } else if (
      input.roamGlobal !== null &&
      Object.hasOwn(input.roamGlobal.config.mcpServers, name)
    ) {
      const machineSource = input.roamGlobal.provenance.get(name);
      if (machineSource !== undefined) {
        provenance.set(name, machineSource.path);
      }
    }
  }
  return provenance;
}

function finalizeLoadedBundle(input: {
  readonly bundle: DurableLoadedConfigBundle;
  readonly overlay: DurableMcpSettingsOverlay | undefined;
  readonly shouldManageServer: DurableMcpAdapterOptions["shouldManageServer"];
  readonly scope: DurableConfigScope;
  readonly cwd: string;
}): DurableLoadedConfigBundle {
  const overlaid = applyPreFilterOverlay(input.bundle, input.overlay);
  const filtered = filterManagedConfig(overlaid, input.shouldManageServer, input.scope);
  return applyPostFilterOverlay(filtered, input.overlay, input.cwd);
}

export function loadLocal(
  options: DurableMcpAdapterOptions,
  cwd: string,
  trusted: boolean,
  envId: string | undefined = options.env?.id,
): DurableLoadedConfigBundle {
  const scope: DurableConfigScope = envId === undefined ? { cwd } : { envId, cwd };
  const overlay = options.resolveOverlay?.();
  if (options.config !== undefined) {
    return finalizeLoadedBundle({
      bundle: { config: cloneMcpConfig(options.config), provenance: new Map() },
      overlay,
      shouldManageServer: options.shouldManageServer,
      scope,
      cwd,
    });
  }
  const includeNativePi = overlay?.includeNativePi ?? options.includeNativePi ?? true;
  const loadOpts = buildLocalLoadOptions(trusted, includeNativePi, overlay);
  const roamGlobal =
    options.configPath === undefined && includeNativePi ? readLocalRoamMachineConfig() : null;
  const merged = mergeConfigLayers({
    overridePath: options.configPath,
    cwd,
    loadOptions: loadOpts,
    ...(roamGlobal !== null
      ? { baseConfig: roamGlobal.config, baseConfigProvenance: roamGlobal.provenance }
      : {}),
    collectProvenance: true,
  });
  const provenance = collectLocalProvenance({
    loaded: merged.config,
    rawProvenance: merged.provenance,
    roamGlobal,
    cwd,
  });
  return finalizeLoadedBundle({
    bundle: { config: merged.config, provenance },
    overlay,
    shouldManageServer: options.shouldManageServer,
    scope,
    cwd,
  });
}

async function loadRemoteMachineLayer(
  readFile: (path: string) => Promise<{ filePath: string; text: string | undefined }>,
  mergeGlobalLayer: (layer: {
    readonly filePath: string;
    readonly config: McpConfig;
    readonly beforeWorkerLocal: boolean;
  }) => void,
): Promise<{ readonly filePath: string; readonly config: McpConfig } | undefined> {
  const { filePath, text } = await readFile("~/.config/pi/mcp.json");
  if (text === undefined) {
    return undefined;
  }
  const config = parseConfigTextStrict(text, filePath, {});
  mergeGlobalLayer({ filePath, config, beforeWorkerLocal: true });
  return { filePath, config };
}

function serversWithoutOverlayOverrides(
  servers: Readonly<Record<string, ServerEntry>>,
  overlay: DurableMcpSettingsOverlay | undefined,
): Readonly<Record<string, ServerEntry>> {
  const overlayServers = overlay?.servers;
  if (overlayServers === undefined) {
    return servers;
  }
  return Object.fromEntries(
    Object.entries(servers).filter(([name]) => !Object.hasOwn(overlayServers, name)),
  );
}

export async function loadRemote(input: {
  readonly options: DurableMcpAdapterOptions;
  readonly cwd: string;
  readonly env: DurableExecutionEnv;
  readonly trusted: boolean;
  readonly context: DurableContext;
}): Promise<DurableLoadedConfigBundle> {
  const { options, cwd, env, trusted, context } = input;
  if (options.config !== undefined) {
    return loadLocal(options, cwd, trusted, env.id);
  }
  const overlay = options.resolveOverlay?.();
  const includeNativePi = overlay?.includeNativePi ?? options.includeNativePi ?? true;
  const provenance = new Map<string, string>();
  const remoteSources = new Map<string, RemoteServerSourceLayer[]>();
  let merged: McpConfig = { mcpServers: {} };

  async function readFile(path: string) {
    const filePath = await resolveRemotePath(env, path, context);
    const text = await readEnvFile(env, filePath, context, options.readEnvTextFile);
    return { filePath, text };
  }

  function mergeGlobalLayer(layer: {
    readonly filePath: string;
    readonly config: McpConfig;
    readonly beforeWorkerLocal: boolean;
    readonly replaceServers?: ReadonlySet<string>;
  }): void {
    const { config, filePath, beforeWorkerLocal, replaceServers } = layer;
    for (const [name, definition] of Object.entries(config.mcpServers)) {
      setGlobalServerDefinition(definition, true);
      provenance.set(name, filePath);
      const list = remoteSources.get(name) ?? [];
      list.push({ filePath, definition, beforeWorkerLocal });
      remoteSources.set(name, list);
    }
    merged = mergeConfigs(
      merged,
      config,
      replaceServers !== undefined && replaceServers.size > 0 ? { replaceServers } : undefined,
    );
  }

  const machineLayer =
    options.configPath === undefined && includeNativePi
      ? await loadRemoteMachineLayer(readFile, mergeGlobalLayer)
      : undefined;
  // Roam supplies a machine reader even for the worker's own NodeExecutionEnv.
  const remoteMachine =
    options.configPath === undefined && !["node:local", "local"].includes(env.id);
  const rawRemoteGlobals = remoteMachine
    ? await readRemoteGlobalLayers({ includeNativePi, readFile })
    : [];
  const replacedWorkerSources = new Set(rawRemoteGlobals.map(({ spec }) => spec.id));
  const { worker, unfilteredConfig } = loadWorkerFallbackConfig({
    overridePath: options.configPath,
    cwd,
    loadOptions: buildLocalLoadOptions(false, includeNativePi, overlay),
    replacedWorkerSources,
  });
  merged = mergeConfigs(merged, worker.config);
  for (const [name, entry] of worker.provenance) {
    provenance.set(name, resolve(cwd, entry.path));
  }
  const nativePolicies = new Map<string, NativeServerPolicy>();
  const mergedRemoteGlobals = await applyRemoteGlobalLayers({
    remoteMachine,
    rawLayers: rawRemoteGlobals,
    machineLayer,
    cwd,
    env,
    context,
    getMerged: () => merged,
    setMerged: (next) => {
      merged = next;
    },
    provenance,
    remoteSources,
    nativePolicies,
    readFile,
    mergeGlobalLayer,
  });
  if (mergedRemoteGlobals.length > 0) {
    merged = pruneOrphanOverrideEntries(merged);
  }
  if (trusted && options.configPath === undefined) {
    merged = await mergeRemoteProjectLayers({
      base: merged,
      provenance,
      remoteSources,
      nativePolicies,
      options,
      cwd,
      env,
      includeNativePi,
      context,
    });
    merged = pruneOrphanOverrideEntries(merged);
  }
  reconcileSyncedRemoteGlobalLayers({
    remoteGlobalLayers: mergedRemoteGlobals,
    loadWorkerGlobals: () => unfilteredConfig,
    merged,
    remoteSources,
  });
  const overlaid = applyPreFilterOverlay({ config: merged, provenance }, overlay);
  const filtered = filterManagedConfig(overlaid, options.shouldManageServer, {
    envId: env.id,
    cwd,
  });
  assertNoRemoteDynamicSecrets(
    serversWithoutOverlayOverrides(filtered.config.mcpServers, overlay),
    remoteSources,
    worker.config.mcpServers,
  );
  return applyPostFilterOverlay(filtered, overlay, cwd);
}
