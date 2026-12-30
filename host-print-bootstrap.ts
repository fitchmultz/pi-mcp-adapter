import { isDeepStrictEqual } from "node:util";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  SessionEntry,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  resolveRawHostConfig,
  sessionAgentDir,
  type ResolvedHostConfig,
} from "./host-config-resolve.ts";
import { isPiRuntimeActive, withResolvedExecutionCwd } from "./host-contract.ts";
import { writeTerminalError } from "./logger.ts";
import {
  isGlobalServerDefinition,
  serverDefinitionsEqual,
  serverToolExposureOrderEqual,
} from "./config-server-scope.ts";
import { isMetadataCacheEnabled } from "./config-paths.ts";
import { isCwdSensitiveStdioServer } from "./stdio-cwd.ts";
import type { McpServersPromptState } from "./mcp-servers-prompt.ts";
import {
  applyMcpServersSection,
  renderMcpServersSectionWith,
} from "./mcp-servers-prompt-render.ts";
import { clearReloadSkillsMap, readReloadSessionId } from "./mcp-skills-stash.ts";
import {
  activateDiscoveryTool,
  branchToolChanges,
  createBranchRemovalLookup,
  getDeferredBranch,
  pendingToolNames,
  removedToolsOnBranch,
  type SavedToolContext,
  SAVED_TOOL_OWNERS,
} from "./tool-branch.ts";
import {
  enabledServerPrefixes,
  guessOwnerByPrefix,
  hasDirectToolExposure,
  parseDirectToolSelectors,
} from "./tool-names.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import { isAbortError, isSessionCancellation } from "./runtime-owner.ts";
import { isServerDisabled, startsAtBoot, type McpConfig, type ServerEntry } from "./types.ts";
import { formatTerminalError } from "./utils.ts";

const EMPTY_INSTRUCTIONS: ReadonlyMap<string, string> = new Map();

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

function hasSavedOwners(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === SAVED_TOOL_OWNERS;
}

function hasBranchSavedOrPendingMcpTools(ctx: SavedToolContext, config: McpConfig): boolean {
  if (pendingToolNames(ctx).length > 0) {
    return true;
  }
  const declared = new Set<string>();
  for (const entry of getDeferredBranch(ctx.sessionManager)) {
    if (hasSavedOwners(entry)) {
      return true;
    }
    const changes = branchToolChanges(entry);
    for (const removed of changes?.toolsRemoved ?? []) {
      declared.delete(removed.name);
    }
    for (const added of changes?.toolsAdded ?? []) {
      declared.add(added.name);
    }
  }
  if (declared.size === 0) {
    return false;
  }
  const prefixes = enabledServerPrefixes(config);
  return (
    [...prefixes.values()].includes("") ||
    [...declared].some((name) => guessOwnerByPrefix(name, prefixes) !== undefined)
  );
}

