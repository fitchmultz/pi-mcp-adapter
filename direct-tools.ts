import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TUnsafe } from "typebox";
import type { McpExtensionState } from "./state.ts";
import type { McpAdapterHost } from "./host-contract.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { parseDirectToolSelectors } from "./metadata-cache.ts";
export { getMissingConfiguredDirectToolServers } from "./metadata-cache.ts";
import type { DirectToolSpec, McpAdapterOptions, McpConfig } from "./types.ts";
import { nativeMcpResult } from "./mcp-script-output.ts";
export { buildProxyDescription } from "./gateway-arguments.ts";

export function directToolSelection(
  config: McpConfig,
  serverName: string,
  envOverride?: string[],
): true | string[] | false {
  if (envOverride) {
    const selection = parseDirectToolSelectors(envOverride);
    if (selection.servers.has(serverName)) {
      return true;
    }
    const tools = selection.tools.get(serverName);
    return tools ? [...tools] : false;
  }
  return config.mcpServers[serverName]?.directTools ?? config.settings?.directTools ?? false;
}

type DirectToolExecute = ToolDefinition<
  TUnsafe<Record<string, unknown>>,
  Record<string, unknown>
>["execute"];

type DirectToolExecutorOptions =
  | McpAdapterOptions["beforeExecute"]
  | {
      readonly beforeExecute?: McpAdapterOptions["beforeExecute"] | undefined;
      readonly syncWorkingDirectory?: McpAdapterHost["syncWorkingDirectory"] | undefined;
    };

async function resolveDirectToolState(
  getState: () => McpExtensionState | null,
  getInitPromise: () => Promise<McpExtensionState> | null,
  signal: AbortSignal | undefined,
): Promise<McpExtensionState | ReturnType<typeof nativeMcpResult>> {
  let state = getState();
  const initPromise = getInitPromise();
  if (!state && initPromise) {
    try {
      state = await abortable(initPromise, signal);
    } catch (error) {
      throwIfAborted(signal);
      const message = error instanceof Error ? error.message : String(error);
      return nativeMcpResult({
        content: [{ type: "text" as const, text: `MCP initialization failed: ${message}` }],
        details: { error: "init_failed", message },
      });
    }
  }
  if (!state) {
    return nativeMcpResult({
      content: [{ type: "text" as const, text: "MCP not initialized" }],
      details: { error: "not_initialized" },
    });
  }
  return state;
}

export function createDirectToolExecutor(
  getState: () => McpExtensionState | null,
  getInitPromise: () => Promise<McpExtensionState> | null,
  spec: DirectToolSpec,
  options?: DirectToolExecutorOptions,
): DirectToolExecute {
  const { originalName, serverName, resourceUri } = spec;
  const beforeExecute = typeof options === "function" ? options : options?.beforeExecute;
  const syncWorkingDirectory =
    typeof options === "function" ? undefined : options?.syncWorkingDirectory;
  return async function execute(toolCallId, params, signal, onUpdate, ctx) {
    throwIfAborted(signal);
    const owner = getState()?.owner;
    const resolvedCtx = syncWorkingDirectory
      ? await abortable(syncWorkingDirectory(ctx), signal)
      : ctx;
    owner?.throwIfInactive();
    if (owner && owner !== getState()?.owner) {
      throw new Error("MCP session replaced");
    }
    const ready = await resolveDirectToolState(getState, getInitPromise, signal);
    if ("content" in ready) {
      return ready;
    }

    const { executeCall } = await import("./proxy-call.ts");
    ready.owner.throwIfInactive();
    const result = await executeCall(ready, {
      toolName: originalName,
      args: params,
      serverOverride: serverName,
      signal,
      onUpdate,
      identity: { toolCallId },
      beforeDispatch: beforeExecute
        ? (callSignal, operation) =>
            beforeExecute(toolCallId, { ...resolvedCtx, signal: callSignal }, operation)
        : undefined,
      options: {
        exactOriginalName: true,
        ...((resourceUri ?? "").length > 0 ? { resourceUri } : {}),
      },
    });
    const { mode: _mode, ...details } = result.details;
    return nativeMcpResult(result, details);
  };
}
