import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { GetPromptResult } from "@modelcontextprotocol/client";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type ContentBlock, type PromptMetadata } from "./types.ts";
import { buildCommandDescription } from "./prompt-catalog.ts";
export { resolveCachedPrompts } from "./prompt-catalog.ts";
import { logger, writeTerminalError } from "./logger.ts";
import type { PreparedMcpConnection } from "./proxy-connection.ts";
import { parsePromptArgs, resolvePromptArgs } from "./prompt-args.ts";
import { formatPromptContent } from "./prompt-content.ts";
import { createPromptArgumentCompleter } from "./prompt-completions.ts";
import { isAbortError, isSessionCancellation } from "./runtime-owner.ts";
import { sanitizeTerminalText } from "./utils.ts";

export { parsePromptArgs, resolvePromptArgs, type ResolvedPromptArgs } from "./prompt-args.ts";
export { formatPromptContent, formatPromptResult } from "./prompt-content.ts";

export interface PromptInputContent {
  readonly text: string;
  readonly images?: ImageContent[];
}

function contextHasModel(ctx: ExtensionCommandContext): boolean {
  try {
    return ctx.model !== undefined;
  } catch {
    return false;
  }
}

function waitForPrintPromptTurn(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  ownerSignal: AbortSignal | undefined,
  deliver: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stage: "input" | "turn" | "settle" | "done" = "input";
    let turnStarted = false;
    let inputCheck: ReturnType<typeof setImmediate> | undefined;
    let startCheck: ReturnType<typeof setImmediate> | undefined;
    const unsubscribers: Array<() => void> = [];

    function cleanup(): void {
      if (inputCheck !== undefined) {
        clearImmediate(inputCheck);
        inputCheck = undefined;
      }
      if (startCheck !== undefined) {
        clearImmediate(startCheck);
        startCheck = undefined;
      }
      for (const unsubscribe of unsubscribers.splice(0)) {
        unsubscribe();
      }
      ownerSignal?.removeEventListener("abort", onAbort);
    }
    function finish(): void {
      if (stage === "done") {
        return;
      }
      stage = "done";
      cleanup();
      resolve();
    }
    function onAbort(): void {
      finish();
    }

    unsubscribers.push(
      pi.on("input", (event) => {
        if (stage !== "input" || event.source !== "extension") {
          return;
        }
        if (!contextHasModel(ctx)) {
          finish();
          return;
        }
        stage = "turn";
        // A real Pi run starts after the async prompt preflight. If it never starts
        // (preflight failed or another input handler handled it), do not wait forever.
        startCheck = setImmediate(() => {
          startCheck = undefined;
          if (stage !== "turn" || turnStarted) {
            return;
          }
          try {
            if (ctx.isIdle()) {
              finish();
            }
          } catch {
            finish();
          }
        });
      }),
      pi.on("before_agent_start", () => {
        if (stage === "turn") {
          turnStarted = true;
        }
      }),
      pi.on("agent_start", () => {
        if (stage === "turn") {
          turnStarted = true;
        }
      }),
      pi.on("agent_end", () => {
        if (stage !== "turn") {
          return;
        }
        stage = "settle";
        let idle: Promise<void>;
        try {
          idle = ctx.waitForIdle();
        } catch {
          finish();
          return;
        }
        void Promise.resolve(idle).then(finish, finish);
      }),
      pi.on("session_start", finish),
      pi.on("session_shutdown", finish),
    );
    if (ownerSignal !== undefined) {
      ownerSignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      deliver();
    } catch (error) {
      cleanup();
      stage = "done";
      reject(error);
      return;
    }
    if (ownerSignal?.aborted === true) {
      finish();
      return;
    }
    // Mocked sendUserMessage callers never emit `input`; resolve without a timeout.
    inputCheck = setImmediate(() => {
      inputCheck = undefined;
      if (stage === "input") {
        finish();
      }
    });
  });
}

