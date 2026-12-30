/**
 * SDK-free OAuth runtime ownership and pending-flow cleanup.
 * Native auth/protocol implementation stays in mcp-auth-flow.ts and is loaded
 * only by operations that need it; all callers share the state owned here.
 */

import type { McpOAuthProvider } from "./mcp-oauth-provider.ts";
import { cancelPendingCallback, stopCallbackServer } from "./mcp-callback-server.ts";
import type { AuthIdentity } from "./mcp-auth.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import {
  OAuthCredentialStoreError,
  formatOAuthCredentialStoreUnavailable,
} from "./credential-store-errors.ts";
import { formatTerminalError } from "./utils.ts";
import type { McpOAuthConfig } from "./mcp-oauth-config.ts";
export { supportsOAuth } from "./utils.ts";

/** A completed authorization. Failures reject; there is no partial success to report. */
export type AuthStatus = "authenticated";

export class SessionRecoveryAuthRequiredError extends Error {
  readonly serverName: string;
  readonly authMessage: string | undefined;

  constructor(serverName: string, authMessage?: string) {
    super(
      authMessage ?? `MCP server "${serverName}" requires OAuth authentication after reconnect.`,
    );
    this.serverName = serverName;
    this.authMessage = authMessage;
    this.name = "SessionRecoveryAuthRequiredError";
  }
}

export function oauthCleanupFailure(
  primary: unknown,
  cleanup: unknown,
  operation: "startup" | "completion" | "cancellation",
): AggregateError {
  const describe = (error: unknown): string =>
    error instanceof OAuthCredentialStoreError
      ? formatOAuthCredentialStoreUnavailable(error)
      : formatTerminalError(error);
  const primaryText = describe(primary);
  const cleanupText = describe(cleanup);
  const label = `OAuth ${operation} cleanup failed`;
  let detail = cleanupText;
  if (primaryText !== "") {
    detail =
      cleanupText === "" || cleanupText === primaryText
        ? primaryText
        : `${primaryText}. Cleanup also failed: ${cleanupText}`;
  }
  return new AggregateError([primary, cleanup], detail === "" ? label : `${label}: ${detail}`, {
    cause: cleanup,
  });
}

export interface OAuthExternalCallbackResult {
  readonly code?: string;
  readonly state?: string;
  readonly error?: string;
  readonly errorDescription?: string;
  readonly iss?: string;
}

export interface OAuthExternalCallbackRegistration {
  readonly redirectUrl: string;
  waitForCallback: (signal?: AbortSignal) => Promise<OAuthExternalCallbackResult>;
  dispose: () => void;
}

export interface OAuthExternalCallbackHandler {
  register: (input: {
    readonly serverName: string;
    readonly serverUrl: string;
    readonly expectedState: string;
    readonly signal?: AbortSignal;
  }) => Promise<OAuthExternalCallbackRegistration | undefined>;
}

export interface CreateOAuthRuntimeOptions {
  readonly externalCallback?: OAuthExternalCallbackHandler;
  readonly fetch?: typeof globalThis.fetch;
}

export interface McpOAuthRuntime {
  readonly signal: AbortSignal;
}

export interface AuthenticateOptions {
  /**
   * Runtime that owns this flow's pending state, reservations, and abort
   * lifetime. Every caller owns its runtime: create one with
   * createOAuthRuntime() and stop it with shutdownOAuth(). There is no shared
   * default, so an unowned runtime cannot outlive the host that started it.
   */
  runtime: McpOAuthRuntime;
  onAuthorizationUrl?: (authorizationUrl: string) => void | Promise<void>;
  signal?: AbortSignal;
  /** Wait for an interactive local callback instead of requiring it to have arrived already. */
  waitForCallback?: boolean;
}

export type AuthDiscovery = {
  resourceMetadataUrl?: URL;
  scope?: string;
  skipIssuerMetadataValidation?: boolean;
};

export type CallbackIssuer = {
  expectedIssuer?: string | undefined;
  fallbackIssuer?: string;
  issParameterSupported?: boolean;
};

/** One pending browser authorization and the callback state it reserved. */
export type PendingAuth = {
  serverName: string;
  authProvider: McpOAuthProvider;
  serverUrl: string;
  oauthConfig?: McpOAuthConfig;
  authorizationUrl: string;
  discovery: AuthDiscovery;
  callbackIssuer: CallbackIssuer;
  request?: OAuthRequest;
  /** Callback state this flow reserved; completing or cancelling it requires the match. */
  callbackState: string;
  registration?: OAuthExternalCallbackRegistration;
  /** Cleanup deadline for a flow whose browser never returns. */
  cleanupTimer: ReturnType<typeof setTimeout>;
};

