import type { McpExtensionState } from "./state.ts";
import {
  type ProxyToolResult,
  type ProxyToolUpdateCallback,
  disabledResult,
  emitProxyUpdate,
} from "./proxy-result.ts";
import type { SessionRecoveryDeps } from "./session-recovery.ts";
import { SessionRecoveryAuthRequiredError } from "./mcp-oauth-runtime.ts";
import type { ServerConnection } from "./server-manager.ts";
import { isServerDisabled, type ServerDefinition } from "./types.ts";
import { attemptAutoAuth, getAuthRequiredMessage, getConfiguredServer } from "./proxy-auth.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { throwIfAborted } from "./abort.ts";
import { formatMcpStatus } from "./utils.ts";
import { connectionStderrTail } from "./connection-stdio.ts";
import { formatFailureSummary } from "./server-status.ts";
import {
  lazyConnect,
  applyConnectionMetadata,
  markKeepAliveAfterConnect,
  getFailureAgeSeconds,
  getFailureRemainingSeconds,
  getFailureMessage,
  updateStatusBar,
  clearFailure,
  recordFailure,
} from "./init-catalog.ts";
import { applyServerMetadata } from "./init-metadata.ts";
import { executeList } from "./proxy-list.ts";

type AuthRecovery = NonNullable<SessionRecoveryDeps["onNeedsAuth"]>;
export type PreparedMcpConnection =
  | {
      error: ProxyToolResult;
      connection?: never;
      recoverAuthConnection?: never;
      autoAuthAttempted?: never;
    }
  | {
      error?: never;
      connection: ServerConnection;
      recoverAuthConnection: AuthRecovery;
      autoAuthAttempted: () => boolean;
    };

class ConnectionAuthRecovery {
  attempted = false;
  readonly onUpdate: ProxyToolUpdateCallback | undefined;
  private readonly state: McpExtensionState;
  private readonly serverName: string;
  private readonly signal: AbortSignal | undefined;
  constructor(
    state: McpExtensionState,
    serverName: string,
    options: {
      signal: AbortSignal | undefined;
      onUpdate: ProxyToolUpdateCallback | undefined;
    },
  ) {
    this.onUpdate = options.onUpdate;
    this.state = state;
    this.serverName = serverName;
    this.signal = options.signal;
  }
  readonly recover: AuthRecovery = async (_name, recoverySignal = this.signal, challenge) => {
    const { state, serverName } = this;
    state.owner.throwIfInactive();
    throwIfAborted(recoverySignal);
    if (!this.isEnabled()) {
      return;
    }
    let current = state.manager.getConnection(serverName);
    if (current?.status === "connected" && current !== challenge?.connection) {
      return current;
    }
    const pickedUp = await this.pickupStoredCredentials(current, recoverySignal);
    state.owner.throwIfInactive();
    throwIfAborted(recoverySignal);
    if (pickedUp) {
      return pickedUp;
    }
    current = state.manager.getConnection(serverName);
    if (!this.attempted) {
      const recovered = await this.authenticate(current, recoverySignal);
      if (recovered) {
        return recovered;
      }
    }
    current = state.manager.getConnection(serverName);
    // Preserve an explicit auth-required state for callers without a challenge.
    // A live connection rejected by recovery must not escape through this fallback.
    return !challenge && current?.status === "needs-auth" && this.isEnabled() ? current : undefined;
  };

  private isEnabled(): boolean {
    const definition = getConfiguredServer(this.state, this.serverName);
    return definition !== undefined && !isServerDisabled(definition);
  }

  private async pickupStoredCredentials(
    current: ServerConnection | undefined,
    recoverySignal: AbortSignal | undefined,
  ): Promise<ServerConnection | undefined> {
    if (current?.status !== "needs-auth") {
      return;
    }
    const definition = getConfiguredServer(this.state, this.serverName);
    if (
      !definition ||
      isServerDisabled(definition) ||
      !(await this.state.manager.hasFreshOAuthCredentials(this.serverName, definition, current))
    ) {
      return;
    }
    const reconnected = await this.reconnect(current, recoverySignal);
    return reconnected?.status === "connected" ? reconnected : undefined;
  }
  private async authenticate(
    current: ServerConnection | undefined,
    recoverySignal: AbortSignal | undefined,
  ): Promise<ServerConnection | undefined> {
    const { state, serverName } = this;
    this.attempted = true;
    const auth = await attemptAutoAuth(state, serverName, recoverySignal, () => {
      emitProxyUpdate(this.onUpdate, `Authenticating with ${serverName}…`, { server: serverName });
    });
    throwIfAborted(recoverySignal);
    state.owner.throwIfInactive();
    if (auth.status === "failed") {
      throw new SessionRecoveryAuthRequiredError(serverName, auth.message);
    }
    if (auth.status === "success") {
      if (current) {
        return this.reconnect(current, recoverySignal);
      }
      if (this.isEnabled()) {
        return this.connectReady(recoverySignal);
      }
    }
    return;
  }
  private async connectReady(
    recoverySignal: AbortSignal | undefined,
  ): Promise<ServerConnection | undefined> {
    const { state, serverName } = this;
    const connected = await lazyConnect(state, serverName, recoverySignal);
    state.owner.throwIfInactive();
    throwIfAborted(recoverySignal);
    if (!connected) {
      return;
    }
    const currentDefinition = getConfiguredServer(state, serverName);
    if (currentDefinition === undefined || isServerDisabled(currentDefinition)) {
      return;
    }
    const connection = state.manager.getConnection(serverName);
    return connection?.status === "connected" ? connection : undefined;
  }

