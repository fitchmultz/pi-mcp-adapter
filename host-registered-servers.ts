import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { copyServerDefinitionScope, isPathInsideProject } from "./config.ts";
import { resolveRawHostConfig, type ResolvedHostConfig } from "./host-config-resolve.ts";
import { canPreserveFrozenTools, type FrozenToolsSnapshot } from "./host-session.ts";
import { logger, writeTerminalError } from "./logger.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  bindServerWorkingDirectories,
  getMetadataCachePath,
  isServerCacheUsable,
  loadMetadataCache,
  type MetadataCache,
} from "./metadata-cache.ts";
import type * as Prompts from "./prompts.ts";
import { buildCommandDescription, resolveCachedPrompts } from "./prompt-catalog.ts";
import { isAbortError, type McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpExtensionState } from "./state.ts";
import {
  createMcpDirectToolCallRenderer,
  renderMcpProxyToolCall,
  renderMcpToolResult,
} from "./tool-result-renderer.ts";
import {
  formatToolName,
  getServerPrefix,
  isServerDisabled,
  resolveToolPrefix,
  type McpAdapterOptions,
  type McpConfig,
  type PromptMetadata,
} from "./types.ts";
import { formatTerminalError } from "./utils.ts";

const NATIVE_MCP_TOOL_PATTERN = /^mcp__(.+?)__(.+)$/;
type PromptInputResult = Exclude<InputEventResult, { action: "continue" }>;

export function resolveHostConfig(input: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
}): ResolvedHostConfig {
  const resolved = resolveRawHostConfig(input);
  return {
    config: bindServerWorkingDirectories(resolved.config, input.ctx.cwd),
    configPath: resolved.configPath,
  };
}

export interface StagedHostReconcile {
  readonly previousConfig: McpConfig;
  readonly nextConfig: McpConfig;
  readonly nextConfigPath: string | undefined;
  readonly cwd: string;
  readonly cacheEnabled: boolean;
  readonly directToolsFrozen: boolean;
}

export function stageHostReconcile(input: {
  readonly agentDir: string;
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
  readonly runtimeCwd: string | undefined;
  readonly cwdChanged: boolean;
  readonly directToolsFrozen: boolean;
  readonly previous: FrozenToolsSnapshot;
}): StagedHostReconcile {
  const cwd = input.cwdChanged ? input.ctx.cwd : (input.runtimeCwd ?? input.ctx.cwd);
  const effectiveCtx = cwd === input.ctx.cwd ? input.ctx : { ...input.ctx, cwd };
  const resolved = resolveHostConfig({
    pi: input.pi,
    ctx: effectiveCtx,
    options: input.options,
    sessionConfig: input.sessionConfig,
  });
  const cacheEnabled =
    effectiveCtx.isProjectTrusted() ||
    !isPathInsideProject(getMetadataCachePath(input.agentDir), cwd);
  const directToolsFrozen = canPreserveFrozenTools(input.directToolsFrozen, input.previous, {
    config: resolved.config,
    configPath: resolved.configPath,
    cacheEnabled,
  });
  return {
    previousConfig: input.previous.config,
    nextConfig: resolved.config,
    nextConfigPath: resolved.configPath,
    cwd,
    cacheEnabled,
    directToolsFrozen,
  };
}

export function withDirectToolOverrides(
  config: McpConfig,
  changes: Map<string, true | string[] | false>,
  cwd: string,
): McpConfig {
  const mcpServers = { ...config.mcpServers };
  for (const [name, value] of changes) {
    const definition = mcpServers[name];
    if (definition) {
      mcpServers[name] = copyServerDefinitionScope(
        { ...definition, directTools: value },
        definition,
      );
    }
  }
  return bindServerWorkingDirectories({ ...config, mcpServers }, cwd);
}

function matchesConfiguredPrefix(toolName: string, config: McpConfig): boolean {
  const globalPrefix = config.settings?.toolPrefix;
  for (const [serverName, definition] of Object.entries(config.mcpServers)) {
    const prefix = getServerPrefix(serverName, resolveToolPrefix(definition, globalPrefix));
    if (prefix !== "" && toolName.startsWith(`${prefix}_`) && toolName.length > prefix.length + 1) {
      return true;
    }
  }
  return false;
}

