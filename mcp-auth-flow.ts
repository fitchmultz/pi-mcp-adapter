/**
 * User-facing OAuth completion, browser authentication and credential removal.
 * The SDK owns the native authentication protocol.
 */
import {
  auth as runSdkAuth,
  UnauthorizedError,
  isStrictScopeSuperset,
} from "@modelcontextprotocol/client";
import open from "open";
import { isDeepStrictEqual } from "node:util";
import {
  waitForCallback,
  cancelPendingCallback,
  takeCallbackResult,
} from "./mcp-callback-server.ts";
import {
  getAuthForUrl,
  type AuthIdentity,
  clearAllCredentials,
  inspectAuthForUrl,
} from "./mcp-auth.ts";
import { isServerDisabled, type ServerEntry } from "./types.ts";
import { writeTerminalLog, writeTerminalWarn } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import {
  cancelPendingAuth,
  clearPendingAuth,
  getPendingAuthKey,
  getRuntimeState,
  oauthCleanupFailure,
  useRuntime,
  pendingAuthState,
  type AuthStatus,
  type AuthenticateOptions,
  type PendingAuth,
  type McpOAuthRuntime,
} from "./mcp-oauth-runtime.ts";
import { getOAuthRequest } from "./mcp-oauth-request.ts";
import {
  validateCallbackIssuer,
  parseAuthorizationRedirectInput,
  type AuthorizationResponseInput,
  type AuthorizationCodeInput,
} from "./mcp-oauth-response.ts";
import { startAuth } from "./mcp-oauth-start.ts";

export { startAuth } from "./mcp-oauth-start.ts";
export { extractOAuthConfig } from "./mcp-oauth-discovery.ts";
export {
  getOAuthRequest,
  isOAuthChallenge,
  recordOAuthChallenge,
  bindOAuthRequestIssuer,
} from "./mcp-oauth-request.ts";
export {
  parseAuthorizationRedirectInput,
  type AuthorizationCodeInput,
} from "./mcp-oauth-response.ts";
export {
  createOAuthRuntime,
  hasPendingAuth,
  pendingAuthState,
  shutdownOAuth,
  supportsOAuth,
  useRuntime,
  type AuthStatus,
  type AuthenticateOptions,
  type McpOAuthRuntime,
} from "./mcp-oauth-runtime.ts";

/**
 * Complete OAuth authentication from pasted input or a captured browser callback.
 */
export async function completeAuthFromInput(
  serverName: string,
  input: string | undefined,
  options: AuthenticateOptions,
): Promise<AuthStatus> {
  if (input === undefined) {
    return completeAuth(serverName, undefined, options);
  }
  const runtime = useRuntime(options.runtime);
  const signal = combineAbortSignals(runtime.signal, options.signal) ?? runtime.signal;
  throwIfAborted(signal);
  const oauthState = pendingAuthState(runtime, serverName);
  throwIfAborted(signal);
  const parsed = parseAuthorizationRedirectInput(input, oauthState);
  return completeAuth(serverName, parsed, options);
}

type CompletionContext = {
  runtime: McpOAuthRuntime;
  serverName: string;
  pendingAuth: PendingAuth;
  oauthState: string | undefined;
  signal: AbortSignal;
};

const completions = new WeakMap<
  PendingAuth,
  { response: AuthorizationResponseInput; operation: Promise<AuthStatus> }
>();

function completionContext(serverName: string, options: AuthenticateOptions): CompletionContext {
  const runtime = useRuntime(options.runtime);
  const state = getRuntimeState(runtime);
  const signal = combineAbortSignals(runtime.signal, options.signal) ?? runtime.signal;
  const pendingAuth = state.pendingAuths.get(getPendingAuthKey(serverName));
  if (!pendingAuth) {
    throwIfAborted(signal);
    throw new Error(
      `No pending OAuth flow for server: ${serverName}. Run auth-start for this server first.`,
    );
  }
  const oauthState = pendingAuth.callbackState;
  return {
    runtime,
    serverName,
    pendingAuth,
    oauthState,
    signal,
  };
}

function completionResponse(
  context: CompletionContext,
  authorizationCode?: string | AuthorizationResponseInput,
): AuthorizationResponseInput {
  const { oauthState, serverName } = context;
  const response =
    typeof authorizationCode === "string"
      ? { code: authorizationCode }
      : (authorizationCode ??
        (oauthState !== undefined && oauthState !== ""
          ? takeCallbackResult(oauthState)
          : undefined));
  if (!response) {
    throw new Error(
      `No OAuth callback received yet for ${serverName}. Finish authorization in the browser, then retry auth-complete. ` +
        'If the browser cannot reach this Pi session\'s callback, pass args: { redirectUrl: "FULL_REDIRECT_URL" } instead.',
    );
  }
  return response;
}