function resolveActivePromptTarget(
  state: McpExtensionState,
  metadata: PromptMetadata,
  resolveActive: (() => PromptMetadata | undefined) | undefined,
  ctx: ExtensionContext,
): PromptMetadata | undefined {
  const active = resolveActive ? resolveActive() : metadata;
  if (!active) {
    notifyPromptError(
      ctx,
      `MCP prompt "/${metadata.commandName}" is no longer available in the current workspace.`,
    );
    return undefined;
  }
  const definition = state.config.mcpServers[active.serverName];
  if (!definition || isServerDisabled(definition)) {
    notifyPromptError(
      ctx,
      `MCP prompt "${active.originalName}" is no longer configured. Run /mcp reconnect to refresh.`,
    );
    return undefined;
  }
  return active;
}

export function createPromptCommand(
  pi: ExtensionAPI,
  getState: () => McpExtensionState | null,
  metadata: PromptMetadata,
  resolveActive?: () => PromptMetadata | undefined,
): Pick<RegisteredCommand, "getArgumentCompletions"> & {
  description: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  buildInput: (
    args: string,
    ctx: ExtensionContext,
    attachedImages: readonly ImageContent[] | undefined,
  ) => Promise<PromptInputContent | undefined>;
} {
  const fetchContent = async (
    args: string,
    ctx: ExtensionContext,
  ): Promise<ContentBlock[] | undefined> => {
    const state = getState();
    if (!state) {
      notifyPromptError(ctx, "MCP not initialized");
      return undefined;
    }
    const active = resolveActivePromptTarget(state, metadata, resolveActive, ctx);
    if (!active) {
      return undefined;
    }
    const { prepareMcpConnection } = await import("./proxy-connection.ts");
    const prepared = await prepareMcpConnection(state, active.serverName, ctx.signal);
    if (prepared.error) {
      notifyConnectionFailure(state, active.serverName, prepared, ctx);
      return undefined;
    }
    const resolved = preparePromptArguments(state, active, args, ctx);
    if (!resolved) {
      return undefined;
    }
    const result = await fetchPrompt(state, resolved.live, resolved.args, {
      ctx,
      recoverAuthConnection: prepared.recoverAuthConnection,
    });
    if (!result) {
      return undefined;
    }
    const content = formatPromptContent(result);
    if (content.length === 0) {
      notifyEmptyPromptContent(ctx, resolved.live);
      return undefined;
    }
    return content;
  };
  return {
    description: buildCommandDescription(metadata),
    getArgumentCompletions: createPromptArgumentCompleter(getState, metadata),
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const content = await fetchContent(args, ctx);
      if (!content) {
        return;
      }
      if (ctx.mode === "print") {
        const ownerSignal = getState()?.owner.signal;
        await waitForPrintPromptTurn(pi, ctx, ownerSignal, () => {
          deliverPromptContent(pi, content);
        });
        return;
      }
      deliverPromptContent(pi, content);
    },
    buildInput: async (args, ctx, attachedImages) => {
      const content = await fetchContent(args, ctx);
      if (!content) {
        return;
      }
      return formatPromptInput(content, attachedImages);
    },
  };
}

function formatPromptInput(
  content: readonly ContentBlock[],
  attachedImages: readonly ImageContent[] | undefined,
): PromptInputContent {
  const text: string[] = [];
  const images: ImageContent[] = [...(attachedImages ?? [])];
  for (const block of content) {
    if (block.type === "text") {
      text.push(block.text);
      continue;
    }
    images.push(block);
  }
  return { text: text.join("\n"), ...(images.length > 0 ? { images } : {}) };
}

function deliverPromptContent(pi: ExtensionAPI, content: ContentBlock[]): void {
  if (content.length === 1 && content[0]?.type === "text") {
    pi.sendUserMessage(content[0].text);
    return;
  }
  pi.sendUserMessage(content);
}

