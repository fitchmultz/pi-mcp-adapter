import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context, ContextKey } from "@earendil-works/chord/context";
import {
  cloneMcpConfig,
  getPiGlobalConfigPath,
  getServerProvenance,
  loadMcpConfig,
  loadMcpConfigWithBase,
} from "./config.ts";
import { expandImports, mergeConfigs, pruneOrphanOverrideEntries } from "./config-merge.ts";
import { mergeConfigLayers } from "./config-snapshot.ts";
import { isGlobalServerDefinition, setGlobalServerDefinition } from "./config-server-scope.ts";
import { isServerDisabled } from "./config-protocol.ts";
import { isAbortError } from "./runtime-owner.ts";
import { resolveServerUrl } from "./utils.ts";
import {
  assertNoRemoteDynamicSecrets,
  expandRemoteImports,
  isRemoteEnv,
  mergeRemoteProjectLayers,
  parseConfigTextStrict,
  readEnvFile,
  resolveRemotePath,
  type RemoteServerSourceLayer,
} from "./durable-remote-config.ts";
import { hasCwdSafeSshArgs, isAbsoluteLocalPath, isSshBinary } from "./stdio-cwd.ts";
import {
  createOAuthRuntime,
  hasPendingAuth,
  supportsOAuth,
  type McpOAuthRuntime,
  type OAuthExternalCallbackHandler,
  type OAuthExternalCallbackResult,
} from "./mcp-oauth-runtime.ts";
import { McpServerManager, type ServerConnection } from "./server-manager.ts";
import type { McpConfig, McpSettings, ServerEntry, ToolPrefix } from "./config-types.ts";
import { isServerToolAllowed, resolveToolPrefix } from "./tool-names.ts";
import type {
  McpPrompt,
  McpResource,
  McpResourceTemplate,
  McpTool,
  ServerCacheEntry,
  ServerProvenance,
} from "./types.ts";
import {
  computeServerHash,
  getServerDefaultCwd,
  isServerCacheUsable,
  isServerCacheValid,
  loadMetadataCache,
  saveMetadataCacheAsync,
} from "./metadata-cache.ts";
import {
  serializePrompts,
  serializeResources,
  serializeResourceTemplates,
  serializeTools,
} from "./metadata-cache-format.ts";
import { McpLifecycleManager } from "./lifecycle.ts";
import { applyPostFilterOverlay, applyPreFilterOverlay } from "./durable-overlay.ts";
import { DurableMcpRuntime } from "./durable-runtime.ts";
import {
  durableTextResult,
  formatDurableResourceOutcome,
  formatDurableToolCallOutcome,
  type DurableToolCallTarget,
} from "./durable-tools.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { writeTerminalWarn } from "./logger.ts";

import type {
  DurableConfigScope,
  DurableContext,
  DurableExecutionEnv,
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableMcpSettingsOverlay,
  DurableOAuthCallbackHandler,
  DurableToolExecutionResult,
  DurableTransportHooks,
} from "./durable-types.ts";

export interface DurableLoadedConfigBundle {
  readonly config: McpConfig;
  readonly provenance: Map<string, string>;
}

export type DurableConfigDiscovery = typeof DEFAULT_CONFIG_DISCOVERY;

export type {
  DurableConfigScope,
  DurableContentBlock,
  DurableContext,
  DurableExecutionEnv,
  DurableExtension,
  DurableImageContent,
  DurableJsonObject,
  DurableJsonValue,
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableMcpPhase,
  DurableMcpSettingsOverlay,
  DurableOAuthCallbackHandler,
  DurableOAuthReturnRegistration,
  DurableOAuthReturnResult,
  DurablePromptInput,
  DurablePromptSection,
  DurableRegistry,
  DurableServerInfo,
  DurableStdioTransportInput,
  DurableTextContent,
  DurableToolControl,
  DurableToolDiagnostic,
  DurableToolExecutionApi,
  DurableToolExecutionResult,
  DurableToolNamespace,
  DurableToolRegistration,
  DurableTransportHooks,
} from "./durable-types.ts";

