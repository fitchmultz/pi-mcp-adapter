import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  cloneMcpConfig,
  copyServerDefinitionScope,
  isPathInsideProject,
  loadMcpConfig,
  loadMcpConfigWithBase,
} from "./config.ts";
import { translateRegisteredMcpServers } from "./config-native-pi.ts";
import { isBuiltinMcpActive } from "./host-contract.ts";
import { canPreserveFrozenTools, type FrozenToolsSnapshot } from "./host-session.ts";
import { logger } from "./logger.ts";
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
  type McpConfig,
  type PromptMetadata,
} from "./types.ts";
import type { McpAdapterOptions } from "./host-types.ts";

const NATIVE_MCP_TOOL_PATTERN = /^mcp__(.+?)__(.+)$/;

function transformHostConfig(
  config: McpConfig,
  ctx: ExtensionContext,
  transform: NonNullable<McpAdapterOptions["transformConfig"]>,
): McpConfig {
  const transformed = structuredClone(transform(structuredClone(config), ctx));
  for (const [name, definition] of Object.entries(transformed.mcpServers)) {
    const original = config.mcpServers[name];
    if (original !== undefined && isDeepStrictEqual(original, definition)) {
      copyServerDefinitionScope(definition, original);
    }
  }
  return transformed;
}

export function resolveHostConfig(input: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
}): { readonly config: McpConfig; readonly configPath: string | undefined } {
  const { pi, ctx, options, sessionConfig } = input;
  let config: McpConfig;
  let configPath: string | undefined;
  if (sessionConfig !== undefined) {
    config = cloneMcpConfig(sessionConfig);
  } else {
    const flag = pi.getFlag("mcp-config");
    configPath = options.configPath ?? (typeof flag === "string" ? flag : undefined);
    const builtinActive = isBuiltinMcpActive(pi);
    const loadOptions = {
      includeProject: ctx.isProjectTrusted(),
      ...(builtinActive ? { includeNativePi: false } : {}),
    };
    if (builtinActive) {
      config = loadMcpConfig(configPath, ctx.cwd, loadOptions);
    } else {
      const registered = typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
      config =
        registered.length > 0
          ? loadMcpConfigWithBase(
              configPath,
              ctx.cwd,
              loadOptions,
              translateRegisteredMcpServers(registered, ctx.cwd),
            )
          : loadMcpConfig(configPath, ctx.cwd, loadOptions);
    }
  }
  return {
    config: bindServerWorkingDirectories(
      options.transformConfig ? transformHostConfig(config, ctx, options.transformConfig) : config,
      ctx.cwd,
    ),
    configPath,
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

  syncCached(config: McpConfig, cache: MetadataCache | null): void {
    this.syncSpecs(resolveCachedPrompts(config, cache));
  }

  syncFromState(config: McpConfig, cache: MetadataCache | null): void {
    const state = this.getState();
    const cached = resolveCachedPrompts(config, cache);
    if (!state) {
      this.syncSpecs(cached);
      return;
    }
    const { prompts, seenServers } = collectLiveServerPrompts(state, config);
    for (const entry of cached) {
      if (!seenServers.has(entry.serverName) && !state.promptMetadataLive.has(entry.serverName)) {
        prompts.push(entry);
      }
    }
    this.syncSpecs(prompts);
  }

  private syncSpecs(specs: Iterable<PromptMetadata>): void {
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
      const description = buildCommandDescription(spec);
      if (!isDeepStrictEqual(this.registeredSpecs.get(commandName), spec)) {
        let command: ReturnType<typeof Prompts.createPromptCommand> | undefined;
        const loadCommand = async () => {
          const { createPromptCommand } = await import("./prompts.ts");
          command ??= createPromptCommand(this.pi, this.getState, spec, () =>
            this.active.get(commandName),
          );
          return command;
        };
        this.pi.registerCommand(commandName, {
          description,
          getArgumentCompletions: async (prefix) =>
            (await loadCommand()).getArgumentCompletions?.(prefix) ?? null,
          handler: async (args, ctx) => {
            const owner = this.getState()?.owner;
            await this.syncWorkingDirectory(ctx);
            owner?.throwIfInactive();
            const current = await loadCommand();
            owner?.throwIfInactive();
            await current.handler(args, ctx);
          },
        });
        this.registeredSpecs.set(commandName, spec);
      }
    }
  }
}