function notifyEmptyPromptContent(ctx: ExtensionContext, metadata: PromptMetadata): void {
  const message = `MCP prompt "${metadata.originalName}" returned no text content.`;
  if (ctx.hasUI) {
    ctx.ui.notify(message, "warning");
    return;
  }
  writeTerminalError(sanitizeTerminalText(message));
}

function notifyPromptError(ctx: ExtensionContext, message: string): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, "error");
    return;
  }
  writeTerminalError(sanitizeTerminalText(message));
}

function notifyConnectionFailure(
  state: McpExtensionState,
  serverName: string,
  prepared: Extract<PreparedMcpConnection, { error: unknown }>,
  ctx: ExtensionContext,
): void {
  const errorCode = prepared.error.details.error;
  if (errorCode === "auth_required") {
    const message =
      state.config.settings?.autoAuth === true && typeof prepared.error.details.message === "string"
        ? prepared.error.details.message
        : `MCP server "${serverName}" needs authentication. Run /mcp-auth ${serverName}.`;
    notifyPromptError(ctx, message);
    return;
  }
  const message = `MCP server "${serverName}" is not available. Run /mcp reconnect ${serverName}.`;
  notifyPromptError(ctx, message);
}

function advertisedPrompt(
  state: McpExtensionState,
  metadata: PromptMetadata,
  ctx: ExtensionContext,
): PromptMetadata | undefined {
  const live = findLivePromptMetadata(state, metadata.serverName, metadata.originalName);
  if (state.promptMetadataLive.has(metadata.serverName) && !live) {
    notifyPromptError(
      ctx,
      `MCP prompt "${metadata.originalName}" is no longer advertised by server "${metadata.serverName}". Run /mcp reconnect to refresh.`,
    );
    return undefined;
  }
  return live ?? metadata;
}

function preparePromptArguments(
  state: McpExtensionState,
  metadata: PromptMetadata,
  args: string,
  ctx: ExtensionContext,
): { live: PromptMetadata; args: Record<string, string> } | undefined {
  const live = advertisedPrompt(state, metadata, ctx);
  if (!live) {
    return undefined;
  }
  const resolved = resolvePromptArgs(live, parsePromptArgs(args));
  if (!resolved.ok) {
    notifyPromptError(ctx, resolved.error ?? "Invalid prompt arguments");
    return undefined;
  }
  if (!state.config.mcpServers[metadata.serverName]) {
    notifyPromptError(
      ctx,
      `MCP prompt "${live.originalName}" is no longer configured. Run /mcp reconnect to refresh.`,
    );
    return undefined;
  }
  return { live, args: resolved.args ?? {} };
}

async function fetchPrompt(
  state: McpExtensionState,
  metadata: PromptMetadata,
  args: Record<string, string>,
  options: {
    ctx: ExtensionContext;
    recoverAuthConnection: Extract<
      PreparedMcpConnection,
      { connection: unknown }
    >["recoverAuthConnection"];
  },
): Promise<GetPromptResult | undefined> {
  const { ctx, recoverAuthConnection } = options;
  try {
    const { fetchPromptWithRecovery } = await import("./prompt-tools.ts");
    return await fetchPromptWithRecovery(state, {
      serverName: metadata.serverName,
      promptName: metadata.originalName,
      args,
      signal: ctx.signal,
      recoverAuthConnection,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `MCP prompt "${metadata.originalName}" on ${metadata.serverName} failed: ${message}`,
    );
    if (
      !state.owner.isActive() ||
      isSessionCancellation(error) ||
      isAbortError(error, state.owner.signal) ||
      ctx.signal?.aborted === true
    ) {
      return undefined;
    }
    notifyPromptError(ctx, `MCP prompt "${metadata.originalName}" failed: ${message}`);
    return undefined;
  }
}

function findLivePromptMetadata(
  state: McpExtensionState,
  serverName: string,
  originalName: string,
): PromptMetadata | undefined {
  return state.promptMetadata.get(serverName)?.find((p) => p.originalName === originalName);
}
