import { isDeepStrictEqual } from "node:util";
import type {
  CompleteRequestParams,
  CompleteResult,
  GetPromptResult,
  ReadResourceResult,
  RequestOptions,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/client";
import {
  isServerDisabled,
  type CachedPriorDiscovery,
  type ServerDefinition,
  type McpTraceSettings,
} from "./types.ts";
import type { SamplingModel, ServerSamplingConfig } from "./sampling-handler.ts";
import type { ServerElicitationConfig } from "./elicitation-handler.ts";
export type { SamplingModel, ServerSamplingConfig } from "./sampling-handler.ts";
export type { ServerElicitationConfig } from "./elicitation-handler.ts";
import { getRuntimeState, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import { normalizeRequestTimeoutMs, normalizeServerTarget } from "./utils.ts";
import type {
  ServerConnection,
  UiStreamListener,
  MetadataListChangedListener,
  ServerClosedListener,
  ServerCloseReason,
} from "./server-connection.ts";
import { ConnectionLifecycle } from "./connection-lifecycle.ts";
import { ConnectionFactory } from "./connection-factory.ts";
import type { McpTransportFactoryHooks } from "./connection-contracts.ts";
export type {
  McpTransportFactoryHooks,
  McpStdioTransportFactoryInput,
} from "./connection-contracts.ts";
import { ConnectionCallbacks } from "./connection-callbacks.ts";
import { throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { appendStderrToError } from "./connection-stdio.ts";
import { logger } from "./logger.ts";
export type { ServerConnection } from "./server-connection.ts";

export class McpServerManager {
  private readonly lifecycle: ConnectionLifecycle;
  private readonly factory: ConnectionFactory;
  private readonly callbacks: ConnectionCallbacks;
  private serverClosedListener: ServerClosedListener | undefined;
  private connectionChangeListener: (() => void) | undefined;
  private connectionStateListener: ((serverName: string) => void) | undefined;
  private readonly baselineOAuthFetch = new WeakMap<
    McpOAuthRuntime,
    typeof globalThis.fetch | undefined
  >();
  private readonly clearSecrets = () => this.factory.secrets.clear();

  constructor(defaultCwd?: string) {
    this.lifecycle = new ConnectionLifecycle(
      (name, definition, signal, requestSignal) =>
        this.factory.create(name, definition, signal, requestSignal),
      () => this.factory.flushTrace(),
      {
        publish: (connection) => this.callbacks.publish(connection),
        activate: (name, connection) => this.callbacks.activate(name, connection),
        cancelSkillDiscovery: (connection) => this.callbacks.cancelSkillDiscovery(connection),
        close: (name, reason) => {
          this.callbacks.clearServer(name, reason);
          if (reason !== undefined) {
            this.notifyServerClosed(name, reason);
          }
        },
        closeAll: () => {
          this.callbacks.clear();
          this.notifyServerClosed();
        },
        invalidatePrior: (name) => this.invalidatePriorDiscovery(name),
      },
    );
    this.lifecycle.onConnectionChange = (name) => {
      try {
        this.connectionChangeListener?.();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`MCP: connection change listener failed: ${message}`);
      }
      try {
        this.connectionStateListener?.(name);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`MCP: connection state listener failed: ${message}`);
      }
    };
    this.callbacks = new ConnectionCallbacks(this.lifecycle);
    this.factory = new ConnectionFactory(this.lifecycle, this.callbacks, defaultCwd);
    this.callbacks.requestOptionsProvider = (definition) => this.factory.requestOptions(definition);
  }

  setSamplingConfig<TModel extends SamplingModel = SamplingModel>(
    config: ServerSamplingConfig<TModel> | undefined,
  ): void {
    this.callbacks.setSamplingConfig(config);
  }

  setMetadataListChangedListener(listener: MetadataListChangedListener | undefined): void {
    this.callbacks.metadataListChangedListener = listener;
  }

  /** Revalidate tools in place. A cancelled waiter does not cancel other discovery requests. */
  refreshCatalogs(
    name: string,
    options: { force?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<void> {
    return this.callbacks.refreshCatalogs(name, options);
  }

  async refreshStaleCatalogs(signal?: AbortSignal, server?: string): Promise<void> {
    const target = normalizeServerTarget(server);
    const names = target === undefined ? [...this.getAllConnections().keys()] : [target];
    await Promise.all(names.map((name) => this.refreshCatalogs(name, { signal })));
  }

  setServerClosedListener(listener: ServerClosedListener | undefined): void {
    this.serverClosedListener = listener;
  }

  setConnectionChangeListener(listener: (() => void) | undefined): void {
    this.connectionChangeListener = listener;
  }

  /** Observe dropped, reconnected, and closed connections without replacing lifecycle scheduling. */
  setConnectionStateListener(listener: ((serverName: string) => void) | undefined): void {
    this.connectionStateListener = listener;
  }

  private notifyServerClosed(name?: string, reason?: ServerCloseReason): void {
    try {
      this.serverClosedListener?.(name, reason);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const scope = name !== undefined && name !== "" ? ` for ${name}` : "";
      logger.warn(`MCP: server close listener failed${scope}: ${message}`);
    }
  }

  setExposeSkills(enabled: boolean): void {
    this.callbacks.exposeSkills = enabled;
  }

  reconcileSkillDiscovery(name: string, enabled: boolean): void {
    const connection = this.lifecycle.getConnection(name);
    if (connection) {
      this.callbacks.reconcileSkillDiscovery(name, connection, enabled);
    }
  }

  /** @internal */
  refreshStaleResourceCatalogs(name: string, signal?: AbortSignal): Promise<void> {
    return this.callbacks.refreshStaleResourceCatalogs(name, signal);
  }

  /** @internal */
  refreshPromptCatalog(name: string, signal?: AbortSignal): Promise<void> {
    return this.callbacks.refreshPromptCatalog(name, signal);
  }

  /** Wait for skill work already started on current connections, without connecting any servers. */
  async waitForSkills(names: Iterable<string>): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const name of names) {
      const connection = this.lifecycle.getConnection(name);
      const discovery = connection && this.callbacks.pendingSkillDiscovery(connection);
      if (discovery) {
        pending.push(discovery);
      }
    }
    await Promise.all(pending);
  }

  setElicitationConfig(config: ServerElicitationConfig | undefined): void {
    this.callbacks.setElicitationConfig(config);
  }

  setRuntimeSignal(signal: AbortSignal | undefined): void {
    // The manager is constructed before its owning runtime exists; the session signal is
    // bound once the runtime starts and scopes every connection attempt and request.
    if (this.lifecycle.runtimeSignal !== signal) {
      this.lifecycle.runtimeSignal?.removeEventListener("abort", this.clearSecrets);
      this.clearSecrets();
      this.lifecycle.runtimeSignal = signal;
      signal?.addEventListener("abort", this.clearSecrets, { once: true });
    }
  }

  setDefaultRequestTimeoutMs(timeoutMs: number | undefined): void {
    this.factory.defaultRequestTimeoutMs = normalizeRequestTimeoutMs(timeoutMs);
  }

  setDefaultCwd(cwd: string | undefined): void {
    if (this.factory.defaultCwd !== cwd) {
      this.factory.secrets.clear();
      this.factory.defaultCwd = cwd;
      this.factory.resetTraceWriter();
    }
  }

  setTraceConfig(settings: McpTraceSettings | undefined): void {
    if (!isDeepStrictEqual(this.factory.traceSettings, settings)) {
      this.factory.traceSettings = settings;
      this.factory.resetTraceWriter();
    }
  }

  setTransportHooks(hooks: McpTransportFactoryHooks | undefined): void {
    this.factory.transportHooks = hooks;
    const runtime = this.factory.oauthRuntime;
    if (runtime) {
      if (!this.baselineOAuthFetch.has(runtime)) {
        this.baselineOAuthFetch.set(runtime, getRuntimeState(runtime).fetch);
      }
      getRuntimeState(runtime).fetch = hooks?.fetch ?? this.baselineOAuthFetch.get(runtime);
    }
  }

  setOAuthRuntime(runtime: McpOAuthRuntime): void {
    const previous = this.factory.oauthRuntime;
    if (previous && previous !== runtime && this.baselineOAuthFetch.has(previous)) {
      getRuntimeState(previous).fetch = this.baselineOAuthFetch.get(previous);
    }
    if (!this.baselineOAuthFetch.has(runtime)) {
      this.baselineOAuthFetch.set(runtime, getRuntimeState(runtime).fetch);
    }
    this.factory.oauthRuntime = runtime;
    getRuntimeState(runtime).fetch =
      this.factory.transportHooks?.fetch ?? this.baselineOAuthFetch.get(runtime);
  }

  seedPriorDiscovery(
    name: string,
    definition: ServerDefinition,
    entry: CachedPriorDiscovery,
  ): void {
    this.factory.priorDiscovery.seed(name, definition, entry);
  }

  invalidatePriorDiscovery(name: string): void {
    this.factory.secrets.invalidate(name);
    this.factory.priorDiscovery.invalidate(name);
  }

  getRequestOptions(name: string, signal?: AbortSignal): RequestOptions | undefined {
    return this.factory.requestOptions(this.lifecycle.getConnection(name)?.definition, signal);
  }

  async connect(
    name: string,
    definition: ServerDefinition,
    signal?: AbortSignal,
  ): Promise<ServerConnection> {
    return this.lifecycle.connect(name, definition, signal);
  }

  async reconnect(
    name: string,
    definition: ServerDefinition,
    staleConnection: ServerConnection,
    signal?: AbortSignal,
  ): Promise<ServerConnection> {
    return this.lifecycle.reconnect(name, definition, staleConnection, signal);
  }

  retire(name: string, connection: ServerConnection): void {
    this.lifecycle.retire(name, connection);
  }

  async hasFreshOAuthCredentials(
    name: string,
    definition: ServerDefinition,
    stale: ServerConnection,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return await this.factory.hasFreshOAuthCredentials(name, definition, stale, signal);
  }

  async handleUrlElicitationRequired(
    serverName: string,
    error: UrlElicitationRequiredError,
    signal?: AbortSignal,
  ): Promise<"accept" | "decline" | "cancel"> {
    return this.callbacks.handleUrlElicitationRequired(serverName, error, signal);
  }

  registerUiStreamListener(streamToken: string, listener: UiStreamListener): void {
    this.callbacks.registerUiStreamListener(streamToken, listener);
  }

  removeUiStreamListener(streamToken: string): void {
    this.callbacks.removeUiStreamListener(streamToken);
  }

  async getPrompt(
    name: string,
    promptName: string,
    args?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<GetPromptResult> {
    const connection = this.lifecycle.getConnection(name);
    if (!connection || connection.status !== "connected") {
      throw new Error(`Server "${name}" is not connected`);
    }
    try {
      this.touch(name);
      this.incrementInFlight(connection);
      return await connection.client.getPrompt(
        { name: promptName, ...(args ? { arguments: args } : {}) },
        this.getRequestOptions(name, signal),
      );
    } catch (error) {
      const enriched = appendStderrToError(error, connection);
      if (enriched !== undefined) {
        throw enriched;
      }
      throw error;
    } finally {
      this.decrementInFlight(connection);
      this.touchIfCurrent(name, connection);
    }
  }

  async complete(
    name: string,
    params: CompleteRequestParams,
    signal?: AbortSignal,
  ): Promise<CompleteResult> {
    const connection = this.lifecycle.getConnection(name);
    if (!connection || connection.status !== "connected") {
      throw new Error(`Server "${name}" is not connected`);
    }
    throwIfAborted(combineAbortSignals(this.lifecycle.runtimeSignal, signal));
    if (!connection.client.getServerCapabilities()?.completions) {
      return { completion: { values: [] } };
    }
    try {
      this.touch(name);
      this.incrementInFlight(connection);
      return await connection.client.complete(params, this.getRequestOptions(name, signal));
    } finally {
      this.decrementInFlight(connection);
      this.touchIfCurrent(name, connection);
    }
  }

  async readResource(name: string, uri: string, signal?: AbortSignal): Promise<ReadResourceResult> {
    if (isServerDisabled(this.lifecycle.getConnection(name)?.definition)) {
      throw new Error(`MCP server "${name}" is disabled`);
    }
    const connection = this.lifecycle.getConnection(name);
    if (!connection || connection.status !== "connected") {
      throw new Error(`Server "${name}" is not connected`);
    }

    try {
      this.touch(name);
      this.incrementInFlight(connection);
      return await connection.client.readResource({ uri }, this.getRequestOptions(name, signal));
    } catch (error) {
      const enriched = appendStderrToError(error, connection);
      if (enriched !== undefined) {
        throw enriched;
      }
      throw error;
    } finally {
      this.decrementInFlight(connection);
      this.touchIfCurrent(name, connection);
    }
  }

  async close(name: string, reason?: ServerCloseReason): Promise<void> {
    if (reason === "reconnect") {
      this.factory.secrets.invalidate(name);
    }
    return this.lifecycle.close(name, reason);
  }

  async closeAll(): Promise<void> {
    this.lifecycle.runtimeSignal?.removeEventListener("abort", this.clearSecrets);
    this.clearSecrets();
    return this.lifecycle.closeAll();
  }

  getConnection(name: string): ServerConnection | undefined {
    return this.lifecycle.getConnection(name);
  }

  /** Per-server fence bumped whenever a pending connection is closed. */
  getCloseGeneration(name: string): number {
    return this.lifecycle.closeGenerations.get(name) ?? 0;
  }

  getStderrTail(name: string): string {
    const connection = this.lifecycle.getConnection(name);
    const live = connection?.status === "closed" ? "" : (connection?.getStderrTail?.() ?? "");
    return live.length > 0 ? live : this.callbacks.getLastStderrTail(name);
  }

  getAllConnections(): Map<string, ServerConnection> {
    return this.lifecycle.getAllConnections();
  }

  touch(name: string): void {
    this.lifecycle.touch(name);
  }

  private touchIfCurrent(name: string, connection: ServerConnection): void {
    if (this.lifecycle.getConnection(name) === connection) {
      this.touch(name);
    }
  }

  async withInFlight<T>(
    name: string,
    connection: ServerConnection,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.touchIfCurrent(name, connection);
    this.incrementInFlight(connection);
    try {
      return await operation();
    } finally {
      this.decrementInFlight(connection);
      this.touchIfCurrent(name, connection);
    }
  }

  incrementInFlight(connection: ServerConnection): void {
    this.lifecycle.incrementInFlight(connection);
  }

  decrementInFlight(connection: ServerConnection): void {
    this.lifecycle.decrementInFlight(connection);
  }

  inFlightCount(connection: ServerConnection): number {
    return this.lifecycle.inFlightCount(connection);
  }

  isIdle(name: string, timeoutMs: number): boolean {
    return this.lifecycle.isIdle(name, timeoutMs);
  }
}