export type RuntimeState = {
  externalCallback: OAuthExternalCallbackHandler | undefined;
  fetch: typeof globalThis.fetch | undefined;
  controller: AbortController;
  generation: number;
  pendingAuths: Map<string, PendingAuth>;
  pendingAuthentications: Map<string, Promise<AuthStatus>>;
  pendingStarts: Map<string, PendingAuthStart>;
  requests: Map<string, OAuthRequest>;
  shutdownPromise?: Promise<void> | undefined;
};

export type PendingAuthStart = {
  serverUrl: string;
  oauthConfig: McpOAuthConfig;
  requiredScope: string | undefined;
  controller: AbortController;
  operation: Promise<{ authorizationUrl: string }>;
};

const runtimeStates = new WeakMap<McpOAuthRuntime, RuntimeState>();
const activeRuntimes = new Set<McpOAuthRuntime>();

export function createOAuthRuntime(
  options?: CreateOAuthRuntimeOptions | AbortSignal,
): McpOAuthRuntime {
  const signal = options instanceof AbortSignal ? options : undefined;
  const controller = new AbortController();
  const runtime = {
    signal: combineAbortSignals(signal, controller.signal) ?? controller.signal,
  } satisfies McpOAuthRuntime;
  runtimeStates.set(runtime, {
    externalCallback: options instanceof AbortSignal ? undefined : options?.externalCallback,
    fetch: options instanceof AbortSignal ? undefined : options?.fetch,
    controller,
    generation: 0,
    pendingAuths: new Map(),
    pendingAuthentications: new Map(),
    pendingStarts: new Map(),
    requests: new Map(),
  });
  activeRuntimes.add(runtime);
  return runtime;
}

/** Register a caller-owned runtime for an auth operation and check it is alive. */
export function useRuntime(runtime: McpOAuthRuntime): McpOAuthRuntime {
  runtime.signal.throwIfAborted();
  activeRuntimes.add(runtime);
  return runtime;
}

export function getRuntimeState(runtime: McpOAuthRuntime): RuntimeState {
  const state = runtimeStates.get(runtime);
  if (!state) {
    throw new Error("Unknown OAuth runtime");
  }
  return state;
}

export function getPendingAuthKey(serverName: string): string {
  return serverName;
}

export type OAuthRequest = {
  serverName: string;
  serverUrl: string;
  requestedScope?: string;
  challenge?: { requiredScope?: string; resourceMetadataUrl?: URL };
  discovered?: { resourceMetadataUrl?: URL; scope?: string };
  issuer?: string;
};

export function getOAuthRequest(
  serverName: string,
  serverUrl: string,
  runtime: McpOAuthRuntime,
): OAuthRequest | undefined {
  if (runtime.signal.aborted) {
    return undefined;
  }
  const request = getRuntimeState(runtime).requests.get(serverName);
  return request?.serverUrl === serverUrl ? request : undefined;
}

export { isTokenExpired } from "./auth-record-types.ts";

function mergeDiscovered(
  previous: OAuthRequest["discovered"],
  discovered: { resourceMetadataUrl?: URL; scope?: string },
): NonNullable<OAuthRequest["discovered"]> {
  const resourceMetadataUrl = discovered.resourceMetadataUrl ?? previous?.resourceMetadataUrl;
  const scope =
    discovered.scope !== undefined && discovered.scope !== "" ? discovered.scope : previous?.scope;
  return {
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    ...(scope !== undefined && scope !== "" ? { scope } : {}),
  };
}

export function recordOAuthDiscovery(
  binding: {
    serverName: string;
    serverUrl: string;
    runtime: McpOAuthRuntime;
  },
  discovered: { resourceMetadataUrl?: URL; scope?: string },
): void {
  if (binding.runtime.signal.aborted) {
    return;
  }
  const hasData =
    discovered.resourceMetadataUrl !== undefined ||
    (discovered.scope !== undefined && discovered.scope !== "");
  if (!hasData) {
    return;
  }
  const previous = getOAuthRequest(binding.serverName, binding.serverUrl, binding.runtime);
  getRuntimeState(binding.runtime).requests.set(binding.serverName, {
    ...previous,
    serverName: binding.serverName,
    serverUrl: binding.serverUrl,
    discovered: mergeDiscovered(previous?.discovered, discovered),
  });
}

export function hasUnsatisfiedScope(
  requiredScope: string | undefined,
  grantedScope: string | undefined,
): boolean {
  if (requiredScope === undefined || requiredScope === "") {
    return false;
  }
  const granted = new Set((grantedScope ?? "").split(/\s+/).filter(Boolean));
  return requiredScope.split(/\s+/).some((token) => token.length > 0 && !granted.has(token));
}

