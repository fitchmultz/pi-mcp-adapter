import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TUnsafe } from "typebox";
import type * as ConfigMod from "./config.ts";
import type * as HostRegisteredServersMod from "./host-registered-servers.ts";
import type * as HostSessionMod from "./host-session.ts";
import type * as HostStateCleanupMod from "./host-state-cleanup.ts";
import type * as HostToolsMod from "./host-tools.ts";
import type * as HostWorkingSessionMod from "./host-working-session.ts";
import type * as Init from "./init.ts";
import type * as OAuthRuntimeMod from "./mcp-oauth-runtime.ts";
import type * as ServersPromptMod from "./mcp-servers-prompt.ts";
import type * as SkillsReloadMod from "./mcp-skills-reload.ts";
import type * as SkillsStoreMod from "./mcp-skills-store.ts";
import type * as MetadataCacheMod from "./metadata-cache.ts";
import type * as RuntimeOwnerMod from "./runtime-owner.ts";
import type * as ToolLoaderMod from "./tool-loader.ts";
import type * as UiSessionEventsMod from "./ui-session-events.ts";
import type { LiveServerToggleResult, McpAdapterHost } from "./host-contract.ts";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type McpAdapterOptions, type McpConfig } from "./types.ts";
import { cloneMcpConfig } from "./config.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { HostSession } from "./host-session.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import {
  buildHostInitOptions,
  shouldAwaitDirectToolBootstrap,
  stopRejectedInitialization,
  stopStaleInitState,
  type HostReconcileCoordinator,
} from "./host-state-cleanup.ts";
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
  readonly commit: (next: {
    runtimeCwd: string;
    config: McpConfig;
    configPath: string | undefined;
    runtimeCacheEnabled: boolean;
    directToolsFrozen: boolean;
    state: McpExtensionState;
  }) => void;
}

export async function runLiveSessionReconcile(input: LiveSessionReconcileContext): Promise<void> {
  const ready = await input.session.awaitReadyState();
  if (!ready) {
    return;
  }
  const { state, owner } = ready;
  const current = input.getSnapshot();
  const staged = stageHostReconcile({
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
      if (!input.session.isLiveOwner(owner) || input.session.currentState !== state) {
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
      });
    },
    () => {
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
        state,
      });
    },
    () => input.session.isLiveOwner(owner) && input.session.currentState === state,
  );
}

export interface LiveDisableToggleContext {
  readonly serverName: string;
  readonly disabled: boolean;
  readonly ctx: ExtensionContext;
  readonly session: HostSession;
  readonly reconcile: HostReconcileCoordinator;
  readonly getConfig: () => McpConfig;
  readonly getRuntimeCwd: () => string | undefined;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly initModule: typeof Init | undefined;
  readonly applySurface: (nextConfig: McpConfig, state: McpExtensionState) => void;
  readonly refreshSurface: () => void;
}

async function applyDisabledReconcile(
  input: LiveDisableToggleContext,
  ready: { state: McpExtensionState; owner: McpRuntimeOwner },
  nextConfig: McpConfig,
): Promise<boolean> {
  const { state, owner } = ready;
  const previousConfig = input.getConfig();
  const cwd = input.getRuntimeCwd() ?? input.ctx.cwd;
  let applied = false;
  await input.reconcile.execute(
    async (hooks) => {
      const { reconcileSessionState } = await import("./host-reconcile.ts");
      if (!input.session.isLiveOwner(owner) || input.session.currentState !== state) {
        return;
      }
      await reconcileSessionState({
        state,
        ctx: input.ctx,
        previousConfig,
        nextConfig,
        cwd,
        cacheEnabled: state.metadataCacheEnabled,
        cwdChanged: false,
        envRaw: input.envRaw,
        envDirectToolOverride: input.envDirectToolOverride,
        owner,
        ...hooks,
      });
    },
    () => {
      applied = true;
      state.config = nextConfig;
      input.applySurface(nextConfig, state);
    },
    () => input.session.isLiveOwner(owner) && input.session.currentState === state,
  );
  return applied;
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
  const current =
    baseConfig.mcpServers[input.serverName] ?? state.config.mcpServers[input.serverName];
  if (!current || isServerDisabled(current) === input.disabled) {
    return { applied: false };
  }
  const nextConfig = cloneMcpConfig(baseConfig);
  const nextEntry = { ...current, disabled: input.disabled };
  nextConfig.mcpServers[input.serverName] = nextEntry;
  const applied = await applyDisabledReconcile(input, ready, nextConfig);
  if (!applied) {
    return { applied: false };
  }
  if (input.disabled) {
    input.initModule?.updateStatusBar(state);
    return { applied: true, outcome: "disabled" };
  }
  const { connectEnabledServerLive } = await import("./mcp-connection-commands.ts");
  const result = await connectEnabledServerLive(state, input.serverName, nextEntry, owner.signal);
  input.refreshSurface();
  input.initModule?.updateStatusBar(state);
  return result;
}