function matchesUnprefixedCachedTool(
  toolName: string,
  config: McpConfig,
  cacheEnabled: boolean,
): boolean {
  const globalPrefix = config.settings?.toolPrefix;
  const unprefixedServers = Object.entries(config.mcpServers).filter(
    ([, definition]) => resolveToolPrefix(definition, globalPrefix) === "none",
  );
  if (unprefixedServers.length === 0) {
    return false;
  }
  const cache = loadMetadataCache(cacheEnabled, config);
  if (!cache) {
    return false;
  }
  return unprefixedServers.some(([serverName, definition]) => {
    const entry = cache.servers[serverName];
    if (!entry || !isServerCacheUsable(entry, definition)) {
      return false;
    }
    return entry.tools.some((tool) => formatToolName(tool.name, serverName, "none") === toolName);
  });
}

export function resolveFallbackMcpToolRenderers(
  toolName: string,
  config: McpConfig,
  cacheEnabled: boolean,
): ToolRenderers | undefined {
  if (toolName === "mcp") {
    return {
      renderCall: (args, theme, context) =>
        renderMcpProxyToolCall(asObjectRecord(args) ?? {}, theme, context),
      renderResult: renderMcpToolResult,
    };
  }
  if (
    NATIVE_MCP_TOOL_PATTERN.test(toolName) ||
    matchesConfiguredPrefix(toolName, config) ||
    matchesUnprefixedCachedTool(toolName, config, cacheEnabled)
  ) {
    const renderDirectCall = createMcpDirectToolCallRenderer(toolName);
    return {
      renderCall: (args, theme, context) =>
        renderDirectCall(asObjectRecord(args) ?? {}, theme, context),
      renderResult: renderMcpToolResult,
    };
  }
  return undefined;
}

function collectLiveServerPrompts(
  state: McpExtensionState,
  config: McpConfig,
): { readonly prompts: PromptMetadata[]; readonly seenServers: Set<string> } {
  const prompts: PromptMetadata[] = [];
  const seenServers = new Set<string>();
  for (const [serverName, entries] of state.promptMetadata) {
    if (isServerDisabled(config.mcpServers[serverName])) {
      continue;
    }
    seenServers.add(serverName);
    prompts.push(...entries);
  }
  return { prompts, seenServers };
}

/**
 * Tracks active MCP prompt slash commands across sessions and working-directory changes so stale
 * project commands stop resolving and updated commands re-register cleanly.
 */
export class HostPromptRegistry {
  private readonly pi: ExtensionAPI;
  private readonly getState: () => McpExtensionState | null;
  private readonly syncWorkingDirectory: (ctx: ExtensionContext) => Promise<ExtensionContext>;
  private readonly active = new Map<string, PromptMetadata>();
  private readonly registeredSpecs = new Map<string, PromptMetadata>();
  private readonly commands = new Map<
    string,
    Promise<ReturnType<typeof Prompts.createPromptCommand>>
  >();

  constructor(
    pi: ExtensionAPI,
    getState: () => McpExtensionState | null,
    syncWorkingDirectory: (ctx: ExtensionContext) => Promise<ExtensionContext>,
  ) {
    this.pi = pi;
    this.getState = getState;
    this.syncWorkingDirectory = syncWorkingDirectory;
  }

  clear(): void {
    this.active.clear();
  }

  syncCached(config: McpConfig, cache: MetadataCache | null, printMode = false): void {
    this.syncSpecs(resolveCachedPrompts(config, cache), printMode);
  }

  syncFromState(config: McpConfig, cache: MetadataCache | null, printMode = false): void {
    const state = this.getState();
    const cached = resolveCachedPrompts(config, cache);
    if (!state) {
      this.syncSpecs(cached, printMode);
      return;
    }
    const { prompts, seenServers } = collectLiveServerPrompts(state, config);
    for (const entry of cached) {
      if (!seenServers.has(entry.serverName) && !state.promptMetadataLive.has(entry.serverName)) {
        prompts.push(entry);
      }
    }
    this.syncSpecs(prompts, printMode);
  }

