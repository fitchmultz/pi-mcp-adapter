import type { Client, RequestOptions } from "@modelcontextprotocol/client";
import * as sdk from "@modelcontextprotocol/client";
import type { McpExtensionState } from "./state.ts";
import type { ServerConnection } from "./server-connection.ts";
import {
  type ProxyToolResult,
  type ProxyToolUpdateCallback,
  emitProxyUpdate,
} from "./proxy-result.ts";
import type {
  ToolMetadata,
  McpOperationContext,
  McpToolCallEvent,
  McpToolCallIdentity,
} from "./types.ts";
import type { SessionRecoveryDeps } from "./session-recovery.ts";
import * as recovery from "./session-recovery.ts";
import type * as UiSession from "./ui-session.ts";
import type { UiSessionRuntime } from "./ui-session.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { connectionStderrTail } from "./connection-stdio.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { getConfiguredServer } from "./proxy-auth.ts";
import {
  retainMcpResult,
  resolveMcpOutputGuardOptions,
  formatMcpResultReference,
} from "./mcp-output-guard.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  appendStderrTail,
  createNoProgressBudget,
  expectedParametersHint,
  formatInterruptedTimeoutMessage,
  formatProgressText,
  formatTimeoutMessage,
  guardGenericCallFailure,
  stderrDetails,
  toolCallResult,
  validationSchemaHint,
} from "./proxy-call-result.ts";
/** The part of a tool call that is identical for proxy and direct tools. */
type ToolCallTarget = Pick<
  ToolMetadata,
  "originalName" | "inputSchema" | "annotations" | "resourceUri" | "uiResourceUri" | "uiStreamMode"
>;

interface ToolCallOptions extends McpToolCallIdentity {
  beforeDispatch?: (
    signal: AbortSignal | undefined,
    operation: McpOperationContext,
  ) => Promise<void>;
  /** Spread into every details payload: identity, and `mode` for proxy calls. */
  detailsBase: Record<string, unknown>;
  ownedSignal: AbortSignal | undefined;
  /** Caller-supplied signal for URL elicitation. */
  signal: AbortSignal | undefined;
  onUpdate?: ProxyToolUpdateCallback | undefined;
  recoverAuthConnection: NonNullable<SessionRecoveryDeps["onNeedsAuth"]>;
  authRequiredMessage: () => string;
  autoAuthAttempted: () => boolean;
}

