import type {
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type TUnsafe } from "typebox";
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
import { toolErrorOverride } from "./error-signal.ts";
import {
  GATEWAY_PROMPT_SNIPPET,
  buildProxyDescription,
  gatewayParameters,
  prepareGatewayArguments,
} from "./gateway-arguments.ts";
import { McpHostCommands } from "./host-commands.ts";
import {
  CLAIM_HOST_EVENT,
  isBuiltinMcpActive,
  isPiRuntimeActive,
  supportsWorkingSessionSave,
  withResolvedExecutionCwd,
  type LiveServerToggleResult,
  type McpAdapterHost,
} from "./host-contract.ts";
import { logger } from "./logger.ts";
import { mcpReadPageSchema, mcpScriptOutputSchema } from "./mcp-script-output.ts";
import {
  resolvePreSessionToolRenderers,
  renderMcpProxyToolCall,
  renderMcpToolResult,
} from "./tool-result-renderer.ts";
import { parseEnvDirectToolOverride, type McpConfig } from "./types.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import { cloneMcpConfig } from "./config-server-scope.ts";

type SessionBootstrap = Pick<
  HostBootstrapContext,
  "ctx" | "wasFrozen" | "previousState" | "sessionStartEvent" | "preResolved" | "backgroundEager"
> & { startGeneration: number };

