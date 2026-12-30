import type {
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import type { McpExtensionState, McpInitializationOptions } from "./state.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import type { McpConfig } from "./types.ts";
import { publishMcpStatusShutdown } from "./mcp-status.ts";
import { shutdownOAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { ReloadedServerSkills } from "./mcp-skills.ts";
import { completeSessionShutdownReloadSkills } from "./mcp-skills-reload.ts";
import { cleanupRuntimeSkills } from "./mcp-skills-store.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import { writeTerminalError } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";

/** Owns the final UI handle release and persistence/transport teardown for a state. */
export class McpStateCleanup {
  private readonly state: McpExtensionState;

  constructor(state: McpExtensionState) {
    this.state = state;
  }

  closeUiServer(reason: string): void {
    try {
      this.state.uiServer?.close(reason);
    } finally {
      this.state.uiServer = null;
      this.state.pendingUiModelContext = undefined;
    }
  }

  async stop(
    reason: string,
    flush: ((state: McpExtensionState) => void) | undefined,
    { publishStatus = true }: { publishStatus?: boolean } = {},
  ): Promise<void> {
    const failures: unknown[] = [];
    if (publishStatus) {
      try {
        publishMcpStatusShutdown(this.state.statusEvents);
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      this.closeUiServer(reason);
    } catch (error) {
      failures.push(error);
    }
    try {
      // Snapshot live connections before owner cleanup can retire them.
      flush?.(this.state);
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.state.owner.stop(reason);
    } catch (error) {
      failures.push(error);
    }
    try {
      cleanupRuntimeSkills(this.state);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "MCP state persistence/cleanup failed");
    }
  }
}

export async function stopRuntimeSession(input: {
  readonly events: ExtensionAPI["events"];
  readonly state: McpExtensionState | null;
  readonly owner: McpRuntimeOwner | null;
  readonly oauthRuntime: McpOAuthRuntime | null;
  readonly stateReason: string;
  readonly ownerReason: string;
  readonly flush: ((state: McpExtensionState) => void) | undefined;
  readonly publishStatus?: boolean | undefined;
}): Promise<unknown[]> {
  const publishStatus = input.publishStatus ?? true;
  let stopState: Promise<void>;
  if (input.state) {
    stopState = new McpStateCleanup(input.state).stop(input.stateReason, input.flush, {
      publishStatus,
    });
  } else if (publishStatus) {
    stopState = Promise.resolve().then(() => publishMcpStatusShutdown(input.events));
  } else {
    stopState = Promise.resolve();
  }
  const tasks: Array<Promise<unknown>> = [stopState];
  if (input.owner) {
    tasks.push(input.owner.stop(input.ownerReason));
  }
  if (input.oauthRuntime) {
    tasks.push(shutdownOAuth(input.oauthRuntime));
  }
  const results = await Promise.allSettled(tasks);
  return results.flatMap((result): unknown[] =>
    result.status === "rejected" ? [result.reason] : [],
  );
}

export function logSessionRestartFailures(failures: readonly unknown[]): void {
  for (const error of failures) {
    writeTerminalError(
      `MCP: failed to shut down previous session state: ${formatTerminalError(error)}`,
    );
  }
}

export async function stopPreviousSessionForStart(input: {
  readonly events: ExtensionAPI["events"];
  readonly state: McpExtensionState | null;
  readonly owner: McpRuntimeOwner | null;
  readonly oauthRuntime: McpOAuthRuntime | null;
  readonly flush: ((state: McpExtensionState) => void) | undefined;
}): Promise<void> {
  logSessionRestartFailures(
    await stopRuntimeSession({
      events: input.events,
      state: input.state,
      owner: input.owner,
      oauthRuntime: input.oauthRuntime,
      stateReason: "session_restart",
      ownerReason: "MCP extension session restarted",
      flush: input.flush,
    }),
  );
}

export function buildHostInitOptions(input: {
  readonly programmaticConfig: boolean;
  readonly runtimeConfig: McpConfig;
  readonly configPath: string | undefined;
  readonly options: McpAdapterOptions;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly statusEvents: ExtensionAPI["events"];
  readonly reloadedSkills?: ReloadedServerSkills | undefined;
}): McpInitializationOptions {
  const {
    programmaticConfig,
    runtimeConfig,
    configPath,
    options,
    oauthRuntime,
    statusEvents,
    reloadedSkills,
  } = input;
  return {
    ...(programmaticConfig ? { config: runtimeConfig } : { resolvedConfig: runtimeConfig }),
    ...(configPath !== undefined ? { configPath } : {}),
    ...(options.outputDirectory !== undefined ? { outputDirectory: options.outputDirectory } : {}),
    oauthRuntime,
    statusEvents,
    ...(options.onToolCall ? { onToolCall: options.onToolCall } : {}),
    ...(reloadedSkills && reloadedSkills.size > 0 ? { reloadedSkills } : {}),
  };
}

export async function finalizeHostShutdown(input: {
  readonly events: ExtensionAPI["events"];
  readonly state: McpExtensionState | null;
  readonly owner: McpRuntimeOwner | null;
  readonly oauthRuntime: McpOAuthRuntime | null;
  readonly flush: ((state: McpExtensionState) => void) | undefined;
  readonly publishStatus?: boolean | undefined;
}): Promise<void> {
  const failures = await stopRuntimeSession({
    ...input,
    stateReason: "session_shutdown",
    ownerReason: "MCP extension session shutdown",
  });
  if (failures.length > 0) {
    throw new AggregateError(failures, "MCP session shutdown persistence/cleanup failed");
  }
}

export async function finalizeRuntimeShutdown(input: {
  readonly events: ExtensionAPI["events"];
  readonly event: SessionShutdownEvent | undefined;
  readonly ctx: ExtensionContext | undefined;
  readonly sessionManager: ExtensionContext["sessionManager"] | undefined;
  readonly state: McpExtensionState | null;
  readonly owner: McpRuntimeOwner | null;
  readonly oauthRuntime: McpOAuthRuntime | null;
  readonly flush: ((state: McpExtensionState) => void) | undefined;
  readonly publishStatus?: boolean | undefined;
}): Promise<void> {
  try {
    completeSessionShutdownReloadSkills(input.event, input.ctx, input.sessionManager, input.state);
  } catch (error) {
    try {
      await finalizeHostShutdown(input);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "MCP runtime shutdown failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
  await finalizeHostShutdown(input);
}

export async function stopStaleInitState(
  state: McpExtensionState,
  flush: ((state: McpExtensionState) => void) | undefined,
): Promise<void> {
  try {
    await new McpStateCleanup(state).stop("stale_session_start", flush, { publishStatus: false });
  } catch (error) {
    writeTerminalError(
      `MCP: failed to clean stale initialization state: ${formatTerminalError(error)}`,
    );
  }
}

export async function stopRejectedInitialization(
  owner: McpRuntimeOwner,
  oauthRuntime: McpOAuthRuntime,
): Promise<void> {
  const results = await Promise.allSettled([
    owner.stop("MCP initialization failed"),
    shutdownOAuth(oauthRuntime),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      writeTerminalError(
        `MCP: failed to clean rejected initialization: ${formatTerminalError(result.reason)}`,
      );
    }
  }
}
