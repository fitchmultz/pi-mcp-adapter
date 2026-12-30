import { setImmediate as nextTurn } from "node:timers/promises";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TUnsafe } from "typebox";
import {
  explicitSessionAgentDir,
  sessionAgentDir,
  type ResolvedHostConfig,
} from "./host-config-resolve.ts";
import { removedToolsOnBranch } from "./tool-branch.ts";
import * as ConfigMod from "./config.ts";
import * as HostRegisteredServersMod from "./host-registered-servers.ts";
import * as HostSessionMod from "./host-session.ts";
import { startupMode, publishCatalog, verifiedCatalogCache } from "./host-catalog.ts";
import { publishMcpStatusShutdown } from "./mcp-status.ts";
import * as HostToolsMod from "./host-tools.ts";
import * as HostWorkingSessionMod from "./host-working-session.ts";
import type * as Init from "./init-catalog.ts";
import * as ServersPromptMod from "./mcp-servers-prompt.ts";
import { clearReloadSkillsMap, readReloadSessionId } from "./mcp-skills-stash.ts";
import type { HostSkillsTracker } from "./mcp-skills-store.ts";
import * as MetadataCacheMod from "./metadata-cache.ts";
import * as RuntimeOwnerMod from "./runtime-owner.ts";
import * as ToolLoaderMod from "./tool-loader.ts";
import {
  isPiRuntimeActive,
  type LiveServerToggleResult,
  type McpAdapterHost,
} from "./host-contract.ts";
import type { McpExtensionState } from "./state.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import { isServerDisabled, type McpConfig } from "./types.ts";
import { isGlobalServerDefinition } from "./config-server-scope.ts";
import type { ServerEntry } from "./config-types.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { HostReconcileCoordinator, HostSession } from "./host-session.ts";
import type { ReconcileSessionResult } from "./host-reconcile.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import { stageHostReconcile } from "./host-registered-servers.ts";
import type { McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { ReloadedServerSkills } from "./mcp-skills.ts";
import { logger, writeTerminalError } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";

export interface LiveSessionReconcileContext {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly cwdChanged: boolean;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly session: HostSession;
  readonly reconcile: HostReconcileCoordinator;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly getSnapshot: () => {
    config: McpConfig;
    configPath: string | undefined;
    runtimeCwd: string | undefined;
    runtimeCacheEnabled: boolean | undefined;
    directToolsFrozen: boolean;
  };
  readonly refreshSurface: () => void;
  readonly commit: (next: {
    runtimeCwd: string;
    config: McpConfig;
    configPath: string | undefined;
    runtimeCacheEnabled: boolean;
    directToolsFrozen: boolean;
    result: ReconcileSessionResult;
  }) => void;
}

export async function runLiveSessionReconcile(input: LiveSessionReconcileContext): Promise<void> {
  const ready = await input.session.awaitReadyState();
  if (!ready) {
    return;
  }
  const { state, owner } = ready;
  const isStillCurrent = () =>
    input.session.isLiveOwner(owner) && input.session.currentState === state;
  const current = input.getSnapshot();
  const resolvedAgentDir = explicitSessionAgentDir(input.ctx.sessionManager) ?? state.agentDir;
  const staged = stageHostReconcile({
    agentDir: resolvedAgentDir,
    pi: input.pi,
    ctx: input.ctx,
    options: input.options,
    sessionConfig: input.sessionConfig,
    runtimeCwd: current.runtimeCwd,
    cwdChanged: input.cwdChanged,
    directToolsFrozen: current.directToolsFrozen,
    previous: {
      config: current.config,
      configPath: current.configPath,
      cacheEnabled: current.runtimeCacheEnabled,
    },
  });
  await input.reconcile.execute(
    async (hooks) => {
      const { reconcileSessionState } = await import("./host-reconcile.ts");
      if (!isStillCurrent()) {
        return;
      }
      await reconcileSessionState({
        state,
        ctx: input.ctx,
        previousConfig: staged.previousConfig,
        nextConfig: staged.nextConfig,
        cwd: staged.cwd,
        cacheEnabled: staged.cacheEnabled,
        cwdChanged: input.cwdChanged,
        envRaw: input.envRaw,
        envDirectToolOverride: input.envDirectToolOverride,
        owner,
        ...hooks,
        onConfigApplied: (result) => {
          if (!isStillCurrent()) {
            return;
          }
          state.configPath = staged.nextConfigPath;
          state.configErrors = staged.nextConfig.configErrors
            ? [...staged.nextConfig.configErrors]
            : undefined;
          input.commit({
            runtimeCwd: staged.cwd,
            config: staged.nextConfig,
            configPath: staged.nextConfigPath,
            runtimeCacheEnabled: staged.cacheEnabled,
            directToolsFrozen: staged.directToolsFrozen,
            result,
          });
        },
      });
    },
    input.refreshSurface,
    isStillCurrent,
  );
}

export interface LiveDisableToggleContext {
  readonly serverName: string;
  readonly disabled: boolean;
  readonly pi: ExtensionAPI;
  readonly options: McpAdapterOptions;
  readonly ctx: ExtensionContext;
  readonly session: HostSession;
  readonly reconcile: HostReconcileCoordinator;
  readonly getConfig: () => McpConfig;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly initModule: typeof Init | undefined;
  readonly applyConfig: (nextConfig: McpConfig) => void;
  readonly applySurface: (nextConfig: McpConfig, state: McpExtensionState) => void;
  readonly refreshSurface: () => void;
}

function resolveToggledDefinition(
  input: LiveDisableToggleContext,
  state: McpExtensionState,
): ServerEntry | undefined {
  const { config } = HostRegisteredServersMod.resolveHostConfig({
    pi: input.pi,
    ctx: input.ctx,
    options: input.options,
    sessionConfig: undefined,
  });
  const definition = config.mcpServers[input.serverName];
  if (!definition || isServerDisabled(definition) !== input.disabled) {
    return undefined;
  }
  const current = state.config.mcpServers[input.serverName];
  return current &&
    isServerDisabled(current) === input.disabled &&
    isGlobalServerDefinition(current) === isGlobalServerDefinition(definition)
    ? undefined
    : definition;
}

async function applyDisabledReconcile(
  input: LiveDisableToggleContext,
  ready: { state: McpExtensionState; owner: McpRuntimeOwner },
  nextConfig: McpConfig,
): Promise<{ applied: boolean; result: ReconcileSessionResult | undefined }> {
  const { state, owner } = ready;
  const previousConfig = input.getConfig();
  const cwd = state.cwd ?? input.ctx.cwd;
  MetadataCacheMod.bindServerWorkingDirectories(nextConfig, cwd);
  let applied = false;
  let result: ReconcileSessionResult | undefined;
  const isStillCurrent = () =>
    input.session.isLiveOwner(owner) && input.session.currentState === state;
  await input.reconcile.execute(
    async (hooks) => {
      const { reconcileSessionState } = await import("./host-reconcile.ts");
      if (!isStillCurrent()) {
        return;
      }
      const resolvedAgentDir = explicitSessionAgentDir(input.ctx.sessionManager) ?? state.agentDir;
      const cacheEnabled =
        resolvedAgentDir !== state.agentDir
          ? ConfigMod.isMetadataCacheEnabled(cwd, input.ctx.isProjectTrusted(), resolvedAgentDir)
          : state.metadataCacheEnabled;
      result = await reconcileSessionState({
        state,
        ctx: input.ctx,
        previousConfig,
        nextConfig,
        cwd,
        cacheEnabled,
        cwdChanged: false,
        toggledServer: input.serverName,
        envRaw: input.envRaw,
        envDirectToolOverride: input.envDirectToolOverride,
        owner,
        ...hooks,
        onConfigApplied: () => {
          if (!isStillCurrent()) {
            return;
          }
          applied = true;
          input.applyConfig(nextConfig);
        },
      });
    },
    () => {
      input.applySurface(nextConfig, state);
    },
    isStillCurrent,
  );
  return { applied, result };
}

export async function applyLiveServerDisabledToggle(
  input: LiveDisableToggleContext,
): Promise<LiveServerToggleResult> {
  const ready = await input.session.awaitReadyState();
  if (!ready || !input.session.isLiveOwner(ready.owner)) {
    return { applied: false };
  }
  const { state, owner } = ready;
  const baseConfig = input.getConfig();
  const nextEntry = resolveToggledDefinition(input, state);
  if (!nextEntry) {
    return { applied: false };
  }
  const nextConfig = {
    ...baseConfig,
    mcpServers: { ...baseConfig.mcpServers, [input.serverName]: nextEntry },
  };
  const { applied, result: reconcileResult } = await applyDisabledReconcile(
    input,
    ready,
    nextConfig,
  );
  if (!applied) {
    return { applied: false };
  }
  if (isServerDisabled(nextEntry)) {
    input.initModule?.updateStatusBar(state);
    return { applied: true, outcome: "disabled" };
  }
  const outcome = reconcileResult?.connectOutcomes.get(input.serverName);
  if (outcome) {
    input.refreshSurface();
    input.initModule?.updateStatusBar(state);
    return { applied: true, ...outcome };
  }
  const { connectEnabledServerLive } = await import("./mcp-connection-commands.ts");
  const result = await connectEnabledServerLive(state, input.serverName, nextEntry, owner.signal);
  input.refreshSurface();
  input.initModule?.updateStatusBar(state);
  return result;
}

function shouldSkipStartupToolSync(
  input: {
    readonly didPreSync?: boolean;
    readonly isSyncedWithState?: (state: McpExtensionState) => boolean;
  },
  state: McpExtensionState,
): boolean {
  return (
    input.didPreSync === true &&
    state.manager.getAllConnections().size === 0 &&
    input.isSyncedWithState?.(state) === true
  );
}

export async function completeHostInitialization(input: {
  init: typeof Init;
  owner: McpRuntimeOwner;
  session: HostSession;
  isFrozen: () => boolean;
  markFrozen: () => void;
  syncPrompts: () => void;
  syncSkills: (state: McpExtensionState) => void;
  syncTools: () => void;
  didPreSync?: boolean;
  isSyncedWithState?: (state: McpExtensionState) => boolean;
  syncMetadataNames?: () => void;
}): Promise<void> {
  const state = input.session.currentState;
  if (!state) {
    return;
  }
  input.owner.throwIfInactive();
  input.syncPrompts();
  input.syncSkills(state);
  if (input.isFrozen()) {
    input.init.updateStatusBar(state);
    return;
  }
  if (shouldSkipStartupToolSync(input, state)) {
    input.syncMetadataNames?.();
  } else {
    input.syncTools();
  }
  input.init.updateStatusBar(state);
  if (state.config.settings?.freezeDirectTools === true) {
    input.markFrozen();
    logger.debug(
      'MCP: direct tools frozen after initial sync — reconnects won\'t rebuild the system prompt; use mcp({ action: "connect", server: "server" }) to rediscover',
    );
  }
}

export async function rejectHostInitialization(input: {
  session: HostSession;
  owner: McpRuntimeOwner;
  generation: number;
  oauthRuntime: McpOAuthRuntime | null;
  error: unknown;
}): Promise<void> {
  const { session, owner, generation, oauthRuntime, error } = input;
  if (!session.owns(owner, generation)) {
    return;
  }
  writeTerminalError(`MCP initialization failed: ${formatTerminalError(error)}`);
  const state = session.currentState;
  if (state) {
    session.ready(state);
    return;
  }
  session.fail(formatTerminalError(error));
  if (!oauthRuntime) {
    await owner.stop("MCP initialization failed");
    return;
  }
  const { stopRejectedInitialization } = await import("./host-state-cleanup.ts");
  await stopRejectedInitialization(owner, oauthRuntime);
}

function launchHostInitialization(
  input: HostBootstrapContext & {
    owner: McpRuntimeOwner;
    runtimeConfig: McpConfig;
    startupCache: MetadataCache | null;
    configPath: string | undefined;
    generation: number;
    reloadedSkills: ReloadedServerSkills | undefined;
    markFrozen: () => void;
    didPreSync: boolean;
    deferred: boolean;
  },
): Promise<void> {
  const { ctx, owner, session, runtimeConfig, generation, modules } = input;
  let oauthRuntime: McpOAuthRuntime | null = null;
  const initialize = (init: typeof Init) => {
    if (!session.owns(owner, generation)) {
      throw new Error("MCP session replaced during initialization");
    }
    modules.init = init;
    modules.skillsTracker ??= new init.HostSkillsTracker();
    oauthRuntime = init.createOAuthRuntime(owner.signal);
    input.applyPatch({ oauthRuntime });
    return init.initializeMcp(input.pi, ctx, owner, {
      catalogPublished: input.deferred,
      catalogCache: input.startupCache,
      catalogCacheVerified: !input.deferred,
      backgroundEager: input.backgroundEager ?? true,
      ...init.buildHostInitOptions({
        programmaticConfig: input.programmaticConfig,
        runtimeConfig,
        configPath: input.configPath,
        options: input.options,
        oauthRuntime,
        statusEvents: input.pi.events,
        ...(input.reloadedSkills !== undefined ? { reloadedSkills: input.reloadedSkills } : {}),
      }),
    });
  };
  let initPromise: Promise<McpExtensionState>;
  try {
    initPromise = modules.init
      ? Promise.resolve(initialize(modules.init))
      : import("./init-catalog.ts").then(initialize);
  } catch (error) {
    initPromise = Promise.reject(error);
    if (!input.deferred) {
      void initPromise.catch(() => undefined);
      session.initialize(generation, initPromise, input.startupCache);
      throw error;
    }
  }
  const readyPromise = initPromise.then(async (state) => {
    const init = modules.init ?? (await import("./init-catalog.ts"));
    if (session.currentOwner === owner && !isPiRuntimeActive(input.pi)) {
      await init.stopStaleInitState(state, init.flushMetadataCache);
      await input.onInvalidated();
      throw new Error("Pi runtime invalidated during MCP startup");
    }
    if (!session.owns(owner, generation)) {
      await init.stopStaleInitState(state, init.flushMetadataCache);
      throw new Error("MCP session replaced during initialization");
    }
    const explicitAgentDir = explicitSessionAgentDir(ctx.sessionManager);
    if (explicitAgentDir !== undefined) {
      Object.assign(state, { agentDir: explicitAgentDir });
      state.metadataCacheEnabled = modules.config.isMetadataCacheEnabled(
        state.cwd ?? ctx.cwd,
        state.projectTrusted ?? ctx.isProjectTrusted(),
        explicitAgentDir,
      );
    }
    session.ready(state);
    try {
      init.bindHostMetadataUpdates(input);
      if (input.deferred && input.isFrozen()) {
        // Pins were frozen before live state existed. Reconcile the deferred
        // catalog and its public names without registering those pins again.
        if (shouldSkipStartupToolSync(input, state)) {
          input.syncMetadataNames();
        } else {
          input.syncDeferred();
        }
      }
      await completeHostInitialization({ ...input, init });
    } catch (error) {
      await rejectHostInitialization({
        session,
        owner,
        generation,
        oauthRuntime,
        error,
      });
    }
    return state;
  });
  session.initialize(generation, readyPromise, input.startupCache);
  return readyPromise.then(
    () => undefined,
    (error: unknown) =>
      rejectHostInitialization({
        session,
        owner,
        generation,
        oauthRuntime,
        error,
      }),
  );
}

export interface LoadedHostModules {
  readonly config: typeof ConfigMod;
  readonly metadataCache: typeof MetadataCacheMod;
  readonly runtimeOwner: typeof RuntimeOwnerMod;
  readonly registeredServers: typeof HostRegisteredServersMod;
  readonly liveToggle: {
    readonly createHostServices: typeof createHostServices;
    readonly runLiveSessionReconcile: typeof runLiveSessionReconcile;
    readonly applyLiveServerDisabledToggle: typeof applyLiveServerDisabledToggle;
    readonly scheduleDeferredModuleWarmup: typeof scheduleDeferredModuleWarmup;
  };
  readonly hostSession: typeof HostSessionMod;
  readonly toolLoader: typeof ToolLoaderMod;
  readonly hostTools: typeof HostToolsMod;
  readonly serversPrompt: typeof ServersPromptMod;
  readonly workingSession: typeof HostWorkingSessionMod;
  init?: typeof Init;
  skillsTracker?: HostSkillsTracker;
}

export function loadHostModules(): Promise<LoadedHostModules> {
  // Native imports link synchronously. Drain pending terminal input before
  // starting the next phase, while callers still await the same startup.
  return nextTurn({
    config: ConfigMod,
    metadataCache: MetadataCacheMod,
    runtimeOwner: RuntimeOwnerMod,
    registeredServers: HostRegisteredServersMod,
    liveToggle: {
      createHostServices,
      runLiveSessionReconcile,
      applyLiveServerDisabledToggle,
      scheduleDeferredModuleWarmup,
    },
    hostSession: HostSessionMod,
    toolLoader: ToolLoaderMod,
    hostTools: HostToolsMod,
    serversPrompt: ServersPromptMod,
    workingSession: HostWorkingSessionMod,
  });
}

export interface HostRuntimeServices {
  readonly session: HostSession;
  readonly toolLoader: ReturnType<typeof ToolLoaderMod.createToolLoader>;
  readonly prompts: InstanceType<typeof HostRegisteredServersMod.HostPromptRegistry>;
  readonly workingSession: InstanceType<typeof HostWorkingSessionMod.WorkingSessionCoordinator>;
  readonly reconcile: HostReconcileCoordinator;
  readonly skillsTracker: HostSkillsTracker | undefined;
  readonly loadSkillsTracker: () => Promise<HostSkillsTracker>;
  readonly serversPrompt: InstanceType<typeof ServersPromptMod.McpServersPromptState>;
  readonly tools: InstanceType<typeof HostToolsMod.McpHostTools>;
  readonly syncToolsSurface: (config: McpConfig, cache: MetadataCache | null) => void;
  readonly syncToolsForState: (config: McpConfig, cacheEnabled: boolean) => void;
  readonly syncDeferredCatalog: (config: McpConfig, cacheEnabled: boolean) => void;
  readonly reset: () => void;
  readonly reconcileSession: (
    input: Omit<
      Parameters<typeof runLiveSessionReconcile>[0],
      | "pi"
      | "options"
      | "sessionConfig"
      | "session"
      | "reconcile"
      | "envRaw"
      | "envDirectToolOverride"
    >,
  ) => Promise<void>;
  readonly toggleServer: (
    input: Omit<
      Parameters<typeof applyLiveServerDisabledToggle>[0],
      "pi" | "options" | "session" | "reconcile" | "envRaw" | "envDirectToolOverride" | "initModule"
    >,
  ) => Promise<LiveServerToggleResult>;
  readonly bootstrap: (
    input: Omit<
      HostBootstrapContext,
      | "pi"
      | "options"
      | "sessionConfig"
      | "programmaticConfig"
      | "envRaw"
      | "envDirectToolOverride"
      | "session"
      | "modules"
    >,
  ) => Promise<{ readonly initialization: Promise<void> | undefined }>;
}

export function createHostServices(input: {
  readonly pi: ExtensionAPI;
  readonly host: McpAdapterHost;
  readonly options: McpAdapterOptions;
  readonly modules: LoadedHostModules;
  readonly getSessionManager: () => ExtensionContext["sessionManager"] | undefined;
  readonly hydratePrint: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>;
  readonly startupGatewayTool: ToolDefinition<
    TUnsafe<Record<string, unknown>>,
    Record<string, unknown>
  > | null;
  readonly sessionConfig: McpConfig | undefined;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
}): HostRuntimeServices {
  const {
    pi,
    host,
    options,
    modules,
    getSessionManager,
    hydratePrint,
    startupGatewayTool,
    sessionConfig,
    envRaw,
    envDirectToolOverride,
  } = input;
  const session = new modules.hostSession.HostSession();
  const reconcile = new modules.hostSession.HostReconcileCoordinator();
  const tools = new modules.hostTools.McpHostTools(pi, host, options, hydratePrint);
  if (startupGatewayTool) {
    tools.adoptStartupGateway(startupGatewayTool);
  }
  const workingSession = new modules.workingSession.WorkingSessionCoordinator();
  const toolLoader = modules.toolLoader.createToolLoader(pi, {
    getState: () => session.currentState,
    getInitPromise: () => session.startLive(),
    getFailureMessage: () => session.failureMessage,
    beforeExecute: options.beforeExecute,
    syncWorkingDirectory: (ctx, signal) => host.syncWorkingDirectory(ctx, signal),
    prepareSavedToolNames: (config) => workingSession.reserveForConfig(config),
    savedToolNames: workingSession.savedToolNames,
    removedToolsOnBranch: () => {
      const manager = getSessionManager();
      return manager !== undefined ? removedToolsOnBranch(manager) : new Set();
    },
  });
  const prompts = new modules.registeredServers.HostPromptRegistry(
    pi,
    () => session.currentState,
    async (ctx) => {
      const resolved = await host.syncWorkingDirectory(ctx);
      await session.awaitReadyState();
      return resolved;
    },
  );
  const serversPrompt = new modules.serversPrompt.McpServersPromptState();
  const directOverride = envRaw === "__none__" ? null : envDirectToolOverride;
  const syncToolsSurface = (config: McpConfig, cache: MetadataCache | null) => {
    toolLoader.sync(config, cache, directOverride, (registeredPins) =>
      tools.syncGateways(config, cache, registeredPins),
    );
  };
  const agentDir = () =>
    explicitSessionAgentDir(getSessionManager()) ??
    session.currentState?.agentDir ??
    sessionAgentDir(getSessionManager());
  return {
    session,
    toolLoader,
    prompts,
    workingSession,
    reconcile,
    get skillsTracker() {
      return modules.skillsTracker;
    },
    loadSkillsTracker: async () => {
      const skills = await import("./mcp-skills-store.ts");
      modules.skillsTracker ??= new skills.HostSkillsTracker();
      return modules.skillsTracker;
    },
    serversPrompt,
    tools,
    syncToolsSurface,
    syncToolsForState: (config, cacheEnabled) =>
      syncToolsSurface(config, session.surfaceCache(config, cacheEnabled, agentDir())),
    syncDeferredCatalog: (config, cacheEnabled) => {
      const cache = session.surfaceCache(config, cacheEnabled, agentDir());
      toolLoader.syncDeferred(config, cache, directOverride, (registeredPins) =>
        tools.syncGateways(config, cache, registeredPins),
      );
    },
    reset: () => {
      session.end();
      reconcile.reset();
      serversPrompt.resetAll();
      modules.skillsTracker?.reset();
      prompts.clear();
      workingSession.reset();
      if (isPiRuntimeActive(pi)) {
        toolLoader.sync({ mcpServers: {} }, null, null, (registeredPins) =>
          startupGatewayTool
            ? tools.syncGateways({ mcpServers: {} }, null, registeredPins)
            : undefined,
        );
        toolLoader.settlePins();
      }
    },
    reconcileSession: (args) =>
      runLiveSessionReconcile({
        ...args,
        pi,
        options,
        sessionConfig,
        session,
        reconcile,
        envRaw,
        envDirectToolOverride,
      }),
    toggleServer: (args) =>
      applyLiveServerDisabledToggle({
        ...args,
        pi,
        options,
        session,
        reconcile,
        envRaw,
        envDirectToolOverride,
        initModule: modules.init,
      }),
    bootstrap: (args) =>
      bootstrapHostSession({
        ...args,
        pi,
        options,
        sessionConfig,
        programmaticConfig: sessionConfig !== undefined,
        envRaw,
        envDirectToolOverride,
        session,
        modules,
      }),
  };
}

export interface HostBootstrapPatch {
  readonly runtimeCwd?: string | undefined;
  readonly oauthRuntime?: McpOAuthRuntime | null | undefined;
  readonly config?: McpConfig | undefined;
  readonly configPath?: string | undefined;
  readonly runtimeCacheEnabled?: boolean | undefined;
  readonly directToolsFrozen?: boolean | undefined;
  readonly hasReloadSkills?: boolean | undefined;
}

export interface HostBootstrapContext {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly wasFrozen: boolean;
  readonly sessionStartEvent?: SessionStartEvent | undefined;
  readonly preResolved?: ResolvedHostConfig | undefined;
  readonly backgroundEager?: boolean | undefined;
  readonly previousState: McpExtensionState | null;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly programmaticConfig: boolean;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly session: HostSession;
  readonly modules: LoadedHostModules;
  readonly isCurrentStart: () => boolean;
  readonly onInvalidated: () => Promise<void>;
  readonly getSnapshot: () => {
    readonly config: McpConfig;
    readonly configPath: string | undefined;
    readonly cacheEnabled: boolean | undefined;
    readonly owner: McpRuntimeOwner | null;
    readonly oauthRuntime: McpOAuthRuntime | null;
  };
  readonly applyPatch: (patch: HostBootstrapPatch) => void;
  readonly syncCachedPrompts: (config: McpConfig, cache: MetadataCache | null) => void;
  readonly syncCatalog: (config: McpConfig, cache: MetadataCache | null) => boolean;
  readonly isFrozen: () => boolean;
  readonly syncPrompts: () => void;
  readonly syncSkills: (state: McpExtensionState) => void;
  readonly syncTools: () => void;
  readonly syncDeferred: () => void;
  readonly isSyncedWithState: (state: McpExtensionState) => boolean;
  readonly syncMetadataNames: () => void;
}

async function resolveBootstrapConfig(input: {
  readonly modules: LoadedHostModules;
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly wasFrozen: boolean;
  readonly previous: {
    readonly config: McpConfig;
    readonly configPath: string | undefined;
    readonly cacheEnabled: boolean | undefined;
  };
  readonly preResolved?: HostBootstrapContext["preResolved"];
}) {
  const { modules, ctx, wasFrozen, previous, preResolved } = input;
  const resolved = preResolved
    ? {
        config: modules.metadataCache.bindServerWorkingDirectories(preResolved.config, ctx.cwd),
        configPath: preResolved.configPath,
      }
    : modules.registeredServers.resolveHostConfig(input);
  const agentDir = sessionAgentDir(ctx.sessionManager);
  const cacheEnabled = modules.config.isMetadataCacheEnabled(
    ctx.cwd,
    ctx.isProjectTrusted(),
    agentDir,
  );
  const directToolsFrozen = modules.hostSession.canPreserveFrozenTools(wasFrozen, previous, {
    config: resolved.config,
    configPath: resolved.configPath,
    cacheEnabled,
  });
  return {
    config: resolved.config,
    configPath: resolved.configPath,
    cacheEnabled,
    directToolsFrozen,
    loaded: await verifiedCatalogCache(
      resolved.config,
      modules.metadataCache.loadMetadataCache(cacheEnabled, resolved.config, agentDir),
    ),
  };
}

interface OwnedBootstrap {
  readonly host: HostBootstrapContext;
  readonly owner: McpRuntimeOwner;
  readonly generation: number;
  readonly reloadedSkills: ReloadedServerSkills | undefined;
  readonly snap: ReturnType<HostBootstrapContext["getSnapshot"]>;
}

async function stopPrevious({ host, snap }: OwnedBootstrap): Promise<void> {
  const { previousState, modules } = host;
  if (snap.owner || previousState || snap.oauthRuntime) {
    const cleanup = modules.init ?? (await import("./host-state-cleanup.ts"));
    await cleanup.stopPreviousSessionForStart({
      events: host.pi.events,
      state: previousState,
      owner: snap.owner,
      oauthRuntime: snap.oauthRuntime,
      flush: modules.init?.flushMetadataCache,
    });
  } else {
    publishMcpStatusShutdown(host.pi.events);
  }
}

async function runOwnedBootstrap(
  input: OwnedBootstrap,
): Promise<{ readonly initialization: Promise<void> | undefined }> {
  const { host, owner, generation, reloadedSkills, snap } = input;
  const { ctx, wasFrozen, session, modules } = host;
  await stopPrevious(input);
  // Let the TUI drain input before registering cached tools and connecting
  // servers. Recheck ownership after each yield.
  const resume = async (yieldTurn = true) => {
    if (yieldTurn) {
      await nextTurn();
    }
    if (!host.isCurrentStart() || !session.owns(owner, generation)) {
      return false;
    }
    if (!isPiRuntimeActive(host.pi)) {
      await host.onInvalidated();
      return false;
    }
    return true;
  };
  if (!(await resume())) {
    return { initialization: undefined };
  }
  const resolved = await resolveBootstrapConfig({
    modules,
    pi: host.pi,
    ctx,
    options: host.options,
    sessionConfig: host.sessionConfig,
    wasFrozen,
    previous: snap,
    preResolved: host.preResolved,
  });
  if (!(await resume(false))) {
    return { initialization: undefined };
  }
  host.applyPatch({
    config: resolved.config,
    configPath: resolved.configPath,
    runtimeCacheEnabled: resolved.cacheEnabled,
    directToolsFrozen: resolved.directToolsFrozen,
  });
  host.syncCachedPrompts(resolved.config, resolved.loaded);
  let didPreSync = false;
  if (!resolved.directToolsFrozen) {
    didPreSync = host.syncCatalog(resolved.config, resolved.loaded);
  }
  if (!(await resume())) {
    return { initialization: undefined };
  }
  const { missingDirectTools, deferred } = startupMode(host, resolved, reloadedSkills);
  const start = () =>
    launchHostInitialization({
      ...host,
      owner,
      runtimeConfig: resolved.config,
      startupCache: deferred ? session.startupCache : resolved.loaded,
      generation,
      reloadedSkills,
      configPath: resolved.configPath,
      markFrozen: () => host.applyPatch({ directToolsFrozen: true }),
      didPreSync,
      deferred,
    });
  const defer = () => {
    publishCatalog(resolved.config, ctx, {
      startupCache: resolved.loaded,
      statusEvents: host.pi.events,
    });
    session.defer(
      () => {
        void start().catch((error: unknown) => writeTerminalError(formatTerminalError(error)));
      },
      resolved.loaded,
      ctx.isProjectTrusted(),
    );
    if (resolved.config.settings?.freezeDirectTools === true) {
      host.applyPatch({ directToolsFrozen: true });
    }
  };
  if (deferred) {
    defer();
    return { initialization: undefined };
  }
  modules.init ??= await import("./init-catalog.ts");
  if (!session.owns(owner, generation)) {
    return { initialization: undefined };
  }
  const initialization = start();
  return {
    initialization: missingDirectTools ? initialization : undefined,
  };
}

export async function bootstrapHostSession(
  input: HostBootstrapContext,
): Promise<{ readonly initialization: Promise<void> | undefined }> {
  const { ctx, wasFrozen, sessionStartEvent, previousState, session, modules } = input;
  let reloadedSkills: ReloadedServerSkills | undefined;
  if (sessionStartEvent?.reason === "reload") {
    const skills = await import("./mcp-skills-reload.ts");
    if (!input.isCurrentStart()) {
      return { initialization: undefined };
    }
    reloadedSkills = skills.takeSessionStartReloadSkills(sessionStartEvent, ctx, previousState);
  } else if (sessionStartEvent) {
    const id = readReloadSessionId(ctx);
    if (id !== undefined) {
      clearReloadSkillsMap(id);
    }
  }
  input.applyPatch({ hasReloadSkills: reloadedSkills !== undefined && reloadedSkills.size > 0 });
  const snap = input.getSnapshot();
  const owner = modules.runtimeOwner.createMcpRuntimeOwner();
  const generation = session.begin(owner);
  input.applyPatch({ runtimeCwd: ctx.cwd, directToolsFrozen: wasFrozen, oauthRuntime: null });
  try {
    return await runOwnedBootstrap({
      host: input,
      owner,
      generation,
      reloadedSkills,
      snap,
    });
  } catch (error) {
    if (session.owns(owner, generation)) {
      session.fail(error instanceof Error ? error.message : String(error));
      try {
        const oauthRuntime = input.getSnapshot().oauthRuntime;
        if (oauthRuntime) {
          const { stopRejectedInitialization } = await import("./host-state-cleanup.ts");
          await stopRejectedInitialization(owner, oauthRuntime);
        } else {
          await owner.stop("MCP initialization failed");
        }
      } catch (cleanupError) {
        writeTerminalError(
          `MCP: failed to clean rejected bootstrap: ${formatTerminalError(cleanupError)}`,
        );
      }
    }
    throw error;
  }
}

export function scheduleDeferredModuleWarmup(
  isStillCurrent: () => boolean,
  markWarmed: () => void,
): void {
  // Pin command entry points for in-place upgrades. Native ESM linking can run
  // synchronously, so give Pi the cached catalog before starting these imports.
  setImmediate(() => {
    if (!isStillCurrent()) {
      return;
    }
    markWarmed();
    void Promise.all([
      import("./host-reconcile.ts"),
      import("./commands.ts"),
      import("./host-gateway.ts"),
      import("./prompt-tools.ts"),
      import("./prompts.ts"),
      import("./init-catalog.ts"),
      import("./mcp-skills-store.ts"),
      import("./mcp-skills-reload.ts"),
      import("./host-state-cleanup.ts"),
    ]).catch((error: unknown) => {
      logger.debug(`MCP: Deferred module warmup failed: ${String(error)}`);
    });
  });
}