interface CallRequest {
  state: McpExtensionState;
  serverName: string;
  target: ToolCallTarget;
  args: Record<string, unknown> | undefined;
  options: ToolCallOptions;
}
export function runToolCall(request: CallRequest): Promise<ProxyToolResult> {
  return new ToolCallRuntime(request).run();
}
class ToolCallRuntime {
  private uiSession: UiSessionRuntime | null = null;
  private ui: typeof UiSession | undefined;
  private beforeDispatchPending = false;
  private dispatchStarted = false;
  private captureFailure: McpToolCallEvent | undefined;
  private activeConnection: ServerConnection | undefined;
  private readonly configuredOptions: RequestOptions | undefined;
  private readonly callerSignal: AbortSignal;
  private readonly outputGuardOptions: ReturnType<typeof resolveMcpOutputGuardOptions>;
  private readonly identity: McpToolCallIdentity & { server: string; tool: string };
  private readonly request: CallRequest;
  constructor(request: CallRequest) {
    this.request = request;

    const { state, serverName, target, options } = request;
    this.configuredOptions = state.manager.getRequestOptions(serverName, options.ownedSignal);
    this.callerSignal =
      combineAbortSignals(this.configuredOptions?.signal, options.ownedSignal) ??
      state.owner.signal;
    this.outputGuardOptions = resolveMcpOutputGuardOptions(
      state.config.settings,
      state.outputDirectory,
    );
    this.identity = {
      server: serverName,
      tool: target.originalName,
      ...(options.toolCallId !== undefined ? { toolCallId: options.toolCallId } : {}),
    };
  }
  private async capture(event: McpToolCallEvent): Promise<void> {
    const { state } = this.request;
    const callback = state.onToolCall;
    if (!callback) {
      return;
    }
    try {
      await abortable(
        state.owner.runCallback("onToolCall", () => callback(event)),
        event.signal,
      );
      throwIfAborted(event.signal);
    } catch (error) {
      this.captureFailure = event;
      throw error;
    }
  }
  private async prepareUi(): Promise<void> {
    const { state, serverName, target, args, options } = this.request;
    if (
      (target.resourceUri ?? "").length === 0 &&
      target.uiResourceUri !== undefined &&
      target.uiResourceUri.length > 0
    ) {
      const { isUiViewerDisabled } = await import("./ui-session-viewer.ts");
      if (isUiViewerDisabled(state, serverName)) {
        return;
      }
      this.ui = await import("./ui-session.ts");
      throwIfAborted(this.callerSignal);
      this.uiSession = await this.ui.maybeStartUiSession(state, {
        serverName,
        toolName: target.originalName,
        toolArgs: args ?? {},
        uiResourceUri: target.uiResourceUri,
        ...(target.uiStreamMode !== undefined ? { streamMode: target.uiStreamMode } : {}),
        signal: this.callerSignal,
        onNeedsAuth: options.recoverAuthConnection,
      });
    }
  }
  private async prepareOperation(): Promise<Omit<McpOperationContext, "annotationsTrusted">> {
    const { state, serverName, target, args, options } = this.request;
    await this.prepareUi();
    throwIfAborted(this.callerSignal);
    const liveTools = state.manager.getConnection(serverName)?.tools;
    const annotations = liveTools
      ? liveTools.find((tool) => tool.name === target.originalName)?.annotations
      : target.annotations;
    const operation = {
      ...this.identity,
      args: args ?? {},
      ...(annotations !== undefined ? { annotations } : {}),
      ...((target.resourceUri ?? "").length > 0 ? { resourceUri: target.resourceUri } : {}),
    };
    const beforeDispatch = options.beforeDispatch;
    if (beforeDispatch) {
      this.beforeDispatchPending = true;
      await abortable(
        state.owner.runCallback("beforeExecute", () =>
          beforeDispatch(this.callerSignal, {
            ...operation,
            annotationsTrusted:
              getConfiguredServer(state, serverName)?.retryOnTransportFailure === true,
          }),
        ),
        this.callerSignal,
      );
      this.beforeDispatchPending = false;
    }
    throwIfAborted(this.callerSignal);
    return operation;
  }
  private async captureDispatch<T>(
    call: Omit<Extract<McpToolCallEvent, { phase: "before" }>, "phase">,
    dispatch: () => Promise<T>,
  ): Promise<T> {
    await this.capture({ ...call, phase: "before" });
    throwIfAborted(call.signal);
    let result: T;
    try {
      this.dispatchStarted = true;
      result = await dispatch();
    } catch (error) {
      await this.capture({ ...call, phase: "after", error });
      throw error;
    }
    await this.capture({ ...call, phase: "after", result });
    return result;
  }
  private effectiveTimeoutMs(): number {
    return this.configuredOptions?.timeout ?? sdk.DEFAULT_REQUEST_TIMEOUT_MSEC;
  }
  private progressHandler(): NonNullable<RequestOptions["onprogress"]> {
    const { serverName, target, options } = this.request;
    const details =
      (target.resourceUri ?? "").length > 0
        ? { server: serverName, tool: target.originalName, resourceUri: target.resourceUri }
        : { server: serverName, tool: target.originalName };
    return (progress) => {
      emitProxyUpdate(options.onUpdate, formatProgressText(progress), details);
    };
  }
  private requestOptionsFor(
    onprogress: NonNullable<RequestOptions["onprogress"]>,
    signal: AbortSignal = this.callerSignal,
  ): RequestOptions {
    return {
      ...this.configuredOptions,
      signal,
      onprogress,
      resetTimeoutOnProgress: true,
    };
  }
  private dispatchToolCall(
    operation: Omit<McpOperationContext, "annotationsTrusted">,
    deps: SessionRecoveryDeps,
    call: Omit<Extract<McpToolCallEvent, { phase: "before" }>, "phase">,
    onprogress: NonNullable<RequestOptions["onprogress"]>,
  ): Promise<Awaited<ReturnType<Client["callTool"]>>> {
    const { serverName, target, args } = this.request;
    const signal = this.callerSignal;
    let lastConnection: ServerConnection | undefined;
    let attemptStartedAt = Date.now();
    let sawProgress = false;
    return this.captureDispatch(call, () =>
      recovery.trackToolCallOutcome(
        () =>
          recovery.withSessionRecovery<Awaited<ReturnType<Client["callTool"]>>>(
            {
              ...deps,
              retryOnTransportFailure:
                operation.annotations?.readOnlyHint === true ||
                operation.annotations?.idempotentHint === true,
            },
            serverName,
            async (connection) => {
              this.trackConnection(connection);
              const sameConnectionRetry = lastConnection === connection;
              const remainingTimeoutMs =
                sameConnectionRetry && !sawProgress
                  ? Math.max(1, this.effectiveTimeoutMs() - (Date.now() - attemptStartedAt))
                  : undefined;
              if (!sameConnectionRetry || sawProgress) {
                lastConnection = connection;
                attemptStartedAt = Date.now();
                sawProgress = false;
              }
              const budget = createNoProgressBudget(
                signal,
                remainingTimeoutMs,
                () => new sdk.SdkError(sdk.SdkErrorCode.RequestTimeout, "Request timed out"),
                combineAbortSignals,
              );
              const trackedProgress: NonNullable<RequestOptions["onprogress"]> = (progress) => {
                sawProgress = true;
                budget.clear?.();
                onprogress(progress);
              };
              try {
                return await abortable(
                  connection.client.callTool(
                    {
                      name: target.originalName,
                      arguments: args ?? {},
                      _meta: this.uiSession?.requestMeta,
                    },
                    this.requestOptionsFor(trackedProgress, budget.signal),
                  ),
                  budget.signal,
                );
              } finally {
                budget.clear?.();
              }
            },
          ),
        signal,
      ),
    );
  }
  private async dispatch(
    operation: Omit<McpOperationContext, "annotationsTrusted">,
  ): Promise<Record<string, unknown>> {
    const { state, serverName, target, options } = this.request;
    const signal = this.callerSignal;
    const onprogress = this.progressHandler();
    const deps: SessionRecoveryDeps = {
      state,
      manager: state.manager,
      config: state.config,
      signal,
      onNeedsAuth: options.recoverAuthConnection,
    };
    const call = { ...operation, signal };
    const resourceUri = target.resourceUri;
    if (resourceUri !== undefined && resourceUri.length > 0) {
      const requestOptions = this.requestOptionsFor(onprogress);
      return this.captureDispatch(call, () =>
        recovery.withSessionRecovery(deps, serverName, (connection) => {
          this.trackConnection(connection);
          return abortable(
            connection.client.readResource({ uri: resourceUri }, requestOptions),
            signal,
          );
        }),
      );
    }
    const result = await this.dispatchToolCall(operation, deps, call, onprogress);
    this.uiSession?.sendToolResult(result);
    return result;
  }
  private trackConnection(connection: ServerConnection | undefined): void {
    if (connection === this.activeConnection) {
      return;
    }
    const { manager } = this.request.state;
    if (this.activeConnection) {
      manager.decrementInFlight(this.activeConnection);
    }
    this.activeConnection = connection;
    if (connection) {
      manager.incrementInFlight(connection);
    }
  }
  async run(): Promise<ProxyToolResult> {
    const { state, serverName, target, options } = this.request;
    this.trackConnection(state.manager.getConnection(serverName));
    try {
      state.manager.touch(serverName);
      throwIfAborted(this.callerSignal);
      const operation = await this.prepareOperation();
      const result = await this.dispatch(operation);
      return await toolCallResult(result, {
        target,
        uiSummary: this.ui?.summarizeUiSessionResult(this.uiSession),
        detailsBase: options.detailsBase,
        outputGuardOptions: this.outputGuardOptions,
      });
    } catch (error) {
      try {
        if (this.beforeDispatchPending) {
          throw error;
        }
        return await this.failure(error);
      } finally {
        if (!this.dispatchStarted && this.uiSession && !this.uiSession.reused) {
          this.uiSession.close(
            this.beforeDispatchPending ? "before_execute_failed" : "call_not_dispatched",
          );
        }
      }
    } finally {
      if (this.uiSession?.reused === true) {
        this.uiSession.close();
      }
      this.trackConnection(undefined);
      state.manager.touch(serverName);
    }
  }
  private async captureFailureResult(
    error: unknown,
    failure: McpToolCallEvent,
  ): Promise<ProxyToolResult> {
    if ("error" in failure) {
      return this.dispatchFailure(failure.error);
    }
    const { signal: _signal, ...context } = failure;
    const message =
      "result" in context
        ? "MCP outcome capture failed. Use the retained outcome to continue the original work; do not repeat a completed call."
        : "MCP call capture failed before dispatch; the tool did not run. Restore capture before continuing.";
    this.uiSession?.sendToolCancelled(message);
    const retained =
      "result" in context && context.result !== undefined
        ? await retainMcpResult(context.result, {
            ...this.outputGuardOptions,
            enabled: true,
            detailsMaxBytes: 1,
          })
        : {};
    if (
      "result" in context &&
      !fitsDetailsLimit(context.result, this.outputGuardOptions.detailsMaxBytes)
    ) {
      const structuredContent = asObjectRecord(context.result)?.["structuredContent"];
      const recoveryResult = { omitted: true, structuredContent };
      // Keep small structured receipts available even when rendered output spills to disk.
      context.result =
        structuredContent !== undefined &&
        fitsDetailsLimit(recoveryResult, this.outputGuardOptions.detailsMaxBytes)
          ? recoveryResult
          : retained.mcpResult;
    }
    return {
      content: [
        { type: "text", text: message },
        ...(retained.resultRef !== undefined && retained.resultRef.length > 0
          ? [{ type: "text" as const, text: formatMcpResultReference(retained.resultRef) }]
          : []),
      ],
      isError: true,
      details: {
        ...this.request.options.detailsBase,
        ...retained,
        error: isAbortError(error, this.callerSignal) ? "aborted" : "call_capture_failed",
        message,
        recovery: context,
      },
    };
  }
  private cancelled(
    message: string,
    details: Record<string, unknown>,
    isError = false,
  ): ProxyToolResult {
    this.uiSession?.sendToolCancelled(message);
    return {
      content: [{ type: "text", text: message }],
      ...(isError ? { isError: true } : {}),
      details: { ...this.request.options.detailsBase, ...details, message },
    };
  }
  private stderrTailForError(error: unknown): string {
    const { state, serverName } = this.request;
    return connectionStderrTail(
      this.activeConnection ?? state.manager.getConnection(serverName),
      error,
    );
  }
  private isRequestTimeout(error: unknown): boolean {
    if (this.callerSignal.aborted) {
      return false;
    }
    return sdk.SdkError.isInstance(error) && error.code === sdk.SdkErrorCode.RequestTimeout;
  }
  private interruptedFailure(error: unknown): ProxyToolResult {
    const { serverName, target } = this.request;
    const stderrTail = this.stderrTailForError(error);
    const cause = error instanceof Error ? error.cause : undefined;
    const baseMessage =
      this.isRequestTimeout(cause) || this.isRequestTimeout(error)
        ? formatInterruptedTimeoutMessage(
            serverName,
            target.originalName,
            this.effectiveTimeoutMs(),
          )
        : `The outcome of MCP tool "${target.originalName}" on "${serverName}" is unknown after the call was interrupted. Read back the original operation using its saved arguments and provider identity before continuing. Do not blindly repeat the call.`;
    return this.cancelled(
      appendStderrTail(baseMessage, stderrTail),
      {
        error: "ambiguous_outcome",
        recovery: { ...this.identity, action: "readback" },
        ...stderrDetails(stderrTail),
      },
      true,
    );
  }
  private async failure(error: unknown): Promise<ProxyToolResult> {
    if (this.captureFailure) {
      return this.captureFailureResult(error, this.captureFailure);
    }
    return this.dispatchFailure(error);
  }
  private dispatchFailure(error: unknown): ProxyToolResult | Promise<ProxyToolResult> {
    const { options } = this.request;
    if (recovery.isToolTransportFailure(error) || recovery.isInterruptedToolCall(error)) {
      return this.interruptedFailure(error);
    }
    if (error instanceof recovery.SessionRecoveryAuthRequiredError) {
      return this.cancelled(error.authMessage ?? options.authRequiredMessage(), {
        error: "auth_required",
        autoAuthAttempted: options.autoAuthAttempted(),
      });
    }
    if (error instanceof sdk.UrlElicitationRequiredError) {
      return this.urlElicitationFailure(error);
    }
    return this.genericFailure(error);
  }
  private async urlElicitationFailure(
    error: sdk.UrlElicitationRequiredError,
  ): Promise<ProxyToolResult> {
    const { state, serverName, options } = this.request;
    const action = options.signal
      ? await state.manager.handleUrlElicitationRequired(serverName, error, options.signal)
      : await state.manager.handleUrlElicitationRequired(serverName, error);
    const message =
      action === "accept"
        ? "The original MCP tool did not run. Complete the opened browser interaction, then retry the tool."
        : `The URL interaction was ${action === "decline" ? "declined" : "cancelled"}.`;
    this.uiSession?.sendToolCancelled(message);
    return {
      content: [{ type: "text", text: message }],
      details: { ...options.detailsBase, error: "url_elicitation_required", action },
    };
  }
  private async genericFailure(error: unknown): Promise<ProxyToolResult> {
    const timedOut = this.isRequestTimeout(error);
    const rawMessage = error instanceof Error ? error.message : String(error);
    const baseMessage = timedOut
      ? formatTimeoutMessage(
          this.request.serverName,
          this.request.target,
          this.effectiveTimeoutMs(),
        )
      : rawMessage;
    const stderrTail = this.stderrTailForError(error);
    const message = appendStderrTail(baseMessage, stderrTail);
    const invalidParamsCode: number = sdk.ProtocolErrorCode.InvalidParams;
    const isInvalidParams =
      !timedOut &&
      !/output\s*schema/i.test(baseMessage) &&
      error instanceof sdk.ProtocolError &&
      error.code === invalidParamsCode;
    this.uiSession?.sendToolCancelled(message);
    return guardGenericCallFailure({
      message,
      stderrTail,
      aborted: !timedOut && isAbortError(error, this.callerSignal),
      suffix: isInvalidParams ? expectedParametersHint(this.request.target.inputSchema) : "",
      ...(isInvalidParams
        ? { truncationHint: validationSchemaHint(this.request.options.detailsBase) }
        : {}),
      detailsBase: this.request.options.detailsBase,
      outputGuardOptions: this.outputGuardOptions,
    });
  }
}

function fitsDetailsLimit(value: unknown, maxBytes: number | undefined): boolean {
  try {
    const serialized = JSON.stringify(value) as string | undefined;
    return (
      serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= (maxBytes ?? Infinity)
    );
  } catch {
    return false;
  }
}
