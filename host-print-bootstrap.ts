import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SessionStartEvent,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { adapterPathIn, getAgentDir } from "./agent-dir.ts";
import { isPathInsideProject } from "./config.ts";
import { resolveRawHostConfig } from "./host-config-resolve.ts";
import {
  applyMcpServersSection,
  renderMcpServersSectionWith,
} from "./mcp-servers-prompt-render.ts";
import { clearReloadSkillsMap, readReloadSessionId } from "./mcp-skills-stash.ts";
import {
  enabledServerPrefixes,
  guessOwnerByPrefix,
  hasDirectToolExposure,
  parseDirectToolSelectors,
} from "./tool-names.ts";
import {
  isServerDisabled,
  startsAtBoot,
  type McpAdapterOptions,
  type McpConfig,
  type ServerEntry,
} from "./types.ts";

const SAVED_TOOL_OWNERS = "mcp-adapter:saved-tool-owners/v1";
const EMPTY_INSTRUCTIONS: ReadonlyMap<string, string> = new Map();

type PrintContext = ExtensionContext & {
  readonly getPendingTools?: () => readonly string[];
  readonly getPendingMcpTools?: () => readonly string[];
};

type DeferredBranchManager = {
  getBranch: (fromId?: string, options?: { images: "defer" }) => SessionEntry[];
};

function deferredBranch(manager: DeferredBranchManager): SessionEntry[] {
  return manager.getBranch(undefined, { images: "defer" });
}

function isToolRemovedOnBranch(
  manager: ExtensionContext["sessionManager"] | undefined,
  name: string,
): boolean {
  if (manager === undefined) {
    return false;
  }
  let removed = false;
  for (const entry of deferredBranch(manager)) {
    if (entry.type !== "message" || entry.message.role !== "system") {
      continue;
    }
    if (entry.message.toolsRemoved?.some((tool) => tool.name === name) === true) {
      removed = true;
    }
    if (entry.message.toolsAdded?.some((tool) => tool.name === name) === true) {
      removed = false;
    }
  }
  return removed;
}

function isDeactivated(tool: ToolInfo): boolean {
  return Reflect.get(tool, "deactivated") === true;
}

function hasPinnedDirectToolConfig(
  serverName: string,
  definition: ServerEntry,
  config: McpConfig,
  envSelection: ReturnType<typeof parseDirectToolSelectors> | null,
): boolean {
  if (envSelection !== null) {
    return envSelection.servers.has(serverName) || envSelection.tools.has(serverName);
  }
  if (hasDirectToolExposure(definition.toolExposure)) {
    return true;
  }
  const configured = definition.directTools ?? config.settings?.directTools;
  return configured === true || (Array.isArray(configured) && configured.length > 0);
}

function hasEagerStartupRequirements(
  config: McpConfig,
  envRaw: string | undefined,
  envDirectToolOverride: string[] | undefined,
): boolean {
  const suppressDirect = envRaw === "__none__";
  const envSelection =
    !suppressDirect && envDirectToolOverride !== undefined
      ? parseDirectToolSelectors(envDirectToolOverride)
      : null;
  for (const [serverName, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    if (startsAtBoot(definition)) {
      return true;
    }
    if (
      !suppressDirect &&
      hasPinnedDirectToolConfig(serverName, definition, config, envSelection)
    ) {
      return true;
    }
  }
  return false;
}

function collectBranchDeclaredTools(
  entries: readonly SessionEntry[],
): Set<string> | "saved_owners" {
  const declared = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === SAVED_TOOL_OWNERS) {
      return "saved_owners";
    }
    if (entry.type !== "message" || entry.message.role !== "system") {
      continue;
    }
    for (const removed of entry.message.toolsRemoved ?? []) {
      declared.delete(removed.name);
    }
    for (const added of entry.message.toolsAdded ?? []) {
      declared.add(added.name);
    }
  }
  return declared;
}

export function hasBranchSavedOrPendingMcpTools(ctx: PrintContext, config: McpConfig): boolean {
  const pending = ctx.getPendingTools?.() ?? ctx.getPendingMcpTools?.() ?? [];
  if (pending.length > 0) {
    return true;
  }
  const declared = collectBranchDeclaredTools(deferredBranch(ctx.sessionManager));
  if (declared === "saved_owners") {
    return true;
  }
  if (declared.size === 0) {
    return false;
  }
  const prefixes = enabledServerPrefixes(config);
  return [...declared].some((name) => guessOwnerByPrefix(name, prefixes) !== undefined);
}

export interface PrintBootstrapResolution {
  readonly config: McpConfig;
  readonly configPath: string | undefined;
  readonly cacheEnabled: boolean;
  readonly canDefer: boolean;
}