async function clearSatisfiedChallenge(context: CompletionContext): Promise<void> {
  const { pendingAuth, serverName, runtime } = context;
  const request = pendingAuth.request;
  if (!request) {
    return;
  }
  const requiredScope = request.challenge?.requiredScope;
  if (
    requiredScope === undefined ||
    requiredScope === "" ||
    request !== getOAuthRequest(serverName, pendingAuth.serverUrl, runtime)
  ) {
    return;
  }
  const issuedScope = (await getAuthForUrl({ serverName, serverUrl: pendingAuth.serverUrl }))
    ?.tokens?.scope;
  if (issuedScope !== undefined && !isStrictScopeSuperset(requiredScope, issuedScope)) {
    delete request.challenge;
  }
}

async function issueAuthorizationCode(
  context: CompletionContext,
  response: AuthorizationCodeInput,
): Promise<void> {
  const { pendingAuth, signal } = context;
  const result = await abortable(
    pendingAuth.authProvider.runWithSignal(signal, () =>
      runSdkAuth(pendingAuth.authProvider, {
        serverUrl: pendingAuth.serverUrl,
        authorizationCode: response.code,
        fetchFn: pendingAuth.authProvider.fetch,
        ...(response.iss !== undefined ? { iss: response.iss } : {}),
        ...pendingAuth.discovery,
      }),
    ),
    signal,
  );
  throwIfAborted(signal);
  if (result !== "AUTHORIZED") {
    throw new UnauthorizedError("Failed to authorize");
  }
  await clearSatisfiedChallenge(context);
}

async function cleanupFailedCompletion(
  context: CompletionContext,
  primary: unknown,
): Promise<void> {
  try {
    await clearPendingAuth(context.runtime, context.pendingAuth, context.oauthState);
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw oauthCleanupFailure(primary, cleanupError, "completion");
    }
    throw cleanupError;
  }
}

async function cleanupConsumedReceiver(context: CompletionContext, error: unknown): Promise<void> {
  // An external wait consumes the receiver even on cancellation or an invalid response.
  if (
    !completions.has(context.pendingAuth) &&
    getRuntimeState(context.runtime).pendingAuths.get(getPendingAuthKey(context.serverName)) ===
      context.pendingAuth
  ) {
    await cleanupFailedCompletion(context, error);
  }
}

async function waitForBrowserCallback(
  pending: PendingAuth,
  signal: AbortSignal,
): Promise<AuthorizationResponseInput> {
  const { registration, callbackState, authProvider } = pending;
  if (!registration) {
    return abortable(waitForCallback(callbackState), signal);
  }
  const lifetime = AbortSignal.any([signal, authProvider.lifetimeSignal]);
  const result = await abortable(registration.waitForCallback(lifetime), lifetime);
  if (result.state !== callbackState) {
    throw new Error("OAuth state mismatch");
  }
  const issuer = result.iss === undefined ? {} : { iss: result.iss };
  if (result.error !== undefined) {
    return {
      error: result.error,
      ...issuer,
      ...(result.errorDescription !== undefined
        ? { errorDescription: result.errorDescription }
        : {}),
    };
  }
  if (result.code === undefined || result.code === "") {
    throw new Error("OAuth callback missing authorization code");
  }
  return { code: result.code, ...issuer };
}

/** Complete OAuth authentication with an explicit code or a captured callback. */
export async function completeAuth(
  serverName: string,
  authorizationCode: string | AuthorizationResponseInput | undefined,
  options: AuthenticateOptions,
): Promise<AuthStatus> {
  const context = completionContext(serverName, options);
  if (
    authorizationCode === undefined &&
    (context.pendingAuth.registration !== undefined || options.waitForCallback === true) &&
    !completions.has(context.pendingAuth)
  ) {
    let callback: AuthorizationResponseInput;
    try {
      throwIfAborted(context.signal);
      callback = await waitForBrowserCallback(context.pendingAuth, context.signal);
    } catch (error) {
      const completion = completions.get(context.pendingAuth);
      if (completion && !context.signal.aborted) {
        // Pasted completion can finish this same flow during the callback wait.
        // Its retained outcome does not depend on when the waiter itself settles.
        return abortable(completion.operation, context.signal);
      }
      await cleanupConsumedReceiver(context, error);
      throw error;
    }
    try {
      return await completePendingAuth(context, callback);
    } catch (error) {
      await cleanupConsumedReceiver(context, error);
      throw error;
    }
  }
  throwIfAborted(context.signal);
  return completePendingAuth(context, authorizationCode);
}