export function bindHostMetadataUpdates(input: {
  session: HostSession;
  owner: McpRuntimeOwner;
  syncPrompts: () => void;
  syncSkills: (state: McpExtensionState) => void;
  syncTools: () => void;
  syncDeferred?: () => void;
  isFrozen: () => boolean;
}): void {
  const state = input.session.currentState;
  if (!state) {
    return;
  }
  state.onToolMetadataUpdated = (server, reason) => {
    if (input.session.currentState !== state || !input.owner.isActive()) {
      return;
    }
    input.syncPrompts();
    input.syncSkills(state);
    if (input.isFrozen()) {
      input.syncDeferred?.();
      logger.debug(
        `MCP: metadata update for ${server} (${reason}) refreshed deferred catalog — directTools frozen`,
      );
      return;
    }
    input.syncTools();
  };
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
}): Promise<void> {
  const state = input.session.currentState;
  if (!state) {
    return;
  }
  input.owner.throwIfInactive();
  input.syncPrompts();
  input.syncSkills(state);
  if (!input.isFrozen()) {
    input.syncTools();
  }
  input.init.updateStatusBar(state);
  if (!input.isFrozen() && state.config.settings?.freezeDirectTools === true) {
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
  oauthRuntime: McpOAuthRuntime;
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
  await stopRejectedInitialization(owner, oauthRuntime);
}

export function launchHostInitialization(input: {
  pi: ExtensionAPI;
  init: typeof Init;
  ctx: ExtensionContext;
  owner: McpRuntimeOwner;
  session: HostSession;
  oauthRuntime: McpOAuthRuntime;
  runtimeConfig: McpConfig;
  configPath: string | undefined;
  programmaticConfig: boolean;
  options: McpAdapterOptions;
  generation: number;
  isFrozen: () => boolean;
  markFrozen: () => void;
  syncPrompts: () => void;
  syncSkills: (state: McpExtensionState) => void;
  syncTools: () => void;
  syncDeferred?: () => void;
  reloadedSkills?: ReloadedServerSkills | undefined;
}): Promise<void> {
  const { init, ctx, owner, session, oauthRuntime, runtimeConfig, generation } = input;
  const promise = init.initializeMcp(
    input.pi,
    ctx,
    owner,
    buildHostInitOptions({
      programmaticConfig: input.programmaticConfig,
      runtimeConfig,
      configPath: input.configPath,
      options: input.options,
      oauthRuntime,
      statusEvents: input.pi.events,
      ...(input.reloadedSkills !== undefined ? { reloadedSkills: input.reloadedSkills } : {}),
    }),
  );
  session.initialize(generation, promise);
  return promise
    .then(async (state) => {
      if (!session.owns(owner, generation)) {
        await stopStaleInitState(state, init.flushMetadataCache);
        return;
      }
      session.ready(state);
      bindHostMetadataUpdates({
        session,
        owner,
        syncPrompts: input.syncPrompts,
        syncSkills: input.syncSkills,
        syncTools: input.syncTools,
        ...(input.syncDeferred ? { syncDeferred: input.syncDeferred } : {}),
        isFrozen: input.isFrozen,
      });
      await completeHostInitialization({
        init,
        owner,
        session,
        isFrozen: input.isFrozen,
        markFrozen: input.markFrozen,
        syncPrompts: input.syncPrompts,
        syncSkills: input.syncSkills,
        syncTools: input.syncTools,
      });
      return;
    })
    .catch((error: unknown) =>
      rejectHostInitialization({
        session,
        owner,
        generation,
        oauthRuntime,
        error,
      }),
    );
}

export async function launchAndMaybeAwaitHostInitialization(input: {
  pi: ExtensionAPI;
  init: typeof Init;
  ctx: ExtensionContext;
  owner: McpRuntimeOwner;
  session: HostSession;
  oauthRuntime: McpOAuthRuntime;
  runtimeConfig: McpConfig;
  configPath: string | undefined;
  programmaticConfig: boolean;
  options: McpAdapterOptions;
  generation: number;
  isFrozen: () => boolean;
  markFrozen: () => void;
  syncPrompts: () => void;
  syncSkills: (state: McpExtensionState) => void;
  syncTools: () => void;
  syncDeferred?: () => void;
  reloadedSkills?: ReloadedServerSkills | undefined;
  envRaw: string | undefined;
  envDirectToolOverride: string[] | undefined;
  cache: MetadataCache | null;
}): Promise<void> {
  const initialization = launchHostInitialization(input);
  if (
    shouldAwaitDirectToolBootstrap({
      envRaw: input.envRaw,
      envDirectToolOverride: input.envDirectToolOverride,
      config: input.runtimeConfig,
      cache: input.cache,
    })
  ) {
    await initialization;
  }
}

export interface LoadedHostModules {
  readonly config: typeof ConfigMod;
  readonly metadataCache: typeof MetadataCacheMod;
  readonly runtimeOwner: typeof RuntimeOwnerMod;
  readonly oauthRuntime: typeof OAuthRuntimeMod;
  readonly registeredServers: typeof HostRegisteredServersMod;
  readonly liveToggle: {
    readonly createHostServices: typeof createHostServices;
    readonly runLiveSessionReconcile: typeof runLiveSessionReconcile;
    readonly applyLiveServerDisabledToggle: typeof applyLiveServerDisabledToggle;
    readonly launchHostInitialization: typeof launchHostInitialization;
  };
  readonly stateCleanup: typeof HostStateCleanupMod;
  readonly hostSession: typeof HostSessionMod;
  readonly toolLoader: typeof ToolLoaderMod;
  readonly hostTools: typeof HostToolsMod;
  readonly serversPrompt: typeof ServersPromptMod;
  readonly skillsReload: typeof SkillsReloadMod;
  readonly skillsStore: typeof SkillsStoreMod;
  readonly workingSession: typeof HostWorkingSessionMod;
  readonly uiSessionEvents: typeof UiSessionEventsMod;
  readonly init: typeof Init;
}

export async function loadHostModules(): Promise<LoadedHostModules> {
  const [
    config,
    metadataCache,
    runtimeOwner,
    oauthRuntime,
    registeredServers,
    stateCleanup,
    hostSession,
    toolLoader,
    hostTools,
    serversPrompt,
    skillsReload,
    skillsStore,
    workingSession,
    uiSessionEvents,
    init,
  ] = await Promise.all([
    import("./config.ts"),
    import("./metadata-cache.ts"),
    import("./runtime-owner.ts"),
    import("./mcp-oauth-runtime.ts"),
    import("./host-registered-servers.ts"),
    import("./host-state-cleanup.ts"),
    import("./host-session.ts"),
    import("./tool-loader.ts"),
    import("./host-tools.ts"),
    import("./mcp-servers-prompt.ts"),
    import("./mcp-skills-reload.ts"),
    import("./mcp-skills-store.ts"),
    import("./host-working-session.ts"),
    import("./ui-session-events.ts"),
    import("./init.ts"),
  ]);
  return {
    config,
    metadataCache,
    runtimeOwner,
    oauthRuntime,
    registeredServers,
    liveToggle: {
      createHostServices,
      runLiveSessionReconcile,
      applyLiveServerDisabledToggle,
      launchHostInitialization,
    },
    stateCleanup,
    hostSession,
    toolLoader,
    hostTools,
    serversPrompt,
    skillsReload,
    skillsStore,
    workingSession,
    uiSessionEvents,
    init,
  };
}

export interface HostRuntimeServices {
  readonly session: HostSession;
  readonly toolLoader: ReturnType<typeof ToolLoaderMod.createToolLoader>;
  readonly prompts: InstanceType<typeof HostRegisteredServersMod.HostPromptRegistry>;
  readonly workingSession: InstanceType<typeof HostWorkingSessionMod.WorkingSessionCoordinator>;
  readonly reconcile: HostReconcileCoordinator;
  readonly skillsTracker: InstanceType<typeof SkillsStoreMod.HostSkillsTracker>;
  readonly serversPrompt: InstanceType<typeof ServersPromptMod.McpServersPromptState>;
  readonly tools: InstanceType<typeof HostToolsMod.McpHostTools>;
  readonly syncToolsSurface: (config: McpConfig, cache: MetadataCache | null) => void;
  readonly syncToolsForState: (config: McpConfig, cacheEnabled: boolean) => void;
  readonly syncDeferredCatalog: (config: McpConfig, cacheEnabled: boolean) => void;
  readonly tryActivateToolSearch: () => boolean;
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
      "session" | "reconcile" | "envRaw" | "envDirectToolOverride" | "initModule"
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
    startupGatewayTool,
    sessionConfig,
    envRaw,
    envDirectToolOverride,
  } = input;
  const session = new modules.hostSession.HostSession();
  const reconcile = new modules.stateCleanup.HostReconcileCoordinator();
  const tools = new modules.hostTools.McpHostTools(pi, host, options);
  if (startupGatewayTool) {
    tools.adoptStartupGateway(startupGatewayTool, startupGatewayTool.description);
  }
  const toolLoader = modules.toolLoader.createToolLoader(pi, {
    getState: () => session.currentState,
    getInitPromise: () => session.pendingInitialization,
    beforeExecute: options.beforeExecute,
    removedOnBranch: (name) => {
      const manager = getSessionManager();
      return manager !== undefined && modules.toolLoader.removedOnBranch(manager, name);
    },
  });
  const prompts = new modules.registeredServers.HostPromptRegistry(pi, () => session.currentState);
  const workingSession = new modules.workingSession.WorkingSessionCoordinator();
  const skillsTracker = new modules.skillsStore.HostSkillsTracker();
  const serversPrompt = new modules.serversPrompt.McpServersPromptState();
  const directOverride = envRaw === "__none__" ? null : envDirectToolOverride;
  const syncToolsSurface = (config: McpConfig, cache: MetadataCache | null) => {
    toolLoader.sync(config, cache, directOverride, (specs) =>
      tools.syncGateways(config, cache, specs),
    );
  };
  return {
    session,
    toolLoader,
    prompts,
    workingSession,
    reconcile,
    skillsTracker,
    serversPrompt,
    tools,
    syncToolsSurface,
    syncToolsForState: (config, cacheEnabled) =>
      syncToolsSurface(config, modules.metadataCache.loadMetadataCache(cacheEnabled)),
    syncDeferredCatalog: (config, cacheEnabled) =>
      toolLoader.syncDeferred(
        config,
        modules.metadataCache.loadMetadataCache(cacheEnabled),
        directOverride,
      ),
    tryActivateToolSearch: () =>
      toolLoader.hasDeferred()
        ? modules.toolLoader.activateToolSearch(pi, getSessionManager())
        : false,
    reset: () => {
      session.end();
      reconcile.reset();
      serversPrompt.resetAll();
      skillsTracker.reset();
      prompts.clear();
      workingSession.reset();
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
  readonly previousState: McpExtensionState | null;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly programmaticConfig: boolean;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly session: HostSession;
  readonly modules: LoadedHostModules;
  readonly isCurrentStart: () => boolean;
  readonly getSnapshot: () => {
    readonly config: McpConfig;
    readonly configPath: string | undefined;
    readonly cacheEnabled: boolean | undefined;
    readonly owner: McpRuntimeOwner | null;
    readonly oauthRuntime: McpOAuthRuntime | null;
  };
  readonly applyPatch: (patch: HostBootstrapPatch) => void;
  readonly syncCachedPrompts: (config: McpConfig, cacheEnabled: boolean) => void;
  readonly syncCatalog: (config: McpConfig, cache: MetadataCache | null) => void;
  readonly isFrozen: () => boolean;
  readonly syncPrompts: () => void;
  readonly syncSkills: (state: McpExtensionState) => void;
  readonly syncTools: () => void;
  readonly syncDeferred: () => void;
}

function resolveBootstrapConfig(input: {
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
}) {
  const { modules, pi, ctx, options, sessionConfig, wasFrozen, previous } = input;
  const resolved = modules.registeredServers.resolveHostConfig({
    pi,
    ctx,
    options,
    sessionConfig,
  });
  const cacheEnabled =
    ctx.isProjectTrusted() ||
    !modules.config.isPathInsideProject(modules.metadataCache.getMetadataCachePath(), ctx.cwd);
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
    loaded: modules.metadataCache.loadMetadataCache(cacheEnabled),
  };
}

export async function bootstrapHostSession(
  input: HostBootstrapContext,
): Promise<{ readonly initialization: Promise<void> | undefined }> {
  const { ctx, wasFrozen, sessionStartEvent, previousState, session, modules } = input;
  const reloadedSkills = sessionStartEvent
    ? modules.skillsReload.takeSessionStartReloadSkills(sessionStartEvent, ctx, previousState)
    : undefined;
  input.applyPatch({ hasReloadSkills: reloadedSkills !== undefined && reloadedSkills.size > 0 });
  const snap = input.getSnapshot();
  const owner = modules.runtimeOwner.createMcpRuntimeOwner();
  const oauthRuntime = modules.oauthRuntime.createOAuthRuntime(owner.signal);
  const generation = session.begin(owner);
  input.applyPatch({ directToolsFrozen: wasFrozen, oauthRuntime });
  await modules.stateCleanup.stopPreviousSessionForStart({
    events: input.pi.events,
    state: previousState,
    owner: snap.owner,
    oauthRuntime: snap.oauthRuntime,
    flush: modules.init.flushMetadataCache,
  });
  if (!input.isCurrentStart() || !session.owns(owner, generation)) {
    return { initialization: undefined };
  }
  const resolved = resolveBootstrapConfig({
    modules,
    pi: input.pi,
    ctx,
    options: input.options,
    sessionConfig: input.sessionConfig,
    wasFrozen,
    previous: { config: snap.config, configPath: snap.configPath, cacheEnabled: snap.cacheEnabled },
  });
  input.applyPatch({
    config: resolved.config,
    configPath: resolved.configPath,
    runtimeCacheEnabled: resolved.cacheEnabled,
    directToolsFrozen: resolved.directToolsFrozen,
  });
  input.syncCachedPrompts(resolved.config, resolved.cacheEnabled);
  if (!resolved.directToolsFrozen) {
    input.syncCatalog(resolved.config, resolved.loaded);
  }
  if (!input.isCurrentStart() || !session.owns(owner, generation)) {
    return { initialization: undefined };
  }
  input.applyPatch({ runtimeCwd: ctx.cwd });
  const initialization = launchHostInitialization({
    init: modules.init,
    ctx,
    owner,
    oauthRuntime,
    runtimeConfig: resolved.config,
    generation,
    reloadedSkills,
    pi: input.pi,
    session,
    configPath: resolved.configPath,
    programmaticConfig: input.programmaticConfig,
    options: input.options,
    isFrozen: input.isFrozen,
    markFrozen: () => input.applyPatch({ directToolsFrozen: true }),
    syncPrompts: input.syncPrompts,
    syncSkills: input.syncSkills,
    syncTools: input.syncTools,
    syncDeferred: input.syncDeferred,
  });
  return {
    initialization: modules.stateCleanup.shouldAwaitDirectToolBootstrap({
      envRaw: input.envRaw,
      envDirectToolOverride: input.envDirectToolOverride,
      config: resolved.config,
      cache: resolved.loaded,
    })
      ? initialization
      : undefined,
  };
}
