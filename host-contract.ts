import { basename, dirname, isAbsolute } from "node:path";
import {
  getAgentDir,
  ProjectTrustStore,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TUnsafe } from "typebox";
import type { McpExtensionState } from "./state.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpConfig } from "./types.ts";
import type { WorkingSessionReadiness, WorkingSessionSaveEvent } from "./host-working-session.ts";
import { samePath } from "./config-paths.ts";
import { asObjectRecord } from "./mcp-output-values.ts";

export interface LiveServerToggleResult {
  readonly applied: boolean;
  readonly outcome?: "disabled" | "connected" | "needs-auth" | "failed";
  readonly toolCount?: number;
  readonly errorMessage?: string;
}

export interface McpAdapterHost {
  readonly state: McpExtensionState | null;
  readonly owner: McpRuntimeOwner | null;
  readonly initPromise: Promise<McpExtensionState> | null;
  readonly config: McpConfig;
  readonly configPath: string | undefined;
  readonly programmaticConfig: boolean;
  readonly directToolsFrozen: boolean;
  syncToolSurface: () => void;
  isActiveHost?: (sessionManager?: ExtensionContext["sessionManager"]) => boolean;
  consumePendingSkillReload?: () => boolean;
  applyDirectToolConfigChanges: (changes: Map<string, true | string[] | false>) => void;
  setServerDisabled: (
    serverName: string,
    disabled: boolean,
    ctx: ExtensionContext,
  ) => Promise<LiveServerToggleResult>;
  syncWorkingDirectory: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<ExtensionContext>;
  ensureCommandState: (
    owner: McpRuntimeOwner | null,
    ctx: ExtensionContext,
  ) => Promise<McpExtensionState | null>;
  getToolState: (signal?: AbortSignal) => Promise<
    | McpExtensionState
    | {
        content: Array<{ type: "text"; text: string }>;
        details: { error: string; message?: string; timeoutMs?: number };
        isError?: boolean;
      }
  >;
}

export type HostToolExecute<Params> = ToolDefinition<
  TUnsafe<Params>,
  Record<string, unknown>,
  unknown
>["execute"];

export type HostToolArguments<Params> = Parameters<HostToolExecute<Params>>;
export interface WorkingSessionEventHost {
  readonly on: (
    event: "working_session_save",
    handler: (
      event: WorkingSessionSaveEvent,
      ctx: ExtensionContext,
    ) => Promise<WorkingSessionReadiness | undefined> | WorkingSessionReadiness | undefined,
  ) => () => void;
}

export function supportsWorkingSessionSave(
  pi: Partial<Pick<ExtensionAPI, "on">>,
): pi is Partial<Pick<ExtensionAPI, "on">> & WorkingSessionEventHost {
  return typeof pi.on === "function";
}

export const CLAIM_HOST_EVENT = "fitch-mcp-adapter/claim-host/v1";
const BUILTIN_MCP_EXTENSION_PATH = "builtin:mcp";
const MCP_COMMAND_NAME_PATTERN = /^mcp(?::\d+)?$/;
export const RESOLVE_EXECUTION_CWD_EVENT = "pi-change-working-dir:resolve-execution-cwd";
const executionCwdSnapshot = Symbol("executionCwdSnapshot");

/** A runner can be invalidated without session_shutdown (e.g. SDK session.dispose()).
 * On both Pi hosts getFlag only checks the runtime and reads local maps. Probe that
 * guard, not a captured ctx getter or UI call: live UI errors must still propagate. */
export function isPiRuntimeActive(pi: ExtensionAPI): boolean {
  try {
    pi.getFlag("mcp-config");
    return true;
  } catch {
    return false;
  }
}

function parseExecutionCwdResult(result: unknown, defaultCwd: string): string {
  const reply = asObjectRecord(result);
  const error = reply?.["error"];
  if (error instanceof Error) {
    throw error;
  }
  if (error !== undefined) {
    throw new Error(
      typeof error === "string" ? error : "Could not resolve the execution directory",
    );
  }
  const cwd = reply?.["cwd"];
  return typeof cwd === "string" && isAbsolute(cwd) && !cwd.includes("\0") ? cwd : defaultCwd;
}

function resolveExecutionCwd(
  pi: Partial<Pick<ExtensionAPI, "events">> | undefined,
  ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
): string {
  const events = pi?.events;
  if (typeof events?.emit !== "function") {
    return ctx.cwd;
  }
  const request: { sessionManager: unknown; result?: unknown } = {
    sessionManager: ctx.sessionManager,
  };
  events.emit(RESOLVE_EXECUTION_CWD_EVENT, request);
  return parseExecutionCwdResult(request.result, ctx.cwd);
}

