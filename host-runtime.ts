import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TUnsafe } from "typebox";
import type {
  HostBootstrapContext,
  HostBootstrapPatch,
  HostRuntimeServices,
  LoadedHostModules,
} from "./host-live-toggle.ts";
import type { ResolvedHostConfig } from "./host-config-resolve.ts";
import type { PrintDeferredController } from "./host-print-bootstrap.ts";
import type { McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpExtensionState } from "./state.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import {
  claimAdapterHost,
  createStartupGatewayTool,
  DeferredSurfaceQueue,
  flushDeferredSurface,
  McpHostCommands,
  registerFallbackMcpToolRenderer,
  registerWorkingSessionSaveHook,
  runBeforeAgentServices,
} from "./host-commands.ts";
import {
  isBuiltinMcpActive,
  isPiRuntimeActive,
  withResolvedExecutionCwd,
  type LiveServerToggleResult,
  type McpAdapterHost,
} from "./host-contract.ts";
import { logger } from "./logger.ts";
import { parseEnvDirectToolOverride, type McpConfig } from "./types.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import { cloneMcpConfig } from "./config-server-scope.ts";

type SessionBootstrap = Pick<
  HostBootstrapContext,
  "ctx" | "wasFrozen" | "previousState" | "sessionStartEvent" | "preResolved" | "backgroundEager"
> & { startGeneration: number };

/**
 * Owns registrations for the host's lifetime. Pi registrations survive session
 * swaps, so handlers borrow current state at invocation rather than capture a
 * session's UI, manager or approval map.
 */
export class McpHostRuntime implements McpAdapterHost {
  configPath: string | undefined;
  directToolsFrozen = false;
  config: McpConfig;
  readonly programmaticConfig: boolean;
  private readonly pi: ExtensionAPI;
  private readonly options: McpAdapterOptions;
  private readonly sessionConfig: McpConfig | undefined;
  private oauthRuntime: McpOAuthRuntime | null = null;
  private runtimeCwd: string | undefined;
  private runtimeCacheEnabled: boolean | undefined;
  private lastDiskRevision: string | undefined;
  private diskSyncSequence = 0;
  private modules: LoadedHostModules | null = null;
  private modulesPromise: Promise<LoadedHostModules> | null = null;
  private deferredModulesWarmed = false;
  private services: HostRuntimeServices | null = null;
  private startSessionPromise: Promise<void> | null = null;
  private bootstrapPromise: Promise<void> | null = null;
  private printController: PrintDeferredController | null = null;
  private printControllerPromise: Promise<PrintDeferredController> | null = null;
  private startGeneration = 0;
  private disposed = false;
  private releaseClaim: (() => void) | undefined;
  private readonly saveQueue = new DeferredSurfaceQueue();
  private readonly envRaw = process.env.MCP_DIRECT_TOOLS;
  private readonly envDirectToolOverride = parseEnvDirectToolOverride(this.envRaw);
  private startupGatewayTool: ToolDefinition<
    TUnsafe<Record<string, unknown>>,
    Record<string, unknown>
  > | null = null;
  private sessionMode: ExtensionContext["mode"] | undefined;
  private sessionManager: ExtensionContext["sessionManager"] | undefined;
  private hasReloadSkills = false;

  get state(): McpExtensionState | null {
    return this.services?.session.currentState ?? null;
  }

  get initPromise(): Promise<McpExtensionState> | null {
    return this.services?.session.pendingInitialization ?? null;
  }

  get owner(): McpRuntimeOwner | null {
    return this.services?.session.currentOwner ?? null;
  }

  constructor(pi: ExtensionAPI, options: McpAdapterOptions) {
    this.pi = pi;
    this.options = options;
    this.sessionConfig = options.config !== undefined ? cloneMcpConfig(options.config) : undefined;
    this.programmaticConfig = this.sessionConfig !== undefined;
    this.config =
      this.sessionConfig !== undefined ? cloneMcpConfig(this.sessionConfig) : { mcpServers: {} };
  }

  private claimHost(sessionManager?: ExtensionContext["sessionManager"]): boolean {
    const result = claimAdapterHost({
      pi: this.pi,
      owner: this,
      isDisposed: () => this.disposed,
      getSessionManager: () => this.sessionManager,
      sessionManager,
      existingRelease: this.releaseClaim,
      onClaimed: () => {
        this.disposed = false;
      },
    });
    this.releaseClaim = result.release;
    return result.claimed;
  }

