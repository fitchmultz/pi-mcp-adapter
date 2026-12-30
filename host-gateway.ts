import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type * as Proxy from "./proxy-modes.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import {
  cloneHostContext,
  withResolvedExecutionCwd,
  type McpAdapterHost,
  type HostToolArguments,
} from "./host-contract.ts";
import type { ProxyToolUpdateCallback } from "./proxy-result.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import type { McpOperationContext } from "./types.ts";
import type { McpExtensionState } from "./state.ts";
import {
  parseGatewayArguments,
  prepareGatewayArguments,
  type GatewayArguments,
} from "./gateway-arguments.ts";
import {
  guardMcpOutput,
  guardedMcpDetails,
  resolveMcpOutputGuardOptions,
  readMcpResult,
} from "./mcp-output-guard.ts";
import { withMcpScriptOutput } from "./mcp-script-output.ts";
import { normalizeServerTarget } from "./utils.ts";
import { combineAbortSignals, type McpRuntimeOwner } from "./runtime-owner.ts";

type GatewayResult = Awaited<ReturnType<typeof Proxy.executeCall>>;
type GatewayToolState = Awaited<ReturnType<McpAdapterHost["getToolState"]>>;
type Dispatch = {
  ready: McpExtensionState;
  signal: AbortSignal | undefined;
  onUpdate: ProxyToolUpdateCallback | undefined;
  toolCallId: string;
  getPiTools: () => ReturnType<ExtensionAPI["getAllTools"]>;
  beforeDispatch: Parameters<typeof Proxy.executeCall>[1]["beforeDispatch"];
  sync: () => void;
};

function required(value: string | undefined, action: string, field: string): string {
  if (value === undefined) {
    throw new Error(`${action} requires ${field}`);
  }
  return value;
}

async function present(ready: McpExtensionState, result: GatewayResult): Promise<GatewayResult> {
  const guarded = await guardMcpOutput(
    result.content,
    resolveMcpOutputGuardOptions(ready.config.settings, ready.outputDirectory),
  );
  return {
    content: guarded.content,
    details: { ...result.details, ...guardedMcpDetails(guarded) },
    ...(result.isError === true ? { isError: true } : {}),
  };
}

function authComplete(
  proxy: typeof Proxy,
  { ready, signal }: Dispatch,
  params: GatewayArguments,
): Promise<GatewayResult> {
  let input: string | undefined;
  const args = params.args;
  if (args !== undefined) {
    for (const key of ["redirectUrl", "code", "input"]) {
      if (Object.hasOwn(args, key)) {
        const value = args[key];
        if (typeof value !== "string" || value.trim().length === 0) {
          throw new Error("auth-complete requires a non-empty redirectUrl, code, or input");
        }
        input ??= value;
      }
    }
  }
  return proxy.executeAuthComplete(
    ready,
    required(params.server, params.action, "server"),
    input,
    signal,
  );
}

async function dispatchResources(
  params: GatewayArguments,
  { ready, signal, onUpdate }: Dispatch,
): Promise<GatewayResult> {
  const resources = await import("./resource-tools.ts");
  return present(
    ready,
    await resources.executeResourceList(ready, {
      server: required(params.server, params.action, "server"),
      limit: params.limit,
      offset: params.offset,
      signal,
      onUpdate,
    }),
  );
}

async function dispatchReadResource(
  params: GatewayArguments,
  { ready, signal, onUpdate, toolCallId, beforeDispatch }: Dispatch,
): Promise<GatewayResult> {
  const resources = await import("./resource-tools.ts");
  return resources.executeResourceRead(ready, {
    server: required(params.server, params.action, "server"),
    uri: required(params.uri, params.action, "uri"),
    signal,
    onUpdate,
    identity: { toolCallId },
    beforeDispatch,
  });
}

async function dispatchPrompts(
  params: GatewayArguments,
  { ready, signal }: Dispatch,
): Promise<GatewayResult> {
  const prompts = await import("./prompt-tools.ts");
  return present(
    ready,
    await prompts.executePromptList(ready, {
      server: params.server,
      limit: params.limit,
      offset: params.offset,
      signal,
    }),
  );
}

