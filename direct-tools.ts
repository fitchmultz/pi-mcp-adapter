import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TUnsafe } from "typebox";
import type { McpExtensionState } from "./state.ts";
import { cloneHostContext, type McpAdapterHost } from "./host-contract.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { isAbortError, isSessionCancellation } from "./runtime-owner.ts";
import {
  getMissingConfiguredDirectToolServers,
  parseDirectToolSelectors,
  type MetadataCache,
} from "./metadata-cache.ts";
export { getMissingConfiguredDirectToolServers };
import { parseEnvDirectToolOverride, resolveToolExposure } from "./tool-names.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import type { DirectToolSpec, McpConfig, ServerEntry } from "./types.ts";
import { nativeMcpResult } from "./mcp-script-output.ts";
export { buildProxyDescription } from "./gateway-arguments.ts";

/** Whether a server is still required to discover a selected direct-tool pin. */
export function isMissingDirectToolPin(
  config: McpConfig,
  name: string,
  cache: MetadataCache | null,
  envRaw: string | undefined,
  envDirectToolOverride?: string[],
): boolean {
  if (envRaw === "__none__") {
    return false;
  }
  return getMissingConfiguredDirectToolServers(
    config,
    cache,
    envDirectToolOverride ?? parseEnvDirectToolOverride(envRaw),
  ).includes(name);
}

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

export type DirectToolExposure = "pinned" | "deferred" | "codemode" | "hidden";

/** Resolve a tool's effective exposure from explicit overrides and the server/global selection. */
export function resolveDirectToolExposure(
  toolName: string,
  selection: true | string[] | false,
  definition: Pick<ServerEntry, "toolExposure">,
  envActive: boolean,
): DirectToolExposure {
  const configured = envActive ? undefined : resolveToolExposure(toolName, definition.toolExposure);
  if (configured === "direct") {
    return "pinned";
  }
  if (configured === "hidden") {
    return "hidden";
  }
  if (configured === "codemode" || configured === "deferred") {
    return configured;
  }
  const pinned = selection === true || (Array.isArray(selection) && selection.includes(toolName));
  return pinned ? "pinned" : "deferred";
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
      readonly getFailureMessage?: (() => string | null) | undefined;
    };

function initializationFailureResult(message: string): ReturnType<typeof nativeMcpResult> {
  return nativeMcpResult({
    content: [{ type: "text" as const, text: `MCP initialization failed: ${message}` }],
    details: { error: "init_failed", message },
    isError: true,
  });
}

function isLifecycleCancellation(error: unknown, signal: AbortSignal | undefined): boolean {
  return (
    isAbortError(error, signal) ||
    isSessionCancellation(error) ||
    (error instanceof Error &&
      (error.message === "MCP session replaced during initialization" ||
        error.message === "MCP extension session shutdown" ||
        error.message === "Pi runtime invalidated during MCP startup"))
  );
}

async function resolveDirectToolState(
  getState: () => McpExtensionState | null,
  getInitPromise: () => Promise<McpExtensionState> | null,
  signal: AbortSignal | undefined,
  getFailureMessage: (() => string | null) | undefined,
): Promise<McpExtensionState | ReturnType<typeof nativeMcpResult>> {
  let state = getState();
  const initPromise = getInitPromise();
  if (!state && initPromise) {
    try {
      state = await abortable(initPromise, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (isLifecycleCancellation(error, signal)) {
        throw error;
      }
      const stored = getFailureMessage?.() ?? null;
      const message = stored ?? (error instanceof Error ? error.message : String(error));
      return initializationFailureResult(message);
    }
  }
  if (!state) {
    const failure = getFailureMessage?.() ?? null;
    if (failure !== null) {
      return initializationFailureResult(failure);
    }
    return nativeMcpResult({
      content: [{ type: "text" as const, text: "MCP not initialized" }],
      details: { error: "not_initialized" },
      isError: true,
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
  const getFailureMessage = typeof options === "function" ? undefined : options?.getFailureMessage;
  return async function execute(toolCallId, params, signal, onUpdate, ctx) {
    throwIfAborted(signal);
    const owner = getState()?.owner;
    const resolvedCtx = syncWorkingDirectory
      ? await abortable(syncWorkingDirectory(ctx, signal), signal)
      : ctx;
    owner?.throwIfInactive();
    if (owner && owner !== getState()?.owner) {
      throw new Error("MCP session replaced");
    }
    const ready = await resolveDirectToolState(getState, getInitPromise, signal, getFailureMessage);
    if ("content" in ready) {
      return ready;
    }
    const ensureCurrentState = () => {
      ready.owner.throwIfInactive();
      const current = getState();
      if (ready !== current || ready.owner !== current.owner) {
        throw new Error("MCP session replaced");
      }
    };
    ensureCurrentState();

    const { executeCall } = await import("./proxy-call.ts");
    ensureCurrentState();
    const result = await executeCall(ready, {
      toolName: originalName,
      args: params,
      serverOverride: serverName,
      signal,
      onUpdate,
      identity: { toolCallId },
      beforeDispatch: beforeExecute
        ? (callSignal, operation) =>
            beforeExecute(
              toolCallId,
              cloneHostContext(resolvedCtx, { signal: callSignal }),
              operation,
            )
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
