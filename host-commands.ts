import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";
import { Type, type TUnsafe } from "typebox";
import { abortable, throwIfAborted } from "./abort.ts";
import type * as CommandsMod from "./commands.ts";
import { toolErrorOverride } from "./error-signal.ts";
import {
  GATEWAY_PROMPT_SNIPPET,
  buildProxyDescription,
  gatewayParameters,
  prepareGatewayArguments,
} from "./gateway-arguments.ts";
import { mcpReadPageSchema, mcpScriptOutputSchema } from "./mcp-script-output.ts";
import type { McpExtensionState } from "./state.ts";
import {
  CLAIM_HOST_EVENT,
  cloneHostContext,
  isBuiltinMcpActive,
  isPiRuntimeActive,
  supportsWorkingSessionSave,
  withResolvedExecutionCwd,
  type McpAdapterHost,
  type nativePiConfigOptions as NativePiConfigOptionsType,
} from "./host-contract.ts";
import type { HostRuntimeServices } from "./host-live-toggle.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import type { WorkingSessionCoordinator } from "./host-working-session.ts";
import { logger } from "./logger.ts";
import type { createOwnedUi as CreateOwnedUiType, McpRuntimeOwner } from "./runtime-owner.ts";
import type { createToolLoader } from "./tool-loader.ts";
import {
  renderMcpProxyToolCall,
  renderMcpToolResult,
  resolvePreSessionToolRenderers,
} from "./tool-result-renderer.ts";
import type { McpConfig, ServerEntry } from "./types.ts";

const MCP_SUBCOMMANDS: AutocompleteItem[] = [
  { value: "reconnect", label: "reconnect", description: "Reconnect servers" },
  { value: "tools", label: "tools", description: "List tools (optionally by server)" },
  { value: "prompts", label: "prompts", description: "List all MCP prompts" },
  { value: "setup", label: "setup", description: "Configure MCP servers" },
  { value: "logout", label: "logout", description: "Clear server credentials" },
  { value: "disable", label: "disable", description: "Disable a server" },
  { value: "enable", label: "enable", description: "Enable a server" },
  { value: "status", label: "status", description: "Show server status" },
  { value: "reload", label: "reload", description: "Reload MCP config and runtime" },
  { value: "doctor", label: "doctor", description: "Inspect config, auth, and diagnostics" },
];

const SERVER_COMPLETION_SUBCOMMANDS = new Set([
  "reconnect",
  "tools",
  "logout",
  "disable",
  "enable",
  "doctor",
]);

function formatMcpUsage(unknownSubcommand?: string): string {
  const prefix =
    unknownSubcommand !== undefined && unknownSubcommand.length > 0
      ? `Unknown /mcp subcommand "${unknownSubcommand}". `
      : "";
  return `${prefix}Usage: /mcp [status|reconnect [server]|tools [server]|prompts|setup|logout <server>|disable <server>|enable <server>|reload|doctor [server]]`;
}

type Command = {
  state: McpExtensionState;
  ctx: ExtensionContext;
  original: ExtensionCommandContext;
  owner: McpRuntimeOwner;
  rest: string;
  target: string | undefined;
};

function fuzzyCompletions(items: AutocompleteItem[], query: string): AutocompleteItem[] | null {
  const matches = fuzzyFilter(items, query, (item) => item.label);
  return matches.length > 0 ? matches : null;
}

function snapshotContext(
  ctx: ExtensionContext,
  owner: McpRuntimeOwner | null,
  createOwnedUi: typeof CreateOwnedUiType,
): ExtensionContext {
  // A stopped runtime has nothing left to fence: its UI calls must not become undefined, or a
  // failed session could not even report why it failed.
  const live = owner?.isActive() === true ? owner : null;
  return cloneHostContext(ctx, {
    ...(live !== null && ctx.hasUI ? { ui: createOwnedUi(ctx.ui, live) } : {}),
    ...(live !== null ? { signal: live.signal } : {}),
  });
}

