import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "./agent-dir.ts";
import { throwIfAborted } from "./abort.ts";
import { isServerDisabled, startsAtBoot } from "./config-protocol.ts";
import type { McpConfig, ServerEntry, ToolPrefix } from "./config-types.ts";
import type { DurableConfigDiscovery, DurableLoadedConfigBundle } from "./durable.ts";
import {
  connectDurablePool,
  resolveExecutionPool,
  DurableScopedPoolStore,
  ensureDurablePoolConnection,
  findBaseLiveConnection,
  isReusableBaseLocalServer,
  reconcileBaseAndScopedPools,
  resolveScopeLiveConnection,
  type ListingScope,
  type ResolvedPool,
} from "./durable-pools.ts";
import {
  buildDurableServerInfo,
  computeReconcileTarget,
  createStaleGenerationError,
  DurableCatalogState,
  DurablePublicationHub,
  formatDurableConnectOutcome,
  formatDurablePoolError,
  formatDurablePromptsPayload,
  formatDurableResourcesPayload,
  normalizeDurableTransportStatus,
  selectDurableRefreshTargets,
  toDurableConnectionSummary,
  type DurablePromptSnapshot,
} from "./durable-prompt.ts";
import {
  buildDurableExtension,
  resolveDurableAliases,
  buildDurableNamespaceName,
  dispatchDurableGatewayAction,
  durableTextResult,
  isDurableToolSchemaDeclarable,
  normalizeDurableInputSchema,
  readDurableSavedResult,
  type DurableGatewayHost,
  type DurableGatewayTarget,
  type DurableResourceListTarget,
  type DurableResourceReadTarget,
  type DurableServerCatalogView,
  type DurableToolCallTarget,
  type DurableToolRuntimeHost,
} from "./durable-tools.ts";
import type {
  DurableContext,
  DurableExecutionEnv,
  DurableExtension,
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableMcpPhase,
  DurableRegistry,
  DurableServerInfo,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import type { McpLifecycleManager } from "./lifecycle.ts";
import { shutdownOAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import {
  combineAbortSignals,
  createMcpRuntimeOwner,
  isAbortError,
  type McpRuntimeOwner,
} from "./runtime-owner.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";
import type { McpStatusSnapshot } from "./types.ts";

const DEFAULT_EXTENSION_NAME = "fitch-mcp-adapter";

export class DurableMcpRuntime
  implements DurableMcpAdapter, DurableToolRuntimeHost, DurableGatewayHost
{
  readonly extensionName: string;
  readonly manager: McpServerManager;
  private readonly options: DurableMcpAdapterOptions;
  private readonly discovery: DurableConfigDiscovery;
  private readonly owner: McpRuntimeOwner;
  private readonly oauthRuntime: McpOAuthRuntime;
  private readonly ownsOAuthRuntime: boolean;
  private readonly baseLifecycle: McpLifecycleManager;
  private readonly scopedPools = new DurableScopedPoolStore();
  private readonly connectionGenerations = new WeakMap<ServerConnection, number>();
  private readonly catalog = new DurableCatalogState();
  private readonly hub: DurablePublicationHub;
  private readonly metadataCacheEnabled: boolean;
  private readonly outputDirectory: string;
  private baseCwd: string;
  private activeEnv: DurableExecutionEnv | undefined;
  private projectTrustedOverride: boolean | undefined;
  private config: McpConfig;
  private currentExtension: DurableExtension;
  private currentPhase: DurableMcpPhase = "idle";
  private currentGeneration = 0;
  private generationAbort = new AbortController();
  private reconcileRequest = 0;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private commitDrainPromise: Promise<void> | undefined;

  constructor(options: DurableMcpAdapterOptions, discovery: DurableConfigDiscovery) {
    this.options = options;
    this.discovery = discovery;
    this.extensionName = options.extensionName ?? DEFAULT_EXTENSION_NAME;
    this.baseCwd = options.cwd ?? options.env?.cwd ?? process.cwd();
    this.activeEnv = options.env;
    this.metadataCacheEnabled = options.metadataCache !== false;
    this.outputDirectory =
      options.outputDirectory ?? join(getAgentDir(), "fitch-mcp-adapter", "outputs");
    this.owner = createMcpRuntimeOwner();
    this.ownsOAuthRuntime = options.oauthRuntime === undefined;
    this.oauthRuntime =
      options.oauthRuntime ?? discovery.createOwnedOAuthRuntime(options.oauthCallbackHandler);
    this.hub = new DurablePublicationHub(
      this.extensionName,
      options.onExtensionChange,
      options.onBusyChange,
    );

    const isInitialRemote =
      this.activeEnv !== undefined && discovery.isRemoteEnv(this.activeEnv, options);
    if (isInitialRemote && options.config === undefined) {
      this.config = { mcpServers: {} };
    } else {
      const trustLocal = !isInitialRemote
        ? discovery.resolveTrusted(options.projectTrusted, this.baseCwd)
        : false;
      this.config = discovery.loadLocal(options, this.baseCwd, trustLocal).config;
    }
    const basePool = discovery.createPool({
      cwd: this.baseCwd,
      config: this.basePoolConfig(),
      oauthRuntime: this.oauthRuntime,
      runtimeSignal: this.owner.signal,
      onMetadataChanged: (mgr, name) => this.handleMetadataChanged(mgr, name),
    });
    this.manager = basePool.manager;
    this.baseLifecycle = basePool.lifecycle;
    this.hydrateAndSeed();
    this.currentExtension = buildDurableExtension(this);
    if (options.registry !== undefined) {
      this.attach(options.registry);
    }
  }

  get phase(): DurableMcpPhase {
    return this.currentPhase;
  }
  get generation(): number {
    return this.currentGeneration;
  }
  get extension(): DurableExtension {
    return this.currentExtension;
  }
  get includeGatewayTool(): boolean {
    return this.options.includeGatewayTool !== false;
  }
  get includeResourceTools(): boolean {
    return this.options.includeResourceTools !== false;
  }
  get markDirectForRoam(): boolean {
    return this.options.markDirectForRoam === true;
  }
  get globalDirectTools(): boolean | undefined {
    return this.config.settings?.directTools;
  }
  get globalToolPrefix(): ToolPrefix | undefined {
    return this.config.settings?.toolPrefix;
  }

  attach(registry: DurableRegistry): () => void {
    return this.isClosed()
      ? () => undefined
      : this.hub.attach(registry, () => this.currentExtension);
  }

  async start(context?: DurableContext): Promise<void> {
    while (this.commitDrainPromise) {
      await this.commitDrainPromise;
    }
    if (this.isClosed() || this.currentPhase === "ready") {
      return;
    }
    if (this.startPromise !== undefined) {
      return this.startPromise;
    }
    const gen = this.currentGeneration;
    this.currentPhase = "starting";
    const operation = this.runStartup(gen, context);
    this.startPromise = operation;
    try {
      await operation;
    } finally {
      if (this.startPromise === operation) {
        this.startPromise = undefined;
      }
    }
  }

  async reconcile(options?: Parameters<DurableMcpAdapter["reconcile"]>[0]): Promise<void> {
    if (this.isClosed()) {
      return;
    }
    const { context, cwd, env, projectTrusted, signal: requested } = options ?? {};
    const signal = combineAbortSignals(this.owner.signal, context?.abortSignal, requested);
    throwIfAborted(signal);
    const request = ++this.reconcileRequest;
    let baseGen;
    let target;
    let config;
    do {
      while (this.commitDrainPromise) {
        await this.commitDrainPromise;
        throwIfAborted(signal);
      }
      baseGen = this.currentGeneration;
      target = computeReconcileTarget({
        currentCwd: this.baseCwd,
        currentEnv: this.activeEnv,
        currentTrusted: this.projectTrustedOverride,
        nextCwd: cwd,
        nextEnv: env,
        nextTrusted: projectTrusted,
      });
      ({ config } = await this.loadConfigFor(
        target.cwd,
        target.env,
        context,
        signal,
        target.projectTrusted,
      ));
      throwIfAborted(signal);
      if (request !== this.reconcileRequest || this.isClosed()) {
        return;
      }
    } while (this.reconcileBaseChanged(baseGen));
    const drain = Promise.withResolvers<undefined>();
    this.commitDrainPromise = drain.promise;
    const gen = ++this.currentGeneration;
    this.generationAbort.abort(createStaleGenerationError());
    this.generationAbort = new AbortController();
    try {
      const removed = await reconcileBaseAndScopedPools({
        previous: this.config.mcpServers,
        next: config.mcpServers,
        cwd: target.cwd,
        envId: target.env?.id ?? "local",
        cwdOrEnvChanged: target.scopeChanged,
        manager: this.manager,
        scopedPools: this.scopedPools,
        oauthRuntime: this.oauthRuntime,
        isCwdSensitive: (definition) =>
          (target.env?.id ?? "local") !== (this.activeEnv?.id ?? "local") ||
          this.discovery.isServerCwdSensitive(definition),
      });
      if (!this.isGenerationCurrent(gen)) {
        return;
      }
      this.commitConfig(config, target, removed, gen);
    } finally {
      this.scopedPools.resume(this.config, this.generationAbort.signal, this.discovery, (conn) =>
        this.connectionGenerations.set(conn, gen),
      );
      if (this.isStarted()) {
        this.baseLifecycle.startHealthChecks(this.generationAbort.signal);
      }
      if (this.commitDrainPromise === drain.promise) {
        this.commitDrainPromise = undefined;
      }
      drain.resolve(undefined);
    }
    if (this.isStarted()) {
      await this.connectBootServers(gen, undefined, context);
      this.markReadyIfStarting(gen);
    }
  }

  private reconcileBaseChanged(gen: number): boolean {
    return this.commitDrainPromise !== undefined || gen !== this.currentGeneration;
  }

  private commitConfig(
    config: McpConfig,
    target: ReturnType<typeof computeReconcileTarget>,
    removed: ReadonlySet<string>,
    gen: number,
  ): void {
    for (const name of removed) {
      this.baseLifecycle.unregisterServer(name);
      this.catalog.clearServer(name);
    }
    for (const conn of this.manager.getAllConnections().values()) {
      this.connectionGenerations.set(conn, gen);
    }
    this.activeEnv = target.env;
    this.baseCwd = target.cwd;
    this.projectTrustedOverride = target.projectTrusted;
    this.config = config;
    if (target.scopeChanged) {
      this.manager.setDefaultCwd(this.baseCwd);
    }
    this.discovery.applyConfigSettings(this.manager, this.baseLifecycle, this.basePoolConfig());
    this.hydrateAndSeed();
    this.publishExtension(gen);
  }

  async refresh(serverName?: string, context?: DurableContext): Promise<void> {
    while (this.commitDrainPromise) {
      await this.commitDrainPromise;
    }
    if (this.isClosed()) {
      return;
    }
    const gen = this.currentGeneration;
    const signal = combineAbortSignals(this.owner.signal, context?.abortSignal);
    throwIfAborted(signal);
    const targets = selectDurableRefreshTargets(
      this.config,
      serverName,
      (name) => this.findLiveConnection(name)?.status === "connected",
    );
    await Promise.allSettled(
      targets.map((name) => {
        const def = this.config.mcpServers[name];
        return def && !isServerDisabled(def)
          ? this.hub.withBusy(() =>
              this.connectAndSyncServer(name, undefined, context, signal, gen, true),
            )
          : Promise.resolve(undefined);
      }),
    );
  }

  status(): McpStatusSnapshot {
    return this.catalog.buildStatusSnapshot(this.config, (name) =>
      toDurableConnectionSummary(this.findLiveConnection(name)),
    );
  }

  async getScopedStatus(
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<McpStatusSnapshot> {
    const scope = await this.resolveListingScope(undefined, env, context, signal);
    return this.catalog.buildStatusSnapshot(
      scope.config,
      (name) => toDurableConnectionSummary(this.getScopeConnection(scope, name)),
      scope.isBaseWorkspace,
    );
  }

  serverInfo(name: string): DurableServerInfo | undefined {
    return buildDurableServerInfo(
      name,
      this.config.mcpServers[name],
      this.catalog.failureTracker.get(name)?.message,
    );
  }

  async close(_context?: DurableContext): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }
    this.currentPhase = "closing";
    this.generationAbort.abort(createStaleGenerationError());
    this.currentGeneration += 1;
    this.catalog.pendingServers.clear();
    this.hub.teardownAll(this.currentExtension);

    const closing = this.runClose();
    this.closePromise = closing;
    try {
      await closing;
    } finally {
      this.currentPhase = "closed";
      this.hub.resetBusy();
    }
  }

  getServerCatalogViews(): readonly DurableServerCatalogView[] {
    return this.buildViewsForScope(this.config, undefined);
  }

  async getScopedCatalogViews(
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<readonly DurableServerCatalogView[]> {
    const scope = await this.resolveListingScope(undefined, env, context, signal);
    return this.buildViewsForScope(scope.config, scope);
  }

  getPromptSnapshot(): DurablePromptSnapshot {
    return this.catalog.buildPromptSnapshot({
      includeGatewayTool: this.includeGatewayTool,
      globalToolPrefix: this.globalToolPrefix,
      views: this.getServerCatalogViews(),
      isSchemaDeclarable: (s) => isDurableToolSchemaDeclarable(normalizeDurableInputSchema(s)),
      getStatus: (name) => this.findLiveConnection(name)?.status,
    });
  }

  executeServerTool(target: DurableToolCallTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (signal) =>
      this.withConnectedPool(target.serverName, target.api.env, target.context, signal, (pool) =>
        this.discovery.invokeToolCall({
          manager: pool.manager,
          config: pool.config,
          definition: pool.definition,
          globalToolPrefix: this.globalToolPrefix,
          target,
          signal,
          settings: pool.config.settings ?? this.config.settings,
          outputDirectory: this.outputDirectory,
        }),
      ),
    );
  }

  executeGateway(target: DurableGatewayTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) => dispatchDurableGatewayAction(this, target, s));
  }
  executeListResources(target: DurableResourceListTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) =>
      this.listResources(target.server, target.api.env, target.context, s, false),
    );
  }
  executeListResourceTemplates(
    target: DurableResourceListTarget,
  ): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) =>
      this.listResources(target.server, target.api.env, target.context, s, true),
    );
  }
  executeReadResource(target: DurableResourceReadTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) =>
      this.readResource(target.server, target.uri, target.api.env, target.context, s),
    );
  }

  async ensureToolsDiscovered(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const scope = await this.resolveListingScope(server, env, context, signal);
    const targets =
      server !== undefined && server !== "" ? [server] : Object.keys(scope.config.mcpServers);
    await Promise.allSettled(
      targets.map(async (name) => {
        if (scope.pool === undefined && this.catalog.toolMetadata.has(name)) {
          return;
        }
        const def = scope.config.mcpServers[name];
        if (def && !isServerDisabled(def)) {
          const gen = this.currentGeneration;
          await this.connectAndSyncServer(name, env, context, signal, gen, false);
        }
      }),
    );
  }

  readSavedResult(args: Record<string, unknown>): Promise<DurableToolExecutionResult> {
    return readDurableSavedResult(args, this.config.settings, this.outputDirectory);
  }

  async listResources(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    templatesOnly: boolean,
  ): Promise<DurableToolExecutionResult> {
    const scope = await this.resolveListingScope(server, env, context, signal);
    if (server !== undefined) {
      const def = scope.config.mcpServers[server];
      if (!def || isServerDisabled(def)) {
        return durableTextResult(
          `Server "${server}" is not available.`,
          { error: "server_unavailable", server },
          true,
        );
      }
      await this.connectAndSyncServer(server, env, context, signal, this.currentGeneration, false);
    }
    return formatDurableResourcesPayload(
      this.buildViewsForScope(scope.config, scope),
      server,
      templatesOnly,
    );
  }

  readResource(
    server: string,
    uri: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    return this.withConnectedPool(server, env, context, signal, (pool) =>
      this.discovery.invokeResourceRead({
        manager: pool.manager,
        server,
        uri,
        signal,
        settings: pool.config.settings ?? this.config.settings,
        outputDirectory: this.outputDirectory,
      }),
    );
  }

  async listPrompts(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    const scope = await this.resolveListingScope(server, env, context, signal);
    if (server !== undefined) {
      const def = scope.config.mcpServers[server];
      if (def && !isServerDisabled(def)) {
        const gen = this.currentGeneration;
        await this.connectAndSyncServer(server, env, context, signal, gen, false);
      }
    }
    return formatDurablePromptsPayload(scope.config, server, (name) => {
      const conn = this.getScopeConnection(scope, name);
      if (conn?.status === "connected") {
        return conn.prompts;
      }
      return scope.pool ? [] : (this.catalog.promptMetadata.get(name) ?? []);
    });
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
      this.discovery.invokeGetPrompt({
        manager: pool.manager,
        server,
        promptName,
        rawArgs,
        signal,
      }),
    );
  }

  async connectServer(
    server: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    forceReconnect: boolean,
  ): Promise<DurableToolExecutionResult> {
    if (server === "") {
      return durableTextResult(
        `${forceReconnect ? "reconnect" : "connect"} requires "server".`,
        { error: "missing_server" },
        true,
      );
    }
    const scope = await this.resolveListingScope(server, env, context, signal);
    const def = scope.config.mcpServers[server];
    if (!def || isServerDisabled(def)) {
      return formatDurablePoolError(server, def, scope.pool !== undefined);
    }
    const conn = await this.connectAndSyncServer(
      server,
      env,
      context,
      signal,
      this.currentGeneration,
      forceReconnect,
    );
    const live = conn?.status === "connected";
    return formatDurableConnectOutcome({
      server,
      forceReconnect,
      status: normalizeDurableTransportStatus(conn?.status),
      toolCount: live ? conn.tools.length : 0,
      resourceCount: live ? conn.resources.length : 0,
      failureMessage: this.catalog.failureTracker.get(server)?.message,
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
    return this.discovery.runAuthStart({
      server,
      definition: pool.definition,
      oauthRuntime: pool.oauthRuntime,
      signal: combineAbortSignals(this.owner.signal, context.abortSignal),
    });
  }

  async authComplete(
    server: string,
    input: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    const pool = await this.resolvePoolFor(server, env, context, signal);
    if (pool.error) {
      return pool.error;
    }
    throwIfAborted(signal);
    return this.discovery.runAuthComplete({
      server,
      input,
      oauthRuntime: pool.oauthRuntime,
      signal: combineAbortSignals(this.owner.signal, context.abortSignal),
      onAuthenticated: () => {
        this.catalog.failureTracker.delete(server);
      },
    });
  }

  private canReuseBaseLocal(
    serverName: string,
    definition: ServerEntry | undefined,
    env: DurableExecutionEnv | undefined,
  ): boolean {
    return isReusableBaseLocalServer({
      serverName,
      baseServers: this.config.mcpServers,
      definition,
      hasTransportHooks: this.options.resolveTransportHooks !== undefined,
      isRemote: this.discovery.isRemoteEnv(env, this.options),
      isCwdSensitive: this.discovery.isServerCwdSensitive,
    });
  }

  private getScopeConnection(
    scope: ListingScope | undefined,
    serverName: string,
  ): ServerConnection | undefined {
    return resolveScopeLiveConnection({
      scope,
      serverName,
      scopedPools: this.scopedPools,
      findBase: (name) => this.findLiveConnection(name),
      canReuseBaseLocal: (name, def) => this.canReuseBaseLocal(name, def, undefined),
    });
  }

  private buildViewsForScope(
    config: McpConfig,
    scope: ListingScope | undefined,
  ): readonly DurableServerCatalogView[] {
    return this.catalog.buildViews({
      config,
      useCache: scope === undefined || scope.isBaseWorkspace,
      fallbackToolPrefix: this.globalToolPrefix,
      resolveAlias: resolveDurableAliases(config.mcpServers, this.options.resolveServerNamespace),
      buildNamespaceName: buildDurableNamespaceName,
      getConnection: (name) => toDurableConnectionSummary(this.getScopeConnection(scope, name)),
      wrap: (entry) => entry,
    });
  }

  private resolveListingScope(
    serverName: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ListingScope> {
    throwIfAborted(signal);
    return this.scopedPools.resolveScope({
      baseCwd: this.baseCwd,
      activeEnv: this.activeEnv,
      env,
      serverName,
      discovery: this.discovery,
      options: this.options,
      config: this.config,
      generation: this.generationAbort.signal,
      canReuseBase: (name, def) => this.canReuseBaseLocal(name, def, env ?? this.activeEnv),
      loadConfig: (cwd, target) => this.loadConfigFor(cwd, target, context, signal),
      onMetadataChanged: (manager, name) => this.handleMetadataChanged(manager, name),
    });
  }

  private async runToolOp(
    context: DurableContext,
    fn: (signal: AbortSignal | undefined) => Promise<DurableToolExecutionResult>,
  ): Promise<DurableToolExecutionResult> {
    while (this.commitDrainPromise) {
      await this.commitDrainPromise;
    }
    if (this.isClosed()) {
      return durableTextResult("MCP adapter is closed.", { error: "adapter_closed" }, true);
    }
    const signal = combineAbortSignals(
      this.owner.signal,
      context.abortSignal,
      this.generationAbort.signal,
    );
    return this.hub.withBusy(async () => {
      throwIfAborted(signal);
      return fn(signal);
    });
  }

  private basePoolConfig(): McpConfig {
    return this.options.resolveTransportHooks ||
      this.discovery.isRemoteEnv(this.activeEnv, this.options)
      ? { ...this.config, mcpServers: {} }
      : this.config;
  }

  private async withConnectedPool(
    serverName: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    fn: (pool: ResolvedPool) => Promise<DurableToolExecutionResult>,
  ): Promise<DurableToolExecutionResult> {
    const gen = this.currentGeneration;
    const pool = await this.resolvePoolFor(serverName, env, context, signal);
    if (pool.error !== undefined) {
      return pool.error;
    }
    if (!this.isGenerationCurrent(gen)) {
      throw createStaleGenerationError();
    }
    const connectError = await ensureDurablePoolConnection({
      pool,
      serverName,
      signal,
      gen,
      isGenerationCurrent: (g) => this.isGenerationCurrent(g),
      onConnected: (conn, g) => this.syncConnectionOutcome(serverName, pool, conn, g),
      onFailure: (message) => this.catalog.recordFailure(serverName, message),
    });
    if (connectError !== undefined) {
      return connectError;
    }
    if (!this.isGenerationCurrent(gen)) {
      throw createStaleGenerationError();
    }
    return fn(pool);
  }

  private isStarted(): boolean {
    return this.currentPhase === "ready" || this.currentPhase === "starting";
  }

  private isClosed(): boolean {
    return this.currentPhase === "closing" || this.currentPhase === "closed";
  }

  private loadConfigFor(
    cwd: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
    projectTrustedOverride = this.projectTrustedOverride,
  ): Promise<DurableLoadedConfigBundle> {
    return this.discovery.loadScope({
      options: this.options,
      cwd,
      env,
      trusted: this.discovery.resolveTrusted(
        this.options.projectTrusted,
        cwd,
        projectTrustedOverride,
      ),
      context,
      signal,
    });
  }

  private markReadyIfStarting(gen: number): void {
    if (this.isGenerationCurrent(gen) && this.currentPhase === "starting") {
      this.currentPhase = "ready";
    }
  }

  private async runStartup(gen: number, context?: DurableContext): Promise<void> {
    const signal = combineAbortSignals(this.owner.signal, context?.abortSignal);
    throwIfAborted(signal);
    this.baseLifecycle.startHealthChecks(this.generationAbort.signal);
    if (
      this.activeEnv !== undefined &&
      this.options.config === undefined &&
      this.discovery.isRemoteEnv(this.activeEnv, this.options)
    ) {
      const remoteBundle = await this.loadConfigFor(this.baseCwd, this.activeEnv, context, signal);
      throwIfAborted(signal);
      if (!this.isGenerationCurrent(gen)) {
        return;
      }
      this.config = remoteBundle.config;
      this.discovery.applyConfigSettings(this.manager, this.baseLifecycle, this.basePoolConfig());
      this.hydrateAndSeed();
      this.publishExtension(gen);
    }
    await this.connectBootServers(gen, signal, context);
    this.markReadyIfStarting(gen);
  }

  private async connectBootServers(
    gen: number,
    signal: AbortSignal | undefined,
    context: DurableContext | undefined,
  ): Promise<void> {
    const bootEntries = Object.entries(this.config.mcpServers).filter(
      ([, def]) => !isServerDisabled(def) && startsAtBoot(def),
    );
    await Promise.allSettled(
      bootEntries.map(([name]) =>
        this.isGenerationCurrent(gen)
          ? this.hub.withBusy(() =>
              this.connectAndSyncServer(name, undefined, context, signal, gen, false),
            )
          : Promise.resolve(undefined),
      ),
    );
    throwIfAborted(signal);
    if (this.isGenerationCurrent(gen) && this.catalog.pendingServers.size > 0) {
      this.catalog.pendingServers.clear();
      this.publishExtension(gen);
    }
  }

  private syncConnectionOutcome(
    serverName: string,
    pool: ResolvedPool,
    connection: ServerConnection,
    gen: number,
  ): void {
    this.connectionGenerations.set(connection, gen);
    if (!pool.isBaseWorkspace) {
      return;
    }
    this.catalog.pendingServers.delete(serverName);
    if (
      connection.status === "connected" &&
      isDeepStrictEqual(this.config.mcpServers[serverName], pool.definition)
    ) {
      this.catalog.recordConnected(serverName, connection);
      if (this.metadataCacheEnabled && pool.manager === this.manager) {
        this.discovery.persistServerCache(serverName, connection, pool.definition);
      }
    }
    this.publishExtension(gen);
  }

  private async connectAndSyncServer(
    serverName: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
    gen: number,
    forceReconnect: boolean,
  ): Promise<ServerConnection | undefined> {
    const pool = await this.resolvePoolFor(serverName, env, context, signal);
    if (pool.error !== undefined || !this.isGenerationCurrent(gen)) {
      return undefined;
    }
    try {
      const existing = pool.manager.getConnection(serverName);
      if (forceReconnect && existing !== undefined) {
        await pool.manager.close(serverName, "reconnect");
        if (!this.isGenerationCurrent(gen)) {
          return undefined;
        }
      }
      const connection =
        !forceReconnect && existing?.status === "connected"
          ? existing
          : await connectDurablePool(
              pool,
              serverName,
              combineAbortSignals(signal, this.generationAbort.signal),
              () => this.isGenerationCurrent(gen),
            );
      if (!this.isGenerationCurrent(gen)) {
        return undefined;
      }
      this.syncConnectionOutcome(serverName, pool, connection, gen);
      return connection;
    } catch (error) {
      if (this.isGenerationCurrent(gen) && pool.isBaseWorkspace) {
        this.catalog.pendingServers.delete(serverName);
        if (!isAbortError(error, signal)) {
          this.catalog.recordFailure(
            serverName,
            error instanceof Error ? error.message : String(error),
          );
        }
        this.publishExtension(gen);
      }
      return undefined;
    }
  }

  private async runClose(): Promise<void> {
    await Promise.allSettled([
      this.owner.stop("close"),
      this.commitDrainPromise,
      this.baseLifecycle.gracefulShutdown(),
      ...this.scopedPools.drain(),
      ...(this.ownsOAuthRuntime ? [shutdownOAuth(this.oauthRuntime)] : []),
    ]);
  }

  private handleMetadataChanged(manager: McpServerManager, serverName: string): void {
    const conn = manager.getConnection(serverName);
    const connGen = conn ? this.connectionGenerations.get(conn) : undefined;
    const def = this.config.mcpServers[serverName];
    if (
      conn?.status === "connected" &&
      connGen !== undefined &&
      this.isGenerationCurrent(connGen) &&
      def !== undefined &&
      !isServerDisabled(def) &&
      this.findLiveConnection(serverName) === conn
    ) {
      this.catalog.recordConnected(serverName, conn);
      if (this.metadataCacheEnabled && manager === this.manager) {
        this.discovery.persistServerCache(serverName, conn, def);
      }
      this.publishExtension(connGen);
    }
  }

  private hydrateAndSeed(): void {
    this.catalog.hydrateWith(this.config, this.metadataCacheEnabled, (maps) => {
      this.discovery.hydrateCache({ config: this.config, manager: this.manager, ...maps });
    });
  }

  private findLiveConnection(serverName: string): ServerConnection | undefined {
    return findBaseLiveConnection({
      serverName,
      baseManager: this.manager,
      baseDef: this.config.mcpServers[serverName],
      baseCwd: this.baseCwd,
      baseEnvId: this.activeEnv?.id ?? "local",
      scopedPools: this.scopedPools,
    });
  }

  private async resolvePoolFor(
    serverName: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedPool | { readonly error: DurableToolExecutionResult }> {
    throwIfAborted(signal);
    const gen = this.currentGeneration;
    const scope = await this.resolveListingScope(serverName, env, context, signal);
    if (!this.isGenerationCurrent(gen)) {
      throw createStaleGenerationError();
    }
    return resolveExecutionPool(scope, serverName, {
      manager: this.manager,
      lifecycle: this.baseLifecycle,
      oauthRuntime: this.oauthRuntime,
    });
  }

  private isGenerationCurrent(gen: number): boolean {
    return gen === this.currentGeneration && this.owner.isActive() && !this.isClosed();
  }

  private publishExtension(gen: number): void {
    if (this.isGenerationCurrent(gen)) {
      this.currentExtension = buildDurableExtension(this);
      this.hub.publish(this.currentExtension);
    }
  }
}