type DeferredSaveAction =
  | "settlePins"
  | "toolSync"
  | "deferredSync"
  | "activateToolSearch"
  | "promptSync";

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
  private modules: LoadedHostModules | null = null;
  private modulesPromise: Promise<LoadedHostModules> | null = null;
  private deferredModulesWarmed = false;
  private services: HostRuntimeServices | null = null;
  private startSessionPromise: Promise<void> | null = null;
  private bootstrapPromise: Promise<void> | null = null;
  private printController: PrintDeferredController | null = null;
  private startGeneration = 0;
  private disposed = false;
  private releaseClaim: (() => void) | undefined;
  private readonly activeSaveSignals = new Set<AbortSignal>();
  private readonly deferredSaveActions = new Set<DeferredSaveAction>();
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
    const probe = {
      claimed: false,
      owner: this,
      events: this.pi.events,
      sessionManager,
    };
    const host: { events?: Partial<ExtensionAPI["events"]> } = this.pi;
    host.events?.emit?.(CLAIM_HOST_EVENT, probe);
    if (probe.claimed) {
      logger.warn("MCP adapter already installed on this host; skipping duplicate registration.");
      return false;
    }
    this.disposed = false;
    this.releaseClaim ??= host.events?.on?.(CLAIM_HOST_EVENT, (request) => {
      if (
        this.disposed ||
        typeof request !== "object" ||
        request === null ||
        !("claimed" in request) ||
        ("owner" in request && request.owner === this) ||
        !isPiRuntimeActive(this.pi)
      ) {
        return;
      }
      const sameApi = "events" in request && request.events === this.pi.events;
      const sameSession =
        this.sessionManager !== undefined &&
        "sessionManager" in request &&
        request.sessionManager === this.sessionManager;
      if (sameApi || sameSession) {
        request.claimed = true;
      }
    });
    return true;
  }

  private retireDuplicate(): void {
    this.disposed = true;
    this.releaseClaim?.();
    this.releaseClaim = undefined;
  }

  isActiveHost(sessionManager?: ExtensionContext["sessionManager"]): boolean {
    if (this.disposed) {
      return false;
    }
    if (sessionManager === undefined || sessionManager === this.sessionManager) {
      return true;
    }
    if (!this.claimHost(sessionManager)) {
      this.retireDuplicate();
      return false;
    }
    this.sessionManager ??= sessionManager;
    return true;
  }

  install(): void {
    if (!this.claimHost()) {
      return;
    }
    this.registerFallbackRenderer();
    this.pi.registerFlag("mcp-config", { description: "Path to MCP config file", type: "string" });
    this.registerEvents();
    new McpHostCommands(this.pi, this).register();
    if (!this.options.transformConfig) {
      this.registerStartupGateway();
    }
  }

  private registerFallbackRenderer(): void {
    if (typeof this.pi.registerToolRenderer !== "function") {
      return;
    }
    this.pi.registerToolRenderer((toolName, next) => {
      if (this.disposed) {
        return next();
      }
      const resolved = next();
      if (resolved !== undefined) {
        return resolved;
      }
      const config = this.state?.config ?? this.config;
      const cacheEnabled = this.cacheEnabled;
      return this.modules
        ? this.modules.registeredServers.resolveFallbackMcpToolRenderers(
            toolName,
            config,
            cacheEnabled,
          )
        : resolvePreSessionToolRenderers(toolName, config);
    });
  }

  private registerStartupGateway(): void {
    const definition: ToolDefinition<TUnsafe<Record<string, unknown>>, Record<string, unknown>> = {
      ...(this.options.beforeExecute ? { executionMode: "sequential" as const } : {}),
      name: "mcp",
      label: "MCP",
      description: buildProxyDescription(),
      promptSnippet: GATEWAY_PROMPT_SNIPPET,
      renderCall: renderMcpProxyToolCall,
      parameters: Type.Unsafe<Record<string, unknown>>(gatewayParameters),
      outputSchema: Type.Union([mcpReadPageSchema, mcpScriptOutputSchema]),
      prepareArguments: prepareGatewayArguments,
      renderResult: renderMcpToolResult,
      execute: async (...args) => {
        const [id, params, signal, onUpdate, rawCtx] = args;
        throwIfAborted(signal);
        if (!this.isActiveHost(rawCtx.sessionManager)) {
          return {
            content: [{ type: "text", text: "Duplicate MCP adapter instance is inactive." }],
            details: { error: "inactive_duplicate" },
            isError: true,
          };
        }
        const ctx = withResolvedExecutionCwd(this.pi, rawCtx);
        await this.hydratePrint(ctx, signal);
        const { executeGateway } = await abortable(import("./host-gateway.ts"), signal);
        const result = await executeGateway(this.pi, this, this.options, [
          id,
          params,
          signal,
          onUpdate,
          ctx,
        ]);
        return { ...result, ...toolErrorOverride(result.details) };
      },
    };
    this.startupGatewayTool = definition;
    this.pi.registerTool(definition);
  }

  private async ensureModulesAndServices(): Promise<{
    readonly modules: LoadedHostModules;
    readonly services: HostRuntimeServices;
  }> {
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
    this.services ??= modules.liveToggle.createHostServices({
      pi: this.pi,
      host: this,
      options: this.options,
      modules,
      getSessionManager: () => this.sessionManager,
      startupGatewayTool: this.startupGatewayTool,
      sessionConfig: this.sessionConfig,
      envRaw: this.envRaw,
      envDirectToolOverride: this.envDirectToolOverride,
    });
    return { modules, services: this.services };
  }

  private deferIfSaving(action: DeferredSaveAction): boolean {
    if (this.activeSaveSignals.size === 0) {
      return false;
    }
    this.deferredSaveActions.add(action);
    return true;
  }

  private registerWorkingSessionHook(): void {
    const pi: Partial<Pick<ExtensionAPI, "on">> = this.pi;
    if (!supportsWorkingSessionSave(pi)) {
      return;
    }
    pi.on("working_session_save", (event, ctx) => {
      if (!this.isActiveHost(ctx.sessionManager)) {
        return { blockers: [] };
      }
      const services = this.services;
      services?.workingSession.saveToolOwners(
        event,
        ctx.sessionManager,
        this.pi,
        services.toolLoader,
      );
      const blockers =
        services?.workingSession.collectBlockers(
          this.state,
          this.oauthRuntime !== null &&
            this.modules?.init?.hasAnyPendingAuth(this.oauthRuntime) === true,
        ) ?? [];
      // One save can span module loading and cached-to-live activation.
      // Keep its pending publications with the host for that entire interval.
      if (!event.signal.aborted) {
        this.activeSaveSignals.add(event.signal);
        event.signal.addEventListener(
          "abort",
          () => {
            this.activeSaveSignals.delete(event.signal);
            if (this.activeSaveSignals.size === 0 && this.deferredSaveActions.size > 0) {
              this.flushDeferredToolSurface();
            }
          },
          { once: true },
        );
      }
      return { blockers };
    });
  }

  private isSessionStarted(): boolean {
    return this.runtimeCwd !== undefined;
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

  private resolveContextCwd(ctx: ExtensionContext): ExtensionContext {
    return withResolvedExecutionCwd(this.pi, ctx);
  }

  private async ensureBeforeAgentSession(ctx: ExtensionContext): Promise<void> {
    const resolvedCtx = this.resolveContextCwd(ctx);
    if (this.startSessionPromise) {
      await this.awaitInFlightSessionStart();
    }
    if (!this.isSessionStarted()) {
      await this.trackSessionStart(this.startSession(resolvedCtx, this.directToolsFrozen));
    }
    await this.syncWorkingDirectory(resolvedCtx);
  }

  private registerEvents(): void {
    this.pi.on("session_start", (event, ctx) => {
      if (!this.claimHost(ctx.sessionManager)) {
        this.retireDuplicate();
        return;
      }
      logger.setUiHost(this, ctx.hasUI ? ctx.ui : null);
      this.sessionManager = ctx.sessionManager;
      this.services?.serversPrompt.clearSurfaced();
      this.services?.skillsTracker?.reset();
      this.settlePinsOrDefer();
      const resolvedCtx = this.resolveContextCwd(ctx);
      return this.trackSessionStart(this.startSession(resolvedCtx, false, event));
    });
    this.pi.on("resources_discover", async (_event, ctx) => {
      if (!this.isActiveHost(ctx.sessionManager)) {
        return;
      }
      if (ctx.mode === "print") {
        if (this.startSessionPromise) {
          await this.startSessionPromise.catch(() => undefined);
        }
        if (this.printController?.active === true && !this.hasReloadSkills) {
          return;
        }
      }
      const resolvedCtx = this.resolveContextCwd(ctx);
      const { services } = await this.ensureModulesAndServices();
      const tracker = await services.loadSkillsTracker();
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
      if (this.printController?.active === true) {
        await this.printController.handleSessionTree(this.resolveContextCwd(ctx));
        return;
      }
      const services = this.services;
      services?.workingSession.restoreBranch(ctx, {
        pi: this.pi,
        serverForTool: services.toolLoader.serverForTool,
      });
      this.services?.serversPrompt.clearSurfaced();
      this.settlePinsOrDefer();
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
    this.pi.on("before_agent_start", async (event, ctx) => {
      if (!this.isActiveHost(ctx.sessionManager)) {
        return;
      }
      this.sessionManager ??= ctx.sessionManager;
      logger.setUiHost(this, ctx.hasUI ? ctx.ui : null);
      await this.ensureBeforeAgentSession(ctx);
      if (this.printController?.active === true) {
        const handled = await this.printController.handleBeforeAgentStart(
          event,
          this.resolveContextCwd(ctx),
          isBuiltinMcpActive(this.pi),
        );
        if (handled) {
          return;
        }
      }
      await this.syncDiskCatalog();
      const services = this.services;
      if (services) {
        if (
          this.envRaw !== "__none__" &&
          (services.session.hasCatalog || services.session.pendingInitialization !== null)
        ) {
          await services.workingSession.recoverSavedMcpTools(this.state, ctx, {
            config: this.state?.config ?? this.config,
            activate: () => services.session.awaitReadyState(),
            pi: this.pi,
            serverForTool: services.toolLoader.serverForTool,
            syncToolSurface: () => this.syncDiscoveredTools(),
          });
        }
        services.toolLoader.warnIfCodemodeUnavailable();
        services.serversPrompt.applyBeforeAgentStart(event, {
          state: this.state,
          fallbackConfig: this.config,
          startupCache: services.session.startupCache,
          frozen: this.directToolsFrozen,
          builtinActive: isBuiltinMcpActive(this.pi),
          pi: this.pi,
          codemodeNamespaces: services.toolLoader.codemodeNamespaces,
          isCodemodeReachable: services.toolLoader.isCodemodeReachable,
        });
      }
      return event.messageType === "user" ? this.consumeUiContext() : undefined;
    });
    if (!this.programmaticConfig) {
      this.pi.on("mcp_servers_change", (_event, ctx) => {
        if (!this.isActiveHost(ctx.sessionManager)) {
          return;
        }
        return this.handleMcpServersChange(ctx);
      });
    }
    this.registerWorkingSessionHook();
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
      if (this.disposed) {
        return;
      }
      const services = this.services;
      if (!services) {
        return;
      }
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
  }

  private get cacheEnabled(): boolean {
    return this.state?.metadataCacheEnabled ?? this.runtimeCacheEnabled ?? false;
  }

  private async syncDiskCatalog(): Promise<void> {
    const session = this.services?.session;
    if (!session || !this.cacheEnabled) {
      return;
    }
    const revision = this.modules?.metadataCache.getMetadataCacheDiskRevision(this.state?.agentDir);
    if (revision === this.lastDiskRevision) {
      return;
    }
    const owner = this.owner;
    const adoption = await session.adoptDiskCatalog(this.config);
    if (!adoption || !session.isLiveOwner(owner)) {
      return;
    }
    this.lastDiskRevision = adoption.complete ? revision : undefined;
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
    if (this.deferIfSaving("toolSync") || !this.services) {
      return;
    }
    this.services.syncToolsForState(this.state?.config ?? this.config, this.cacheEnabled);
    this.activateCatalogDiscovery();
  }

  private syncCatalog(config: McpConfig, cache: MetadataCache | null): boolean {
    if (this.deferIfSaving("toolSync") || !this.services) {
      return false;
    }
    this.services.syncToolsSurface(config, cache);
    this.activateCatalogDiscovery();
    return true;
  }

  private settlePinsOrDefer(): void {
    if (!this.deferIfSaving("settlePins")) {
      this.services?.toolLoader.settlePins();
    }
  }

  private syncDeferredCatalog(): void {
    if (!this.services) {
      return;
    }
    if (this.deferIfSaving("deferredSync")) {
      // Gateway names are local state, not Pi registrations. They must be ready for this call.
      this.services.toolLoader.syncMetadataNames();
      return;
    }
    this.services.syncDeferredCatalog(this.state?.config ?? this.config, this.cacheEnabled);
    this.activateCatalogDiscovery();
  }

  /** Once per session start or tree navigation, so a later live deselection is not undone. */
  private activateCatalogDiscovery(): void {
    if (!this.deferIfSaving("activateToolSearch")) {
      this.services?.toolLoader.activateDiscoverers(this.sessionManager);
    }
  }

  private flushDeferredToolSurface(): void {
    const actions = new Set(this.deferredSaveActions);
    this.deferredSaveActions.clear();
    if (actions.has("settlePins")) {
      this.services?.toolLoader.settlePins();
    }
    if (actions.has("toolSync")) {
      this.syncToolSurface();
    } else if (actions.has("deferredSync")) {
      this.syncDeferredCatalog();
    } else if (actions.has("activateToolSearch")) {
      this.activateCatalogDiscovery();
    }
    if (actions.has("promptSync")) {
      this.syncPromptCommands();
    }
  }

  private syncPromptCommands(): void {
    if (this.deferIfSaving("promptSync")) {
      return;
    }
    const config = this.state?.config ?? this.config;
    this.services?.prompts.syncFromState(
      config,
      this.services.session.surfaceCache(config, this.cacheEnabled),
      this.sessionMode === "print",
    );
  }

  private resetShutdownFields(): void {
    this.hasReloadSkills = false;
    this.sessionMode = undefined;
    this.sessionManager = undefined;
    this.oauthRuntime = null;
    this.runtimeCwd = undefined;
    this.runtimeCacheEnabled = undefined;
    this.lastDiskRevision = undefined;
    this.directToolsFrozen = false;
    this.startSessionPromise = null;
    this.bootstrapPromise = null;
    this.printController?.reset();
    this.services?.reset();
    this.activeSaveSignals.clear();
    this.deferredSaveActions.clear();
  }

  private async shutdown(event?: SessionShutdownEvent, ctx?: ExtensionContext): Promise<void> {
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
        });
      } else {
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
    return (
      this.runtimeCwd !== undefined &&
      (ctx.cwd !== this.runtimeCwd ||
        (currentTrust !== undefined && currentTrust !== ctx.isProjectTrusted()) ||
        this.services?.reconcile.retryPending === true)
    );
  }

  async syncWorkingDirectory(ctx: ExtensionContext): Promise<ExtensionContext> {
    const resolvedCtx = this.resolveContextCwd(ctx);
    const generation = this.startGeneration;
    if (this.bootstrapPromise) {
      await this.bootstrapPromise;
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
        if (this.needsWorkingDirectoryReconcile(resolvedCtx)) {
          await this.reconcileLiveSession(resolvedCtx, generation);
        }
      });
    }
    return resolvedCtx;
  }

  private async handleMcpServersChange(ctx: ExtensionContext): Promise<void> {
    const resolvedCtx = this.resolveContextCwd(ctx);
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
    const { services } = await this.ensureModulesAndServices();
    if (generation !== this.startGeneration) {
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
    const resolvedCtx = this.resolveContextCwd(ctx);
    await this.hydratePrint(resolvedCtx);
    const { services } = await this.ensureModulesAndServices();
    let result: LiveServerToggleResult = { applied: false };
    await services.reconcile.enqueue(async () => {
      result = await services.toggleServer({
        serverName,
        disabled,
        ctx: resolvedCtx,
        getConfig: () => this.config,
        applySurface: (nextConfig, state) => {
          services.serversPrompt.clearReconfigured(this.config, nextConfig);
          this.config = nextConfig;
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
    const { services } = await this.ensureModulesAndServices();
    if (startGeneration !== this.startGeneration) {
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
        !this.deferIfSaving("promptSync") &&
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
      ctx ? this.resolveContextCwd(ctx) : undefined,
    );
    await (signal ? abortable(pending, signal) : pending);
  }

  private async ensurePrintController(): Promise<PrintDeferredController> {
    if (!this.printController) {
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
            ctx: this.resolveContextCwd(ctx),
            wasFrozen: false,
            startGeneration: generation,
            previousState: null,
            preResolved,
            backgroundEager: false,
          });
          if (this.services?.session.pendingInitialization) {
            // Eager startup must settle before the first prompt; never start deferred sessions.
            await this.services.session.awaitReadyState();
          }
          return this.directToolsFrozen ? this.services?.serversPrompt : undefined;
        },
      });
    }
    return this.printController;
  }

  private async runBootstrap(input: SessionBootstrap): Promise<void> {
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
    if (initialization) {
      await initialization;
    }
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
    if (canDeferPrint && controller) {
      preResolved = await controller.tryStart(ctx, startGeneration, sessionStartEvent);
      if (!preResolved) {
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
    const resolvedCtx = this.resolveContextCwd(ctx);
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