// Fitch Pi restores the target loadout before session_tree. A saved sibling branch
// can therefore need an existing cached registration even when this leaf is empty.
function hasWorkingSessionOwners(ctx: SavedToolContext): boolean {
  if (!ctx.getPendingTools && !ctx.getPendingMcpTools) {
    return false;
  }
  const manager: { getEntries: (options?: { images: "defer" }) => SessionEntry[] } =
    ctx.sessionManager;
  return manager.getEntries({ images: "defer" }).some(hasSavedOwners);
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

interface PrintDeferredState {
  ctx: ExtensionContext;
  readonly cwd: string;
  readonly trusted: boolean;
  readonly agentDir: string;
  readonly resolved: ResolvedHostConfig;
  readonly generation: number;
  readonly needs: ReturnType<typeof printDiscovererNeeds>;
  frozenSnapshot?: { section: string | undefined };
}

interface PrintDeferredHost {
  readonly pi: ExtensionAPI;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly currentGeneration: () => number;
  readonly isActiveHost: (sessionManager: ExtensionContext["sessionManager"]) => boolean;
  readonly transformPromptCommand: (
    commandName: string,
    args: string,
    ctx: ExtensionContext,
    images: InputEvent["images"],
  ) => Promise<Exclude<InputEventResult, { action: "continue" }> | undefined>;
  readonly shutdown: () => Promise<void>;
  readonly applyDeferred: (ctx: ExtensionContext, resolved: ResolvedHostConfig) => void;
  readonly hydrate: (
    ctx: ExtensionContext,
    generation: number,
    preResolved?: ResolvedHostConfig,
  ) => Promise<McpServersPromptState | undefined>;
}

function sameContext(ctx: ExtensionContext, resolved: PrintDeferredState): boolean {
  return (
    ctx.cwd === resolved.cwd &&
    ctx.isProjectTrusted() === resolved.trusted &&
    sessionAgentDir(ctx.sessionManager) === resolved.agentDir
  );
}

function serverKeepsFrozenPrompt(
  definition: McpConfig["mcpServers"][string],
  previousDefinition: McpConfig["mcpServers"][string] | undefined,
  cwdChanged: boolean,
): boolean {
  if (
    previousDefinition === undefined ||
    isGlobalServerDefinition(definition) !== isGlobalServerDefinition(previousDefinition)
  ) {
    return false;
  }
  if (!cwdChanged || isServerDisabled(definition)) {
    return true;
  }
  return !isCwdSensitiveStdioServer(definition);
}

function configsEqualForPrint(left: McpConfig, right: McpConfig): boolean {
  if (
    !isDeepStrictEqual(left.settings, right.settings) ||
    !isDeepStrictEqual(left.imports, right.imports) ||
    !isDeepStrictEqual(left.configErrors, right.configErrors)
  ) {
    return false;
  }
  const leftEntries = Object.entries(left.mcpServers);
  if (leftEntries.length !== Object.keys(right.mcpServers).length) {
    return false;
  }
  return leftEntries.every(([name, definition]) => {
    const other = right.mcpServers[name];
    return (
      other !== undefined &&
      serverDefinitionsEqual(definition, other) &&
      serverToolExposureOrderEqual(definition, other) &&
      isGlobalServerDefinition(definition) === isGlobalServerDefinition(other)
    );
  });
}

function canKeepFrozenPrompt(
  previous: PrintDeferredState,
  ctx: ExtensionContext,
  next: ResolvedHostConfig,
): boolean {
  if (previous.frozenSnapshot === undefined || next.config.settings?.freezeDirectTools !== true) {
    return false;
  }
  const nextAgentDir = sessionAgentDir(ctx.sessionManager);
  const cacheEligibilityChanged =
    isMetadataCacheEnabled(ctx.cwd, ctx.isProjectTrusted(), nextAgentDir) !==
    isMetadataCacheEnabled(previous.cwd, previous.trusted, previous.agentDir);
  if (
    nextAgentDir !== previous.agentDir ||
    cacheEligibilityChanged ||
    next.configPath !== previous.resolved.configPath ||
    !configsEqualForPrint(next.config, previous.resolved.config)
  ) {
    return false;
  }
  const cwdChanged = ctx.cwd !== previous.cwd;
  for (const [name, definition] of Object.entries(next.config.mcpServers)) {
    if (
      !serverKeepsFrozenPrompt(definition, previous.resolved.config.mcpServers[name], cwdChanged)
    ) {
      return false;
    }
  }
  return true;
}

export class PrintDeferredController {
  private readonly host: PrintDeferredHost;
  private readonly settled = new Set<string>();
  private state: PrintDeferredState | null = null;
  private hydrationPromise: Promise<void> | null = null;

  constructor(host: PrintDeferredHost) {
    this.host = host;
    host.pi.on("input", (event, ctx) => this.handleInput(event, ctx));
  }

  get active(): boolean {
    return this.state !== null;
  }

  reset(): void {
    this.state = null;
    this.hydrationPromise = null;
    this.settled.clear();
  }

  needsRefresh(ctx: ExtensionContext): boolean {
    return this.state !== null && !sameContext(ctx, this.state);
  }

  private resolve(ctx: ExtensionContext): ResolvedHostConfig {
    const { pi, options, sessionConfig } = this.host;
    return resolveRawHostConfig({ pi, ctx, options, sessionConfig });
  }

  private canDefer(ctx: ExtensionContext, config: McpConfig): boolean {
    return (
      !hasEagerStartupRequirements(config, this.host.envRaw, this.host.envDirectToolOverride) &&
      !hasBranchSavedOrPendingMcpTools(ctx, config)
    );
  }

  private activatePrintDiscoveryTools({ ctx, needs }: PrintDeferredState): void {
    const isRemovedOnBranch = createBranchRemovalLookup(() =>
      removedToolsOnBranch(ctx.sessionManager),
    );
    for (const [name, needed] of [
      ["tool_search", needs.toolSearch],
      ["codemode", needs.codemode],
    ] as const) {
      if (
        needed &&
        !this.settled.has(name) &&
        activateDiscoveryTool(this.host.pi, name, isRemovedOnBranch)
      ) {
        this.settled.add(name);
      }
    }
  }

  private stage(
    ctx: ExtensionContext,
    resolved: ResolvedHostConfig,
    generation: number,
  ): PrintDeferredState {
    const current = this.state;
    if (
      current &&
      sameContext(ctx, current) &&
      resolved.configPath === current.resolved.configPath &&
      configsEqualForPrint(resolved.config, current.resolved.config)
    ) {
      current.ctx = ctx;
      return current;
    }
    const frozenSnapshot =
      current && canKeepFrozenPrompt(current, ctx, resolved) ? current.frozenSnapshot : undefined;
    this.state = {
      ctx,
      cwd: ctx.cwd,
      trusted: ctx.isProjectTrusted(),
      agentDir: sessionAgentDir(ctx.sessionManager),
      resolved,
      generation,
      needs: printDiscovererNeeds(resolved.config),
      ...(frozenSnapshot !== undefined ? { frozenSnapshot } : {}),
    };
    this.host.applyDeferred(ctx, resolved);
    return this.state;
  }

  async tryStart(
    ctx: ExtensionContext,
    generation: number,
    sessionStartEvent?: SessionStartEvent,
  ): Promise<ResolvedHostConfig | undefined> {
    if (generation !== this.host.currentGeneration()) {
      return;
    }
    if (!isPiRuntimeActive(this.host.pi)) {
      await this.host.shutdown();
      return;
    }
    const resolved = this.resolve(ctx);
    if (!this.canDefer(ctx, resolved.config) || hasWorkingSessionOwners(ctx)) {
      return resolved;
    }
    if (sessionStartEvent) {
      const id = readReloadSessionId(ctx);
      if (id !== undefined) {
        clearReloadSkillsMap(id);
      }
    }
    this.activatePrintDiscoveryTools(this.stage(ctx, resolved, generation));
    return undefined;
  }

  async refresh(ctx: ExtensionContext): Promise<boolean> {
    if (this.hydrationPromise) {
      await this.hydrationPromise;
      return false;
    }
    const current = this.state;
    if (current === null) {
      return false;
    }
    const resolved = this.resolve(ctx);
    const staged = this.stage(ctx, resolved, current.generation);
    if (!this.canDefer(ctx, resolved.config)) {
      await this.ensureHydrated(ctx);
      return true;
    }
    this.activatePrintDiscoveryTools(staged);
    return true;
  }

  ensureHydrated(ctx?: ExtensionContext): Promise<void> {
    if (this.hydrationPromise) {
      return this.hydrationPromise;
    }
    const current = this.state;
    if (current === null) {
      return Promise.resolve();
    }
    const pending = this.hydrate(current, ctx ?? current.ctx).finally(() => {
      if (this.hydrationPromise === pending) {
        this.hydrationPromise = null;
      }
    });
    this.hydrationPromise = pending;
    return pending;
  }

  async handleInput(
    event: InputEvent,
    ctx: ExtensionContext,
  ): Promise<InputEventResult | undefined> {
    if (
      ctx.mode !== "print" ||
      event.source !== "interactive" ||
      !this.host.isActiveHost(ctx.sessionManager) ||
      !event.text.startsWith("/mcp__")
    ) {
      return undefined;
    }
    const resolvedCtx = withResolvedExecutionCwd(this.host.pi, ctx);
    const generation = this.state?.generation ?? this.host.currentGeneration();
    try {
      if (this.state !== null) {
        await this.ensureHydrated(resolvedCtx);
        if (!this.isCurrentInput(generation, resolvedCtx)) {
          return { action: "handled" };
        }
      }
      const spaceIndex = event.text.indexOf(" ");
      const commandName = spaceIndex === -1 ? event.text.slice(1) : event.text.slice(1, spaceIndex);
      const args = spaceIndex === -1 ? "" : event.text.slice(spaceIndex + 1);
      const transformed = await this.host.transformPromptCommand(
        commandName,
        args,
        resolvedCtx,
        event.images,
      );
      return this.isCurrentInput(generation, ctx) ? transformed : { action: "handled" };
    } catch (error) {
      if (this.shouldReportInputError(error, generation, ctx)) {
        writeTerminalError(formatTerminalError(error));
      }
      return { action: "handled" };
    }
  }

  private isCurrentInput(generation: number, ctx: ExtensionContext): boolean {
    if (generation !== this.host.currentGeneration()) {
      return false;
    }
    try {
      return this.host.isActiveHost(ctx.sessionManager);
    } catch {
      return false;
    }
  }

  private shouldReportInputError(
    error: unknown,
    generation: number,
    ctx: ExtensionContext,
  ): boolean {
    if (!this.isCurrentInput(generation, ctx)) {
      return false;
    }
    try {
      const signal = ctx.signal;
      return !(
        signal?.aborted === true ||
        isAbortError(error, signal) ||
        isSessionCancellation(error)
      );
    } catch {
      return false;
    }
  }

  private async hydrate(current: PrintDeferredState, target: ExtensionContext): Promise<void> {
    const resolved = sameContext(target, current) ? current.resolved : this.resolve(target);
    const keepFrozen = canKeepFrozenPrompt(current, target, resolved);
    const prompt = await this.host.hydrate(target, current.generation, resolved);
    if (this.state === current && current.generation === this.host.currentGeneration()) {
      if (keepFrozen && current.frozenSnapshot) {
        prompt?.freezeSection(current.frozenSnapshot.section);
      }
      this.state = null;
    }
  }

  async handleBeforeAgentStart(
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
    builtinActive: boolean,
  ): Promise<boolean> {
    const current = this.state;
    if (!current) {
      return false;
    }
    const { config } = current.resolved;
    if (this.hydrationPromise || hasBranchSavedOrPendingMcpTools(ctx, config)) {
      await this.ensureHydrated(ctx);
      return false;
    }
    this.activatePrintDiscoveryTools(current);
    const section = current.frozenSnapshot
      ? current.frozenSnapshot.section
      : renderMcpServersSectionWith(config, EMPTY_INSTRUCTIONS);
    if (config.settings?.freezeDirectTools === true && !current.frozenSnapshot) {
      current.frozenSnapshot = { section };
    }
    applyMcpServersSection(event, section, builtinActive);
    return true;
  }

  async handleSessionTree(ctx: ExtensionContext): Promise<void> {
    let current = this.state;
    if (!current) {
      return;
    }
    this.settled.clear();
    if (!sameContext(ctx, current)) {
      const refreshing = this.refresh(ctx);
      const staged = this.state;
      await refreshing;
      if (!staged || this.state !== staged) {
        return;
      }
      current = staged;
    }
    current.ctx = ctx;
    if (this.hydrationPromise || hasBranchSavedOrPendingMcpTools(ctx, current.resolved.config)) {
      await this.ensureHydrated(ctx);
      return;
    }
    this.activatePrintDiscoveryTools(current);
  }
}
