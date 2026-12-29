import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "./agent-dir.ts";
import { throwIfAborted } from "./abort.ts";
import { isServerDisabled, startsAtBoot } from "./config-protocol.ts";
import { getNativeOAuthCallbackUrl } from "./config-native-pi-oauth.ts";
import { serverToolExposureOrderEqual } from "./config-server-scope.ts";
import type { McpConfig, ToolPrefix } from "./config-types.ts";
import type { DurableConfigDiscovery, DurableLoadedConfigBundle } from "./durable.ts";
import {
  connectRuntimePoolServer,
  DurableConnectionObserver,
  DurableScopedPoolStore,
  reconcileBaseAndScopedPools,
  settleCleanup,
  type ListingScope,
} from "./durable-pools.ts";
import {
  buildDurableServerInfo,
  computeReconcileTarget,
  createStaleGenerationError,
  DurableCatalogState,
  DurablePublicationHub,
  formatDurableConnectOutcome,
  formatDurableFailureReason,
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
  guardDurableListingResult,
  isDurableToolSchemaDeclarable,
  normalizeDurableInputSchema,
  readDurableSavedResult,
  unavailableDurableListingServer,
  withResolvedOutputSchema,
  type DurableGatewayHost,
  type DurableGatewayTarget,
  type DurableResourceListTarget,
  type DurableResourceReadTarget,
  type DurableScopedStatus,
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
import * as Scopes from "./durable-runtime-scopes.ts";
import type { McpLifecycleManager } from "./lifecycle.ts";
import { shutdownOAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import {
  combineAbortSignals,
  createMcpRuntimeOwner,
  type McpRuntimeOwner,
} from "./runtime-owner.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";
import type { McpStatusSnapshot } from "./types.ts";

const DEFAULT_EXTENSION_NAME = "fitch-mcp-adapter";

const REJECTED_CONFIG_ERROR_KINDS = new Set(["parse_error", "invalid_config_shape"]);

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
  private readonly connectionObserver: DurableConnectionObserver;
  private readonly scopes: Scopes.DurableScopeCoordinator;
  private readonly catalog = new DurableCatalogState();
  private readonly hub: DurablePublicationHub;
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
    this.connectionObserver = new DurableConnectionObserver({
      getConfig: () => this.config,
      isMetadataCacheEnabled: () => this.canUseLocalCache(this.activeEnv),
      discovery: this.discovery,
      catalog: this.catalog,
      connectionGenerations: this.connectionGenerations,
      currentGeneration: () => this.currentGeneration,
      isGenerationCurrent: (gen) => this.isGenerationCurrent(gen),
      isBaseWorkspace: (dir, id) => dir === this.baseCwd && id === (this.activeEnv?.id ?? "local"),
      publishStatus: () => this.hub.publish(this.currentExtension),
      publishExtension: (gen) => this.publishExtension(gen),
      findLiveConnection: (name) => this.scopes.findLiveConnection(name),
    });
    const basePool = discovery.createPool({
      cwd: this.baseCwd,
      config: this.basePoolConfig(),
      oauthRuntime: this.oauthRuntime,
      runtimeSignal: this.owner.signal,
      onMetadataChanged: (mgr, name) => {
        this.connectionObserver.handleMetadataChanged(mgr, name);
      },
    });
    this.manager = basePool.manager;
    this.baseLifecycle = basePool.lifecycle;
    this.scopes = new Scopes.DurableScopeCoordinator({
      scopedPools: this.scopedPools,
      options: this.options,
      discovery: this.discovery,
      connectionObserver: this.connectionObserver,
      getBaseCwd: () => this.baseCwd,
      getActiveEnv: () => this.activeEnv,
      getConfig: () => this.config,
      getBaseManager: () => this.manager,
      getBaseLifecycle: () => this.baseLifecycle,
      getOAuthRuntime: () => this.oauthRuntime,
      getCurrentGeneration: () => this.currentGeneration,
      getGenerationSignal: () => this.generationAbort.signal,
      isMetadataCacheEnabled: (env) => this.canUseLocalCache(env),
      isGenerationCurrent: (gen) => this.isGenerationCurrent(gen),
      loadConfigFor: (cwd, env, context, signal) => this.loadConfigFor(cwd, env, context, signal),
      catalog: this.catalog,
    });
    this.manager.setConnectionStateListener((serverName) => {
      this.connectionObserver.handlePoolConnectionChanged({
        manager: this.manager,
        serverName,
        workspace: { cwd: this.baseCwd, envId: this.activeEnv?.id ?? "local" },
      });
    });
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
    return this.options.includeGatewayTool ?? this.config.settings?.disableProxyTool !== true;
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
    const operation = this.runStartup(gen, context).catch(async (error: unknown) => {
      if (!this.isClosed() && gen === this.currentGeneration) {
        this.currentPhase = "idle";
        this.generationAbort.abort(createStaleGenerationError());
        this.generationAbort = new AbortController();
        await Promise.allSettled(this.scopedPools.drain());
      }
      throw error;
    });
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
    const { context, signal: requested } = options ?? {};
    const signal =
      combineAbortSignals(this.owner.signal, context?.abortSignal, requested) ?? this.owner.signal;
    throwIfAborted(signal);
    const loaded = await this.loadReconcileTarget(options ?? {}, signal);
    if (loaded === undefined) {
      return;
    }
    const { baseGen, target, config } = loaded;
    const invalid = config.configErrors?.find(
      (entry) => entry.severity === "error" && REJECTED_CONFIG_ERROR_KINDS.has(entry.kind),
    );
    if (invalid !== undefined) {
      throw new Error(`${invalid.filePath}: ${invalid.message}`);
    }
    if (await this.reconcileUnchangedTarget(config, target, baseGen)) {
      return;
    }
    const gen = await this.applyReconcileTarget(config, target);
    if (gen === undefined) {
      return;
    }
    if (this.isStarted()) {
      await this.connectBootServers(gen, undefined, context);
      this.markReadyIfStarting(gen);
    }
  }

  private async loadReconcileTarget(
    options: NonNullable<Parameters<DurableMcpAdapter["reconcile"]>[0]>,
    signal: AbortSignal,
  ): Promise<
    | {
        readonly baseGen: number;
        readonly target: ReturnType<typeof computeReconcileTarget>;
        readonly config: McpConfig;
      }
    | undefined
  > {
    const { context, cwd, env, projectTrusted } = options;
    const request = ++this.reconcileRequest;
    while (true) {
      while (this.commitDrainPromise) {
        await this.commitDrainPromise;
        throwIfAborted(signal);
      }
      const baseGen = this.currentGeneration;
      const target = computeReconcileTarget({
        currentCwd: this.baseCwd,
        currentEnv: this.activeEnv,
        currentTrusted: this.projectTrustedOverride,
        nextCwd: cwd,
        nextEnv: env,
        nextTrusted: projectTrusted,
      });
      const { config } = await this.loadConfigFor(
        target.cwd,
        target.env,
        context,
        signal,
        target.projectTrusted,
      );
      throwIfAborted(signal);
      if (request !== this.reconcileRequest || this.isClosed()) {
        return undefined;
      }
      if (
        Scopes.isReconcileTargetCurrent(this.commitDrainPromise, baseGen, this.currentGeneration)
      ) {
        return { baseGen, target, config };
      }
    }
  }

  private async reconcileUnchangedTarget(
    config: McpConfig,
    target: ReturnType<typeof computeReconcileTarget>,
    baseGen: number,
  ): Promise<boolean> {
    if (
      target.scopeChanged ||
      this.projectTrustedOverride !== target.projectTrusted ||
      !isDeepStrictEqual(config, this.config) ||
      Object.entries(config.mcpServers).some(
        ([name, definition]) =>
          getNativeOAuthCallbackUrl(definition.oauth) !==
            getNativeOAuthCallbackUrl(this.config.mcpServers[name]?.oauth) ||
          !serverToolExposureOrderEqual(definition, this.config.mcpServers[name]),
      )
    ) {
      return false;
    }
    if (!this.isGenerationCurrent(baseGen)) {
      return true;
    }
    const scope = { cwd: target.cwd, envId: target.env?.id ?? "local", servers: config.mcpServers };
    if (this.scopedPools.hasDrainablePools(scope)) {
      return false;
    }
    this.activeEnv = target.env;
    this.baseCwd = target.cwd;
    this.projectTrustedOverride = target.projectTrusted;
    const baseSignal = this.generationAbort.signal;
    const disposed = this.scopedPools.drain(scope);
    await Promise.allSettled(disposed);
    if (this.generation !== baseGen || baseSignal.aborted) {
      return true;
    }
    await this.resumeScopedPools(baseSignal, baseGen);
    this.publishExtension(baseGen);
    return true;
  }

  private async resumeScopedPools(signal: AbortSignal, gen: number): Promise<void> {
    try {
      await this.scopedPools.resume(
        signal,
        this.discovery,
        (conn) => this.connectionGenerations.set(conn, gen),
        this.options,
        { env: this.activeEnv, cwd: this.baseCwd, config: this.config },
      );
    } finally {
      if (this.isStarted()) {
        this.baseLifecycle.startHealthChecks(signal);
      }
    }
  }

  private async applyReconcileTarget(
    config: McpConfig,
    target: ReturnType<typeof computeReconcileTarget>,
  ): Promise<number | undefined> {
    const drain = Promise.withResolvers<undefined>();
    this.commitDrainPromise = drain.promise;
    const gen = ++this.currentGeneration;
    this.generationAbort.abort(createStaleGenerationError());
    this.generationAbort = new AbortController();
    let commitError: unknown;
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
      if (this.isGenerationCurrent(gen)) {
        this.commitConfig(config, target, removed, gen);
      }
    } catch (error) {
      commitError = error;
    }
    let resumeError: unknown;
    try {
      await this.resumeScopedPools(this.generationAbort.signal, gen);
    } catch (error) {
      resumeError = error;
    } finally {
      if (this.commitDrainPromise === drain.promise) {
        this.commitDrainPromise = undefined;
      }
      drain.resolve(undefined);
    }
    if (commitError !== undefined) {
      throw Scopes.asError(commitError);
    }
    if (resumeError !== undefined) {
      throw Scopes.asError(resumeError);
    }
    return this.isGenerationCurrent(gen) ? gen : undefined;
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
      (name) => this.scopes.findLiveConnection(name)?.status === "connected",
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
      toDurableConnectionSummary(this.scopes.findLiveConnection(name)),
    );
  }

  configDiagnostics(): readonly string[] {
    return (this.config.configErrors ?? []).map((entry) =>
      entry.message.includes(entry.filePath)
        ? entry.message
        : `${entry.filePath}: ${entry.message}`,
    );
  }

  async getScopedStatus(
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableScopedStatus> {
    const scope = await this.scopes.resolveListingScope(undefined, env, context, signal);
    const snapshot = this.catalog.buildStatusSnapshot(
      scope.config,
      (name) => toDurableConnectionSummary(this.scopes.getScopeConnection(scope, name)),
      scope.isBaseWorkspace ? undefined : (name) => this.scopes.getFailure(scope, name),
    );
    const errors = new Map<string, string>();
    for (const { name, status } of snapshot.servers) {
      if (status === "failed" || status === "needs-auth") {
        const message = formatDurableFailureReason(this.scopes.getFailure(scope, name)?.message);
        if (message !== undefined) {
          errors.set(name, message);
        }
      }
    }
    return { snapshot, errors };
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
    const scope = await this.scopes.resolveListingScope(undefined, env, context, signal);
    return this.buildViewsForScope(scope.config, scope);
  }

  getPromptSnapshot(): DurablePromptSnapshot {
    return this.catalog.buildPromptSnapshot({
      includeGatewayTool: this.includeGatewayTool,
      globalToolPrefix: this.globalToolPrefix,
      views: this.getServerCatalogViews(),
      isSchemaDeclarable: (s) => isDurableToolSchemaDeclarable(normalizeDurableInputSchema(s)),
      getStatus: (name) => this.scopes.findLiveConnection(name)?.status,
    });
  }

  executeServerTool(target: DurableToolCallTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (signal) =>
      this.scopes.withConnectedPool(
        target.serverName,
        target.api.env,
        target.context,
        signal,
        (pool) => {
          const effectiveTarget = withResolvedOutputSchema(
            target,
            pool.manager.getConnection(target.serverName)?.tools,
          );
          return this.discovery.invokeToolCall({
            manager: pool.manager,
            config: pool.config,
            definition: pool.definition,
            globalToolPrefix: this.globalToolPrefix,
            target: effectiveTarget,
            signal,
            settings: pool.config.settings ?? this.config.settings,
            outputDirectory: this.outputDirectory,
          });
        },
      ),
    );
  }

  executeGateway(target: DurableGatewayTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) => dispatchDurableGatewayAction(this, target, s));
  }
  executeListResources(target: DurableResourceListTarget): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) =>
      this.listResources(
        target.server,
        target.api.env,
        target.context,
        s,
        false,
        target.limit,
        target.offset,
      ),
    );
  }
  executeListResourceTemplates(
    target: DurableResourceListTarget,
  ): Promise<DurableToolExecutionResult> {
    return this.runToolOp(target.context, (s) =>
      this.listResources(
        target.server,
        target.api.env,
        target.context,
        s,
        true,
        target.limit,
        target.offset,
      ),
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
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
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
    limit: number,
    offset: number,
  ): Promise<DurableToolExecutionResult> {
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    if (server !== undefined) {
      const def = scope.config.mcpServers[server];
      if (!def || isServerDisabled(def)) {
        return unavailableDurableListingServer(server);
      }
      if (def.exposeResources !== false) {
        await this.connectAndSyncServer(
          server,
          env,
          context,
          signal,
          this.currentGeneration,
          false,
        );
      }
    }
    await this.scopes.refreshListingCatalogs(scope, server, signal, "resources");
    return guardDurableListingResult(
      formatDurableResourcesPayload(
        this.buildViewsForScope(scope.config, scope),
        server,
        templatesOnly,
        limit,
        offset,
      ),
      scope.config.settings ?? this.config.settings,
      this.outputDirectory,
    );
  }

  readResource(
    server: string,
    uri: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    return this.scopes.readResource(server, uri, env, context, signal, this.outputDirectory);
  }

  async listPrompts(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    limit: number,
    offset: number,
  ): Promise<DurableToolExecutionResult> {
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    if (server !== undefined) {
      const def = scope.config.mcpServers[server];
      if (!def || isServerDisabled(def)) {
        return unavailableDurableListingServer(server);
      }
      const gen = this.currentGeneration;
      await this.connectAndSyncServer(server, env, context, signal, gen, false);
    }
    await this.scopes.refreshListingCatalogs(scope, server, signal, "prompts");
    return guardDurableListingResult(
      formatDurablePromptsPayload(
        scope.config,
        server,
        (name) => {
          const conn = this.scopes.getScopeConnection(scope, name);
          if (conn?.status === "connected") {
            return conn.prompts;
          }
          return scope.pool ? [] : (this.catalog.promptMetadata.get(name) ?? []);
        },
        limit,
        offset,
      ),
      scope.config.settings ?? this.config.settings,
      this.outputDirectory,
    );
  }

  getPrompt(
    server: string,
    promptName: string,
    rawArgs: Record<string, unknown> | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    return this.scopes.withConnectedPool(server, env, context, signal, (pool) =>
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
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    const def = scope.config.mcpServers[server];
    if (!def || isServerDisabled(def)) {
      return formatDurablePoolError(server, def, scope.pool !== undefined);
    }
    let attemptFailure: string | undefined;
    const conn = await this.connectAndSyncServer(
      server,
      env,
      context,
      signal,
      this.currentGeneration,
      forceReconnect,
      (message) => {
        attemptFailure = message;
      },
    );
    const live = conn?.status === "connected";
    return formatDurableConnectOutcome({
      server,
      forceReconnect,
      status: normalizeDurableTransportStatus(conn?.status),
      toolCount: live ? conn.tools.length : 0,
      resourceCount: live && def.exposeResources !== false ? conn.resources.length : 0,
      failureMessage: attemptFailure,
    });
  }

  async authStart(
    server: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<DurableToolExecutionResult> {
    const pool = await this.scopes.resolvePoolFor(server, env, context, signal);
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

  authComplete(
    server: string,
    input: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    waitForCallback = false,
  ): Promise<DurableToolExecutionResult> {
    return this.scopes.authComplete(
      server,
      input,
      env,
      context,
      signal,
      this.owner.signal,
      waitForCallback,
    );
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
      getConnection: (name) =>
        toDurableConnectionSummary(this.scopes.getScopeConnection(scope, name)),
      wrap: (entry) => entry,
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
    return this.usesLocalTransport(this.activeEnv)
      ? this.config
      : { ...this.config, mcpServers: {} };
  }

  private usesLocalTransport(env: DurableExecutionEnv | undefined): boolean {
    return (
      this.options.resolveTransportHooks === undefined &&
      !this.discovery.isRemoteEnv(env, this.options)
    );
  }

  private canUseLocalCache(env: DurableExecutionEnv | undefined): boolean {
    return this.options.metadataCache !== false && this.usesLocalTransport(env);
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

  private async connectAndSyncServer(
    serverName: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext | undefined,
    signal: AbortSignal | undefined,
    gen: number,
    forceReconnect: boolean,
    onFailure?: (message: string) => void,
  ): Promise<ServerConnection | undefined> {
    return connectRuntimePoolServer({
      serverName,
      signal,
      gen,
      forceReconnect,
      runtimeSignal: this.generationAbort.signal,
      resolvePool: () => this.scopes.resolvePoolFor(serverName, env, context, signal),
      isGenerationCurrent: (g) => this.isGenerationCurrent(g),
      onBasePendingCleared: () => {
        this.catalog.pendingServers.delete(serverName);
        this.publishExtension(gen);
      },
      onFailure: (pool, message) => {
        this.scopes.recordFailure(pool, serverName, message);
        onFailure?.(message);
      },
    });
  }

  private async runClose(): Promise<void> {
    const cleanups: Promise<unknown>[] = [Promise.resolve().then(() => this.owner.stop("close"))];
    if (this.commitDrainPromise !== undefined) {
      cleanups.push(this.commitDrainPromise);
    }
    cleanups.push(Promise.resolve().then(() => this.baseLifecycle.gracefulShutdown()));
    cleanups.push(...this.scopedPools.drain());
    if (this.ownsOAuthRuntime) {
      cleanups.push(Promise.resolve().then(() => shutdownOAuth(this.oauthRuntime)));
    }
    await settleCleanup(cleanups, "MCP adapter cleanup failed");
  }

  private hydrateAndSeed(): void {
    this.catalog.hydrateWith(this.config, this.canUseLocalCache(this.activeEnv), (maps) => {
      this.discovery.hydrateCache({ config: this.config, manager: this.manager, ...maps });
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
