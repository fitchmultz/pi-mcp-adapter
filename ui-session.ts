import { UrlElicitationRequiredError } from "@modelcontextprotocol/client";
import type { McpExtensionState } from "./state.ts";
import type {
  UiHostContext,
  UiSessionMessages,
  UiStreamHostContext,
  UiStreamSummary,
} from "./types.ts";
import { UI_STREAM_HOST_CONTEXT_KEY } from "./ui-stream-types.ts";
import { logger } from "./logger.ts";
import { startUiServer } from "./ui-server.ts";
import type { UiServerHandle } from "./ui-server-contracts.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import type {
  UiSessionRequest,
  UiSessionRuntime,
  UiSessionResultSummary,
  UiSessionViewer,
} from "./ui-session-contracts.ts";
import { createUiStreamIdentity, UiSessionStream } from "./ui-session-stream.ts";
import { UiSessionEvents } from "./ui-session-events.ts";
import {
  closeUiWindow,
  isUiViewerDisabled,
  openUiViewer,
  type UiViewerOpenResult,
} from "./ui-session-viewer.ts";

export type {
  UiSessionRequest,
  UiSessionRuntime,
  UiSessionResultSummary,
  UiSessionViewer,
} from "./ui-session-contracts.ts";

const MAX_COMPLETED_SESSIONS = 10;

interface UiViewerBinding {
  launchError: string | undefined;
  pending: Promise<UiViewerOpenResult> | undefined;
  abort: AbortController;
}

const viewerBindings = new WeakMap<UiServerHandle, UiViewerBinding>();
const activeStreams = new WeakMap<UiServerHandle, UiSessionStream>();

function viewerBinding(handle: UiServerHandle): UiViewerBinding {
  let binding = viewerBindings.get(handle);
  if (binding === undefined) {
    binding = { launchError: undefined, pending: undefined, abort: new AbortController() };
    viewerBindings.set(handle, binding);
  }
  return binding;
}

function abortViewerBinding(handle: UiServerHandle, reason: string): void {
  const binding = viewerBindings.get(handle);
  if (binding !== undefined && !binding.abort.signal.aborted) {
    binding.abort.abort(new Error(reason));
  }
}

function activateStream(handle: UiServerHandle, stream: UiSessionStream): void {
  const previous = activeStreams.get(handle);
  if (previous !== undefined && previous !== stream) {
    previous.supersede();
  }
  activeStreams.set(handle, stream);
}

function viewerErrorFor(handle: UiServerHandle): string | undefined {
  const binding = viewerBindings.get(handle);
  const connection = handle.getViewerConnectionState?.();
  if (connection === "connected") {
    if (binding !== undefined) {
      binding.launchError = undefined;
    }
    return undefined;
  }
  if (binding?.launchError !== undefined) {
    return `Couldn't open the MCP UI viewer: ${binding.launchError}. Open manually: ${handle.url}`;
  }
  if (connection === "disconnected") {
    return `MCP UI viewer disconnected. Reopen: ${handle.url}`;
  }
  return undefined;
}

export function summarizeUiSessionResult(
  uiSession: UiSessionRuntime | null,
): UiSessionResultSummary {
  if (!uiSession) {
    return {
      message: "Interactive UI was unavailable; returning the tool result inline.",
      uiOpen: false,
    };
  }
  if (!uiSession.isActive()) {
    return {
      message: "Interactive UI ended or was replaced; returning the tool result inline.",
      uiOpen: false,
    };
  }
  const viewerError = uiSession.getViewerError?.();
  if (viewerError !== undefined && viewerError !== "") {
    return {
      message: viewerError,
      uiOpen: false,
      uiViewer: uiSession.viewer,
      uiUrl: uiSession.url,
    };
  }
  const hostError = uiSession.getHostError?.();
  if (hostError !== undefined && hostError !== "") {
    return {
      message: `Interactive UI reported an error: ${hostError}`,
      uiOpen: true,
      uiViewer: uiSession.viewer,
      uiUrl: uiSession.url,
    };
  }
  return {
    message: uiSession.reused
      ? "Updated the open UI."
      : "Interactive UI is open. The app can send chat requests; other activity stays in UI history.",
    uiOpen: true,
    uiViewer: uiSession.viewer,
    uiUrl: uiSession.url,
  };
}

function uiStreamHostContext(
  streamMode: UiSessionRequest["streamMode"],
  streamId: string | undefined,
): UiStreamHostContext | undefined {
  if (streamMode === undefined || streamId === undefined) {
    return undefined;
  }
  return {
    mode: streamMode,
    streamId,
    intermediateResultPatches: streamMode === "stream-first",
    partialInput: false,
  };
}

