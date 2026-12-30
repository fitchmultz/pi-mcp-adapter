// session-recovery.ts
//
// Streamable HTTP session recovery.
//
// Per the MCP spec (Streamable HTTP transport):
//   "When a client receives HTTP 404 in response to a request containing an
//   Mcp-Session-Id, it MUST start a new session by sending a new
//   InitializeRequest without a session ID attached."
//
// A 404 for a request that carried a session ID is therefore the spec's own
// definition of "this session no longer exists" (e.g. the remote server
// process restarted and lost its in-memory session table). Because the spec
// requires the server to reject the request *before* processing it, retrying
// the same call against a freshly initialized session cannot double-execute
// the original request.
//
// This module intentionally does NOT:
//   - match broad error messages without a prior session id
//   - match generic HTTP 400 responses, which are ambiguous and can mean
//     many things other than "your session is gone"
//   - treat generic -32000/ConnectionClosed errors as session expiry
//   - treat AbortError/cancellation as a session failure
import {
  SdkHttpError,
  SdkErrorCode,
  ProtocolError,
  InsufficientScopeError,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { isDeepStrictEqual } from "node:util";
import { connectionFingerprint } from "./config-server-scope.ts";
import { stdioWorkingDirectory } from "./connection-stdio.ts";
import type { McpExtensionState } from "./state.ts";
import { logger } from "./logger.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import {
  isServerDisabled,
  isNonInteractiveOAuth,
  type McpConfig,
  type ServerDefinition,
} from "./types.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";
import { SessionRecoveryAuthRequiredError, supportsOAuth } from "./mcp-oauth-runtime.ts";
import { isToolTransportFailure } from "./tool-transport.ts";
export {
  isToolTransportFailure,
  isInterruptedToolCall,
  trackToolCallOutcome,
  trackToolTransport,
  trackToolTransportFailure,
} from "./tool-transport.ts";

/**
 * True when `err` is a stale Streamable HTTP session signal for a request
 * sent while carrying an `Mcp-Session-Id`: the spec's 404 transport
 * response, or the narrowly-known `-32000 Server not initialized` protocol
 * gate response some servers emit before dispatching to a handler.
 *
 * `hadSessionId` must reflect the transport's session id from *before* the
 * call that produced `err` was made. The SDK does not
 * clear `transport.sessionId` on a 404 response, so callers must capture it
 * before the call rather than rely on catch-time transport state.
 */
const SERVER_NOT_INITIALIZED_MCP_MESSAGES = new Set([
  "Server not initialized",
  "Bad Request: Server not initialized",
]);

export function isTerminatedSession(err: unknown, hadSessionId: boolean): boolean {
  if (!hadSessionId) {
    return false;
  }
  if (err instanceof SdkHttpError) {
    return (
      err.status === 404 ||
      (err.status === 400 &&
        /"code"\s*:\s*-32000/.test(err.message) &&
        /"message"\s*:\s*"Bad Request: Server not initialized"/.test(err.message))
    );
  }
  return (
    err instanceof ProtocolError &&
    err.code === -32000 &&
    SERVER_NOT_INITIALIZED_MCP_MESSAGES.has(err.message)
  );
}

function hasSessionId(connection: ServerConnection): boolean {
  // Only Streamable HTTP exposes sessionId. Other native transports have none.
  return (
    "sessionId" in connection.transport &&
    typeof connection.transport.sessionId === "string" &&
    connection.transport.sessionId.length > 0
  );
}

export { SessionRecoveryAuthRequiredError } from "./mcp-oauth-runtime.ts";

export interface AuthChallengeContext {
  connection: ServerConnection;
  error: Error;
}

export interface SessionRecoveryDeps {
  state?: McpExtensionState | undefined;
  manager: McpServerManager;
  config: McpConfig;
  signal?: AbortSignal;
  /** Only replay-safe tool calls may opt into a same-client retry of a proven modern POST transport failure. */
  retryOnTransportFailure?: boolean;
  onNeedsAuth?: (
    serverName: string,
    signal?: AbortSignal,
    challenge?: AuthChallengeContext,
  ) => Promise<ServerConnection | undefined>;
}

function recoveryFingerprint(
  definition: ServerDefinition,
  cwd: string | undefined,
): Record<string, unknown> {
  return {
    ...connectionFingerprint(definition),
    launchDirectory:
      definition.command !== undefined ? stdioWorkingDirectory(definition, cwd) : undefined,
  };
}

class RecoveryAttempt<T> {
  private readonly deps: SessionRecoveryDeps;
  private readonly revision: number | undefined;
  private readonly expectedServerRevision: number;
  private readonly fingerprint: Record<string, unknown> | undefined;
  private readonly serverName: string;
  private readonly dispatch: (connection: ServerConnection) => Promise<T>;