async function completePendingAuth(
  context: CompletionContext,
  authorizationCode: string | AuthorizationResponseInput | undefined,
): Promise<AuthStatus> {
  const { runtime, serverName, pendingAuth, signal } = context;
  throwIfAborted(signal);
  if (getRuntimeState(runtime).pendingAuths.get(getPendingAuthKey(serverName)) !== pendingAuth) {
    throw new Error(`OAuth flow for ${serverName} was cancelled or replaced`);
  }
  const inFlight = completions.get(pendingAuth);
  const response =
    inFlight && authorizationCode === undefined
      ? inFlight.response
      : completionResponse(context, authorizationCode);
  if (inFlight) {
    validateCallbackIssuer(serverName, context.pendingAuth.callbackIssuer, response);
    if (!isDeepStrictEqual(response, inFlight.response)) {
      throw new Error(`A different OAuth callback is already completing for ${serverName}`);
    }
    return abortable(inFlight.operation, context.signal);
  }
  const operation = completeAuthOnce(context, response);
  completions.set(context.pendingAuth, { response, operation });
  try {
    return await operation;
  } catch (error) {
    completions.delete(context.pendingAuth);
    throw error;
  }
}

async function completeAuthOnce(
  context: CompletionContext,
  response: AuthorizationResponseInput,
): Promise<AuthStatus> {
  const { serverName, pendingAuth } = context;
  // A pasted code without the required issuer can still be retried with the full redirect.
  let keepPendingForRetry =
    response.iss === undefined && pendingAuth.callbackIssuer.issParameterSupported === true;
  try {
    if ("error" in response) {
      // One-shot receivers can report a denial without forwarding the provider's redirect.
      // A loopback callback remains reusable and must be verified before displaying its text.
      if (!pendingAuth.registration || response.iss !== undefined) {
        validateCallbackIssuer(serverName, pendingAuth.callbackIssuer, response);
      }
      keepPendingForRetry = !pendingAuth.registration;
      throw new Error(
        (response.errorDescription ?? "") !== ""
          ? `${response.error}: ${response.errorDescription ?? ""}`
          : response.error,
      );
    }
    validateCallbackIssuer(serverName, pendingAuth.callbackIssuer, response);
    await issueAuthorizationCode(context, response);
  } catch (error) {
    if (!keepPendingForRetry) {
      await cleanupFailedCompletion(context, error);
    }
    throw error;
  }
  await clearPendingAuth(context.runtime, pendingAuth, context.oauthState);
  return "authenticated";
}

/**
 * Perform the complete OAuth authentication flow for a server.
 *
 * @param serverName - The name of the MCP server
 * @param serverUrl - The URL of the MCP server  
 * @param definition - The server definition (optional)
 * @returns The final auth status
 */
export async function authenticate(
  serverName: string,
  serverUrl: string,
  definition: ServerEntry | undefined,
  options: AuthenticateOptions,
): Promise<AuthStatus> {
  if (isServerDisabled(definition)) {
    throw new Error(`MCP server "${serverName}" is disabled`);
  }
  const runtime = useRuntime(options.runtime);
  const runtimeState = getRuntimeState(runtime);
  const signal = combineAbortSignals(runtime.signal, options.signal) ?? runtime.signal;
  throwIfAborted(signal);
  const authKey = JSON.stringify([serverName, serverUrl]);
  const inFlight = runtimeState.pendingAuthentications.get(authKey);
  if (inFlight) {
    return abortable(inFlight, signal);
  }

  const operation = authenticateOnce(serverName, serverUrl, definition, {
    ...options,
    signal,
    runtime,
  });

  runtimeState.pendingAuthentications.set(authKey, operation);

  try {
    return await operation;
  } finally {
    if (runtimeState.pendingAuthentications.get(authKey) === operation) {
      runtimeState.pendingAuthentications.delete(authKey);
    }
  }
}

async function authenticateOnce(
  serverName: string,
  serverUrl: string,
  definition: ServerEntry | undefined,
  options: AuthenticateOptions,
): Promise<AuthStatus> {
  const { authorizationUrl } = await startAuth(serverName, serverUrl, definition, options);
  return authorizationUrl === ""
    ? "authenticated"
    : authenticateBrowserFlow(serverName, serverUrl, authorizationUrl, options);
}