  private async reconnect(
    current: ServerConnection,
    recoverySignal: AbortSignal | undefined,
  ): Promise<ServerConnection | undefined> {
    const { state, serverName } = this;
    state.owner.throwIfInactive();
    throwIfAborted(recoverySignal);
    clearFailure(state, serverName);
    const definition = getConfiguredServer(state, serverName);
    if (!definition || isServerDisabled(definition)) {
      return;
    }
    emitProxyUpdate(this.onUpdate, `Connecting to ${serverName}…`, { server: serverName });
    state.ui?.setStatus("mcp", formatMcpStatus(state.config, `connecting to ${serverName}...`));
    try {
      const fresh = await state.manager.reconnect(serverName, definition, current, recoverySignal);
      state.owner.throwIfInactive();
      throwIfAborted(recoverySignal);
      const currentDefinition = getConfiguredServer(state, serverName);
      if (
        fresh.status !== "closed" &&
        currentDefinition !== undefined &&
        !isServerDisabled(currentDefinition)
      ) {
        return await this.connectReady(recoverySignal);
      }
      return;
    } finally {
      if (state.owner.isActive()) {
        updateStatusBar(state);
      }
    }
  }
}
function saveConnectedMetadata(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
  definition: ServerDefinition,
): void {
  applyConnectionMetadata(state, {
    serverName,
    connection,
    definition,
    reason: "proxy-connect",
  });
}
function refreshCallMetadata(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
  definition: ServerDefinition,
): void {
  // Use the live descriptor for visibility, filtering, approval, schema and UI hints;
  // search indexes by metadata-array identity, so retain it for unchanged projections.
  applyServerMetadata(state, {
    serverName,
    connection,
    definition,
    preserveToolMetadataIdentity: true,
    updateInstructions: false,
  });
}
function connectionErrorMessage(
  state: McpExtensionState,
  serverName: string,
  error: unknown,
): string {
  if (error instanceof SessionRecoveryAuthRequiredError) {
    return error.authMessage ?? getAuthRequiredMessage(state, serverName);
  }
  const base = error instanceof Error ? error.message : String(error);
  const stderrTail = connectionStderrTail(state.manager.getConnection(serverName), error);
  return stderrTail.length > 0 && !base.includes(stderrTail)
    ? `${base}\n\nRecent server stderr:\n${stderrTail}`
    : base;
}

async function connectAuthentication(
  state: McpExtensionState,
  {
    serverName,
    connection: initialConnection,
    ownedSignal,
    onUpdate,
    interactive,
  }: {
    serverName: string;
    connection: ServerConnection;
    ownedSignal: AbortSignal | undefined;
    onUpdate?: ProxyToolUpdateCallback | undefined;
    interactive: boolean;
  },
): Promise<
  { error: ProxyToolResult; connection?: never } | { error?: never; connection: ServerConnection }
> {
  let connection = initialConnection;
  if (connection.status === "needs-auth") {
    const autoAuth = interactive
      ? await attemptAutoAuth(state, serverName, ownedSignal, () => {
          emitProxyUpdate(onUpdate, `Authenticating with ${serverName}…`, { server: serverName });
        })
      : undefined;
    if (autoAuth?.status === "failed") {
      return {
        error: {
          content: [{ type: "text" as const, text: autoAuth.message }],
          details: {
            mode: "connect",
            error: "auth_required",
            server: serverName,
            message: autoAuth.message,
          },
        },
      };
    }
    if (autoAuth?.status === "success") {
      throwIfAborted(ownedSignal);
      const current = connectionDefinition(state, serverName, "connect");
      if (current.error) {
        return { error: current.error };
      }
      emitProxyUpdate(onUpdate, `Connecting to ${serverName}…`, { server: serverName });
      connection = await state.manager.reconnect(
        serverName,
        current.definition,
        connection,
        ownedSignal,
      );
    }
    if (connection.status === "needs-auth") {
      const message = getAuthRequiredMessage(state, serverName);
      return {
        error: {
          content: [{ type: "text" as const, text: message }],
          details: { mode: "connect", error: "auth_required", server: serverName, message },
        },
      };
    }
  }

  if (connection.status !== "connected") {
    throw new Error(`Connection is ${connection.status}`);
  }
  return { connection };
}