export async function maybeStartUiSession(
  state: McpExtensionState,
  request: UiSessionRequest,
): Promise<UiSessionRuntime | null> {
  const signal =
    combineAbortSignals(state.owner.signal, request.signal) ?? new AbortController().signal;
  throwIfAborted(signal);
  if (isUiViewerDisabled(state, request.serverName)) {
    return null;
  }
  const session = new UiSession(state, request, signal);
  try {
    return await session.start();
  } catch (error) {
    if (error instanceof UrlElicitationRequiredError || isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    logger
      .child({ component: "UiSession", server: request.serverName, tool: request.toolName })
      .error("Failed to start UI session", error instanceof Error ? error : undefined);
    state.ui?.notify(
      `MCP UI unavailable for ${request.toolName} (${request.serverName}): ${message}`,
      "warning",
    );
    return null;
  }
}

/** Owns registration, archival and viewer cleanup for a newly opened session. */
class UiSession {
  private readonly state: McpExtensionState;
  private readonly request: UiSessionRequest;
  private readonly signal: AbortSignal;
  private readonly log: ReturnType<typeof logger.child>;
  private handle: UiServerHandle | undefined;
  private stream: UiSessionStream | undefined;

  constructor(state: McpExtensionState, request: UiSessionRequest, signal: AbortSignal) {
    this.state = state;
    this.request = request;
    this.signal = signal;
    this.log = logger.child({
      component: "UiSession",
      server: request.serverName,
      tool: request.toolName,
    });
  }

  async start(): Promise<UiSessionRuntime | null> {
    throwIfAborted(this.signal);
    const existing = this.state.uiServer;
    const request = this.request;
    if (
      existing &&
      existing.serverName === request.serverName &&
      existing.toolName === request.toolName
    ) {
      return this.reuse(existing);
    }
    return this.open();
  }

  private async reuse(existing: UiServerHandle): Promise<UiSessionRuntime | null> {
    const request = this.request;
    const identity = createUiStreamIdentity(request.streamMode);
    const stream = new UiSessionStream(this.state, request, existing, {
      ...identity,
      reused: true,
    });
    activateStream(existing, stream);
    existing.beginReplayBoundary?.({
      toolArgs: request.streamMode === "stream-first" ? {} : request.toolArgs,
      streamHostContext: uiStreamHostContext(request.streamMode, identity.streamId),
    });
    if (request.streamMode !== "stream-first") {
      existing.sendToolInput(request.toolArgs);
    }
    stream.register();
    try {
      const viewer = await this.ensureViewer(existing);
      throwIfAborted(this.signal);
      if (!stream.isActive()) {
        stream.deactivate();
        return null;
      }
      this.state.owner.throwIfInactive();
      return stream.runtime(viewer, () => viewerErrorFor(existing));
    } catch (error) {
      stream.deactivate();
      if (activeStreams.get(existing) === stream) {
        activeStreams.delete(existing);
      }
      throw error;
    }
  }

  private async ensureViewer(handle: UiServerHandle): Promise<UiSessionViewer> {
    throwIfAborted(this.signal);
    const binding = viewerBinding(handle);
    if (binding.pending !== undefined) {
      return await this.awaitPendingViewer(handle, binding.pending);
    }
    const connection = handle.getViewerConnectionState?.();
    if (connection === "connected") {
      binding.launchError = undefined;
      return handle.viewer ?? "browser";
    }
    // A successful desktop launch can return before the tab attaches to SSE.
    if (binding.launchError === undefined && connection !== "disconnected") {
      return handle.viewer ?? "browser";
    }
    return await this.openViewerForReuse(handle, binding);
  }

  private async awaitPendingViewer(
    handle: UiServerHandle,
    pending: Promise<UiViewerOpenResult>,
  ): Promise<UiSessionViewer> {
    try {
      return (await abortable(pending, this.signal)).viewer;
    } catch (error) {
      if (this.signal.aborted || this.state.uiServer !== handle || !this.state.owner.isActive()) {
        throw error;
      }
      return await this.ensureViewer(handle);
    }
  }

  private async openViewerForReuse(
    handle: UiServerHandle,
    binding: UiViewerBinding,
  ): Promise<UiSessionViewer> {
    closeUiWindow(handle);
    const attachmentsBeforeLaunch = handle.getViewerAttachmentCount?.();
    try {
      const result = await this.launchViewer(handle, attachmentsBeforeLaunch);
      return result.viewer;
    } catch (error) {
      if (!this.signal.aborted) {
        binding.launchError = error instanceof Error ? error.message : String(error);
      }
      throw error;
    }
  }

  private launchViewer(
    handle: UiServerHandle,
    attachmentsBeforeLaunch?: number,
  ): Promise<UiViewerOpenResult> {
    const binding = viewerBinding(handle);
    if (binding.pending !== undefined) {
      return abortable(binding.pending, this.signal);
    }
    const handleSignal =
      combineAbortSignals(this.state.owner.signal, binding.abort.signal) ?? binding.abort.signal;
    const launch = abortable(
      openUiViewer({
        state: this.state,
        request: this.request,
        handle,
        signal: handleSignal,
        isActive: () => {
          if (this.state.uiServer !== handle) {
            abortViewerBinding(handle, "MCP UI session was replaced");
            return false;
          }
          return true;
        },
      }),
      handleSignal,
    )
      .then((result) => {
        binding.launchError = result.launchError;
        handle.viewer = result.viewer;
        if (result.launchError === undefined && attachmentsBeforeLaunch !== undefined) {
          handle.resetViewerConnectionState?.(attachmentsBeforeLaunch);
        }
        return result;
      })
      .finally(() => {
        if (binding.pending === launch) {
          binding.pending = undefined;
        }
      });
    launch.catch(() => undefined);
    binding.pending = launch;
    return abortable(launch, this.signal);
  }

  private async open(): Promise<UiSessionRuntime | null> {
    const state = this.state;
    const request = this.request;
    const resource = await state.uiResourceHandler.readUiResource(
      request.serverName,
      request.uiResourceUri,
      { state, config: state.config, signal: this.signal, onNeedsAuth: request.onNeedsAuth },
    );
    throwIfAborted(this.signal);
    const identity = createUiStreamIdentity(request.streamMode);
    const streamHostContext = uiStreamHostContext(request.streamMode, identity.streamId);
    const hostContext: UiHostContext | undefined =
      streamHostContext !== undefined
        ? { [UI_STREAM_HOST_CONTEXT_KEY]: streamHostContext }
        : undefined;
    const events = new UiSessionEvents(state, request);
    const handle = await startUiServer({
      serverName: request.serverName,
      toolName: request.toolName,
      toolArgs: request.streamMode === "stream-first" ? {} : request.toolArgs,
      resource,
      manager: state.manager,
      config: state.config,
      state,
      consentManager: state.consentManager,
      ...(request.onNeedsAuth ? { onNeedsAuth: request.onNeedsAuth } : {}),
      ...(hostContext !== undefined ? { hostContext } : {}),
      onMessage: (params) => events.message(params, this.handle),
      onComplete: (reason) => this.complete(reason),
    });
    this.handle = handle;
    if (!state.owner.isActive() || this.signal.aborted) {
      handle.close("runtime_owner_stopped");
      throwIfAborted(this.signal);
      throw new Error("MCP UI session became stale before registration");
    }
    // Listener startup yields: replace the slot's current owner only when we can publish ours.
    this.replaceExisting();
    this.state.pendingUiModelContext = undefined;
    const stream = new UiSessionStream(state, request, handle, { ...identity, reused: false });
    this.stream = stream;
    activateStream(handle, stream);
    stream.register();
    this.state.uiServer = handle;
    try {
      const viewer = await this.launchViewer(handle);
      throwIfAborted(this.signal);
      if (!stream.isActive()) {
        return null;
      }
      state.owner.throwIfInactive();
      return stream.runtime(viewer.viewer, () => viewerErrorFor(handle));
    } catch (error) {
      stream.deactivate();
      if (!stream.isSuperseded()) {
        try {
          handle.close("viewer_failed");
        } finally {
          abortViewerBinding(handle, "UI viewer launch failed");
          if (state.uiServer === handle) {
            state.uiServer = null;
            closeUiWindow(handle);
          }
        }
      }
      throw error;
    }
  }

  private replaceExisting(): void {
    const existing = this.state.uiServer;
    if (existing) {
      abortViewerBinding(existing, "MCP UI session was replaced");
      existing.close("replaced");
      this.state.uiServer = null;
      closeUiWindow(existing);
    }
  }

  private retainPendingModelContext(handle: UiServerHandle, reason: string): void {
    if (reason === "replaced") {
      return;
    }
    const pendingContext = handle.takeModelContext();
    if (pendingContext) {
      this.state.pendingUiModelContext = {
        serverName: handle.serverName,
        toolName: handle.toolName,
        context: pendingContext,
      };
    }
  }

  private complete(reason: string): void {
    this.stream?.deactivate();
    const handle = this.handle;
    if (handle) {
      activeStreams.get(handle)?.deactivate();
      activeStreams.delete(handle);
      abortViewerBinding(handle, "UI session is closed");
    }
    if (!handle || this.state.uiServer !== handle) {
      return;
    }
    this.retainPendingModelContext(handle, reason);
    const messages = handle.getSessionMessages();
    const stream = handle.getStreamSummary();
    if (hasSessionContent(messages, stream)) {
      this.state.completedUiSessions.push({
        serverName: handle.serverName,
        toolName: handle.toolName,
        completedAt: new Date(),
        reason,
        messages,
        ...(stream !== undefined ? { stream } : {}),
      });
      while (this.state.completedUiSessions.length > MAX_COMPLETED_SESSIONS) {
        this.state.completedUiSessions.shift();
      }
      this.log.debug("Session completed", {
        reason,
        prompts: messages.historyCount ?? messages.prompts.length,
        intents: messages.intents.length,
        notifications: messages.notifications.length,
        contexts: messages.contexts.length,
        streamFrames: stream?.frames ?? 0,
      });
    }
    this.state.uiServer = null;
    closeUiWindow(handle);
  }
}

function hasSessionContent(
  messages: UiSessionMessages,
  stream: UiStreamSummary | undefined,
): boolean {
  return (
    Boolean(messages.historyCount) ||
    messages.prompts.length > 0 ||
    messages.intents.length > 0 ||
    messages.notifications.length > 0 ||
    messages.contexts.length > 0 ||
    Boolean(stream)
  );
}