async function authenticateBrowserFlow(
  serverName: string,
  serverUrl: string,
  authorizationUrl: string,
  options: AuthenticateOptions,
): Promise<AuthStatus> {
  const runtime = useRuntime(options.runtime);
  const signal = combineAbortSignals(runtime.signal, options.signal) ?? runtime.signal;
  let pendingAuth: PendingAuth | undefined;
  try {
    // Get the state that was already generated and stored in startAuth().
    // Keep this lookup and its abort check inside the cleanup boundary because
    // startAuth has already reserved callback state at this point.
    const current = getRuntimeState(runtime).pendingAuths.get(getPendingAuthKey(serverName));
    if (
      !current ||
      current.serverUrl !== serverUrl ||
      current.authorizationUrl !== authorizationUrl
    ) {
      throw new Error("OAuth flow was cancelled or replaced");
    }
    pendingAuth = current;
    throwIfAborted(signal);

    // Register the callback BEFORE opening the browser.
    const callbackPromise = waitForBrowserCallback(pendingAuth, signal);
    callbackPromise.catch(() => {
      // The callback is awaited after browser handoff; attach rejection ownership now.
    });

    await showAuthorizationUrl(serverName, authorizationUrl, options, signal);

    // Wait for callback
    const callbackResult = await abortable(callbackPromise, signal);

    return await completePendingAuth(
      { serverName, runtime, pendingAuth, oauthState: pendingAuth.callbackState, signal },
      callbackResult,
    );
  } catch (error) {
    const completion = pendingAuth && completions.get(pendingAuth);
    if (completion && !signal.aborted) {
      // Pasted completion can finish this same flow during browser handoff.
      // Its retained outcome does not depend on when the callback waiter resumes.
      return abortable(completion.operation, signal);
    }
    try {
      if (pendingAuth) {
        await clearPendingAuth(runtime, pendingAuth, pendingAuth.callbackState);
      }
    } catch (cleanupError) {
      throw oauthCleanupFailure(error, cleanupError, "cancellation");
    }
    throw error;
  }
}

async function showAuthorizationUrl(
  serverName: string,
  authorizationUrl: string,
  options: AuthenticateOptions,
  signal?: AbortSignal,
): Promise<void> {
  // Open browser. Always surface the URL first so remote/headless users can copy it
  // even when the OS browser handoff is unavailable or invisible.
  if (options.onAuthorizationUrl) {
    await abortable(Promise.resolve(options.onAuthorizationUrl(authorizationUrl)), signal);
  } else {
    writeTerminalLog(`MCP Auth: Open this URL to authenticate ${serverName}:\n${authorizationUrl}`);
  }
  try {
    await abortable(open(authorizationUrl), signal);
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const detail = formatTerminalError(error);
    writeTerminalWarn(
      `MCP Auth: Failed to open browser for ${serverName}; waiting for manual callback${detail === "" ? "" : `: ${detail}`}`,
    );
  }
}

/**
 * Remove all OAuth credentials for a server.
 *
 * @param identity - The configured name and exact URL whose credentials are removed.
 */
export async function removeAuth(
  identity: AuthIdentity,
  options: AuthenticateOptions,
): Promise<void> {
  const { serverName, serverUrl } = identity;
  const runtime = useRuntime(options.runtime);
  const signal = combineAbortSignals(runtime.signal, options.signal) ?? runtime.signal;
  throwIfAborted(signal);
  const starting = getRuntimeState(runtime).pendingStarts.get(getPendingAuthKey(serverName));
  if (starting?.serverUrl === serverUrl) {
    starting.controller.abort(new Error("OAuth authorization cancelled"));
    // The start's caller owns its failure; logout owns draining its cleanup
    // before removing credentials that the start might already have written.
    await Promise.allSettled([starting.operation]);
    throwIfAborted(signal);
  }
  // A stored callback can outlive its local flow. Unreadable credentials are still removable.
  const stored = await inspectAuthForUrl(identity);
  throwIfAborted(signal);
  const storedState = stored.status === "present" ? stored.entry.oauthState : undefined;
  const localState = cancelPendingAuth(runtime, identity);
  if (storedState !== undefined && storedState !== "" && storedState !== localState) {
    cancelPendingCallback(storedState);
  }
  throwIfAborted(signal);
  if (getOAuthRequest(serverName, serverUrl, runtime)) {
    getRuntimeState(runtime).requests.delete(serverName);
  }
  await clearAllCredentials(identity);
  throwIfAborted(signal);
  writeTerminalLog(`MCP Auth: Removed credentials for ${serverName}`);
}