async function discoveryConnection(
  state: McpExtensionState,
  serverName: string,
  definition: ServerDefinition,
  ownedSignal: AbortSignal | undefined,
): Promise<ServerConnection> {
  const currentConnection = state.manager.getConnection(serverName);
  return currentConnection?.status === "connected"
    ? await state.manager.reconnect(serverName, definition, currentConnection, ownedSignal)
    : await state.manager.connect(serverName, definition, ownedSignal);
}
function connectionDefinition(
  state: McpExtensionState,
  serverName: string,
  mode: "connect" | "call",
  notFound = "server_not_found",
):
  | { definition: ServerDefinition; error?: never }
  | { definition?: never; error: ProxyToolResult } {
  const definition = getConfiguredServer(state, serverName);
  if (definition === undefined) {
    const message = `Server "${serverName}" not found.`;
    return {
      error: {
        content: [
          {
            type: "text",
            text:
              mode === "connect"
                ? `${message} Use mcp({ action: "status" }) to see available servers.`
                : message,
          },
        ],
        details: {
          mode,
          error: notFound,
          server: serverName,
          ...(mode === "call" ? { message } : {}),
        },
      },
    };
  }
  return isServerDisabled(definition)
    ? { error: disabledResult(mode, serverName) }
    : { definition };
}

export async function executeConnect(
  state: McpExtensionState,
  {
    serverName,
    signal,
    onUpdate,
    limit,
    offset,
    interactive = true,
  }: {
    serverName: string;
    signal?: AbortSignal | undefined;
    onUpdate?: ProxyToolUpdateCallback | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
    interactive?: boolean;
  },
): Promise<ProxyToolResult> {
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  throwIfAborted(ownedSignal);
  const start = connectionDefinition(state, serverName, "connect", "not_found");
  if (start.error) {
    return start.error;
  }

  try {
    emitProxyUpdate(onUpdate, `Connecting to ${serverName}…`, { server: serverName });
    if (state.ui) {
      state.ui.setStatus("mcp", formatMcpStatus(state.config, `connecting to ${serverName}...`));
    }
    const connection = await discoveryConnection(state, serverName, start.definition, ownedSignal);
    state.owner.throwIfInactive();
    throwIfAborted(ownedSignal);
    const discovered = connectionDefinition(state, serverName, "connect");
    if (discovered.error) {
      return discovered.error;
    }
    const authenticated = await connectAuthentication(state, {
      serverName,
      connection,
      ownedSignal,
      onUpdate,
      interactive,
    });
    state.owner.throwIfInactive();
    throwIfAborted(ownedSignal);
    const current = connectionDefinition(state, serverName, "connect");
    if (current.error) {
      return current.error;
    }
    if (authenticated.error) {
      return authenticated.error;
    }
    saveConnectedMetadata(state, serverName, authenticated.connection, current.definition);
    return executeList(state, serverName, limit, offset);
  } catch (error) {
    const aborted = isAbortError(error, ownedSignal);
    const message = error instanceof Error ? error.message : String(error);
    if (!aborted && state.owner.isActive()) {
      const current = connectionDefinition(state, serverName, "connect");
      if (current.error) {
        return current.error;
      }
      recordFailure(state, serverName, message);
    }
    return {
      content: [
        { type: "text" as const, text: `Failed to connect to "${serverName}": ${message}` },
      ],
      details: {
        mode: "connect",
        error: aborted ? "aborted" : "connect_failed",
        server: serverName,
        message,
      },
    };
  } finally {
    if (state.owner.isActive()) {
      updateStatusBar(state);
    }
  }
}

async function ensureConnectedOrRefreshed(
  state: McpExtensionState,
  serverName: string,
  ownedSignal: AbortSignal | undefined,
  onUpdate: ProxyToolUpdateCallback | undefined,
): Promise<ServerConnection | undefined> {
  const current = state.manager.getConnection(serverName);
  if (current?.status === "connected") {
    if (state.staleCachedServers?.has(serverName) === true) {
      await lazyConnect(state, serverName, ownedSignal);
    } else {
      markKeepAliveAfterConnect(state, serverName);
    }
    return state.manager.getConnection(serverName);
  }
  if (current?.status !== "needs-auth" && getFailureAgeSeconds(state, serverName) === null) {
    emitProxyUpdate(onUpdate, `Connecting to ${serverName}…`, { server: serverName });
  }
  await lazyConnect(state, serverName, ownedSignal);
  return state.manager.getConnection(serverName);
}

