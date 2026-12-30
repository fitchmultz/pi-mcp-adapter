import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import {
  withResolvedExecutionCwd,
  type McpAdapterHost,
  type HostToolExecute,
} from "./host-contract.ts";
import { parseEnvDirectToolOverride, type McpConfig, type ServerEntry } from "./types.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import {
  buildProxyDescription,
  directToolSelection,
  getMissingConfiguredDirectToolServers,
  resolveDirectToolExposure,
} from "./direct-tools.ts";
import {
  isServerCacheUsable,
  reconstructToolMetadata,
  type MetadataCache,
} from "./metadata-cache.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { toolErrorOverride } from "./error-signal.ts";
import { mcpReadPageSchema, mcpScriptOutputSchema } from "./mcp-script-output.ts";
import { renderMcpToolResult, renderMcpProxyToolCall } from "./tool-result-renderer.ts";
import {
  GATEWAY_PROMPT_SNIPPET,
  gatewayParameters,
  prepareGatewayArguments,
} from "./gateway-arguments.ts";

async function executeGateway(
  pi: ExtensionAPI,
  host: McpAdapterHost,
  options: McpAdapterOptions,
  hydratePrint: ((ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>) | undefined,
  args: Parameters<HostToolExecute<Record<string, unknown>>>,
) {
  const [id, params, signal, onUpdate, rawCtx] = args;
  throwIfAborted(signal);
  if (host.isActiveHost?.(rawCtx.sessionManager) === false) {
    return {
      content: [{ type: "text" as const, text: "Duplicate MCP adapter instance is inactive." }],
      details: { error: "inactive_duplicate" },
      isError: true,
    };
  }
  const ctx = withResolvedExecutionCwd(pi, rawCtx);
  if (hydratePrint) {
    await hydratePrint(ctx, signal);
  }
  const gateway = await abortable(import("./host-gateway.ts"), signal);
  return gateway.executeGateway(pi, host, options, [id, params, signal, onUpdate, ctx]);
}

function configuredDirectPins(
  selection: ReturnType<typeof directToolSelection>,
  definition: Pick<ServerEntry, "toolExposure">,
  envActive: boolean,
): { pins: ReadonlySet<string>; wildcardDirect: boolean } {
  const pins = new Set<string>();
  if (Array.isArray(selection)) {
    for (const tool of selection) {
      if (resolveDirectToolExposure(tool, selection, definition, envActive) === "pinned") {
        pins.add(tool);
      }
    }
  }
  let wildcardDirect = false;
  if (!envActive) {
    for (const [pattern, exposure] of Object.entries(definition.toolExposure ?? {})) {
      if (exposure !== "direct") {
        continue;
      }
      if (pattern.includes("*")) {
        wildcardDirect = true;
      } else if (
        resolveDirectToolExposure(pattern, selection, definition, envActive) === "pinned"
      ) {
        pins.add(pattern);
      }
    }
  }
  return { pins, wildcardDirect };
}

export class McpHostTools {
  private readonly pi: ExtensionAPI;
  private readonly host: McpAdapterHost;
  private readonly options: McpAdapterOptions;
  private readonly hydratePrint:
    | ((ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>)
    | undefined;
  private readonly envRaw = process.env["MCP_DIRECT_TOOLS"];
  private readonly envDirectToolOverride = parseEnvDirectToolOverride(this.envRaw);
  private readonly withdrawals = new Map<string, () => void>();
  private readonly hidden = new Set<string>();

  constructor(
    pi: ExtensionAPI,
    host: McpAdapterHost,
    options: McpAdapterOptions,
    hydratePrint?: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>,
  ) {
    this.pi = pi;
    this.host = host;
    this.options = options;
    this.hydratePrint = hydratePrint;
  }

  adoptStartupGateway(startupDefinition: ToolDefinition<TSchema, Record<string, unknown>>): void {
    this.withdrawals.set(startupDefinition.name, () =>
      this.pi.registerTool({ ...startupDefinition, exposure: "hidden" }),
    );
    this.hidden.delete(startupDefinition.name);
  }

  private registerHostTool<TParams extends TSchema, TDetails>(
    definition: ToolDefinition<TParams, TDetails>,
  ): void {
    const wrapped: ToolDefinition<TParams, TDetails> = {
      ...definition,
      async execute(...args) {
        const result = await definition.execute(...args);
        return { ...result, ...toolErrorOverride(result.details) };
      },
    };
    this.withdrawals.set(definition.name, () =>
      this.pi.registerTool({ ...wrapped, exposure: "hidden" }),
    );
    this.hidden.delete(definition.name);
    this.pi.registerTool(wrapped);
  }

  /** Pi cannot unregister a tool; a withdrawn gateway is re-registered hidden until needed again. */
  private hideHostTool(name: string): void {
    const withdraw = this.withdrawals.get(name);
    if (!withdraw || this.hidden.has(name)) {
      return;
    }
    this.hidden.add(name);
    withdraw();
  }

  private registered(name: string): boolean {
    return this.withdrawals.has(name) && !this.hidden.has(name);
  }

  private registerProxyTool(): void {
    const beforeExecute = this.options.beforeExecute;
    const { pi, host, options, hydratePrint } = this;
    const execute: HostToolExecute<Record<string, unknown>> = async function executeMcpGateway(
      toolCallId,
      rawParams,
      signal,
      onUpdate,
      ctx,
    ) {
      return executeGateway(pi, host, options, hydratePrint, [
        toolCallId,
        rawParams,
        signal,
        onUpdate,
        ctx,
      ]);
    };
    this.registerHostTool({
      ...(beforeExecute ? { executionMode: "sequential" as const } : {}),
      name: "mcp",
      label: "MCP",
      description: buildProxyDescription(),
      promptSnippet: GATEWAY_PROMPT_SNIPPET,
      renderCall: renderMcpProxyToolCall,
      parameters: Type.Unsafe<Record<string, unknown>>(gatewayParameters),
      outputSchema: Type.Union([mcpReadPageSchema, mcpScriptOutputSchema]),
      prepareArguments: prepareGatewayArguments,
      renderResult: renderMcpToolResult,
      execute,
    });
  }

  syncGateways(
    config: McpConfig,
    cache: MetadataCache | null,
    registeredPins: ReadonlyMap<string, ReadonlySet<string>>,
  ): boolean {
    const missingConfiguredDirectToolServers = getMissingConfiguredDirectToolServers(
      config,
      cache,
      this.envRaw === "__none__" ? undefined : this.envDirectToolOverride,
    ).filter(
      (server) => !this.configuredPinsRegistered(config, server, registeredPins.get(server)),
    );
    const shouldRegisterProxyTool =
      config.settings?.disableProxyTool !== true ||
      registeredPins.size === 0 ||
      this.hasPinnedResources(config, cache) ||
      missingConfiguredDirectToolServers.length > 0;

    if (shouldRegisterProxyTool) {
      if (!this.registered("mcp")) {
        this.registerProxyTool();
      }
    } else {
      this.hideHostTool("mcp");
    }
    return shouldRegisterProxyTool;
  }

  private configuredPinsRegistered(
    config: McpConfig,
    server: string,
    registered: ReadonlySet<string> | undefined,
  ): boolean {
    if (registered === undefined || registered.size === 0) {
      return false;
    }
    const definition = config.mcpServers[server];
    if (!definition) {
      return false;
    }
    const envOverride = this.envRaw === "__none__" ? undefined : this.envDirectToolOverride;
    const envActive = envOverride !== undefined;
    const selection = directToolSelection(config, server, envOverride);
    const { pins, wildcardDirect } = configuredDirectPins(selection, definition, envActive);
    if (![...pins].every((tool) => registered.has(tool))) {
      return false;
    }
    if (selection === true || Array.isArray(selection) || wildcardDirect) {
      return true;
    }
    return !envActive && definition.toolExposure !== undefined;
  }

  private hasPinnedResources(config: McpConfig, cache: MetadataCache | null): boolean {
    return (
      this.envRaw !== "__none__" &&
      Object.entries(config.mcpServers).some(([server, definition]) => {
        if (definition.disabled === true) {
          return false;
        }
        const selection = directToolSelection(config, server, this.envDirectToolOverride);
        if (selection === false) {
          return false;
        }
        const metadata = this.resourceMetadata(config, cache, server);
        return metadata.some(
          (tool) =>
            tool.resourceUri !== undefined &&
            tool.resourceUri.length > 0 &&
            (selection === true || selection.includes(tool.originalName)),
        );
      })
    );
  }
  private resourceMetadata(config: McpConfig, cache: MetadataCache | null, server: string) {
    const definition = config.mcpServers[server];
    if (!definition) {
      return [];
    }
    const entry = cache?.servers[server];
    return (
      this.host.state?.toolMetadata.get(server) ??
      (entry && isServerCacheUsable(entry, definition)
        ? reconstructToolMetadata(server, entry, config.settings?.toolPrefix, definition)
        : [])
    );
  }
}