const BARE_SERVER_KEYS = new Set(["url", "command", "args", "description"]);
const NON_EMPTY_OBJECT_KEYS = new Set(["headers", "env", "toolExposure"]);
const NON_EMPTY_ARRAY_KEYS = new Set(["includeTools", "excludeTools"]);
const NON_EMPTY_STRING_KEYS = new Set(["socket", "cwd", "bearerToken", "bearerTokenEnv"]);
const TRUE_ONLY_FLAG_KEYS = new Set(["disabled", "debug", "retryOnTransportFailure"]);

function isInterpolatedUrl(url: unknown): boolean {
  return typeof url === "string" && (url.includes("${") || url.trim().startsWith("!"));
}

function isAdapterSpecificField(key: string, value: unknown): boolean {
  if (BARE_SERVER_KEYS.has(key) || value === undefined) {
    return false;
  }
  if (NON_EMPTY_OBJECT_KEYS.has(key)) {
    const rec = asObjectRecord(value);
    return rec !== undefined && Object.keys(rec).length > 0;
  }
  if (NON_EMPTY_ARRAY_KEYS.has(key)) {
    return Array.isArray(value) && value.length > 0;
  }
  if (NON_EMPTY_STRING_KEYS.has(key)) {
    return typeof value === "string" && value.trim() !== "";
  }
  if (TRUE_ONLY_FLAG_KEYS.has(key)) {
    return value === true;
  }
  return value !== null;
}

/** True whenever a server entry uses any adapter-specific feature beyond bare `{ url }` or `{ command, args }`. */
export function hasAdapterSpecificServerConfig(definition: ServerEntry): boolean {
  if (isInterpolatedUrl(definition.url)) {
    return true;
  }
  for (const [key, value] of Object.entries(definition)) {
    if (isAdapterSpecificField(key, value)) {
      return true;
    }
  }
  return false;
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

// The standalone adapter cannot load Chord or Pi telemetry at runtime.
const noop = () => undefined;
const counter = Object.freeze({ add: noop });
const histogram = Object.freeze({ record: noop });
const NOOP_TELEMETRY_SPAN: Context["telemetry"] = Object.freeze<Context["telemetry"]>({
  metrics: Object.freeze({
    counter: () => counter,
    upDownCounter: () => counter,
    histogram: () => histogram,
  }),
  propagation: Object.freeze({ inject: noop, extract: () => NOOP_TELEMETRY_SPAN }),
  startSpan: async (_options, callback) => callback(NOOP_TELEMETRY_SPAN),
  addLink: noop,
  addEvent: noop,
  setAttributes: noop,
  setStatus: noop,
});

function isChordContext(context: DurableContext | undefined): context is Context {
  return typeof asObjectRecord(context)?.value === "function";
}

function fallbackMissingChordContext(abortSignal: AbortSignal | undefined): Context {
  // Chord children inherit these through value(), not the parent's properties. The
  // private keys aren't exported, and the standalone adapter has no Chord runtime.
  function value<T>(key: ContextKey<T>): T | undefined;
  function value(key: Pick<ContextKey<unknown>, "token">): unknown {
    const description = typeof key.token === "symbol" ? key.token.description : undefined;
    if (description === "chord.abortSignal") {
      return abortSignal;
    }
    return description === "chord.telemetry" ? NOOP_TELEMETRY_SPAN : undefined;
  }
  return Object.freeze({
    abortSignal,
    telemetry: NOOP_TELEMETRY_SPAN,
    value,
    toString: () => "[Context DurableFallback]",
  });
}

function forwardMissingChordContext(parent: Context, signal: AbortSignal | undefined): Context {
  const parentSignal = parent.abortSignal;
  let abortSignal = parentSignal;
  if (signal !== undefined) {
    abortSignal = parentSignal === undefined ? signal : AbortSignal.any([parentSignal, signal]);
  }
  return {
    get abortSignal() {
      return abortSignal;
    },
    get telemetry() {
      return parent.telemetry;
    },
    value(key) {
      return parent.value(key);
    },
    toString() {
      return parent.toString();
    },
  };
}

async function toChordEnvContext(
  context: DurableContext | undefined,
  signal: AbortSignal | undefined,
): Promise<DurableContext> {
  const parent = isChordContext(context) ? context : undefined;
  if (parent && (signal === undefined || signal === parent.abortSignal)) {
    return parent;
  }
  const abortSignal = signal ?? context?.abortSignal;
  const chord = await import("@earendil-works/chord/context").catch((error: unknown) => {
    if (asObjectRecord(error)?.code !== "ERR_MODULE_NOT_FOUND") {
      throw error;
    }
  });
  if (!chord) {
    if (parent) {
      return forwardMissingChordContext(parent, signal);
    }
    return fallbackMissingChordContext(abortSignal);
  }
  const base = parent ?? chord.BACKGROUND_CONTEXT;
  return abortSignal === undefined ? base : chord.withAbortSignal(abortSignal, base);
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
    mcpServers[serverName] = definition;
    if (sourcePath !== undefined) {
      provenance.set(serverName, sourcePath);
    }
  }
  return { config: { ...bundle.config, mcpServers }, provenance };
}