export function hasPendingAuth(serverName: string, runtime: McpOAuthRuntime): boolean {
  return getRuntimeState(runtime).pendingAuths.has(getPendingAuthKey(serverName));
}

export function hasAnyPendingAuth(runtime: McpOAuthRuntime): boolean {
  const state = getRuntimeState(runtime);
  return (
    state.pendingAuths.size > 0 ||
    state.pendingStarts.size > 0 ||
    state.pendingAuthentications.size > 0
  );
}

/** The callback state reserved by a server's pending flow, if it has one. */
export function pendingAuthState(runtime: McpOAuthRuntime, serverName: string): string | undefined {
  return getRuntimeState(runtime).pendingAuths.get(getPendingAuthKey(serverName))?.callbackState;
}

/**
 * Cancel a local flow or just the caller's reservation, returning the released state.
 *
 * A caller whose state differs from the pending flow's state owns a different
 * flow — a failed start that reserved a callback before an older flow was
 * replaced, or a stale callback/timer racing a newer flow. The pending entry
 * stays untouched in that case, but the caller's own reservation is still
 * released so a failed start cannot strand a reserved callback until process
 * shutdown. Callers with no state of their own clear whichever flow is
 * pending.
 */
export function cancelPendingAuth(
  runtime: McpOAuthRuntime,
  identity: AuthIdentity,
  oauthState?: string,
  cancelReason?: string,
): string | undefined {
  const state = getRuntimeState(runtime);
  const { serverName } = identity;
  const key = getPendingAuthKey(serverName);
  const pendingAuth = state.pendingAuths.get(key);
  let stateToRelease = oauthState;
  if (
    pendingAuth?.serverUrl === identity.serverUrl &&
    (oauthState === undefined || oauthState === "" || pendingAuth.callbackState === oauthState)
  ) {
    clearTimeout(pendingAuth.cleanupTimer);
    pendingAuth.authProvider.deactivate(cancelReason);
    state.pendingAuths.delete(key);
    pendingAuth.registration?.dispose();
    stateToRelease = pendingAuth.callbackState;
  }
  if (stateToRelease === undefined || stateToRelease === "") {
    return undefined;
  }
  cancelPendingCallback(stateToRelease, cancelReason);
  return stateToRelease;
}

/** Clear stored state only if it still belongs to the flow we just released. */
export async function clearPendingAuth(
  runtime: McpOAuthRuntime,
  identity: AuthIdentity,
  oauthState?: string,
  cancelReason?: string,
): Promise<void> {
  const state = cancelPendingAuth(runtime, identity, oauthState, cancelReason);
  if (state === undefined) {
    return;
  }
  const { clearOAuthStateIfMatching } = await import("./mcp-auth.ts");
  await clearOAuthStateIfMatching(identity, state);
}

async function runShutdownOAuth(runtime: McpOAuthRuntime, state: RuntimeState): Promise<void> {
  state.generation += 1;
  state.controller.abort(new Error("OAuth runtime stopped"));
  // A start owns its reservation before it can publish a pending browser flow.
  // Its caller owns rejection; shutdown waits for its cancellation cleanup.
  await Promise.allSettled(
    Array.from(state.pendingStarts.values(), (starting) => starting.operation),
  );
  for (const pendingAuth of Array.from(state.pendingAuths.values())) {
    cancelPendingCallback(pendingAuth.callbackState);
  }
  const results = await Promise.allSettled(
    Array.from(state.pendingAuths.values(), (pendingAuth) =>
      clearPendingAuth(runtime, pendingAuth),
    ),
  );
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === "rejected") {
      const reason: unknown = result.reason;
      failures.push(reason);
    }
  }
  state.pendingAuthentications.clear();
  state.requests.clear();
  activeRuntimes.delete(runtime);

  if (activeRuntimes.size === 0) {
    try {
      await stopCallbackServer();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "MCP OAuth cleanup failed");
  }
}

/**
 * Shutdown one OAuth runtime. The callback server remains process-shared while
 * another runtime has pending/reserved callback state or is still active.
 */
export function shutdownOAuth(runtime: McpOAuthRuntime): Promise<void> {
  const state = getRuntimeState(runtime);
  if (state.shutdownPromise) {
    return state.shutdownPromise;
  }
  if (state.controller.signal.aborted) {
    return Promise.resolve();
  }
  const operation = runShutdownOAuth(runtime, state).finally(() => {
    if (state.shutdownPromise === operation) {
      state.shutdownPromise = undefined;
    }
  });
  state.shutdownPromise = operation;
  return operation;
}