async function callConnection(
  state: McpExtensionState,
  serverName: string,
  ownedSignal: AbortSignal | undefined,
  auth: ConnectionAuthRecovery,
): Promise<ServerConnection | undefined> {
  // Connected metadata is read below, so it does not require another connection attempt.
  let connection = await ensureConnectedOrRefreshed(state, serverName, ownedSignal, auth.onUpdate);
  if (connection?.status === "needs-auth") {
    connection = await auth.recover(serverName, ownedSignal);
  }
  if (connection?.status === "needs-auth") {
    throw new SessionRecoveryAuthRequiredError(serverName);
  }

  return connection;
}

/** Connect/auth once for calls and resource discovery. Recovery stays bounded by withSessionRecovery. */
export async function prepareMcpConnection(
  state: McpExtensionState,
  serverName: string,
  signal?: AbortSignal,
  onUpdate?: ProxyToolUpdateCallback,
): Promise<PreparedMcpConnection> {
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  throwIfAborted(ownedSignal);
  const auth = new ConnectionAuthRecovery(state, serverName, {
    signal: ownedSignal,
    onUpdate,
  });
  const recoverAuthConnection = auth.recover;
  const failure = (error: string, message: string) => ({
    content: [{ type: "text" as const, text: message }],
    details: { mode: "call", error, server: serverName, message },
  });
  const start = connectionDefinition(state, serverName, "call");
  if (start.error) {
    return { error: start.error };
  }
  try {
    const connection = await callConnection(state, serverName, ownedSignal, auth);
    state.owner.throwIfInactive();
    throwIfAborted(ownedSignal);
    const current = connectionDefinition(state, serverName, "call");
    if (current.error) {
      return { error: current.error };
    }
    if (connection?.status !== "connected") {
      return unavailableConnection(state, serverName, failure);
    }
    refreshCallMetadata(state, serverName, connection, current.definition);
    return { connection, recoverAuthConnection, autoAuthAttempted: () => auth.attempted };
  } catch (error) {
    if (!state.owner.isActive() || isAbortError(error, ownedSignal)) {
      throw error;
    }
    const current = connectionDefinition(state, serverName, "call");
    if (current.error) {
      return { error: current.error };
    }
    const message = connectionErrorMessage(state, serverName, error);
    if (!(error instanceof SessionRecoveryAuthRequiredError)) {
      recordFailure(state, serverName, message);
      updateStatusBar(state);
    }
    return {
      error: failure(
        error instanceof SessionRecoveryAuthRequiredError ? "auth_required" : "connect_failed",
        message,
      ),
    };
  }
}

function serverFailureDiagnostic(state: McpExtensionState, serverName: string): string | null {
  const connection = state.manager.getConnection(serverName);
  return (
    formatFailureSummary(getFailureMessage(state, serverName)) ??
    formatFailureSummary(connection?.status === "closed" ? connection.getStderrTail?.() : null)
  );
}

function backoffError(
  serverName: string,
  failure: (error: string, message: string) => ProxyToolResult,
  context: {
    failedAgo: number;
    retryAfterSeconds: number | null;
    failureMessage: string | null;
  },
): { error: ProxyToolResult } {
  const { failedAgo, retryAfterSeconds, failureMessage } = context;
  const windowText =
    retryAfterSeconds !== null
      ? `last failed ${failedAgo}s ago, retry in ${retryAfterSeconds}s`
      : `last failed ${failedAgo}s ago`;
  const reasonText = failureMessage !== null ? ` Last error: ${failureMessage}.` : "";
  const backoff = failure(
    "server_backoff",
    `Server "${serverName}" is backing off (${windowText}).${reasonText} No call was dispatched. Call mcp({ action: "connect", server: ${JSON.stringify(serverName)} }) to retry immediately.`,
  );
  return {
    error: {
      ...backoff,
      isError: true,
      details: {
        ...backoff.details,
        dispatched: false,
        failedAgoSeconds: failedAgo,
        ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
        ...(failureMessage !== null ? { failureMessage } : {}),
      },
    },
  };
}

function unavailableConnection(
  state: McpExtensionState,
  serverName: string,
  failure: (error: string, message: string) => ProxyToolResult,
): { error: ProxyToolResult } {
  const failedAgo = getFailureAgeSeconds(state, serverName);
  const failureMessage = serverFailureDiagnostic(state, serverName);
  if (failedAgo === null) {
    const base = `Server "${serverName}" not available`;
    const unavailable = failure(
      "server_unavailable",
      failureMessage !== null ? `${base}: ${failureMessage}` : base,
    );
    return {
      error:
        failureMessage !== null
          ? { ...unavailable, details: { ...unavailable.details, failureMessage } }
          : unavailable,
    };
  }
  return backoffError(serverName, failure, {
    failedAgo,
    retryAfterSeconds: getFailureRemainingSeconds(state, serverName),
    failureMessage,
  });
}