async function dispatchGetPrompt(
  params: GatewayArguments,
  { ready, signal }: Dispatch,
): Promise<GatewayResult> {
  const prompts = await import("./prompt-tools.ts");
  return prompts.executeGetPrompt(ready, {
    server: required(params.server, params.action, "server"),
    prompt: required(params.prompt, params.action, "prompt"),
    args: params.args,
    signal,
  });
}
async function dispatchGateway(
  params: GatewayArguments,
  context: Dispatch,
): Promise<GatewayResult> {
  const { ready, signal, onUpdate, toolCallId, getPiTools, beforeDispatch } = context;
  const server = () => required(params.server, params.action, "server");
  const tool = () => required(params.tool, params.action, "tool");
  if (params.action === "call") {
    const { executeCall } = await import("./proxy-call.ts");
    return executeCall(ready, {
      toolName: tool(),
      args: params.args,
      serverOverride: params.server,
      getPiTools,
      signal,
      onUpdate,
      identity: { toolCallId },
      beforeDispatch,
    });
  }
  if (params.action === "ui-messages") {
    const { executeUiMessages } = await import("./proxy-ui-messages.ts");
    return executeUiMessages(ready);
  }
  const proxy = await import("./proxy-modes.ts");
  ready.owner.throwIfInactive();
  const discovering = ["list", "search", "describe", "instructions"].includes(params.action);
  if (discovering) {
    await ready.manager.refreshStaleCatalogs(signal, params.server);
    ready.owner.throwIfInactive();
  }
  if (
    params.server !== undefined &&
    params.server.length > 0 &&
    discovering &&
    !ready.toolMetadata.has(params.server)
  ) {
    const discovery = await proxy.executeConnect(ready, {
      serverName: params.server,
      interactive: false,
      signal,
      onUpdate,
    });
    const failed = Boolean(discovery.details.error);
    if (failed) {
      return discovery;
    }
    context.sync();
  }
  switch (params.action) {
    case "auth-start":
      return proxy.executeAuthStart(ready, server(), signal);
    case "auth-complete":
      return authComplete(proxy, context, params);
    case "connect": {
      const result = await proxy.executeConnect(ready, {
        serverName: server(),
        signal,
        onUpdate,
        limit: params.limit,
        offset: params.offset,
      });
      if (result.details.error === undefined) {
        context.sync();
      }
      return present(ready, result);
    }
    case "describe":
      return present(ready, proxy.executeDescribe(ready, tool(), params.server));
    case "instructions":
      return present(ready, proxy.executeInstructions(ready, server()));
    case "search":
      return present(
        ready,
        proxy.executeSearch(ready, {
          query: required(params.query, params.action, "query"),
          server: params.server,
          includeSchemas: params.includeSchemas,
          limit: params.limit,
          offset: params.offset,
        }),
      );
    case "list":
      return present(ready, proxy.executeList(ready, server(), params.limit, params.offset));
    case "resources":
      return dispatchResources(params, context);
    case "read-resource":
      return dispatchReadResource(params, context);
    case "prompts":
      return dispatchPrompts(params, context);
    case "get-prompt":
      return dispatchGetPrompt(params, context);
    case "read-result":
      return readResult(ready, params);
    case "status":
      return present(ready, proxy.executeStatus(ready));
  }
}

function readResult(ready: McpExtensionState, params: GatewayArguments): Promise<GatewayResult> {
  return readMcpResult(
    {
      ref: required(params.ref, params.action, "ref"),
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(params.fields ? { fields: params.fields } : {}),
      ...(params.offset !== undefined ? { offset: params.offset } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.format !== undefined ? { format: params.format } : {}),
      ...(params.readAll !== undefined ? { readAll: params.readAll } : {}),
    },
    resolveMcpOutputGuardOptions(ready.config.settings, ready.outputDirectory),
  );
}

async function beforeGateway(
  host: McpAdapterHost,
  hook: McpAdapterOptions["beforeExecute"],
  call: {
    id: string;
    ctx: ExtensionContext;
    action: GatewayArguments["action"];
    signal: AbortSignal | undefined;
  },
): Promise<void> {
  if (!hook || call.action === "call" || call.action === "read-resource") {
    return;
  }
  throwIfAborted(call.signal);
  const ctx = cloneHostContext(call.ctx, { signal: call.signal });
  if (host.owner) {
    await abortable(
      host.owner.runCallback("beforeExecute", () => hook(call.id, ctx)),
      call.signal,
    );
  } else {
    await abortable(hook(call.id, ctx), call.signal);
  }
}

