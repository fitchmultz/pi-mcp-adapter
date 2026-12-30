import type { Context, ContextKey } from "@earendil-works/chord/context";
import { isGlobalServerDefinition } from "./config-server-scope.ts";
import { isServerDisabled } from "./config-protocol.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { resolveServerUrl } from "./utils.ts";
import { isRemoteEnv } from "./durable-remote-config.ts";
import {
  loadLocal,
  loadRemote,
  resolveTrusted,
  type DurableLoadedConfigBundle,
} from "./durable-discovery.ts";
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
import { DurableMcpRuntime } from "./durable-runtime.ts";
import {
  durableTextResult,
  formatDurableResourceOutcome,
  formatDurableToolCallOutcome,
  type DurableToolCallTarget,
} from "./durable-tools.ts";
import { asObjectRecord } from "./mcp-output-values.ts";

import type {
  DurableContext,
  DurableExecutionEnv,
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableOAuthCallbackHandler,
  DurableToolExecutionResult,
  DurableTransportHooks,
} from "./durable-types.ts";

export type { DurableLoadedConfigBundle };

export type DurableConfigDiscovery = typeof DEFAULT_CONFIG_DISCOVERY;

export type * from "./durable-types.ts";

export { hasAdapterSpecificServerConfig } from "./durable-remote-native.ts";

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
  return typeof asObjectRecord(context)?.["value"] === "function";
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

function forwardMissingChordContext(
  parent: Context,
  abortSignal: AbortSignal | undefined,
): Context {
  function value<T>(key: ContextKey<T>): T | undefined;
  function value(key: ContextKey<unknown>): unknown {
    if (typeof key.token === "symbol" && key.token.description === "chord.abortSignal") {
      return abortSignal;
    }
    return parent.value(key);
  }
  return {
    get abortSignal() {
      return abortSignal;
    },
    get telemetry() {
      return parent.telemetry;
    },
    value,
    toString() {
      return parent.toString();
    },
  };
}

function resolveChordEnvAbortSignal(
  context: DurableContext | undefined,
  signal: AbortSignal | undefined,
  ignoreContextAbort: boolean,
): AbortSignal | undefined {
  if (ignoreContextAbort) {
    return signal;
  }
  if (context?.abortSignal === signal) {
    return signal;
  }
  return combineAbortSignals(context?.abortSignal, signal);
}

async function toChordEnvContext(
  context: DurableContext | undefined,
  signal: AbortSignal | undefined,
  ignoreContextAbort = false,
): Promise<DurableContext> {
  const parent = isChordContext(context) ? context : undefined;
  if (parent) {
    const canReuseParent = ignoreContextAbort
      ? parent.abortSignal === undefined && signal === undefined
      : signal === undefined || signal === parent.abortSignal;
    if (canReuseParent) {
      return parent;
    }
  }
  const abortSignal = resolveChordEnvAbortSignal(context, signal, ignoreContextAbort);
  const chord = await import("@earendil-works/chord/context").catch((error: unknown) => {
    if (asObjectRecord(error)?.["code"] !== "ERR_MODULE_NOT_FOUND") {
      throw error;
    }
  });
  if (!chord) {
    return parent
      ? forwardMissingChordContext(parent, abortSignal)
      : fallbackMissingChordContext(abortSignal);
  }
  let base: Context;
  if (parent) {
    base = ignoreContextAbort ? chord.withoutAbortSignal(parent) : parent;
  } else {
    base = chord.BACKGROUND_CONTEXT;
  }
  return abortSignal === undefined ? base : chord.withAbortSignal(abortSignal, base);
}

async function loadScopeBundle(input: {
  readonly options: DurableMcpAdapterOptions;
  readonly cwd: string;
  readonly env: DurableExecutionEnv | undefined;
  readonly trusted: boolean;
  readonly context: DurableContext | undefined;
  readonly signal: AbortSignal | undefined;
  readonly ignoreContextAbort?: boolean;
}): Promise<DurableLoadedConfigBundle> {
  if (input.env !== undefined && isRemoteEnv(input.env, input.options)) {
    return loadRemote({
      options: input.options,
      cwd: input.cwd,
      env: input.env,
      trusted: input.trusted,
      context: await toChordEnvContext(input.context, input.signal, input.ignoreContextAbort),
    });
  }
  return loadLocal(input.options, input.cwd, input.trusted, input.env?.id);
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
  try {
    const serverUrl = resolveServerUrl(definition);
    if (serverUrl === undefined || serverUrl === "" || !supportsOAuth(definition)) {
      return durableTextResult(
        `Server "${server}" does not support OAuth.`,
        { error: "oauth_not_supported", server },
        true,
      );
    }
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
  readonly ownsOutputDirectory?: boolean;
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
    ownsOutputDirectory = false,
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
      ownsOutputDirectory,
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
  readonly ownsOutputDirectory?: boolean;
}): Promise<DurableToolExecutionResult> {
  const {
    manager,
    server,
    uri,
    signal,
    settings,
    outputDirectory,
    ownsOutputDirectory = false,
  } = input;
  try {
    const raw = await manager.readResource(server, uri, signal);
    return await formatDurableResourceOutcome({
      server,
      uri,
      raw,
      settings,
      outputDirectory,
      ownsOutputDirectory,
    });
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