  constructor(
    deps: SessionRecoveryDeps,
    serverName: string,
    dispatch: (connection: ServerConnection) => Promise<T>,
  ) {
    const signal = combineAbortSignals(deps.signal, deps.state?.owner.signal);
    this.deps = signal ? { ...deps, signal } : deps;
    this.revision = deps.state?.configRevision;
    this.expectedServerRevision = deps.state?.serverRevisions.get(serverName) ?? 0;
    const definition = deps.config.mcpServers[serverName];
    this.fingerprint = definition && recoveryFingerprint(definition, deps.state?.cwd);
    this.serverName = serverName;
    this.dispatch = dispatch;
  }

  private checkCurrent(): void {
    throwIfAborted(this.deps.signal);
    const { state } = this.deps;
    if (state?.owner.isActive() === false) {
      throw new Error("MCP extension runtime stopped");
    }
    if (
      state?.retiringServers?.has(this.serverName) === true ||
      (state?.serverRevisions.get(this.serverName) ?? 0) !== this.expectedServerRevision ||
      !this.bindingIsCurrent()
    ) {
      throw new Error(`MCP server "${this.serverName}" configuration changed during recovery`);
    }
  }

  private currentConnection(): ServerConnection {
    this.checkCurrent();
    const connection = this.deps.manager.getConnection(this.serverName);
    if (connection?.status !== "connected") {
      throw new Error(`Server "${this.serverName}" is not connected`);
    }
    return connection;
  }

  private bindingIsCurrent(): boolean {
    const { state, config } = this.deps;
    if (
      state === undefined ||
      !this.fingerprint ||
      (state.configRevision === this.revision && state.config === config)
    ) {
      return true;
    }
    const definition = state.config.mcpServers[this.serverName];
    return (
      definition !== undefined &&
      !isServerDisabled(definition) &&
      isDeepStrictEqual(recoveryFingerprint(definition, state.cwd), this.fingerprint)
    );
  }

  private async reconnect(stale: ServerConnection, error: Error): Promise<void> {
    const definition = this.deps.config.mcpServers[this.serverName];
    if (!definition) {
      throw error;
    }
    this.checkCurrent();
    let fresh = stale;
    if (
      fresh.status !== "needs-auth" ||
      (await this.deps.manager.hasFreshOAuthCredentials(
        this.serverName,
        definition,
        fresh,
        this.deps.signal,
      ))
    ) {
      this.checkCurrent();
      fresh = this.deps.signal
        ? await this.deps.manager.reconnect(this.serverName, definition, stale, this.deps.signal)
        : await this.deps.manager.reconnect(this.serverName, definition, stale);
    }
    this.checkCurrent();
    if (fresh.status === "needs-auth" && this.deps.onNeedsAuth) {
      fresh =
        (await abortable(
          this.deps.onNeedsAuth(this.serverName, this.deps.signal),
          this.deps.signal,
        )) ?? fresh;
      this.checkCurrent();
    }
    if (fresh.status === "needs-auth") {
      throw new SessionRecoveryAuthRequiredError(this.serverName);
    }
    if (fresh.status !== "connected") {
      throw error;
    }
    await this.publishReplacedConnection(stale, fresh);
  }

  private async publishReplacedConnection(
    stale: ServerConnection,
    fresh: ServerConnection,
  ): Promise<void> {
    const { state } = this.deps;
    if (!state || fresh === stale || fresh.status !== "connected") {
      return;
    }
    const [{ applyConnectionMetadata, isConnectionMetadataApplied }, { updateStatusBar }] =
      await Promise.all([import("./init-metadata.ts"), import("./init-status.ts")]);
    // Another recovery can win while the host metadata modules are loading.
    const live = this.currentConnection();
    const definition = state.config.mcpServers[this.serverName];
    if (!definition || isConnectionMetadataApplied(state, this.serverName, live)) {
      return;
    }
    applyConnectionMetadata(state, {
      serverName: this.serverName,
      connection: live,
      definition,
      reason: "session-recovery",
    });
    updateStatusBar(state);
  }

  private isRecoverableAuth(
    error: unknown,
    failed: ServerConnection,
    activating = false,
  ): error is Error {
    const definition = this.deps.config.mcpServers[this.serverName];
    if (!definition || !this.supportsAuthRecovery(definition)) {
      return false;
    }
    if (error instanceof SdkHttpError) {
      // Exhausted native 401/M2M retry is terminal, not another consent cycle.
      return this.isAnonymousAuthFailure(error, failed);
    }
    if (failed.oauthProvider === true && isNonInteractiveOAuth(definition.oauth)) {
      return false;
    }
    return (
      error instanceof InsufficientScopeError || (activating && error instanceof UnauthorizedError)
    );
  }

  private isAnonymousAuthFailure(error: SdkHttpError, failed: ServerConnection): boolean {
    return (
      failed.oauthProvider === false &&
      error.status === 401 &&
      error.code !== SdkErrorCode.ClientHttpAuthentication
    );
  }

  private supportsAuthRecovery(definition: ServerDefinition): boolean {
    return !isServerDisabled(definition) && supportsOAuth(definition);
  }