function resolveTrusted(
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

function loadLocal(
  options: DurableMcpAdapterOptions,
  cwd: string,
  trusted: boolean,
  envId = options.env?.id,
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
  const loaded = roamGlobal
    ? loadMcpConfigWithBase(undefined, cwd, loadOpts, roamGlobal.config, {
        baseConfigProvenance: roamGlobal.provenance,
      })
    : loadMcpConfig(options.configPath, cwd, loadOpts);
  const provenance = collectLocalProvenance({
    loaded,
    rawProvenance: getServerProvenance(options.configPath, cwd, loadOpts),
    roamGlobal,
    cwd,
  });
  return finalizeLoadedBundle({
    bundle: { config: loaded, provenance },
    overlay,
    shouldManageServer: options.shouldManageServer,
    scope,
    cwd,
  });
}

function reconcileSyncedRemoteDefinitions(input: {
  readonly adapterLayer: { readonly config: McpConfig };
  readonly worker: ReturnType<typeof mergeConfigLayers>;
  readonly cwd: string;
  readonly useSyncedDefinitions: (adapter: McpConfig, workerGlobals: McpConfig) => void;
}): void {
  const path = getPiGlobalConfigPath();
  const { config } = input.worker.cache.readValidated(path, `MCP config from ${path}`);
  if (config) {
    const expanded = expandImports(config, input.cwd, false, (kind) =>
      input.worker.cache.readImport(kind),
    );
    input.useSyncedDefinitions(
      input.adapterLayer.config,
      mergeConfigs(input.worker.config, expanded),
    );
  }
}

async function loadRemote(input: {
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

  async function readGlobalLayer(path: string, kind: "machine" | "adapter") {
    const { filePath, text } = await readFile(path);
    if (text === undefined) {
      return;
    }
    // Adapter pins can target imports that have not been expanded yet.
    const config = parseConfigTextStrict(text, filePath, kind === "machine" ? {} : undefined);
    return { filePath, config, beforeWorkerLocal: kind === "machine" };
  }

  function mergeGlobalLayer(layer: Awaited<ReturnType<typeof readGlobalLayer>>): void {
    if (!layer) {
      return;
    }
    const { config, filePath, beforeWorkerLocal } = layer;
    for (const [name, definition] of Object.entries(config.mcpServers)) {
      setGlobalServerDefinition(definition, true);
      provenance.set(name, filePath);
      const list = remoteSources.get(name) ?? [];
      list.push({ filePath, definition, beforeWorkerLocal });
      remoteSources.set(name, list);
    }
    merged = mergeConfigs(merged, config);
  }

  function useSyncedDefinitions(adapter: McpConfig, workerGlobals: McpConfig): void {
    for (const [name, definition] of Object.entries(adapter.mcpServers)) {
      const local = workerGlobals.mcpServers[name];
      const final = merged.mcpServers[name];
      const layers = remoteSources.get(name);
      if (local && final && layers && isDeepStrictEqual(local, final)) {
        merged.mcpServers[name] = setGlobalServerDefinition(local, isGlobalServerDefinition(final));
        // Only the synced adapter entry is worker-owned. Still check machine and project files.
        remoteSources.set(
          name,
          layers.filter((layer) => layer.definition !== definition),
        );
      }
    }
  }

  if (options.configPath === undefined && includeNativePi) {
    mergeGlobalLayer(await readGlobalLayer("~/.config/pi/mcp.json", "machine"));
  }
  // Roam supplies a machine reader even for the worker's own NodeExecutionEnv.
  const adapterLayer =
    options.configPath === undefined && !["node:local", "local"].includes(env.id)
      ? await readGlobalLayer("~/.pi/agent/fitch-mcp-adapter/mcp.json", "adapter")
      : undefined;
  const worker = mergeConfigLayers({
    overridePath: options.configPath,
    cwd,
    loadOptions: buildLocalLoadOptions(false, includeNativePi, overlay),
    sourceFilter: (source) => !adapterLayer || source.id !== "pi-global",
    collectProvenance: true,
  });
  merged = mergeConfigs(merged, worker.config);
  for (const [name, entry] of worker.provenance) {
    provenance.set(name, resolve(cwd, entry.path));
  }
  if (adapterLayer) {
    adapterLayer.config = await expandRemoteImports(adapterLayer.config, cwd, readFile);
    mergeGlobalLayer(adapterLayer);
    merged = pruneOrphanOverrideEntries(merged);
  }
  if (trusted && options.configPath === undefined) {
    merged = await mergeRemoteProjectLayers({
      base: merged,
      provenance,
      remoteSources,
      options,
      cwd,
      env,
      includeNativePi,
      context,
    });
    merged = pruneOrphanOverrideEntries(merged);
  }
  if (adapterLayer) {
    reconcileSyncedRemoteDefinitions({ adapterLayer, worker, cwd, useSyncedDefinitions });
  }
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

function bridgeOAuthCallback(handler: DurableOAuthCallbackHandler): OAuthExternalCallbackHandler {
  return {
    register: async (input) => {
      const registration = await handler.register(input);
      if (!registration) {
        return;
      }
      return {
        redirectUrl: registration.redirectUrl,
        waitForCallback: async (signal?: AbortSignal): Promise<OAuthExternalCallbackResult> => {
          const result = await registration.waitForCallback(signal);
          return {
            ...(result.code !== undefined ? { code: result.code } : {}),
            ...(result.state !== undefined ? { state: result.state } : {}),
            ...(result.iss !== undefined ? { iss: result.iss } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
            ...(result.errorDescription !== undefined
              ? { errorDescription: result.errorDescription }
              : {}),
          };
        },
        dispose: () => {
          registration.dispose();
        },
      };
    },
  };
}

function createOwnedOAuthRuntime(
  handler: DurableOAuthCallbackHandler | undefined,
  fetch?: typeof globalThis.fetch,
): McpOAuthRuntime {
  return createOAuthRuntime({
    ...(handler ? { externalCallback: bridgeOAuthCallback(handler) } : {}),
    ...(fetch ? { fetch } : {}),
  });
}

function isServerCwdSensitive(definition: ServerEntry): boolean {
  if (!isGlobalServerDefinition(definition)) {
    return true;
  }
  if (typeof definition.command !== "string" || definition.command.trim() === "") {
    return false;
  }
  if (definition.cwd !== undefined && isAbsoluteLocalPath(definition.cwd)) {
    return false;
  }
  return !(
    isSshBinary(definition.command) && hasCwdSafeSshArgs(definition.args ?? [], definition.env)
  );
}

async function runDurableAuthStart(options: {
  readonly server: string;
  readonly definition: ServerEntry | undefined;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly signal: AbortSignal | undefined;
}): Promise<DurableToolExecutionResult> {
  const { server, definition, oauthRuntime, signal } = options;
  if (server === "" || !definition || isServerDisabled(definition)) {
    return durableTextResult(
      `Server "${server}" is not available for auth.`,
      { error: "server_unavailable", server },
      true,
    );
  }
  const serverUrl = resolveServerUrl(definition);
  if (serverUrl === undefined || serverUrl === "" || !supportsOAuth(definition)) {
    return durableTextResult(
      `Server "${server}" does not support OAuth.`,
      { error: "oauth_not_supported", server },
      true,
    );
  }
  try {
    const { startAuth } = await import("./mcp-auth-flow.ts");
    const started = await startAuth(server, serverUrl, definition, {
      runtime: oauthRuntime,
      ...(signal !== undefined ? { signal } : {}),
    });
    return durableTextResult(
      `Open this URL to authenticate "${server}":\n${started.authorizationUrl}\nThen run mcp({ action: "auth-complete", server: ${JSON.stringify(server)} }).`,
      { mode: "auth-start", server, authorizationUrl: started.authorizationUrl },
    );
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return durableTextResult(
      `Failed to start OAuth for "${server}": ${message}`,
      { error: "auth_start_failed", message },
      true,
    );
  }
}

async function runDurableAuthComplete(options: {
  readonly server: string;
  readonly input: string | undefined;
  readonly waitForCallback?: boolean;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly signal: AbortSignal | undefined;
  readonly onAuthenticated: () => void;
}): Promise<DurableToolExecutionResult> {
  const { server, input, waitForCallback = false, oauthRuntime, signal, onAuthenticated } = options;
  if (server === "") {
    return durableTextResult('auth-complete requires "server".', { error: "missing_server" }, true);
  }
  try {
    const { completeAuthFromInput } = await import("./mcp-auth-flow.ts");
    await completeAuthFromInput(server, input, {
      runtime: oauthRuntime,
      ...(signal !== undefined ? { signal } : {}),
      ...(waitForCallback ? { waitForCallback: true } : {}),
    });
    onAuthenticated();
    return durableTextResult(`Authentication completed for "${server}".`, {
      mode: "auth-complete",
      server,
      status: "authenticated",
    });
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return durableTextResult(
      `Failed to complete OAuth for "${server}": ${message}`,
      { error: "auth_complete_failed", message },
      true,
    );
  }
}

function hydrateCacheIntoRuntime(input: {
  readonly config: McpConfig;
  readonly manager: McpServerManager;
  readonly toolMetadata: Map<string, McpTool[]>;
  readonly resourceMetadata: Map<string, McpResource[]>;
  readonly resourceTemplates: Map<string, McpResourceTemplate[]>;
  readonly promptMetadata: Map<string, McpPrompt[]>;
  readonly serverInstructions: Map<string, string>;
}): void {
  const cache = loadMetadataCache(true, input.config);
  if (!cache) {
    return;
  }
  for (const [name, definition] of Object.entries(input.config.mcpServers)) {
    if (isServerDisabled(definition) || input.toolMetadata.has(name)) {
      continue;
    }
    const entry = cache.servers[name];
    if (entry === undefined || !isServerCacheUsable(entry, definition)) {
      continue;
    }
    input.toolMetadata.set(name, entry.tools);
    input.resourceMetadata.set(name, entry.resources);
    if (entry.resourceTemplates !== undefined) {
      input.resourceTemplates.set(name, entry.resourceTemplates);
    }
    if (entry.prompts !== undefined) {
      input.promptMetadata.set(name, entry.prompts);
    }
    if (entry.instructions !== undefined) {
      input.serverInstructions.set(name, entry.instructions);
    }
    if (entry.priorDiscovery !== undefined && isServerCacheValid(entry, definition)) {
      input.manager.seedPriorDiscovery(name, definition, entry.priorDiscovery);
    }
  }
}

function seedPriorDiscoveryIntoManager(manager: McpServerManager, config: McpConfig): void {
  const cache = loadMetadataCache(true, config);
  if (!cache) {
    return;
  }
  for (const [name, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const entry = cache.servers[name];
    if (
      entry !== undefined &&
      isServerCacheUsable(entry, definition) &&
      entry.priorDiscovery !== undefined &&
      isServerCacheValid(entry, definition)
    ) {
      manager.seedPriorDiscovery(name, definition, entry.priorDiscovery);
    }
  }
}

function persistServerCacheEntry(
  serverName: string,
  connection: ServerConnection,
  definition: ServerEntry,
): void {
  const entry: ServerCacheEntry = {
    configHash: computeServerHash(definition, getServerDefaultCwd(definition)),
    tools: serializeTools(connection.tools),
    resources: serializeResources(connection.resources),
    resourceTemplates: serializeResourceTemplates(connection.resourceTemplates ?? []),
    prompts: serializePrompts(connection.prompts),
    ...(connection.instructions !== undefined ? { instructions: connection.instructions } : {}),
    cachedAt: Date.now(),
  };
  void saveMetadataCacheAsync({ version: 2, servers: { [serverName]: entry } }, true, [
    serverName,
  ]).catch(() => {
    // Cache persistence is best-effort; never interrupt active tool execution.
  });
}

async function invokePoolToolCall(input: {
  readonly manager: McpServerManager;
  readonly config: McpConfig;
  readonly definition: ServerEntry;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly target: DurableToolCallTarget;
  readonly signal: AbortSignal | undefined;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
}): Promise<DurableToolExecutionResult> {
  const {
    manager,
    config,
    definition,
    globalToolPrefix,
    target,
    signal,
    settings,
    outputDirectory,
  } = input;
  const prefix = resolveToolPrefix(definition, config.settings?.toolPrefix ?? globalToolPrefix);
  if (!isServerToolAllowed(target.toolName, target.serverName, prefix, definition)) {
    return durableTextResult(
      `Tool "${target.toolName}" on server "${target.serverName}" is excluded or hidden by configuration.`,
      { error: "tool_not_allowed", server: target.serverName, tool: target.toolName },
      true,
    );
  }
  try {
    const [{ withSessionRecovery }, { trackToolCallOutcome }] = await Promise.all([
      import("./session-recovery.ts"),
      import("./tool-transport.ts"),
    ]);
    const raw = await trackToolCallOutcome(
      () =>
        withSessionRecovery(
          { manager, config, ...(signal !== undefined ? { signal } : {}) },
          target.serverName,
          async (conn) =>
            manager.withInFlight(target.serverName, conn, async () =>
              conn.client.callTool(
                { name: target.toolName, arguments: target.args },
                manager.getRequestOptions(target.serverName, signal),
              ),
            ),
        ),
      signal,
    );
    return await formatDurableToolCallOutcome({
      serverName: target.serverName,
      toolName: target.toolName,
      hasOutputSchema: target.hasOutputSchema,
      preserveStructuredContent: target.preserveStructuredContent === true,
      raw,
      settings,
      outputDirectory,
    });
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return durableTextResult(
      `MCP tool "${target.toolName}" on "${target.serverName}" failed: ${message}`,
      { error: "tool_call_failed", server: target.serverName, tool: target.toolName, message },
      true,
    );
  }
}

async function invokePoolResourceRead(input: {
  readonly manager: McpServerManager;
  readonly server: string;
  readonly uri: string;
  readonly signal: AbortSignal | undefined;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
}): Promise<DurableToolExecutionResult> {
  const { manager, server, uri, signal, settings, outputDirectory } = input;
  try {
    const raw = await manager.readResource(server, uri, signal);
    return await formatDurableResourceOutcome({ server, uri, raw, settings, outputDirectory });
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return durableTextResult(
      `Failed to read resource "${uri}" from "${server}": ${message}`,
      { error: "read_resource_failed", server, uri, message },
      true,
    );
  }
}

async function invokePoolGetPrompt(input: {
  readonly manager: McpServerManager;
  readonly server: string;
  readonly promptName: string;
  readonly rawArgs: Record<string, unknown> | undefined;
  readonly signal: AbortSignal | undefined;
}): Promise<DurableToolExecutionResult> {
  const { manager, server, promptName, rawArgs, signal } = input;
  const stringArgs = rawArgs
    ? Object.fromEntries(
        Object.entries(rawArgs).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
      )
    : undefined;
  try {
    const result = await manager.getPrompt(server, promptName, stringArgs, signal);
    return durableTextResult(JSON.stringify(result, null, 2), {
      mode: "get-prompt",
      server,
      prompt: promptName,
    });
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return durableTextResult(
      `Failed to get prompt "${promptName}": ${message}`,
      { error: "get_prompt_failed", message },
      true,
    );
  }
}

function applyManagerConfigSettings(
  manager: McpServerManager,
  lifecycle: McpLifecycleManager,
  config: McpConfig,
): void {
  manager.setDefaultRequestTimeoutMs(config.settings?.requestTimeoutMs);
  manager.setTraceConfig(config.settings?.trace);
  manager.setExposeSkills(config.settings?.exposeSkills !== false);
  lifecycle.setGlobalIdleTimeout(config.settings?.idleTimeout ?? 10);
  for (const [name, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      lifecycle.unregisterServer(name);
      continue;
    }
    const mode = definition.lifecycle ?? "lazy";
    const persistent = mode === "eager" || mode === "lazy-keep-alive";
    const idleOverride = definition.idleTimeout ?? (persistent ? 0 : undefined);
    lifecycle.registerServer(
      name,
      definition,
      idleOverride !== undefined ? { idleTimeout: idleOverride } : undefined,
    );
    if (mode === "keep-alive") {
      lifecycle.markKeepAlive(name, definition);
    }
  }
}

async function loadScopeBundle(input: {
  readonly options: DurableMcpAdapterOptions;
  readonly cwd: string;
  readonly env: DurableExecutionEnv | undefined;
  readonly trusted: boolean;
  readonly context: DurableContext | undefined;
  readonly signal: AbortSignal | undefined;
}): Promise<DurableLoadedConfigBundle> {
  if (input.env !== undefined && isRemoteEnv(input.env, input.options)) {
    return loadRemote({
      options: input.options,
      cwd: input.cwd,
      env: input.env,
      trusted: input.trusted,
      context: await toChordEnvContext(input.context, input.signal),
    });
  }
  return loadLocal(input.options, input.cwd, input.trusted, input.env?.id);
}

function createManagedPool(input: {
  readonly cwd: string;
  readonly config: McpConfig;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly runtimeSignal: AbortSignal;
  readonly onMetadataChanged: (manager: McpServerManager, serverName: string) => void;
  readonly hooks?: DurableTransportHooks | undefined;
}) {
  const manager = new McpServerManager(input.cwd);
  manager.setTransportHooks(input.hooks);
  manager.setOAuthRuntime(input.oauthRuntime);
  manager.setRuntimeSignal(input.runtimeSignal);
  manager.setMetadataListChangedListener((serverName) => {
    input.onMetadataChanged(manager, serverName);
  });
  const lifecycle = new McpLifecycleManager(manager, (name) =>
    hasPendingAuth(name, input.oauthRuntime),
  );
  applyManagerConfigSettings(manager, lifecycle, input.config);
  return { manager, lifecycle, oauthRuntime: input.oauthRuntime };
}

const DEFAULT_CONFIG_DISCOVERY = {
  createPool: createManagedPool,
  applyConfigSettings: applyManagerConfigSettings,
  isRemoteEnv,
  resolveTrusted,
  loadScope: loadScopeBundle,
  loadLocal,
  createOwnedOAuthRuntime,
  isServerCwdSensitive,
  runAuthStart: runDurableAuthStart,
  runAuthComplete: runDurableAuthComplete,
  hydrateCache: hydrateCacheIntoRuntime,
  seedPriorDiscovery: seedPriorDiscoveryIntoManager,
  persistServerCache: persistServerCacheEntry,
  invokeToolCall: invokePoolToolCall,
  invokeResourceRead: invokePoolResourceRead,
  invokeGetPrompt: invokePoolGetPrompt,
};

export function createDurableMcpAdapter(options?: DurableMcpAdapterOptions): DurableMcpAdapter {
  const resolveOverlay = options?.resolveOverlay;
  const runtimeOptions: DurableMcpAdapterOptions =
    options === undefined || resolveOverlay === undefined
      ? (options ?? {})
      : {
          ...options,
          get includeGatewayTool(): boolean | undefined {
            const disableProxy = resolveOverlay()?.settings?.disableProxyTool;
            if (disableProxy === true) {
              return false;
            }
            return disableProxy === false
              ? (options.includeGatewayTool ?? true)
              : options.includeGatewayTool;
          },
          get includeResourceTools(): boolean {
            return (
              resolveOverlay()?.exposeResources !== false && options.includeResourceTools !== false
            );
          },
        };
  return new DurableMcpRuntime(runtimeOptions, DEFAULT_CONFIG_DISCOVERY);
}