function sessionAgentDir(ctx: ExtensionContext): string {
  // createAgentSession uses <agentDir>/sessions/--encoded-cwd-- unless storage is overridden.
  const dir = ctx.sessionManager.getSessionDir();
  if (isAbsolute(dir) && basename(dirname(dir)) === "sessions") {
    const encoded = ctx.sessionManager
      .getCwd()
      .replace(/^[/\\]/, "")
      .replace(/[/\\:]/g, "-");
    if (basename(dir) === `--${encoded}--`) {
      return dirname(dirname(dir));
    }
  }
  return getAgentDir();
}

/** Resolve directory and project trust once for this invocation, including during reconciliation. */
export function withResolvedExecutionCwd<T extends ExtensionContext>(
  pi: Partial<Pick<ExtensionAPI, "events" | "getSettings">> | undefined,
  ctx: T,
): T {
  if (executionCwdSnapshot in ctx) {
    return ctx;
  }
  const cwd = resolveExecutionCwd(pi, ctx);
  const projectTrusted = samePath(cwd, ctx.cwd)
    ? ctx.isProjectTrusted()
    : (new ProjectTrustStore(sessionAgentDir(ctx)).get(cwd) ??
      pi?.getSettings?.().defaultProjectTrust === "always");
  // Copy descriptors without reading getters. On Fitch Pi, reading executionCwd
  // would emit another request, so use this invocation's snapshot for it too.
  return defineContextProperties(ctx, {
    cwd: { value: cwd, enumerable: true },
    ...("executionCwd" in ctx ? { executionCwd: { value: cwd, enumerable: true } } : {}),
    isProjectTrusted: { value: () => projectTrusted, enumerable: true },
    [executionCwdSnapshot]: { value: true, enumerable: true },
  });
}

type ContextValues = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "ui" | "signal"> & {
  executionCwd: string;
  [executionCwdSnapshot]: true;
};

type ContextDescriptors = {
  [K in keyof ContextValues]?: TypedPropertyDescriptor<ContextValues[K]>;
};

function defineContextProperties<T extends ExtensionContext>(
  ctx: T,
  overrides: ContextDescriptors,
): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-032: defineProperties preserves the native context's own descriptors, but its return type only describes the empty target.
  return Object.defineProperties(
    {},
    { ...Object.getOwnPropertyDescriptors(ctx), ...overrides },
  ) as T;
}

type ContextOverrides = {
  readonly ui?: ExtensionContext["ui"];
  readonly signal?: ExtensionContext["signal"];
};

/** Copy the context's own properties without reading Pi's guarded getters. */
export function cloneHostContext(
  ctx: ExtensionContext,
  overrides: ContextOverrides,
): ExtensionContext {
  const descriptors: ContextDescriptors = {};
  if ("ui" in overrides) {
    descriptors["ui"] = {
      value: overrides.ui,
      enumerable: true,
      configurable: true,
      writable: true,
    };
  }
  if ("signal" in overrides) {
    descriptors["signal"] = {
      value: overrides.signal,
      enumerable: true,
      configurable: true,
      writable: true,
    };
  }
  return defineContextProperties(ctx, descriptors);
}

/**
 * Detect whether another Pi MCP extension (either `builtin:mcp` or an inline
 * SDK `createMcpExtension()` factory) is coexisting alongside this adapter.
 * In the Pi CLI, `builtin:mcp` is `replaceable: true` and yields automatically
 * to the adapter; in SDK hosts that add `createMcpExtension()` directly, both
 * extensions load and produce two `/mcp` extension commands (`mcp:1`, `mcp:2`).
 * When another MCP extension is active, the adapter skips `<project>/.pi/mcp.json`
 * so configured servers are never started twice.
 */
export function isBuiltinMcpActive(pi: Pick<ExtensionAPI, "getCommands"> | undefined): boolean {
  if (typeof pi?.getCommands !== "function") {
    return false;
  }
  const commands = pi.getCommands();
  if (commands.some((command) => command.sourceInfo.path === BUILTIN_MCP_EXTENSION_PATH)) {
    return true;
  }
  // Inline factories have no stable package path. Pair the adapter's two commands
  // by owner so a second installation cannot masquerade as native MCP.
  const adapters = new Set(
    commands
      .filter((command) => /^mcp-auth(?::\d+)?$/.test(command.name))
      .map((command) => command.sourceInfo.path),
  );
  const mcpExtensionCommands = commands.filter(
    (command) => command.source === "extension" && MCP_COMMAND_NAME_PATTERN.test(command.name),
  );
  return (
    mcpExtensionCommands.length > 1 &&
    mcpExtensionCommands.some(
      (command) =>
        !adapters.has(command.sourceInfo.path) &&
        !/(?:^|[\\/])pi-mcp-adapter(?:[\\/]|$)/.test(command.sourceInfo.path),
    )
  );
}

export function nativePiConfigOptions(
  pi: Pick<ExtensionAPI, "getCommands"> | undefined,
): { readonly includeNativePi: false } | undefined {
  return isBuiltinMcpActive(pi) ? { includeNativePi: false } : undefined;
}