  /**
   * The single re-dispatch a call may take after recovery. It never recovers again: a second
   * recoverable auth failure becomes an auth-required error instead of another retry.
   */
  private async replay(): Promise<T> {
    const fresh = this.currentConnection();
    try {
      return await this.dispatch(fresh);
    } catch (error) {
      throwIfAborted(this.deps.signal);
      if (this.isRecoverableAuth(error, fresh)) {
        throw new SessionRecoveryAuthRequiredError(this.serverName);
      }
      throw error;
    }
  }

  private async reconnectAndReplay(connection: ServerConnection, error: Error): Promise<T> {
    await this.reconnect(connection, error);
    return this.replay();
  }

  private async activateProvider(
    failed: ServerConnection,
    error: Error,
  ): Promise<
    { kind: "result"; value: T } | { kind: "challenge"; challenge: AuthChallengeContext }
  > {
    const definition = this.deps.config.mcpServers[this.serverName];
    if (!definition || failed.oauthProvider !== false) {
      return { kind: "challenge", challenge: { connection: failed, error } };
    }
    // One anonymous rejection may activate the provider without prompting.
    const activated = await this.deps.manager.reconnect(
      this.serverName,
      definition,
      failed,
      this.deps.signal,
    );
    this.checkCurrent();
    if (activated.status !== "connected") {
      return { kind: "challenge", challenge: { connection: activated, error } };
    }
    await this.publishReplacedConnection(failed, activated);
    const live = this.currentConnection();
    try {
      return { kind: "result", value: await this.dispatch(live) };
    } catch (providerError) {
      throwIfAborted(this.deps.signal);
      if (!this.isRecoverableAuth(providerError, live, true)) {
        throw providerError;
      }
      return { kind: "challenge", challenge: { connection: live, error: providerError } };
    }
  }

  private async recoverAuth(failed: ServerConnection, error: Error): Promise<T> {
    const definition = this.deps.config.mcpServers[this.serverName];
    const current = this.deps.manager.getConnection(this.serverName);
    if (current && current !== failed && failed.oauthProvider !== false) {
      if (current.status !== "connected") {
        return this.reconnectAndReplay(current, error);
      }
      await this.publishReplacedConnection(failed, current);
      return this.replay();
    }
    const activation = await this.activateProvider(failed, error);
    if (activation.kind === "result") {
      return activation.value;
    }
    return this.requestConsent(definition?.oauth, activation.challenge);
  }

  private async requestConsent(
    oauth: ServerDefinition["oauth"],
    challenge: AuthChallengeContext,
  ): Promise<T> {
    if (isNonInteractiveOAuth(oauth)) {
      throw challenge.error;
    }
    this.checkCurrent();
    const fresh = await abortable(
      Promise.resolve(this.deps.onNeedsAuth?.(this.serverName, this.deps.signal, challenge)),
      this.deps.signal,
    );
    this.checkCurrent();
    if (!fresh || fresh === challenge.connection || fresh.status !== "connected") {
      throw new SessionRecoveryAuthRequiredError(this.serverName);
    }
    await this.publishReplacedConnection(challenge.connection, fresh);
    return this.replay();
  }

  async run(): Promise<T> {
    if (isServerDisabled(this.deps.config.mcpServers[this.serverName])) {
      throw new Error(`MCP server "${this.serverName}" is disabled`);
    }
    this.checkCurrent();
    let connection = this.deps.manager.getConnection(this.serverName);
    if (!connection) {
      throw new Error(`Server "${this.serverName}" is not connected`);
    }
    // Nothing dispatched yet: wait for replacement/auth begun during UI preparation.
    if (connection.status !== "connected") {
      await this.reconnect(connection, new Error(`Server "${this.serverName}" is not connected`));
      connection = this.currentConnection();
    }
    const hadSessionId = hasSessionId(connection);
    try {
      return await this.dispatch(connection);
    } catch (error) {
      throwIfAborted(this.deps.signal);
      if (this.isRecoverableAuth(error, connection)) {
        this.checkCurrent();
        return this.recoverAuth(connection, error);
      }
      if (this.canRetryTransport(error, connection)) {
        return this.replay();
      }
      if (!(error instanceof Error) || !isTerminatedSession(error, hadSessionId)) {
        throw error;
      }
      logger.debug(`MCP session for "${this.serverName}" expired; reconnecting`, {
        server: this.serverName,
      });
      return this.reconnectAndReplay(connection, error);
    }
  }

  private canRetryTransport(error: unknown, connection: ServerConnection): boolean {
    return (
      this.deps.retryOnTransportFailure === true &&
      this.deps.config.mcpServers[this.serverName]?.retryOnTransportFailure === true &&
      this.deps.manager.getConnection(this.serverName) === connection &&
      connection.client.getProtocolEra() === "modern" &&
      isToolTransportFailure(error)
    );
  }
}

/** Retry an explicitly replay-safe modern call or reconnect an expired legacy session once. */
export async function withSessionRecovery<T>(
  deps: SessionRecoveryDeps,
  serverName: string,
  fn: (conn: ServerConnection) => Promise<T>,
): Promise<T> {
  return new RecoveryAttempt(deps, serverName, fn).run();
}