  async transformPromptCommand(
    commandName: string,
    args: string,
    ctx: ExtensionContext,
    images: InputEvent["images"],
  ): Promise<PromptInputResult | undefined> {
    const spec = this.active.get(commandName);
    if (!spec) {
      return undefined;
    }
    let owner: McpRuntimeOwner | null | undefined;
    try {
      owner = this.getState()?.owner;
      await this.syncWorkingDirectory(ctx);
      owner?.throwIfInactive();
      const activeOwner = this.getState()?.owner ?? owner;
      activeOwner?.throwIfInactive();
      const command = await this.commandFor(commandName, spec);
      activeOwner?.throwIfInactive();
      const input = await command.buildInput(args, ctx, images);
      activeOwner?.throwIfInactive();
      return input ? { action: "transform", ...input } : { action: "handled" };
    } catch (error) {
      if (this.shouldReportTransformError(error, ctx, owner)) {
        writeTerminalError(formatTerminalError(error));
      }
      return { action: "handled" };
    }
  }

  private shouldReportTransformError(
    error: unknown,
    ctx: ExtensionContext,
    owner: McpRuntimeOwner | null | undefined,
  ): boolean {
    try {
      const activeOwner = this.getState()?.owner ?? owner;
      const signal = ctx.signal;
      return (
        signal?.aborted !== true &&
        owner?.isActive() !== false &&
        activeOwner?.isActive() !== false &&
        !isAbortError(error, signal) &&
        !isAbortError(error, owner?.signal) &&
        !isAbortError(error, activeOwner?.signal) &&
        !isSessionCancellation(error)
      );
    } catch {
      return false;
    }
  }

  private commandFor(
    commandName: string,
    spec: PromptMetadata,
  ): Promise<ReturnType<typeof Prompts.createPromptCommand>> {
    let command = this.commands.get(commandName);
    if (!command) {
      command = import("./prompts.ts").then(({ createPromptCommand }) =>
        createPromptCommand(this.pi, this.getState, spec, () => this.active.get(commandName)),
      );
      this.commands.set(commandName, command);
    }
    return command;
  }

  private async runCommand(
    commandName: string,
    spec: PromptMetadata,
    args: string,
    ctx: ExtensionContext,
  ): Promise<void> {
    const owner = this.getState()?.owner;
    await this.syncWorkingDirectory(ctx);
    owner?.throwIfInactive();
    const current = await this.commandFor(commandName, spec);
    owner?.throwIfInactive();
    await current.handler(args, ctx);
  }

  private syncSpecs(specs: Iterable<PromptMetadata>, printMode: boolean): void {
    const nextActive = new Map<string, PromptMetadata>();
    for (const spec of specs) {
      if (nextActive.has(spec.commandName)) {
        logger.debug(
          `MCP: prompt "${spec.originalName}" on ${spec.serverName} skipped; /${spec.commandName} is already active`,
        );
        continue;
      }
      nextActive.set(spec.commandName, spec);
    }
    for (const commandName of Array.from(this.active.keys())) {
      if (!nextActive.has(commandName)) {
        this.active.delete(commandName);
      }
    }
    for (const [commandName, spec] of nextActive) {
      this.active.set(commandName, spec);
      if (printMode) {
        continue;
      }
      const description = buildCommandDescription(spec);
      if (!isDeepStrictEqual(this.registeredSpecs.get(commandName), spec)) {
        this.commands.delete(commandName);
        this.pi.registerCommand(commandName, {
          description,
          getArgumentCompletions: async (prefix) =>
            (await this.commandFor(commandName, spec)).getArgumentCompletions?.(prefix) ?? null,
          handler: (args, ctx) => this.runCommand(commandName, spec, args, ctx),
        });
        this.registeredSpecs.set(commandName, spec);
      }
    }
  }
}

function isSessionCancellation(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "session_restart" ||
      error.message === "MCP extension session restarted" ||
      error.message === "MCP request aborted")
  );
}