function configuredHost(
  resolveServerUrl: (definition: ServerEntry) => string | undefined,
  definition: ServerEntry,
): string | undefined {
  try {
    const url = resolveServerUrl(definition);
    if (url === undefined) {
      return undefined;
    }
    const { host } = new URL(url);
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

export class McpHostCommands {
  private readonly pi: ExtensionAPI;
  private readonly host: McpAdapterHost;
  constructor(pi: ExtensionAPI, host: McpAdapterHost) {
    this.pi = pi;
    this.host = host;
  }

  register(): void {
    this.pi.registerCommand("mcp", {
      description: "Show MCP server status",
      getArgumentCompletions: (prefix) => this.complete(prefix),
      handler: (args, ctx) => this.execute(args, ctx),
    });
    this.pi.registerCommand("mcp-auth", {
      description: "Authenticate with an MCP server (OAuth)",
      getArgumentCompletions: (prefix) => this.completeAuth(prefix),
      handler: (args, ctx) => this.authenticate(args, ctx),
    });
  }

  private async complete(prefix: string): Promise<AutocompleteItem[] | null> {
    if (this.host.isActiveHost?.() === false) {
      return null;
    }
    const normalized = prefix.trimStart();
    const match = normalized.match(/^(\S+)\s+(.*)$/);
    if (!match) {
      return fuzzyCompletions(MCP_SUBCOMMANDS, normalized);
    }
    const [, subcommand, query] = match;
    const config = this.host.state?.config ?? this.host.config;
    if (
      subcommand === undefined ||
      query === undefined ||
      !SERVER_COMPLETION_SUBCOMMANDS.has(subcommand)
    ) {
      return null;
    }
    const [{ isServerDisabled }, { hasServerUrl }] = await Promise.all([
      import("./types.ts"),
      import("./utils.ts"),
    ]);
    const servers = Object.entries(config.mcpServers)
      .filter(([, definition]) => {
        if (subcommand === "reconnect" || subcommand === "tools") {
          return !isServerDisabled(definition);
        }
        if (subcommand === "logout") {
          return hasServerUrl(definition);
        }
        return true;
      })
      .map(([name]) => ({ value: `${subcommand} ${name}`, label: name }));
    return fuzzyCompletions(servers, query.trimStart());
  }

  private async completeAuth(prefix: string): Promise<AutocompleteItem[] | null> {
    if (this.host.isActiveHost?.() === false) {
      return null;
    }
    const config = this.host.state?.config ?? this.host.config;
    const [{ authEligibility }, { resolveServerUrl }] = await Promise.all([
      import("./mcp-auth-commands.ts"),
      import("./utils.ts"),
    ]);
    const servers: AutocompleteItem[] = [];
    for (const [name, definition] of Object.entries(config.mcpServers)) {
      if (authEligibility(definition) !== "eligible") {
        continue;
      }
      const host = configuredHost(resolveServerUrl, definition);
      servers.push({
        value: name,
        label: name,
        ...(host === undefined ? {} : { description: host }),
      });
    }
    return fuzzyCompletions(servers, prefix.trimStart());
  }

  private async commandState(
    owner: McpRuntimeOwner | null,
    ctx: ExtensionContext,
  ): Promise<McpExtensionState | null> {
    if (owner && owner !== this.host.owner) {
      return null;
    }
    const wasActive = owner?.isActive();
    await this.host.syncWorkingDirectory(ctx);
    if (owner && (owner !== this.host.owner || (wasActive === true && !owner.isActive()))) {
      return null;
    }
    const state = await this.host.ensureCommandState(owner, ctx);
    return state?.owner.isActive() === true && state === this.host.state ? state : null;
  }

  private async execute(args: string, original: ExtensionCommandContext): Promise<void> {
    if (this.host.isActiveHost?.(original.sessionManager) === false) {
      return;
    }
    const owner = this.host.owner;
    const resolvedCtx = withResolvedExecutionCwd(this.pi, original);
    const [{ createOwnedUi }, commands, { nativePiConfigOptions }] = await Promise.all([
      import("./runtime-owner.ts"),
      import("./commands.ts"),
      import("./host-contract.ts"),
    ]);
    const initialCtx = snapshotContext(resolvedCtx, owner, createOwnedUi);
    const state = await this.commandState(owner, initialCtx);
    if (!state) {
      return;
    }
    const ctx =
      state.owner === owner ? initialCtx : snapshotContext(resolvedCtx, state.owner, createOwnedUi);
    const trimmed = args.trim();
    const separator = trimmed.search(/\s/);
    const subcommand = separator === -1 ? trimmed : trimmed.slice(0, separator);
    const remainder = separator === -1 ? "" : trimmed.slice(separator).trim();
    const command: Command = {
      state,
      ctx,
      original,
      owner: state.owner,
      target: remainder.length > 0 ? remainder : undefined,
      rest: remainder,
    };
    switch (subcommand) {
      case "":
        await this.status(command, commands);
        break;
      case "status":
        await commands.showStatus(state, ctx);
        break;
      case "reconnect":
        command.owner.throwIfInactive();
        await commands.reconnectServers(state, ctx, command.target);
        command.owner.throwIfInactive();
        if (this.host.directToolsFrozen) {
          this.host.syncToolSurface();
        }
        if (this.host.consumePendingSkillReload?.() === true) {
          command.owner.throwIfInactive();
          await original.reload();
        }
        break;
      case "tools":
        await commands.showTools(state, ctx, command.target);
        break;
      case "prompts":
        await commands.showPrompts(state, ctx);
        break;
      case "setup":
        await this.setup(command, commands);
        break;
      case "logout":
        await this.logout(command, commands);
        break;
      case "disable":
      case "enable":
        await this.setDisabled(command, subcommand === "disable");
        break;
      case "reload":
        await this.reload(command);
        break;
      case "doctor": {
        const { showDoctor } = await import("./mcp-doctor.ts");
        state.owner.throwIfInactive();
        await showDoctor(
          state,
          ctx,
          {
            configOverridePath: this.host.configPath,
            discoveryOptions: nativePiConfigOptions(this.pi),
          },
          command.target,
        );
        break;
      }
      default:
        this.notify(ctx, formatMcpUsage(subcommand), "warning");
        break;
    }
  }

  private async setup(
    { state, ctx, owner, original }: Command,
    commands: typeof CommandsMod,
  ): Promise<void> {
    owner.throwIfInactive();
    if (!ctx.hasUI) {
      return;
    }
    if (this.host.programmaticConfig) {
      this.notify(
        ctx,
        "MCP setup is unavailable when config is supplied by createMcpAdapter().",
        "info",
      );
      return;
    }
    const result = await commands.openMcpSetup({
      state,
      pi: this.pi,
      ctx,
      configOverridePath: this.host.configPath,
    });
    if (result.configChanged || this.host.consumePendingSkillReload?.() === true) {
      owner.throwIfInactive();
      await original.reload();
    }
  }

  private async logout(
    { state, ctx, owner, rest }: Command,
    commands: typeof CommandsMod,
  ): Promise<void> {
    if (rest.length === 0) {
      this.notify(ctx, "Usage: /mcp logout <server>", "error");
      return;
    }
    owner.throwIfInactive();
    await commands.logoutServer(rest, state, ctx);
  }

  private notify(
    ctx: ExtensionContext,
    message: string,
    level: "info" | "warning" | "error",
  ): void {
    if (ctx.hasUI) {
      ctx.ui.notify(message, level);
    }
  }

  private disabledOverrideTarget():
    | string
    | { readonly path?: string | undefined; readonly includeNativePi?: boolean }
    | undefined {
    return isBuiltinMcpActive(this.pi)
      ? { path: this.host.configPath, includeNativePi: false }
      : this.host.configPath;
  }

  private async setDisabled(
    { state, ctx, owner, rest }: Command,
    disabled: boolean,
  ): Promise<void> {
    const subcommand = disabled ? "disable" : "enable";
    if (this.host.programmaticConfig) {
      this.notify(
        ctx,
        `/mcp ${subcommand} is unavailable when config is supplied by createMcpAdapter().`,
        "info",
      );
      return;
    }
    if (!ctx.isProjectTrusted()) {
      this.notify(
        ctx,
        "Project MCP changes are unavailable until this project is trusted.",
        "warning",
      );
      return;
    }
    if (rest.length === 0) {
      this.notify(ctx, `Usage: /mcp ${subcommand} <server>`, "error");
      return;
    }
    if (!Object.hasOwn(state.config.mcpServers, rest)) {
      this.notify(ctx, `Server "${rest}" not found in effective config`, "error");
      return;
    }
    owner.throwIfInactive();
    const { writeProjectServerDisabledOverride } = await import("./config.ts");
    const target = this.disabledOverrideTarget();
    owner.throwIfInactive();
    const result = writeProjectServerDisabledOverride(target, ctx.cwd, rest, disabled);
    const live = await this.host.setServerDisabled(rest, disabled, ctx);
    owner.throwIfInactive();
    this.notifyDisabledOutcome(ctx, { server: rest, disabled, persisted: result, live });
  }

  private notifyEnabledOutcome(
    ctx: ExtensionContext,
    server: string,
    persistedPath: string,
    live: { outcome?: string; toolCount?: number; errorMessage?: string },
  ): void {
    if (live.outcome === "connected") {
      const count = live.toolCount ?? 0;
      this.notify(
        ctx,
        `Enabled server "${server}" (${count} tool${count === 1 ? "" : "s"} registered)`,
        "info",
      );
      return;
    }
    if (live.outcome === "needs-auth") {
      this.notify(
        ctx,
        `Enabled server "${server}" (run /mcp-auth ${server} to sign in)`,
        "warning",
      );
      return;
    }
    if (live.outcome === "failed") {
      const reason = live.errorMessage ?? "unknown error";
      this.notify(ctx, `Enabled server "${server}", but connection failed: ${reason}`, "warning");
      return;
    }
    this.notify(ctx, `Enabled server "${server}" in ${persistedPath}`, "info");
  }

  private notifyDisabledOutcome(
    ctx: ExtensionContext,
    input: {
      server: string;
      disabled: boolean;
      persisted: { path: string; changed: boolean };
      live: { applied: boolean; outcome?: string; toolCount?: number; errorMessage?: string };
    },
  ): void {
    const { server, disabled, persisted, live } = input;
    if (!persisted.changed && !live.applied) {
      const stateWord = disabled ? "disabled" : "enabled";
      this.notify(ctx, `Server "${server}" is already ${stateWord}`, "info");
      return;
    }
    if (disabled) {
      const note = live.applied ? "disconnected and tools unloaded" : `saved to ${persisted.path}`;
      this.notify(ctx, `Disabled server "${server}" (${note})`, "info");
      return;
    }
    this.notifyEnabledOutcome(ctx, server, persisted.path, live);
  }

  private async reload({ ctx, owner, original }: Command): Promise<void> {
    owner.throwIfInactive();
    if (typeof original.reload === "function") {
      await original.reload();
      return;
    }
    this.notify(ctx, "MCP reload is unavailable in this host context.", "warning");
  }

  private async status(
    { state, ctx, owner, original }: Command,
    commands: typeof CommandsMod,
  ): Promise<void> {
    if (!ctx.hasUI) {
      await commands.showStatus(state, ctx);
      return;
    }
    owner.throwIfInactive();
    if (this.host.programmaticConfig) {
      ctx.ui.notify(
        "MCP status is shown from the in-memory SDK config; configuration discovery is unavailable.",
        "info",
      );
      await commands.showStatus(state, ctx);
      return;
    }
    const result = await commands.openMcpPanel({
      state,
      pi: this.pi,
      ctx,
      configOverridePath: this.host.configPath,
      onDirectToolsConfigChanged: (changes) => {
        this.host.applyDirectToolConfigChanges(changes);
        this.host.syncToolSurface();
      },
    });
    if (result.configChanged || this.host.consumePendingSkillReload?.() === true) {
      owner.throwIfInactive();
      await original.reload();
    }
  }

  private async openAuthPanel(
    state: McpExtensionState,
    ctx: ExtensionContext,
    commands: typeof CommandsMod,
    nativePiConfigOptions: typeof NativePiConfigOptionsType,
  ): Promise<void> {
    if (this.host.programmaticConfig) {
      ctx.ui.notify(
        "Use /mcp-auth <server> to authenticate a server from the in-memory SDK config.",
        "info",
      );
      return;
    }
    const authPanelOptions = nativePiConfigOptions(this.pi);
    if (authPanelOptions) {
      await commands.openMcpAuthPanel(state, ctx, this.host.configPath, authPanelOptions);
      return;
    }
    await commands.openMcpAuthPanel(state, ctx, this.host.configPath);
  }

  private async authenticate(args: string, original: ExtensionCommandContext): Promise<void> {
    if (this.host.isActiveHost?.(original.sessionManager) === false) {
      return;
    }
    const serverName = args.trim();
    if (serverName.length === 0 && !original.hasUI) {
      return;
    }
    const owner = this.host.owner;
    const resolvedCtx = withResolvedExecutionCwd(this.pi, original);
    const [{ createOwnedUi }, commands, { nativePiConfigOptions }] = await Promise.all([
      import("./runtime-owner.ts"),
      import("./commands.ts"),
      import("./host-contract.ts"),
    ]);
    const initialCtx = snapshotContext(resolvedCtx, owner, createOwnedUi);
    if (serverName.length === 0 && !initialCtx.hasUI) {
      return;
    }
    const state = await this.commandState(owner, initialCtx);
    if (!state) {
      return;
    }
    const ctx =
      state.owner === owner ? initialCtx : snapshotContext(resolvedCtx, state.owner, createOwnedUi);
    if (serverName.length === 0) {
      await this.openAuthPanel(state, ctx, commands, nativePiConfigOptions);
      return;
    }
    const result = await commands.authenticateServer({
      serverName,
      config: state.config,
      ctx,
      signal: ctx.signal,
      runtime: state.oauthRuntime,
      state,
    });
    if (result.ok) {
      state.owner.throwIfInactive();
      await commands.reconnectServer(state, ctx, serverName, true);
    }
  }
}

export type DeferredSaveAction =
  | "settlePins"
  | "toolSync"
  | "deferredSync"
  | "activateToolSearch"
  | "promptSync";

/** Defers tool/prompt surface publications while a working-session save is active. */
export class DeferredSurfaceQueue {
  private readonly activeSignals = new Set<AbortSignal>();
  private readonly pendingActions = new Set<DeferredSaveAction>();

  defer(action: DeferredSaveAction): boolean {
    if (this.activeSignals.size === 0) {
      return false;
    }
    this.pendingActions.add(action);
    return true;
  }

  addAction(action: DeferredSaveAction): void {
    this.pendingActions.add(action);
  }

  clear(): void {
    this.activeSignals.clear();
    this.pendingActions.clear();
  }

  trackSaveSignal(
    signal: AbortSignal,
    onFlush: (actions: ReadonlySet<DeferredSaveAction>) => void,
  ): void {
    if (signal.aborted) {
      return;
    }
    this.activeSignals.add(signal);
    signal.addEventListener(
      "abort",
      () => {
        if (
          this.activeSignals.delete(signal) &&
          this.activeSignals.size === 0 &&
          this.pendingActions.size > 0
        ) {
          const actions = new Set(this.pendingActions);
          this.pendingActions.clear();
          onFlush(actions);
        }
      },
      { once: true },
    );
  }
}

export function flushDeferredSurface(
  actions: ReadonlySet<DeferredSaveAction>,
  handlers: {
    readonly syncTools: () => void;
    readonly settlePins: () => void;
    readonly activateDiscovery: () => void;
    readonly syncDeferred: () => void;
    readonly syncPrompts: () => void;
  },
): void {
  if (actions.has("toolSync")) {
    handlers.syncTools();
    if (actions.has("settlePins")) {
      handlers.settlePins();
    }
    handlers.activateDiscovery();
  } else {
    if (actions.has("settlePins")) {
      handlers.settlePins();
    }
    if (actions.has("deferredSync")) {
      handlers.syncDeferred();
    } else if (actions.has("activateToolSearch")) {
      handlers.activateDiscovery();
    }
  }
  if (actions.has("promptSync")) {
    handlers.syncPrompts();
  }
}

export function registerWorkingSessionSaveHook(input: {
  readonly pi: ExtensionAPI;
  readonly isActiveHost: (sessionManager: ExtensionContext["sessionManager"]) => boolean;
  readonly getWorkingSession: () => WorkingSessionCoordinator | undefined;
  readonly getToolLoader: () => ReturnType<typeof createToolLoader> | undefined;
  readonly getState: () => McpExtensionState | null;
  readonly hasPendingAuth: () => boolean;
  readonly saveQueue: DeferredSurfaceQueue;
  readonly onFlush: (actions: ReadonlySet<DeferredSaveAction>) => void;
}): void {
  const pi: Partial<Pick<ExtensionAPI, "on">> = input.pi;
  if (!supportsWorkingSessionSave(pi)) {
    return;
  }
  pi.on("working_session_save", (event, ctx) => {
    if (!input.isActiveHost(ctx.sessionManager)) {
      return { blockers: [] };
    }
    const workingSession = input.getWorkingSession();
    const toolLoader = input.getToolLoader();
    if (workingSession && toolLoader) {
      workingSession.saveToolOwners(event, ctx.sessionManager, input.pi, toolLoader);
    }
    const blockers =
      workingSession?.collectBlockers(input.getState(), input.hasPendingAuth()) ?? [];
    // One save can span module loading and cached-to-live activation.
    // Keep its pending publications with the host for that entire interval.
    input.saveQueue.trackSaveSignal(event.signal, input.onFlush);
    return { blockers };
  });
}

/** Claims exclusive MCP adapter ownership on an ExtensionAPI event bus and sessionManager. */
export function claimAdapterHost(input: {
  readonly pi: ExtensionAPI;
  readonly owner: object;
  readonly isDisposed: () => boolean;
  readonly getSessionManager: () => ExtensionContext["sessionManager"] | undefined;
  readonly sessionManager?: ExtensionContext["sessionManager"] | undefined;
  readonly existingRelease: (() => void) | undefined;
  readonly onClaimed: () => void;
}): { readonly claimed: boolean; readonly release: (() => void) | undefined } {
  const probe = {
    claimed: false,
    owner: input.owner,
    events: input.pi.events,
    sessionManager: input.sessionManager,
  };
  const host: { events?: Partial<ExtensionAPI["events"]> } = input.pi;
  host.events?.emit?.(CLAIM_HOST_EVENT, probe);
  if (probe.claimed) {
    logger.warn("MCP adapter already installed on this host; skipping duplicate registration.");
    return { claimed: false, release: input.existingRelease };
  }
  input.onClaimed();
  const release =
    input.existingRelease ??
    host.events?.on?.(CLAIM_HOST_EVENT, (request) => {
      if (
        input.isDisposed() ||
        typeof request !== "object" ||
        request === null ||
        !("claimed" in request) ||
        ("owner" in request && request.owner === input.owner) ||
        !isPiRuntimeActive(input.pi)
      ) {
        return;
      }
      const currentSession = input.getSessionManager();
      const sameApi = "events" in request && request.events === input.pi.events;
      const sameSession =
        currentSession !== undefined &&
        "sessionManager" in request &&
        request.sessionManager === currentSession;
      if (sameApi || sameSession) {
        request.claimed = true;
      }
    });
  return { claimed: true, release };
}

export function registerFallbackMcpToolRenderer(input: {
  readonly pi: ExtensionAPI;
  readonly isDisposed: () => boolean;
  readonly getConfig: () => McpConfig;
  readonly isCacheEnabled: () => boolean;
  readonly resolveWithModules: (
    toolName: string,
    config: McpConfig,
    cacheEnabled: boolean,
  ) => ReturnType<typeof resolvePreSessionToolRenderers> | null;
}): void {
  if (typeof input.pi.registerToolRenderer !== "function") {
    return;
  }
  input.pi.registerToolRenderer((toolName, next) => {
    if (input.isDisposed()) {
      return next();
    }
    const resolved = next();
    if (resolved !== undefined) {
      return resolved;
    }
    const config = input.getConfig();
    const loaded = input.resolveWithModules(toolName, config, input.isCacheEnabled());
    return loaded !== null ? loaded : resolvePreSessionToolRenderers(toolName, config);
  });
}

export function createStartupGatewayTool(input: {
  readonly pi: ExtensionAPI;
  readonly host: McpAdapterHost;
  readonly options: McpAdapterOptions;
  readonly isActiveHost: (sessionManager?: ExtensionContext["sessionManager"]) => boolean;
  readonly hydratePrint: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>;
}): ToolDefinition<TUnsafe<Record<string, unknown>>, Record<string, unknown>> {
  return {
    ...(input.options.beforeExecute ? { executionMode: "sequential" as const } : {}),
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
      if (!input.isActiveHost(rawCtx.sessionManager)) {
        return {
          content: [{ type: "text", text: "Duplicate MCP adapter instance is inactive." }],
          details: { error: "inactive_duplicate" },
          isError: true,
        };
      }
      const ctx = withResolvedExecutionCwd(input.pi, rawCtx);
      await input.hydratePrint(ctx, signal);
      const { executeGateway } = await abortable(import("./host-gateway.ts"), signal);
      const result = await executeGateway(input.pi, input.host, input.options, [
        id,
        params,
        signal,
        onUpdate,
        ctx,
      ]);
      return { ...result, ...toolErrorOverride(result.details) };
    },
  };
}

export async function runBeforeAgentServices(input: {
  readonly event: BeforeAgentStartEvent;
  readonly resolvedCtx: ExtensionContext;
  readonly pi: ExtensionAPI;
  readonly services: HostRuntimeServices | null;
  readonly state: McpExtensionState | null;
  readonly fallbackConfig: McpConfig;
  readonly envRaw: string | undefined;
  readonly frozen: boolean;
  readonly isCurrentGeneration: () => boolean;
  readonly syncDiscoveredTools: () => void;
}): Promise<boolean> {
  const { services } = input;
  if (!services) {
    return true;
  }
  if (
    input.envRaw !== "__none__" &&
    (services.session.hasCatalog || services.session.pendingInitialization !== null)
  ) {
    await services.workingSession.recoverSavedMcpTools(input.state, input.resolvedCtx, {
      config: input.state?.config ?? input.fallbackConfig,
      activate: () => services.session.awaitReadyState(),
      pi: input.pi,
      serverForTool: services.toolLoader.serverForTool,
      syncToolSurface: input.syncDiscoveredTools,
    });
    if (!input.isCurrentGeneration()) {
      return false;
    }
  }
  services.toolLoader.warnIfCodemodeUnavailable();
  services.serversPrompt.applyBeforeAgentStart(input.event, {
    state: input.state,
    fallbackConfig: input.fallbackConfig,
    startupCache: services.session.startupCache,
    frozen: input.frozen,
    builtinActive: isBuiltinMcpActive(input.pi),
    pi: input.pi,
    codemodeNamespaces: services.toolLoader.codemodeNamespaces,
    isCodemodeReachable: services.toolLoader.isCodemodeReachable,
  });
  return true;
}