export function resolvePrintBootstrap(input: {
  readonly pi: ExtensionAPI;
  readonly ctx: PrintContext;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly sessionStartEvent?: SessionStartEvent | undefined;
}): PrintBootstrapResolution {
  const { ctx, envRaw, envDirectToolOverride, sessionStartEvent } = input;
  if (sessionStartEvent && sessionStartEvent.reason !== "reload") {
    const id = readReloadSessionId(ctx);
    if (id !== undefined) {
      clearReloadSkillsMap(id);
    }
  }
  const resolved = resolveRawHostConfig(input);
  const cachePath = adapterPathIn(getAgentDir(), "mcp-cache.json");
  const cacheEnabled = ctx.isProjectTrusted() || !isPathInsideProject(cachePath, ctx.cwd);
  const canDefer =
    ctx.mode === "print" &&
    sessionStartEvent?.reason !== "reload" &&
    !hasEagerStartupRequirements(resolved.config, envRaw, envDirectToolOverride) &&
    !hasBranchSavedOrPendingMcpTools(ctx, resolved.config);
  return {
    config: resolved.config,
    configPath: resolved.configPath,
    cacheEnabled,
    canDefer,
  };
}

function printDiscovererNeeds(config: McpConfig): {
  readonly toolSearch: boolean;
  readonly codemode: boolean;
} {
  let toolSearch = false;
  let codemode = false;
  for (const definition of Object.values(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const exposure = definition.toolExposure;
    if (!exposure) {
      toolSearch = true;
      continue;
    }
    const values = Object.values(exposure);
    if (values.includes("codemode")) {
      codemode = true;
    }
    if (
      (exposure["*"] !== "codemode" && exposure["*"] !== "hidden") ||
      values.includes("deferred")
    ) {
      toolSearch = true;
    }
  }
  return { toolSearch, codemode };
}

/** Auto-activate tool_search and codemode from configured exposures without loading cached schemas. */
export function activatePrintDiscoveryTools(
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">,
  sessionManager: ExtensionContext["sessionManager"] | undefined,
  config: McpConfig,
  settled: Set<string>,
): void {
  const needs = printDiscovererNeeds(config);
  const candidates: Array<"tool_search" | "codemode"> = [];
  if (needs.toolSearch) {
    candidates.push("tool_search");
  }
  if (needs.codemode) {
    candidates.push("codemode");
  }
  if (candidates.length === 0) {
    return;
  }
  const allTools = pi.getAllTools();
  const active = pi.getActiveTools();
  const toActivate: string[] = [];
  for (const name of candidates) {
    if (settled.has(name)) {
      continue;
    }
    const tool = allTools.find((candidate) => candidate.name === name);
    if (tool?.reachesTools === undefined) {
      continue;
    }
    settled.add(name);
    if (
      !active.includes(name) &&
      !isDeactivated(tool) &&
      !isToolRemovedOnBranch(sessionManager, name)
    ) {
      toActivate.push(name);
    }
  }
  if (toActivate.length > 0) {
    pi.setActiveTools([...active, ...toActivate]);
  }
}

export function applyPrintMcpServersSection(
  event: BeforeAgentStartEvent,
  config: McpConfig,
  builtinActive: boolean,
): void {
  const section = renderMcpServersSectionWith(config, EMPTY_INSTRUCTIONS);
  applyMcpServersSection(event, section, builtinActive);
}

export interface PreResolvedBootstrapConfig {
  readonly config: McpConfig;
  readonly configPath: string | undefined;
  readonly cacheEnabled: boolean;
}

export type PrintStartOutcome =
  | { readonly deferred: true }
  | { readonly deferred: false; readonly preResolved: PreResolvedBootstrapConfig };

export interface PrintDeferredState {
  ctx: ExtensionContext;
  resolvedCwd: string;
  resolvedTrusted: boolean;
  resolved: PreResolvedBootstrapConfig;
  readonly generation: number;
}

export interface PrintDeferredHost {
  readonly pi: ExtensionAPI;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly getSessionManager: () => ExtensionContext["sessionManager"] | undefined;
  readonly isCurrentStart: (generation: number) => boolean;
  readonly shutdown: () => Promise<void>;
  readonly applyDeferred: (
    ctx: ExtensionContext,
    resolved: PrintBootstrapResolution,
    generation: number,
  ) => void;
  readonly hydrate: (
    ctx: ExtensionContext,
    generation: number,
    preResolved?: PreResolvedBootstrapConfig,
  ) => Promise<void>;
}

export class PrintDeferredController {
  private readonly host: PrintDeferredHost;
  private readonly settled = new Set<string>();
  private state: PrintDeferredState | null = null;
  private hydrationPromise: Promise<void> | null = null;

  constructor(host: PrintDeferredHost) {
    this.host = host;
  }

  get active(): boolean {
    return this.state !== null;
  }

  get activeContext(): ExtensionContext | undefined {
    return this.state?.ctx;
  }

  reset(): void {
    this.state = null;
    this.hydrationPromise = null;
    this.settled.clear();
  }

  needsRefresh(ctx: ExtensionContext, runtimeCwd: string | undefined): boolean {
    return (
      this.state !== null &&
      (ctx.cwd !== runtimeCwd ||
        ctx.cwd !== this.state.resolvedCwd ||
        ctx.isProjectTrusted() !== this.state.resolvedTrusted)
    );
  }

  async tryStart(
    ctx: ExtensionContext,
    generation: number,
    isRuntimeActive: (pi: ExtensionAPI) => boolean,
    sessionStartEvent?: SessionStartEvent,
  ): Promise<PrintStartOutcome> {
    if (!this.host.isCurrentStart(generation)) {
      return { deferred: true };
    }
    if (!isRuntimeActive(this.host.pi)) {
      await this.host.shutdown();
      return { deferred: true };
    }
    const resolved = resolvePrintBootstrap({
      pi: this.host.pi,
      ctx,
      options: this.host.options,
      sessionConfig: this.host.sessionConfig,
      envRaw: this.host.envRaw,
      envDirectToolOverride: this.host.envDirectToolOverride,
      sessionStartEvent,
    });
    const preResolved: PreResolvedBootstrapConfig = {
      config: resolved.config,
      configPath: resolved.configPath,
      cacheEnabled: resolved.cacheEnabled,
    };
    if (!resolved.canDefer) {
      return { deferred: false, preResolved };
    }
    this.state = {
      ctx,
      resolvedCwd: ctx.cwd,
      resolvedTrusted: ctx.isProjectTrusted(),
      resolved: preResolved,
      generation,
    };
    this.host.applyDeferred(ctx, resolved, generation);
    activatePrintDiscoveryTools(
      this.host.pi,
      this.host.getSessionManager(),
      resolved.config,
      this.settled,
    );
    return { deferred: true };
  }

  async refresh(ctx: ExtensionContext): Promise<boolean> {
    const current = this.state;
    if (current === null) {
      return false;
    }
    const resolved = resolvePrintBootstrap({
      pi: this.host.pi,
      ctx,
      options: this.host.options,
      sessionConfig: this.host.sessionConfig,
      envRaw: this.host.envRaw,
      envDirectToolOverride: this.host.envDirectToolOverride,
    });
    if (this.state !== current || !this.host.isCurrentStart(current.generation)) {
      return false;
    }
    current.ctx = ctx;
    current.resolvedCwd = ctx.cwd;
    current.resolvedTrusted = ctx.isProjectTrusted();
    current.resolved = {
      config: resolved.config,
      configPath: resolved.configPath,
      cacheEnabled: resolved.cacheEnabled,
    };
    this.host.applyDeferred(ctx, resolved, current.generation);
    if (!resolved.canDefer) {
      await this.ensureHydrated(ctx, { reuseConfig: false });
      return false;
    }
    activatePrintDiscoveryTools(
      this.host.pi,
      this.host.getSessionManager(),
      resolved.config,
      this.settled,
    );
    return true;
  }

  ensureHydrated(
    ctx?: ExtensionContext,
    options?: { readonly reuseConfig?: boolean },
  ): Promise<void> {
    if (this.hydrationPromise) {
      return this.hydrationPromise;
    }
    const current = this.state;
    if (current === null) {
      return Promise.resolve();
    }
    const reuseConfig = options?.reuseConfig !== false;
    const pending = this.runHydration(current, ctx ?? current.ctx, reuseConfig, () => {
      if (this.hydrationPromise === pending) {
        this.hydrationPromise = null;
      }
    });
    this.hydrationPromise = pending;
    return pending;
  }

  private async runHydration(
    current: PrintDeferredState,
    ctx: ExtensionContext,
    reuseConfig: boolean,
    clearPending: () => void,
  ): Promise<void> {
    try {
      const sameContext =
        reuseConfig &&
        ctx.cwd === current.resolvedCwd &&
        ctx.isProjectTrusted() === current.resolvedTrusted;
      await this.host.hydrate(ctx, current.generation, sameContext ? current.resolved : undefined);
      if (this.state === current && this.host.isCurrentStart(current.generation)) {
        this.state = null;
      }
    } finally {
      clearPending();
    }
  }

  async handleBeforeAgentStart(
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
    config: McpConfig,
    builtinActive: boolean,
  ): Promise<boolean> {
    if (hasBranchSavedOrPendingMcpTools(ctx, config)) {
      await this.ensureHydrated(ctx);
      return false;
    }
    activatePrintDiscoveryTools(this.host.pi, this.host.getSessionManager(), config, this.settled);
    applyPrintMcpServersSection(event, config, builtinActive);
    return true;
  }

  handleSessionTree(ctx: ExtensionContext, config: McpConfig): void {
    if (this.state !== null) {
      this.state.ctx = ctx;
    }
    this.settled.clear();
    if (hasBranchSavedOrPendingMcpTools(ctx, config)) {
      void this.ensureHydrated(ctx).catch(() => undefined);
      return;
    }
    activatePrintDiscoveryTools(this.host.pi, this.host.getSessionManager(), config, this.settled);
  }
}