function formatGatewayResult(params: GatewayArguments, result: GatewayResult): GatewayResult {
  return params.action === "call" && params.format === "structured"
    ? withMcpScriptOutput(result)
    : result;
}

async function prepareGatewayState(
  host: McpAdapterHost,
  options: McpAdapterOptions,
  input: {
    id: string;
    action: GatewayArguments["action"];
    signal: AbortSignal | undefined;
    ctx: ExtensionContext;
  },
): ReturnType<McpAdapterHost["getToolState"]> {
  const { ctx } = input;
  const owner = host.owner;
  if (ownerInactive(owner)) {
    const failure = await storedInitFailure(host, owner, input.signal);
    if (failure) {
      return failure;
    }
    owner.throwIfInactive();
  }
  const signal = combineAbortSignals(input.signal, owner?.signal);
  try {
    await beforeGateway(host, options.beforeExecute, {
      id: input.id,
      ctx,
      action: input.action,
      signal,
    });
    owner?.throwIfInactive();
    await abortable(host.syncWorkingDirectory(ctx, signal), signal);
    owner?.throwIfInactive();
    if (owner && owner !== host.owner) {
      throw new Error("MCP session replaced");
    }
    return await host.getToolState(signal);
  } catch (error) {
    const failure =
      error instanceof Error ? error : new Error("MCP gateway operation failed", { cause: error });
    return await handleGatewayFailure(host, owner, input.signal, failure);
  }
}

function ownerInactive(owner: McpRuntimeOwner | null): owner is McpRuntimeOwner {
  return owner !== null && !owner.isActive();
}

async function handleGatewayFailure(
  host: McpAdapterHost,
  owner: McpRuntimeOwner | null,
  signal: AbortSignal | undefined,
  error: Error,
): Promise<GatewayToolState> {
  if (signal?.aborted === true) {
    throw error;
  }
  if (owner && owner !== host.owner) {
    throw new Error("MCP session replaced", { cause: error });
  }
  if (ownerInactive(owner)) {
    const failure = await storedInitFailure(host, owner, signal);
    if (failure) {
      return failure;
    }
  }
  throw error;
}

async function storedInitFailure(
  host: McpAdapterHost,
  owner: McpRuntimeOwner | null,
  signal: AbortSignal | undefined,
): Promise<GatewayToolState | undefined> {
  if (owner !== host.owner) {
    throw new Error("MCP session replaced");
  }
  signal?.throwIfAborted();
  const ready = await host.getToolState(signal);
  if (owner !== host.owner) {
    throw new Error("MCP session replaced");
  }
  signal?.throwIfAborted();
  return "content" in ready && ready.details.error === "init_failed" ? ready : undefined;
}

export async function executeGateway(
  pi: ExtensionAPI,
  host: McpAdapterHost,
  options: McpAdapterOptions,
  [toolCallId, rawParams, signal, onUpdate, rawCtx]: HostToolArguments<Record<string, unknown>>,
): Promise<GatewayResult> {
  throwIfAborted(signal);
  const ctx = withResolvedExecutionCwd(pi, rawCtx);
  const params = parseGatewayArguments(prepareGatewayArguments(rawParams));
  if (params.action !== "call") {
    const target = normalizeServerTarget(params.server);
    if (target === undefined) {
      delete params.server;
    } else {
      params.server = target;
    }
  }
  const ready = await prepareGatewayState(host, options, {
    id: toolCallId,
    action: params.action,
    signal,
    ctx,
  });
  if ("content" in ready) {
    return formatGatewayResult(params, ready);
  }
  ready.owner.throwIfInactive();
  const beforeExecute = options.beforeExecute;
  const beforeDispatch = beforeExecute
    ? (callSignal: AbortSignal | undefined, operation: McpOperationContext) =>
        beforeExecute(toolCallId, cloneHostContext(ctx, { signal: callSignal }), operation)
    : undefined;
  const result = await dispatchGateway(params, {
    ready,
    signal,
    onUpdate,
    toolCallId,
    getPiTools: () => pi.getAllTools(),
    beforeDispatch,
    sync: () => {
      if (ready.owner.isActive() && !host.directToolsFrozen) {
        host.syncToolSurface();
      }
    },
  });
  return formatGatewayResult(params, result);
}