  private retireDuplicate(): Promise<void> {
    return this.shutdown(undefined, undefined, { publishStatus: false });
  }

  isActiveHost(sessionManager?: ExtensionContext["sessionManager"]): boolean {
    if (this.disposed) {
      return false;
    }
    if (sessionManager === undefined || sessionManager === this.sessionManager) {
      return true;
    }
    if (!this.claimHost(sessionManager)) {
      void this.retireDuplicate().catch((error: unknown) => {
        logger.debug(
          `MCP: failed to retire duplicate host: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return false;
    }
    this.sessionManager ??= sessionManager;
    return true;
  }

  install(): void {
    if (!this.claimHost()) {
      return;
    }
    registerFallbackMcpToolRenderer({
      pi: this.pi,
      isDisposed: () => this.disposed,
      getConfig: () => this.state?.config ?? this.config,
      isCacheEnabled: () => this.cacheEnabled,
      resolveWithModules: (toolName, config, cacheEnabled) =>
        this.modules
          ? this.modules.registeredServers.resolveFallbackMcpToolRenderers(
              toolName,
              config,
              cacheEnabled,
              this.currentAgentDir(),
            )
          : null,
    });
    this.pi.registerFlag("mcp-config", { description: "Path to MCP config file", type: "string" });
    this.registerEvents();
    new McpHostCommands(this.pi, this).register();
    if (!this.options.transformConfig) {
      this.startupGatewayTool = createStartupGatewayTool({
        pi: this.pi,
        host: this,
        options: this.options,
        isActiveHost: (sessionManager) => this.isActiveHost(sessionManager),
        hydratePrint: (ctx, signal) => this.hydratePrint(ctx, signal),
      });
      this.pi.registerTool(this.startupGatewayTool);
    }
  }

  private currentAgentDir(): string | undefined {
    return (
      this.modules?.registeredServers.explicitSessionAgentDir(this.sessionManager) ??
      this.state?.agentDir ??
      this.modules?.registeredServers.sessionAgentDir(this.sessionManager)
    );
  }

  private isGenerationActive(generation: number): boolean {
    return !this.disposed && generation === this.startGeneration;
  }

  private async ensureServices(generation: number): Promise<HostRuntimeServices | null> {
    if (!this.isGenerationActive(generation)) {
      return null;
    }
    if (!this.modulesPromise) {
      this.modulesPromise = import("./host-live-toggle.ts")
        .then(({ loadHostModules }) => loadHostModules())
        .then((loaded) => {
          this.modules = loaded;
          return loaded;
        })
        .catch((error: unknown) => {
          this.modulesPromise = null;
          throw error;
        });
    }
    const modules = this.modules ?? (await this.modulesPromise);
    if (!this.isGenerationActive(generation)) {
      return null;
    }
    this.services ??= modules.liveToggle.createHostServices({
      pi: this.pi,
      host: this,
      options: this.options,
      modules,
      getSessionManager: () => this.sessionManager,
      hydratePrint: (ctx, signal) => this.hydratePrint(ctx, signal),
      startupGatewayTool: this.startupGatewayTool,
      sessionConfig: this.sessionConfig,
      envRaw: this.envRaw,
      envDirectToolOverride: this.envDirectToolOverride,
    });
    return this.services;
  }

  private async awaitInFlightSessionStart(): Promise<void> {
    while (this.startSessionPromise) {
      const pending = this.startSessionPromise;
      await pending;
      if (this.startSessionPromise === pending) {
        return;
      }
    }
  }

  private trackSessionStart(started: Promise<void>): Promise<void> {
    this.startSessionPromise = started;
    void started.catch(() => {
      if (this.startSessionPromise === started) {
        this.startSessionPromise = null;
      }
    });
    return started;
  }

  private isCurrentGeneration(
    sessionManager: ExtensionContext["sessionManager"],
    generation: number,
  ): boolean {
    return this.isActiveHost(sessionManager) && generation === this.startGeneration;
  }

  private async ensureBeforeAgentSession(
    ctx: ExtensionContext,
  ): Promise<{ readonly ctx: ExtensionContext; readonly generation: number } | null> {
    const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
    let generation = this.startGeneration;
    if (this.startSessionPromise) {
      await this.awaitInFlightSessionStart();
      if (!this.isCurrentGeneration(ctx.sessionManager, generation)) {
        return null;
      }
    }
    if (this.runtimeCwd === undefined) {
      const started = this.trackSessionStart(
        this.startSession(resolvedCtx, this.directToolsFrozen),
      );
      generation = this.startGeneration;
      await started;
      if (!this.isCurrentGeneration(ctx.sessionManager, generation)) {
        return null;
      }
    }
    await this.syncWorkingDirectory(resolvedCtx);
    return this.isCurrentGeneration(ctx.sessionManager, generation)
      ? { ctx: resolvedCtx, generation }
      : null;
  }

  private registerEvents(): void {
    this.pi.on("session_start", (event, ctx) => {
      if (!this.claimHost(ctx.sessionManager)) {
        return this.retireDuplicate();
      }
      logger.setUiHost(this, ctx.hasUI ? ctx.ui : null);
      const switchingSession =
        this.sessionManager !== undefined && this.sessionManager !== ctx.sessionManager;
      this.sessionManager = ctx.sessionManager;
      this.lastDiskRevision = undefined;
      if (switchingSession || event.reason === "new") {
        this.saveQueue.clear();
      }
      this.services?.reconcile.reset();
      this.services?.prompts.clear();
      this.services?.serversPrompt.clearSurfaced();
      this.services?.skillsTracker?.reset();
      const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
      return this.trackSessionStart(this.startSession(resolvedCtx, false, event));
    });
    this.pi.on("resources_discover", async (_event, ctx) => {
      if (!this.isActiveHost(ctx.sessionManager)) {
        return;
      }
      const generation = this.startGeneration;
      if (ctx.mode === "print") {
        if (this.startSessionPromise) {
          await this.startSessionPromise.catch(() => undefined);
          if (!this.isCurrentGeneration(ctx.sessionManager, generation)) {
            return;
          }
        }
        if (this.printController?.active === true && !this.hasReloadSkills) {
          return;
        }
      }
      const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
      const services = await this.ensureServices(generation);
      if (!services || !this.isCurrentGeneration(ctx.sessionManager, generation)) {
        return;
      }
      const tracker = await services.loadSkillsTracker();
      if (!this.isCurrentGeneration(ctx.sessionManager, generation)) {
        return;
      }
      return tracker.discover({
        readHostState: () => ({
          initPromise: this.initPromise,
          startPromise: this.startSessionPromise,
          state: this.state,
          config: this.config,
          hasReloadSkills: this.hasReloadSkills,
        }),
        ctx: resolvedCtx,
      });
    });
    // Pi restores the target branch's recorded loadout before session_tree.
    this.pi.on("session_tree", async (_event, ctx) => {
      if (!this.isActiveHost(ctx.sessionManager)) {
        return;
      }
      this.sessionManager = ctx.sessionManager;
      const printer = this.printController?.active === true ? this.printController : null;
      if (printer) {
        const generation = this.startGeneration;
        await printer.handleSessionTree(withResolvedExecutionCwd(this.pi, ctx));
        if (generation !== this.startGeneration || printer.active) {
          return;
        }
      }
      const services = this.services;
      services?.workingSession.restoreBranch(ctx, {
        pi: this.pi,
        serverForTool: services.toolLoader.serverForTool,
      });
      this.services?.serversPrompt.clearSurfaced();
      if (!this.saveQueue.defer("settlePins")) {
        this.services?.toolLoader.settlePins();
      }
      this.activateCatalogDiscovery();
    });
    this.pi.on("model_select", () => {
      if (this.disposed) {
        return;
      }
      if (this.services?.session.hasCatalog === true && !this.directToolsFrozen) {
        this.syncToolSurface();
      } else if (this.state && this.directToolsFrozen) {
        logger.debug("MCP: model_select tool surface sync skipped — directTools frozen");
      }
    });
    this.pi.on("before_agent_start", (event, ctx) => this.handleBeforeAgentStart(event, ctx));
    if (!this.programmaticConfig) {
      this.pi.on("mcp_servers_change", (_event, ctx) => {
        if (!this.isActiveHost(ctx.sessionManager)) {
          return;
        }
        return this.handleMcpServersChange(ctx);
      });
    }
    registerWorkingSessionSaveHook({
      pi: this.pi,
      isActiveHost: (sessionManager) => this.isActiveHost(sessionManager),
      getWorkingSession: () => this.services?.workingSession,
      getToolLoader: () => this.services?.toolLoader,
      getState: () => this.state,
      hasPendingAuth: () =>
        this.oauthRuntime !== null &&
        this.modules?.init?.hasAnyPendingAuth(this.oauthRuntime) === true,
      saveQueue: this.saveQueue,
      onFlush: (actions) =>
        flushDeferredSurface(actions, {
          syncTools: () =>
            this.services?.syncToolsForState(this.state?.config ?? this.config, this.cacheEnabled),
          settlePins: () => this.services?.toolLoader.settlePins(),
          activateDiscovery: () => this.activateCatalogDiscovery(),
          syncDeferred: () => this.syncDeferredCatalog(),
          syncPrompts: () => this.syncPromptCommands(),
        }),
    });
    this.pi.on("tool_call", async (event, ctx) => {
      if (!this.isActiveHost(ctx.sessionManager)) {
        return;
      }
      if (event.toolName === "tool_search" || event.toolName === "codemode") {
        await this.hydratePrint(ctx, ctx.signal);
        const owner = this.owner;
        await this.syncDiskCatalog();
        if (this.services?.session.isLiveOwner(owner) === true) {
          await this.state?.manager.refreshStaleCatalogs(ctx.signal);
        }
      }
    });
    this.pi.on("tool_result", (event) => {
      if (this.disposed || !this.services) {
        return;
      }
      const services = this.services;
      return services.serversPrompt.surfaceToolResult(event, {
        serverForTool: (name) => services.toolLoader.serverForTool(name),
        pi: this.pi,
        state: this.state,
        fallbackConfig: this.config,
        startupCache: services.session.startupCache,
      });
    });
    this.pi.on("session_shutdown", (event, ctx) => {
      if (this.disposed) {
        return;
      }
      return this.shutdown(event, ctx);
    });
  }

  private async handleBeforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext) {
    if (!this.isActiveHost(ctx.sessionManager)) {
      return;
    }
    this.sessionManager ??= ctx.sessionManager;
    logger.setUiHost(this, ctx.hasUI ? ctx.ui : null);
    const ensured = await this.ensureBeforeAgentSession(ctx);
    if (!ensured) {
      return;
    }
    const { ctx: resolvedCtx, generation } = ensured;
    if (this.printController?.active === true) {
      const handled = await this.printController.handleBeforeAgentStart(
        event,
        resolvedCtx,
        isBuiltinMcpActive(this.pi),
      );
      if (handled || !this.isCurrentGeneration(ctx.sessionManager, generation)) {
        return;
      }
    }
    await this.syncDiskCatalog();
    if (!this.isCurrentGeneration(ctx.sessionManager, generation)) {
      return;
    }
    if (
      !(await runBeforeAgentServices({
        event,
        resolvedCtx,
        pi: this.pi,
        services: this.services,
        state: this.state,
        fallbackConfig: this.config,
        envRaw: this.envRaw,
        frozen: this.directToolsFrozen,
        isCurrentGeneration: () => this.isCurrentGeneration(resolvedCtx.sessionManager, generation),
        syncDiscoveredTools: () => this.syncDiscoveredTools(),
      }))
    ) {
      return;
    }
    return event.messageType === "user" ? this.consumeUiContext() : undefined;
  }

  private async consumeUiContext() {
    const state = this.state;
    if (!state?.uiServer && !state?.pendingUiModelContext) {
      return;
    }
    const { consumeStateUiModelContext } = await import("./ui-session-events.ts");
    return this.state === state ? consumeStateUiModelContext(state) : undefined;
  }

  applyDirectToolConfigChanges(changes: Map<string, true | string[] | false>): void {
    if (!this.state || !this.modules) {
      return;
    }
    const { withDirectToolOverrides } = this.modules.registeredServers;
    const cwd = this.runtimeCwd ?? process.cwd();
    this.state.config = withDirectToolOverrides(this.state.config, changes, cwd);
    this.config = withDirectToolOverrides(this.config, changes, cwd);
    this.directToolsFrozen = false;
    this.services?.serversPrompt.resetFrozen(false);
  }

  private get cacheEnabled(): boolean {
    return this.state?.metadataCacheEnabled ?? this.runtimeCacheEnabled ?? false;
  }

  private async syncDiskCatalog(): Promise<void> {
    const session = this.services?.session;
    if (!session || !this.cacheEnabled) {
      return;
    }
    const agentDir = this.currentAgentDir();
    const revision = this.modules?.metadataCache.getMetadataCacheDiskRevision(agentDir);
    if (revision === this.lastDiskRevision) {
      return;
    }
    const owner = this.owner;
    const sequence = ++this.diskSyncSequence;
    const adoption = await session.adoptDiskCatalog(this.config, agentDir);
    if (!adoption || !session.isLiveOwner(owner)) {
      return;
    }
    if (sequence === this.diskSyncSequence) {
      this.lastDiskRevision = adoption.complete ? revision : undefined;
    }
    if (adoption.changed) {
      this.syncPromptCommands();
      this.syncDiscoveredTools();
    }
  }

  private syncDiscoveredTools(): void {
    if (this.directToolsFrozen) {
      this.syncDeferredCatalog();
    } else {
      this.syncToolSurface();
    }
  }

  syncToolSurface(): void {
    if (this.saveQueue.defer("toolSync") || !this.services) {
      return;
    }
    this.services.syncToolsForState(this.state?.config ?? this.config, this.cacheEnabled);
    this.activateCatalogDiscovery();
  }

  private syncCatalog(config: McpConfig, cache: MetadataCache | null): boolean {
    if (this.saveQueue.defer("toolSync") || !this.services) {
      if (this.services) {
        this.saveQueue.addAction("settlePins");
      }
      return false;
    }
    this.services.syncToolsSurface(config, cache);
    this.services.toolLoader.settlePins();
    this.activateCatalogDiscovery();
    return true;
  }

  private syncDeferredCatalog(): void {
    if (!this.services) {
      return;
    }
    if (this.saveQueue.defer("deferredSync")) {
      // Gateway names are local state, not Pi registrations. They must be ready for this call.
      this.services.toolLoader.syncMetadataNames();
      return;
    }
    this.services.syncDeferredCatalog(this.state?.config ?? this.config, this.cacheEnabled);
    this.activateCatalogDiscovery();
  }

  /** Once per session start or tree navigation, so a later live deselection is not undone. */
  private activateCatalogDiscovery(): void {
    if (!this.saveQueue.defer("activateToolSearch")) {
      this.services?.toolLoader.activateDiscoverers(this.sessionManager);
    }
  }

  private syncPromptCommands(): void {
    if (this.saveQueue.defer("promptSync")) {
      return;
    }
    const config = this.state?.config ?? this.config;
    this.services?.prompts.syncFromState(
      config,
      this.services.session.surfaceCache(config, this.cacheEnabled, this.currentAgentDir()),
      this.sessionMode === "print",
    );
  }

  private resetShutdownFields(): void {
    this.hasReloadSkills = false;
    this.directToolsFrozen = false;
    this.sessionMode = undefined;
    this.sessionManager = undefined;
    this.runtimeCwd = undefined;
    this.runtimeCacheEnabled = undefined;
    this.lastDiskRevision = undefined;
    this.oauthRuntime = null;
    this.startSessionPromise = null;
    this.bootstrapPromise = null;
    this.printController?.reset();
    this.services?.reset();
    this.services = null;
    this.saveQueue.clear();
  }

  private async shutdown(
    event?: SessionShutdownEvent,
    ctx?: ExtensionContext,
    { publishStatus = true }: { publishStatus?: boolean } = {},
  ): Promise<void> {
    const shutdownGeneration = ++this.startGeneration;
    this.disposed = true;
    this.releaseClaim?.();
    this.releaseClaim = undefined;
    const { state, owner, oauthRuntime, sessionManager } = this;
    this.sessionManager = undefined;
    try {
      const needsCleanup =
        [this.modules, state, owner, oauthRuntime].some((v) => v !== null) ||
        event?.reason === "reload";
      this.resetShutdownFields();
      if (needsCleanup) {
        const stateCleanup = this.modules?.init ?? (await import("./host-state-cleanup.ts"));
        await stateCleanup.finalizeRuntimeShutdown({
          events: this.pi.events,
          event,
          ctx,
          sessionManager,
          state,
          owner,
          oauthRuntime,
          flush: this.modules?.init?.flushMetadataCache,
          publishStatus,
        });
      } else if (publishStatus) {
        const { publishMcpStatusShutdown } = await import("./mcp-status.ts");
        publishMcpStatusShutdown(this.pi.events);
      }
    } finally {
      if (shutdownGeneration === this.startGeneration) {
        logger.setUiHost(this, null);
      }
    }
  }

  private needsWorkingDirectoryReconcile(ctx: ExtensionContext): boolean {
    const currentTrust = this.services?.session.projectTrusted;
    const explicitAgentDir = this.modules?.registeredServers.explicitSessionAgentDir(
      ctx.sessionManager,
    );
    return (
      this.runtimeCwd !== undefined &&
      (ctx.cwd !== this.runtimeCwd ||
        (currentTrust !== undefined && currentTrust !== ctx.isProjectTrusted()) ||
        (explicitAgentDir !== undefined &&
          this.state !== null &&
          explicitAgentDir !== this.state.agentDir) ||
        this.services?.reconcile.retryPending === true)
    );
  }

  async syncWorkingDirectory(
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<ExtensionContext> {
    throwIfAborted(signal);
    const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
    const generation = this.startGeneration;
    if (this.bootstrapPromise) {
      await this.bootstrapPromise;
      throwIfAborted(signal);
    }
    if (this.printController?.active === true) {
      if (
        !this.printController.needsRefresh(resolvedCtx) ||
        (await this.printController.refresh(resolvedCtx))
      ) {
        return resolvedCtx;
      }
    }
    if (this.runtimeCwd !== undefined && this.services) {
      await this.services.reconcile.enqueue(async () => {
        // Once started, reconciliation belongs to the session, not the tool call.
        throwIfAborted(signal);
        if (this.needsWorkingDirectoryReconcile(resolvedCtx)) {
          await this.reconcileLiveSession(resolvedCtx, generation);
        }
      });
    }
    return resolvedCtx;
  }

  private async handleMcpServersChange(ctx: ExtensionContext): Promise<void> {
    const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
    const generation = this.startGeneration;
    if (this.bootstrapPromise) {
      await this.bootstrapPromise;
    }
    if (this.programmaticConfig || isBuiltinMcpActive(this.pi) || this.runtimeCwd === undefined) {
      return;
    }
    if (
      this.printController?.active === true &&
      (await this.printController.refresh(resolvedCtx))
    ) {
      return;
    }
    const reconcile = this.services?.reconcile;
    if (!reconcile) {
      return;
    }
    await reconcile.enqueue(() => this.reconcileLiveSession(resolvedCtx, generation));
  }

  private snapshotRuntime() {
    return {
      config: this.config,
      configPath: this.configPath,
      runtimeCwd: this.runtimeCwd,
      runtimeCacheEnabled: this.runtimeCacheEnabled,
      directToolsFrozen: this.directToolsFrozen,
      cacheEnabled: this.runtimeCacheEnabled,
      owner: this.owner,
      oauthRuntime: this.oauthRuntime,
    };
  }

  private async reconcileLiveSession(ctx: ExtensionContext, generation: number): Promise<void> {
    const services = await this.ensureServices(generation);
    if (!services) {
      return;
    }
    await services.reconcileSession({
      ctx,
      cwdChanged: ctx.cwd !== this.runtimeCwd,
      getSnapshot: () => this.snapshotRuntime(),
      commit: (next) => {
        services.serversPrompt.clearReconfigured(
          this.config,
          next.config,
          next.result.reconfiguredServers,
        );
        this.applyBootstrapPatch({
          runtimeCwd: next.runtimeCwd,
          config: next.config,
          configPath: next.configPath,
          runtimeCacheEnabled: next.runtimeCacheEnabled,
          directToolsFrozen: next.directToolsFrozen,
        });
      },
      refreshSurface: () => this.onReconciledSurface(),
    });
  }

  async setServerDisabled(
    serverName: string,
    disabled: boolean,
    ctx: ExtensionContext,
  ): Promise<LiveServerToggleResult> {
    if (this.programmaticConfig) {
      return { applied: false };
    }
    const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
    await this.hydratePrint(resolvedCtx);
    if (this.bootstrapPromise) {
      await this.bootstrapPromise;
    }
    if (this.disposed || !this.isActiveHost(ctx.sessionManager)) {
      return { applied: false };
    }
    const generation = this.startGeneration;
    const services = await this.ensureServices(generation);
    if (!services) {
      return { applied: false };
    }
    let result: LiveServerToggleResult = { applied: false };
    const owner = this.owner;
    await services.reconcile.enqueue(async () => {
      if (generation !== this.startGeneration || this.owner !== owner) {
        return;
      }
      result = await services.toggleServer({
        serverName,
        disabled,
        ctx: resolvedCtx,
        getConfig: () => this.config,
        applyConfig: (nextConfig) => {
          services.serversPrompt.clearReconfigured(this.config, nextConfig);
          this.config = nextConfig;
          this.directToolsFrozen = false;
          services.serversPrompt.resetFrozen(false);
        },
        applySurface: (_nextConfig, state) => {
          this.directToolsFrozen = false;
          services.serversPrompt.resetFrozen(false);
          this.refreshToggleSurface(state);
        },
        refreshSurface: () => this.refreshToggleSurface(this.state),
      });
    });
    return result;
  }

  private refreshToggleSurface(state: McpExtensionState | null): void {
    this.syncPromptCommands();
    this.services?.skillsTracker?.handleStateUpdate(state);
    this.syncToolSurface();
  }

  private onReconciledSurface(): void {
    this.syncPromptCommands();
    this.services?.skillsTracker?.handleStateUpdate(this.state);
    this.services?.serversPrompt.resetFrozen(this.directToolsFrozen);
    if (!this.directToolsFrozen) {
      this.syncToolSurface();
      if (this.config.settings?.freezeDirectTools === true) {
        this.directToolsFrozen = true;
      }
    } else {
      this.syncDeferredCatalog();
    }
  }

  private applyBootstrapPatch(patch: HostBootstrapPatch): void {
    this.runtimeCwd = patch.runtimeCwd ?? this.runtimeCwd;
    this.oauthRuntime = patch.oauthRuntime === undefined ? this.oauthRuntime : patch.oauthRuntime;
    this.config = patch.config ?? this.config;
    if ("configPath" in patch) {
      this.configPath = patch.configPath;
    }
    this.runtimeCacheEnabled = patch.runtimeCacheEnabled ?? this.runtimeCacheEnabled;
    if (patch.directToolsFrozen !== undefined) {
      this.directToolsFrozen = patch.directToolsFrozen;
      this.services?.serversPrompt.resetFrozen(patch.directToolsFrozen);
    }
    this.hasReloadSkills = patch.hasReloadSkills ?? this.hasReloadSkills;
  }

  private async bootstrapSession(
    input: SessionBootstrap,
  ): Promise<{ readonly initialization: Promise<void> | undefined }> {
    const { ctx, wasFrozen, startGeneration, previousState, sessionStartEvent } = input;
    const services = await this.ensureServices(startGeneration);
    if (!services) {
      return { initialization: undefined };
    }
    if (!isPiRuntimeActive(this.pi)) {
      await this.shutdown();
      return { initialization: undefined };
    }
    services.workingSession.restoreBranch(ctx, {
      pi: this.pi,
      serverForTool: services.toolLoader.serverForTool,
    });
    return services.bootstrap({
      ctx,
      wasFrozen,
      sessionStartEvent,
      previousState,
      preResolved: input.preResolved,
      backgroundEager: input.backgroundEager,
      isCurrentStart: () => startGeneration === this.startGeneration,
      onInvalidated: () => this.shutdown(),
      getSnapshot: () => this.snapshotRuntime(),
      applyPatch: (patch) => this.applyBootstrapPatch(patch),
      syncCachedPrompts: (config, cache) =>
        !this.saveQueue.defer("promptSync") &&
        services.prompts.syncCached(config, cache, ctx.mode === "print"),
      syncCatalog: (config, cache) => this.syncCatalog(config, cache),
      isFrozen: () => this.directToolsFrozen,
      syncPrompts: () => this.syncPromptCommands(),
      syncSkills: (state) => services.skillsTracker?.handleStateUpdate(state),
      syncTools: () => this.syncToolSurface(),
      syncDeferred: () => this.syncDeferredCatalog(),
      isSyncedWithState: (state) => services.toolLoader.isSyncedWithState(state),
      syncMetadataNames: () => services.toolLoader.syncMetadataNames(),
    });
  }

  private async hydratePrint(ctx?: ExtensionContext, signal?: AbortSignal): Promise<void> {
    if (this.printController?.active !== true) {
      return;
    }
    const pending = this.printController.ensureHydrated(
      ctx ? withResolvedExecutionCwd(this.pi, ctx) : undefined,
    );
    await (signal ? abortable(pending, signal) : pending);
  }

  private ensurePrintController(): Promise<PrintDeferredController> {
    this.printControllerPromise ??= (async () => {
      const { PrintDeferredController } = await import("./host-print-bootstrap.ts");
      this.printController = new PrintDeferredController({
        pi: this.pi,
        options: this.options,
        sessionConfig: this.sessionConfig,
        envRaw: this.envRaw,
        envDirectToolOverride: this.envDirectToolOverride,
        currentGeneration: () => this.startGeneration,
        isActiveHost: (sessionManager) => this.isActiveHost(sessionManager),
        transformPromptCommand: async (commandName, args, ctx, images) =>
          this.services?.prompts.transformPromptCommand(commandName, args, ctx, images),
        shutdown: () => this.shutdown(),
        applyDeferred: (ctx, resolved) =>
          this.applyBootstrapPatch({
            runtimeCwd: ctx.cwd,
            config: resolved.config,
            configPath: resolved.configPath,
            directToolsFrozen: false,
            hasReloadSkills: false,
          }),
        hydrate: async (ctx, generation, preResolved) => {
          await this.runBootstrap({
            ctx: withResolvedExecutionCwd(this.pi, ctx),
            wasFrozen: false,
            startGeneration: generation,
            previousState: null,
            preResolved,
            backgroundEager: false,
          });
          const pending = this.services?.session.pendingInitialization;
          if (pending) {
            // Eager startup must settle before the first prompt; never start deferred sessions.
            await pending.catch(() => undefined);
          }
          return this.directToolsFrozen ? this.services?.serversPrompt : undefined;
        },
      });
      return this.printController;
    })().catch((error: unknown) => {
      this.printControllerPromise = null;
      throw error;
    });
    return this.printControllerPromise;
  }

  private async runBootstrap(input: SessionBootstrap): Promise<void> {
    if (input.startGeneration !== this.startGeneration) {
      return;
    }
    const bootstrap = this.bootstrapSession(input);
    const waitBootstrap = bootstrap.then(() => undefined);
    void waitBootstrap.catch(() => undefined);
    this.bootstrapPromise = waitBootstrap;
    let initialization: Promise<void> | undefined;
    try {
      ({ initialization } = await bootstrap);
    } finally {
      if (this.bootstrapPromise === waitBootstrap) {
        this.bootstrapPromise = null;
      }
    }
    if (input.sessionStartEvent && input.ctx.mode !== "print" && !this.deferredModulesWarmed) {
      this.modules?.liveToggle.scheduleDeferredModuleWarmup(
        () => input.startGeneration === this.startGeneration && !this.deferredModulesWarmed,
        () => {
          this.deferredModulesWarmed = true;
        },
      );
    }
    return initialization;
  }

  private async startSession(
    ctx: ExtensionContext,
    wasFrozen = false,
    sessionStartEvent?: SessionStartEvent,
  ): Promise<void> {
    const startGeneration = ++this.startGeneration;
    this.sessionMode = ctx.mode;
    this.printController?.reset();
    const previousState = this.state;
    const canDeferPrint =
      ctx.mode === "print" &&
      !wasFrozen &&
      this.startupGatewayTool !== null &&
      sessionStartEvent?.reason !== "reload" &&
      [this.services, this.owner, previousState, this.oauthRuntime].every((v) => v === null);
    let preResolved: ResolvedHostConfig | undefined;
    const controller = ctx.mode === "print" ? await this.ensurePrintController() : undefined;
    if (startGeneration !== this.startGeneration) {
      return;
    }
    if (canDeferPrint && controller) {
      preResolved = await controller.tryStart(ctx, startGeneration, sessionStartEvent);
      if (startGeneration !== this.startGeneration || !preResolved) {
        return;
      }
    }
    await this.runBootstrap({
      ctx,
      wasFrozen,
      startGeneration,
      previousState,
      sessionStartEvent,
      preResolved,
    });
  }

  async ensureCommandState(
    owner: McpRuntimeOwner | null,
    ctx: ExtensionContext,
  ): Promise<McpExtensionState | null> {
    const resolvedCtx = withResolvedExecutionCwd(this.pi, ctx);
    await this.hydratePrint(resolvedCtx);
    if (this.bootstrapPromise) {
      await this.bootstrapPromise;
    }
    if (!isPiRuntimeActive(this.pi)) {
      return null;
    }
    if (!this.services) {
      if (ctx.hasUI) {
        ctx.ui.notify("MCP not initialized", "error");
      }
      return null;
    }
    return this.services.session.ensureCommandState(owner ?? this.owner, resolvedCtx);
  }

  consumePendingSkillReload(): boolean {
    return this.services?.skillsTracker?.consumePendingReload() ?? false;
  }

  async getToolState(signal?: AbortSignal): ReturnType<McpAdapterHost["getToolState"]> {
    throwIfAborted(signal);
    if (this.printController?.active === true) {
      await this.hydratePrint(undefined, signal);
    }
    if (this.bootstrapPromise) {
      await abortable(this.bootstrapPromise, signal);
    }
    if (!this.services) {
      return {
        content: [{ type: "text", text: "MCP not initialized" }],
        details: { error: "not_initialized" },
        isError: true,
      };
    }
    const ready = await this.services.session.getToolState(signal);
    if (ready === this.state) {
      await abortable(this.syncDiskCatalog(), signal);
      ready.owner.throwIfInactive();
    }
    return ready;
  }
}
