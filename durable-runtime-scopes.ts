import { throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import type { McpConfig, ServerEntry } from "./config-types.ts";
import type { DurableConfigDiscovery, DurableLoadedConfigBundle } from "./durable.ts";
import {
  ensureDurablePoolConnection,
  findBaseLiveConnection,
  isReusableBaseLocalServer,
  resolveExecutionPool,
  resolveScopeLiveConnection,
  type DurableConnectionObserver,
  type DurableScopedPoolStore,
  type ListingScope,
  type ResolvedPool,
} from "./durable-pools.ts";
import {
  createStaleGenerationError,
  durableFailure,
  formatDurableFailureReason,
  toDurableConnectionSummary,
  type DurableCatalogState,
  type DurableFailureRecord,
} from "./durable-prompt.ts";
import { durableTextResult, type DurableScopedStatus } from "./durable-tools.ts";
import type {
  DurableContext,
  DurableExecutionEnv,
  DurableMcpAdapterOptions,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import type { McpLifecycleManager } from "./lifecycle.ts";
import type { McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function isReconcileTargetCurrent(
  drainPromise: Promise<void> | undefined,
  baseGen: number,
  currentGen: number,
): boolean {
  return drainPromise === undefined && baseGen === currentGen;
}

export interface DurableScopeHost {
  readonly scopedPools: DurableScopedPoolStore;
  readonly options: DurableMcpAdapterOptions;
  readonly discovery: DurableConfigDiscovery;
  readonly connectionObserver: DurableConnectionObserver;
  readonly outputDirectory: string;
  readonly ownsOutputDirectory: boolean;
  readonly ownerSignal: AbortSignal;
  readonly getBaseCwd: () => string;
  readonly getActiveEnv: () => DurableExecutionEnv | undefined;
  readonly getConfig: () => McpConfig;
  readonly getBaseManager: () => McpServerManager;
  readonly getBaseLifecycle: () => McpLifecycleManager;
  readonly getOAuthRuntime: () => McpOAuthRuntime;
  readonly getCurrentGeneration: () => number;
  readonly getGenerationSignal: () => AbortSignal;
  readonly isMetadataCacheEnabled: (env: DurableExecutionEnv | undefined, cwd: string) => boolean;
  readonly isGatewayToolIncluded: () => boolean;
  readonly isGenerationCurrent: (gen: number) => boolean;
  readonly loadConfigFor: (
    cwd: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
    ignoreContextAbort?: boolean,
  ) => Promise<DurableLoadedConfigBundle>;
  readonly catalog: DurableCatalogState;
}

export class DurableScopeCoordinator {
  private readonly host: DurableScopeHost;
  // A non-base execution pool owns one server. Its failures expire with its manager.
  private readonly failures = new WeakMap<McpServerManager, DurableFailureRecord>();

  constructor(host: DurableScopeHost) {
    this.host = host;
  }

  async getScopedStatus(
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableScopedStatus> {
    const scope = await this.resolveListingScope(undefined, env, context, signal);
    const snapshot = this.host.catalog.buildStatusSnapshot(
      scope.config,
      (name) => toDurableConnectionSummary(this.getScopeConnection(scope, name)),
      scope.isBaseWorkspace ? undefined : (name) => this.getFailure(scope, name),
    );
    const errors = new Map<string, string>();
    for (const { name, status } of snapshot.servers) {
      if (status === "failed" || status === "needs-auth") {
        const message = formatDurableFailureReason(this.getFailure(scope, name)?.message);
        if (message !== undefined) {
          errors.set(name, message);
        }
      }
    }
    return { snapshot, errors };
  }

  getFailure(scope: ListingScope, name: string): DurableFailureRecord | undefined {
    const pool = this.host.scopedPools.get(scope.envId, scope.cwd, name);
    if (scope.isBaseWorkspace || pool?.reuseBase === true) {
      return this.host.catalog.failureTracker.get(name);
    }
    return pool && this.failures.get(pool.manager);
  }

  recordFailure(pool: ResolvedPool, name: string, message: string): void {
    if (pool.isBaseWorkspace) {
      this.host.catalog.recordFailure(name, message);
    } else {
      this.failures.set(pool.manager, durableFailure(message, this.failures.get(pool.manager)));
    }
  }

  clearFailure(pool: ResolvedPool, name: string): void {
    if (pool.isBaseWorkspace) {
      this.host.catalog.failureTracker.delete(name);
    } else {
      this.failures.delete(pool.manager);
    }
  }

  canReuseBaseLocal(
    serverName: string,
    definition: ServerEntry | undefined,
    env: DurableExecutionEnv | undefined,
  ): boolean {
    return isReusableBaseLocalServer({
      serverName,
      baseServers: this.host.getConfig().mcpServers,
      definition,
      hasTransportHooks: this.host.options.resolveTransportHooks !== undefined,
      isRemote:
        this.host.discovery.isRemoteEnv(env, this.host.options) ||
        this.host.discovery.isRemoteEnv(this.host.getActiveEnv(), this.host.options),
      isCwdSensitive: this.host.discovery.isServerCwdSensitive,
    });
  }

  getScopeConnection(
    scope: ListingScope | undefined,
    serverName: string,
  ): ServerConnection | undefined {
    return resolveScopeLiveConnection({
      scope,
      serverName,
      scopedPools: this.host.scopedPools,
      findBase: (name) => this.findLiveConnection(name),
      canReuseBaseLocal: (name, def) =>
        this.canReuseBaseLocal(name, def, scope ? { id: scope.envId, cwd: scope.cwd } : undefined),
    });
  }

  findLiveConnection(serverName: string): ServerConnection | undefined {
    const activeEnv = this.host.getActiveEnv();
    return findBaseLiveConnection({
      serverName,
      baseManager: this.host.getBaseManager(),
      baseDef: this.host.getConfig().mcpServers[serverName],
      baseCwd: this.host.getBaseCwd(),
      baseEnvId: activeEnv?.id ?? "local",
      scopedPools: this.host.scopedPools,
    });
  }

  resolveListingScope(
    serverName: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ListingScope> {
    const callerSignal =
      signal === context?.abortSignal ? signal : combineAbortSignals(signal, context?.abortSignal);
    throwIfAborted(callerSignal);
    const activeEnv = this.host.getActiveEnv();
    const targetCwd = env !== undefined ? env.cwd : this.host.getBaseCwd();
    return this.host.scopedPools.resolveScope({
      baseCwd: this.host.getBaseCwd(),
      activeEnv,
      env,
      serverName,
      discovery: this.host.discovery,
      options: this.host.options,
      config: this.host.getConfig(),
      generation: this.host.getGenerationSignal(),
      callerSignal,
      canReuseBase: (name, def) => this.canReuseBaseLocal(name, def, env ?? activeEnv),
      loadConfig: (cwd, target, flightSignal) =>
        this.host.loadConfigFor(cwd, target, context, flightSignal, true),
      onMetadataChanged: (manager, name) =>
        this.host.connectionObserver.handleMetadataChanged(manager, name),
      seedPriorDiscovery: (manager, config) => {
        if (this.host.isMetadataCacheEnabled(env ?? activeEnv, targetCwd)) {
          this.host.discovery.seedPriorDiscovery(manager, config);
        }
      },
      onConnectionChanged: (change) => {
        const { manager, serverName: name } = change;
        if (manager.getConnection(name)?.status === "connected") {
          this.failures.delete(manager);
        }
        this.host.connectionObserver.handlePoolConnectionChanged(change);
      },
    });
  }

  async refreshListingCatalogs(
    scope: ListingScope,
    server: string | undefined,
    signal: AbortSignal | undefined,
    catalog: "resources" | "prompts",
  ): Promise<void> {
    const names = server !== undefined ? [server] : Object.keys(scope.config.mcpServers);
    const refreshTasks: Promise<void>[] = [];
    for (const name of names) {
      if (catalog === "resources" && scope.config.mcpServers[name]?.exposeResources === false) {
        continue;
      }
      const conn = this.getScopeConnection(scope, name);
      if (conn?.status !== "connected") {
        continue;
      }
      const stale =
        catalog === "resources"
          ? conn.resourceTemplatesStale === true
          : conn.promptsInvalidated === true;
      if (server === undefined && !stale) {
        continue;
      }
      const manager = this.listingManagerFor(scope, name);
      if (manager !== undefined) {
        refreshTasks.push(
          catalog === "resources"
            ? manager.refreshStaleResourceCatalogs(name, signal)
            : manager.refreshPromptCatalog(name, signal),
        );
      }
    }
    await Promise.all(refreshTasks);
  }

  async withConnectedPool(
    serverName: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    fn: (pool: ResolvedPool) => Promise<DurableToolExecutionResult>,
    rejectDefinition?: (definition: ServerEntry) => DurableToolExecutionResult | undefined,
  ): Promise<DurableToolExecutionResult> {
    const gen = this.host.getCurrentGeneration();
    const pool = await this.resolvePoolFor(serverName, env, context, signal);
    if (pool.error !== undefined) {
      return pool.error;
    }
    if (!this.host.isGenerationCurrent(gen)) {
      throw createStaleGenerationError();
    }
    const rejected = rejectDefinition?.(pool.definition);
    if (rejected !== undefined) {
      return rejected;
    }
    const connectError = await ensureDurablePoolConnection({
      pool,
      serverName,
      signal,
      gen,
      includeGatewayTool: this.host.isGatewayToolIncluded(),
      isGenerationCurrent: (g) => this.host.isGenerationCurrent(g),
      onFailure: (message) => this.recordFailure(pool, serverName, message),
    });
    if (connectError !== undefined) {
      return connectError;
    }
    if (!this.host.isGenerationCurrent(gen)) {
      throw createStaleGenerationError();
    }
    return fn(pool);
  }

  getPrompt(
    server: string,
    promptName: string,
    rawArgs: Record<string, unknown> | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    return this.withConnectedPool(server, env, context, signal, (pool) =>
      this.host.discovery.invokeGetPrompt({
        manager: pool.manager,
        server,
        promptName,
        rawArgs,
        signal,
      }),
    );
  }

  readResource(
    server: string,
    uri: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    return this.withConnectedPool(
      server,
      env,
      context,
      signal,
      (pool) =>
        this.host.discovery.invokeResourceRead({
          manager: pool.manager,
          server,
          uri,
          signal,
          settings: pool.config.settings ?? this.host.getConfig().settings,
          outputDirectory: this.host.outputDirectory,
          ownsOutputDirectory: this.host.ownsOutputDirectory,
        }),
      (definition) =>
        definition.exposeResources === false
          ? durableTextResult(
              `Resources are disabled for server "${server}".`,
              { error: "resources_disabled", server, uri },
              true,
            )
          : undefined,
    );
  }

  async resolvePoolFor(
    serverName: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedPool | { readonly error: DurableToolExecutionResult }> {
    const callerSignal =
      signal === context?.abortSignal ? signal : combineAbortSignals(signal, context?.abortSignal);
    throwIfAborted(callerSignal);
    const gen = this.host.getCurrentGeneration();
    const scope = await this.resolveListingScope(serverName, env, context, signal);
    throwIfAborted(callerSignal);
    if (!this.host.isGenerationCurrent(gen)) {
      throw createStaleGenerationError();
    }
    return resolveExecutionPool(scope, serverName, {
      manager: this.host.getBaseManager(),
      lifecycle: this.host.getBaseLifecycle(),
      oauthRuntime: this.host.getOAuthRuntime(),
    });
  }

  async authStart(
    server: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    const pool = await this.resolvePoolFor(server, env, context, signal);
    if (pool.error) {
      return pool.error;
    }
    throwIfAborted(signal);
    return this.host.discovery.runAuthStart({
      server,
      definition: pool.definition,
      oauthRuntime: pool.oauthRuntime,
      signal: combineAbortSignals(this.host.ownerSignal, context.abortSignal),
    });
  }

  async authComplete(
    server: string,
    input: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    waitForCallback = false,
  ): Promise<DurableToolExecutionResult> {
    const pool = await this.resolvePoolFor(
      server,
      env,
      context,
      input === undefined && waitForCallback
        ? combineAbortSignals(this.host.ownerSignal, this.host.getGenerationSignal())
        : signal,
    );
    if (pool.error) {
      return pool.error;
    }
    return this.host.discovery.runAuthComplete({
      server,
      input,
      waitForCallback,
      oauthRuntime: pool.oauthRuntime,
      signal: combineAbortSignals(this.host.ownerSignal, context.abortSignal),
      onAuthenticated: () => this.clearFailure(pool, server),
    });
  }

  private listingManagerFor(scope: ListingScope, serverName: string): McpServerManager | undefined {
    const conn = this.getScopeConnection(scope, serverName);
    if (!conn || conn.status !== "connected") {
      return undefined;
    }
    const perServer = this.host.scopedPools.get(scope.envId, scope.cwd, serverName)?.manager;
    if (perServer?.getConnection(serverName) === conn) {
      return perServer;
    }
    if (scope.pool?.manager.getConnection(serverName) === conn) {
      return scope.pool.manager;
    }
    return this.host.getBaseManager().getConnection(serverName) === conn
      ? this.host.getBaseManager()
      : undefined;
  }
}
