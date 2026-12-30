/**
 * MCP OAuth Callback Server
 *
 * HTTP server that handles OAuth callbacks from the authorization server.
 * Uses Node.js http module for compatibility.
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DEFAULT_OAUTH_CALLBACK_PATH,
  getConfiguredOAuthCallbackPort,
  getOAuthCallbackPath,
  getOAuthCallbackPort,
  setOAuthCallbackPath,
  setOAuthCallbackPort,
} from "./mcp-oauth-callback-config.ts";

/** Runs only as the success page's inline browser script, so it may use only browser globals. */
function closeAuthorizationWindow() {
  setTimeout(() => window.close(), 2000);
}

// HTML templates for callback responses
const HTML_RECEIVED = `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pi - Authorization Received</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 1rem; background: #1a1a2e; color: #eee; }
    .container { width: 100%; max-width: 36rem; text-align: center; padding: 2rem 1rem; }
    h1 { color: #93c5fd; margin-bottom: 1rem; }
    p { color: #aaa; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Authorization Received</h1>
    <p>Return to Pi to finish signing in. You can close this window.</p>
  </div>
  <script>(${closeAuthorizationWindow.toString()})();</script>
</body>
</html>`;

const HTML_MANUAL_SUCCESS = `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pi - Authorization Received</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 1rem; background: #1a1a2e; color: #eee; }
    .container { width: 100%; max-width: 36rem; text-align: center; padding: 2rem 1rem; }
    h1 { color: #93c5fd; margin-bottom: 1rem; }
    p { color: #aaa; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Authorization Received</h1>
    <p>Return to Pi and run auth-complete for this server. No callback URL or code is needed.</p>
  </div>
</body>
</html>`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const HTML_ERROR = (error: string) => `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pi - Authorization Failed</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 1rem; background: #1a1a2e; color: #eee; }
    .container { width: 100%; max-width: 36rem; text-align: center; padding: 2rem 1rem; }
    h1 { color: #f87171; margin-bottom: 1rem; }
    p { color: #aaa; }
    .error { color: #fca5a5; font-family: monospace; margin-top: 1rem; padding: 1rem; background: rgba(248,113,113,0.1); border-radius: 0.5rem; overflow-wrap: anywhere; white-space: pre-wrap; max-width: 100%; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Authorization Failed</h1>
    <p>An error occurred during authorization.</p>
    <div class="error">${escapeHtml(error)}</div>
  </div>
</body>
</html>`;

/** Result of a successful OAuth callback */
export interface OAuthCallbackResult {
  code: string;
  /** RFC 9207 `iss` authorization response parameter, when provided */
  iss?: string;
}

export type ValidateOAuthCallback = (response: { iss?: string; error?: string }) => void;

type CallbackOutcome = OAuthCallbackResult | { error: string; iss?: string };

/**
 * One callback state, from its flow's reservation until its waiter settles.
 *
 * A reservation lets the browser arrive before anyone waits; the flow then attaches a waiter. The
 * phase says which of those is true, so a single record carries the callback either way.
 */
type CallbackEntry =
  | {
      phase: "reserved";
      validate: ValidateOAuthCallback | undefined;
      outcome?: CallbackOutcome;
    }
  | {
      phase: "awaiting-callback";
      validate: ValidateOAuthCallback | undefined;
      resolve: (result: OAuthCallbackResult) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    };

/**
 * Server singleton state.
 *
 * The callback server is process-shared: every OAuth runtime in the process
 * reaches the same server and port, and reserved callback states plus active
 * runtimes hold it open. stopCallbackServer() is therefore only called by
 * shutdownOAuth() once no runtime remains active; a runtime must release its
 * own reserved states (releaseCallbackServer/cancelPendingCallback) before
 * that shutdown can succeed.
 */
let server: Server | undefined;
let bindingPromise: Promise<void> | undefined;
let stoppingPromise: Promise<void> | undefined;
let callbackGeneration = 0;
const callbacks = new Map<string, CallbackEntry>();

/** Timeout for callback completion (5 minutes) */
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
export const OAUTH_CALLBACK_TIMEOUT_MESSAGE =
  "OAuth authorization expired after 5 minutes. Run auth-start to get a new URL, then use auth-complete with the full redirected URL if localhost is unreachable.";

interface EnsureCallbackServerOptions {
  strictPort?: boolean;
  port?: number;
  callbackHost?: string;
  callbackPath?: string;
  oauthState?: string;
  reserveState?: boolean;
  validate?: ValidateOAuthCallback;
}

const DEFAULT_OAUTH_CALLBACK_HOST = "localhost";
let callbackServerHost = DEFAULT_OAUTH_CALLBACK_HOST;

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "Content-Type": "text/html" });
  res.end(html);
}

function validateCallback(
  state: string,
  response: Parameters<ValidateOAuthCallback>[0],
  res: ServerResponse,
): boolean {
  const entry = callbacks.get(state);
  try {
    if (entry?.validate) {
      entry.validate(response);
    } else if ((response.error ?? "") !== "") {
      throw new Error("Cannot verify the OAuth error callback issuer");
    }
    return true;
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : "Invalid OAuth callback";
    sendHtml(res, 400, HTML_ERROR(message));
    if (entry?.phase === "awaiting-callback") {
      clearTimeout(entry.timeout);
      callbacks.delete(state);
      entry.reject(new Error(message));
    }
    return false;
  }
}

function providerErrorMessage(params: URLSearchParams, error: string): string {
  const description = params.get("error_description");
  return description !== null && description !== "" ? description : error;
}

function receiveProviderError(
  state: string,
  message: string,
  iss: string | null,
  res: ServerResponse,
): void {
  sendHtml(res, 200, HTML_ERROR(message));
  const entry = callbacks.get(state);
  if (entry?.phase === "awaiting-callback") {
    clearTimeout(entry.timeout);
    callbacks.delete(state);
    setTimeout(() => entry.reject(new Error(message)), 0);
  } else if (entry) {
    // Keep provider-controlled callback payloads out of tool output.
    entry.outcome = {
      error:
        "OAuth authorization was denied or failed. Finish authorization in the browser, then retry auth-complete.",
      ...(iss !== null ? { iss } : {}),
    };
  }
}

function receiveAuthorizationCode(
  state: string,
  result: OAuthCallbackResult,
  res: ServerResponse,
): void {
  const entry = callbacks.get(state);
  if (entry?.phase !== "awaiting-callback") {
    if (entry) {
      entry.outcome = result;
    }
    sendHtml(res, 200, HTML_MANUAL_SUCCESS);
    return;
  }
  clearTimeout(entry.timeout);
  callbacks.delete(state);
  entry.resolve(result);
  sendHtml(res, 200, HTML_RECEIVED);
}

function parseCallbackUrl(req: IncomingMessage): URL | undefined {
  const host = req.headers.host;
  if (typeof host !== "string" || host.trim() === "") {
    return undefined;
  }
  return URL.parse(req.url ?? "/", `http://${host}`) ?? undefined;
}

const SINGLE_VALUE_CALLBACK_PARAMS = [
  "state",
  "code",
  "error",
  "error_description",
  "iss",
] as const;

function hasDuplicateCallbackParam(params: URLSearchParams): boolean {
  return SINGLE_VALUE_CALLBACK_PARAMS.some((name) => params.getAll(name).length > 1);
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET", "Content-Type": "text/plain" });
    res.end("Method not allowed");
    return;
  }
  const url = parseCallbackUrl(req);
  if (!url) {
    sendHtml(res, 400, HTML_ERROR("Invalid callback request"));
    return;
  }
  if (url.pathname !== getOAuthCallbackPath()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }
  if (hasDuplicateCallbackParam(url.searchParams)) {
    sendHtml(res, 400, HTML_ERROR("Duplicate OAuth callback parameter"));
    return;
  }
  const state = url.searchParams.get("state");
  if (state === null || state === "") {
    sendHtml(
      res,
      400,
      HTML_ERROR(
        "Missing required state parameter. The callback URL may be incomplete; return to Pi and start sign-in again.",
      ),
    );
    return;
  }
  if (!callbacks.has(state)) {
    sendHtml(
      res,
      400,
      HTML_ERROR(
        "This callback URL is invalid, expired, or already used. Return to Pi and start sign-in again if needed.",
      ),
    );
    return;
  }
  receiveCallback(state, url.searchParams, res);
}

function receiveCallback(state: string, params: URLSearchParams, res: ServerResponse): void {
  const iss = params.get("iss");
  const error = params.get("error");
  const response = {
    ...(iss !== null ? { iss } : {}),
    ...(error !== null && error !== "" ? { error } : {}),
  };
  if (!validateCallback(state, response, res)) {
    return;
  }
  if (error !== null && error !== "") {
    receiveProviderError(state, providerErrorMessage(params, error), iss, res);
    return;
  }
  const code = params.get("code");
  if (code === null || code === "") {
    sendHtml(res, 400, HTML_ERROR("No authorization code provided"));
    return;
  }
  receiveAuthorizationCode(state, { code, ...(iss !== null ? { iss } : {}) }, res);
}

/**
 * Ensure the callback server is running.
 * If strictPort is true, requires binding on the configured callback port.
 * If strictPort is false, asks the OS for an available local port.
 */
export async function ensureCallbackServer(
  options: EnsureCallbackServerOptions = {},
): Promise<void> {
  if (stoppingPromise) {
    throw new Error("OAuth callback server stopped");
  }
  const generation = callbackGeneration;
  for (let binding = bindingPromise; binding; binding = bindingPromise) {
    await binding;
    if (generation !== callbackGeneration) {
      throw new Error("OAuth callback server stopped");
    }
  }
  if (generation !== callbackGeneration) {
    throw new Error("OAuth callback server stopped");
  }

  const operation = ensureCallbackServerLocked(options);
  bindingPromise = operation;
  try {
    await operation;
  } finally {
    if (bindingPromise === operation) {
      bindingPromise = undefined;
    }
  }
}

type CallbackEndpoint = {
  requiredPort: number;
  strictPort: boolean;
  requestedHost: string;
  requestedPath: string;
};

function callbackEndpoint(options: EnsureCallbackServerOptions): CallbackEndpoint {
  const rawPath = options.callbackPath ?? DEFAULT_OAUTH_CALLBACK_PATH;
  const endpoint = {
    requiredPort: options.port ?? getConfiguredOAuthCallbackPort(),
    strictPort: options.strictPort === true,
    requestedHost: options.callbackHost ?? DEFAULT_OAUTH_CALLBACK_HOST,
    requestedPath: rawPath.startsWith("/") ? rawPath : `/${rawPath}`,
  };
  if (options.reserveState === true && (options.oauthState ?? "") === "") {
    throw new Error("OAuth callback reservation requires an oauthState");
  }
  return endpoint;
}

function reserveCallback(options: EnsureCallbackServerOptions): string | undefined {
  const state = options.oauthState;
  if (options.reserveState === true && state !== undefined && state !== "") {
    callbacks.set(state, { phase: "reserved", validate: options.validate });
    return state;
  }
  return undefined;
}

function reuseCallbackServer(endpoint: CallbackEndpoint): boolean {
  if (!server) {
    return false;
  }
  const { strictPort, requiredPort, requestedHost, requestedPath } = endpoint;
  const needsRebind = strictPort && getOAuthCallbackPort() !== requiredPort;
  if (needsRebind || callbackServerHost !== requestedHost) {
    if (callbacks.size > 0) {
      const changed = [
        ...(callbackServerHost !== requestedHost ? [`host ${requestedHost}`] : []),
        ...(needsRebind ? [`port ${requiredPort}`] : []),
      ].join(" and ");
      throw new Error(
        `OAuth callback server is running on ${callbackServerHost}:${getOAuthCallbackPort()}, but callback ${changed} is required and cannot be switched while authorizations are pending; complete or cancel the active OAuth sign-in first`,
      );
    }
    return false;
  }
  if (getOAuthCallbackPath() === requestedPath) {
    return true;
  }
  if (callbacks.size > 0) {
    throw new Error(
      `OAuth callback server is using path ${getOAuthCallbackPath()}, but callback path ${requestedPath} is required and cannot be switched while authorizations are pending; complete or cancel the active OAuth sign-in first`,
    );
  }
  setOAuthCallbackPath(requestedPath);
  return true;
}

function closeServer(listener: Server): Promise<void> {
  return new Promise((resolve) => {
    listener.close(() => resolve());
    listener.closeIdleConnections();
  });
}

async function bindCallbackServer(candidate: Server, endpoint: CallbackEndpoint): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    candidate.once("error", reject);
    candidate.listen(
      endpoint.strictPort ? endpoint.requiredPort : 0,
      endpoint.requestedHost,
      resolve,
    );
  });
  if (endpoint.strictPort) {
    setOAuthCallbackPort(endpoint.requiredPort);
    return;
  }
  const address = candidate.address();
  if (address === null || typeof address === "string") {
    throw new Error("OAuth callback server did not report an assigned port");
  }
  setOAuthCallbackPort(address.port);
}

function isAddressInUse(error: unknown): boolean {
  return (
    error !== null && typeof error === "object" && "code" in error && error.code === "EADDRINUSE"
  );
}

function shouldCloseBeforeRebind(endpoint: CallbackEndpoint): boolean {
  return (
    server !== undefined && endpoint.strictPort && getOAuthCallbackPort() === endpoint.requiredPort
  );
}

async function restorePreviousCallbackServer(snapshot: {
  readonly port: number;
  readonly host: string;
  readonly path: string;
}): Promise<void> {
  const replacement = createServer(handleRequest);
  try {
    await bindCallbackServer(replacement, {
      requiredPort: snapshot.port,
      strictPort: true,
      requestedHost: snapshot.host,
      requestedPath: snapshot.path,
    });
    callbackServerHost = snapshot.host;
    setOAuthCallbackPath(snapshot.path);
    server = replacement;
    replacement.unref();
  } catch {
    await closeServer(replacement);
    callbackServerHost = DEFAULT_OAUTH_CALLBACK_HOST;
    setOAuthCallbackPath(DEFAULT_OAUTH_CALLBACK_PATH);
    setOAuthCallbackPort(getConfiguredOAuthCallbackPort());
  }
}

async function rollbackCandidateBind(input: {
  readonly candidateServer: Server;
  readonly reservedState: string | undefined;
  readonly previousSnapshot:
    | { readonly port: number; readonly host: string; readonly path: string }
    | undefined;
}): Promise<void> {
  if (input.reservedState !== undefined) {
    callbacks.delete(input.reservedState);
  }
  await closeServer(input.candidateServer);
  if (input.previousSnapshot) {
    await restorePreviousCallbackServer(input.previousSnapshot);
  }
}

function throwIfStrictAddressInUse(endpoint: CallbackEndpoint, error: unknown): void {
  if (endpoint.strictPort && isAddressInUse(error)) {
    throw new Error(
      `OAuth callback port ${endpoint.requiredPort} is already in use (for example by another MCP OAuth sign-in or mcp-remote process). Finish or stop the active process using port ${endpoint.requiredPort}, or use a different localhost port in oauth.redirectUri or MCP_OAUTH_CALLBACK_PORT when the OAuth client allows it.`,
      { cause: error },
    );
  }
}

async function ensureCallbackServerLocked(
  options: EnsureCallbackServerOptions = {},
): Promise<void> {
  const endpoint = callbackEndpoint(options);
  if (reuseCallbackServer(endpoint)) {
    reserveCallback(options);
    return;
  }
  const previousServer = server;
  const closeEarly = shouldCloseBeforeRebind(endpoint);
  const previousSnapshot =
    closeEarly && previousServer
      ? {
          port: getOAuthCallbackPort(),
          host: callbackServerHost,
          path: getOAuthCallbackPath(),
        }
      : undefined;
  if (previousSnapshot && previousServer) {
    server = undefined;
    await closeServer(previousServer);
  }
  const candidateServer = createServer(handleRequest);
  let reservedState: string | undefined;
  try {
    await bindCallbackServer(candidateServer, endpoint);
    if (!closeEarly && previousServer) {
      await closeServer(previousServer);
    }
    callbackServerHost = endpoint.requestedHost;
    setOAuthCallbackPath(endpoint.requestedPath);
    server = candidateServer;
    reservedState = reserveCallback(options);
    candidateServer.unref();
  } catch (error) {
    await rollbackCandidateBind({ candidateServer, reservedState, previousSnapshot });
    throwIfStrictAddressInUse(endpoint, error);
    throw error;
  }
}

export function releaseCallbackServer(oauthState: string): void {
  cancelPendingCallback(oauthState);
}

/** Consume a validated manual callback without releasing the flow's reservation. */
export function takeCallbackResult(oauthState: string): CallbackOutcome | undefined {
  const entry = callbacks.get(oauthState);
  if (entry?.phase !== "reserved") {
    return undefined;
  }
  const outcome = entry.outcome;
  delete entry.outcome;
  return outcome;
}

/**
 * Wait for a callback with the given OAuth state.
 * Returns a promise that resolves with the authorization code and, when the
 * authorization server sends one, the RFC 9207 `iss` parameter.
 */
export function waitForCallback(oauthState: string): Promise<OAuthCallbackResult> {
  if (stoppingPromise) {
    return Promise.reject(new Error("OAuth callback server stopped"));
  }
  const reserved = callbacks.get(oauthState);
  if (reserved?.phase === "awaiting-callback") {
    return Promise.reject(new Error("OAuth callback already pending"));
  }
  callbacks.delete(oauthState);
  const outcome = reserved?.phase === "reserved" ? reserved.outcome : undefined;
  if (outcome) {
    return "error" in outcome ? Promise.reject(new Error(outcome.error)) : Promise.resolve(outcome);
  }
  const validate = reserved?.validate;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (callbacks.get(oauthState)?.phase === "awaiting-callback") {
        callbacks.delete(oauthState);
        reject(new Error(OAUTH_CALLBACK_TIMEOUT_MESSAGE));
      }
    }, CALLBACK_TIMEOUT_MS);
    timeout.unref();

    callbacks.set(oauthState, { phase: "awaiting-callback", validate, resolve, reject, timeout });
  });
}

/**
 * Cancel a pending authorization by state.
 */
export function cancelPendingCallback(
  oauthState: string,
  reason = "Authorization cancelled",
): void {
  const entry = callbacks.get(oauthState);
  callbacks.delete(oauthState);
  if (entry?.phase === "awaiting-callback") {
    clearTimeout(entry.timeout);
    entry.reject(new Error(reason));
  }
}

/**
 * Stop the callback server and reject all pending authorizations.
 */
export function stopCallbackServer(): Promise<void> {
  if (stoppingPromise) {
    return stoppingPromise;
  }

  callbackGeneration += 1;
  for (const entry of callbacks.values()) {
    if (entry.phase === "awaiting-callback") {
      clearTimeout(entry.timeout);
      entry.reject(new Error("OAuth callback server stopped"));
    }
  }
  callbacks.clear();
  const cleanup = (async () => {
    for (let binding = bindingPromise; binding; binding = bindingPromise) {
      try {
        await binding;
      } catch {
        // Shutdown drains failed bind attempts before clearing shared state.
      }
    }

    if (server) {
      await closeServer(server);
      server = undefined;
    }

    setOAuthCallbackPort(getConfiguredOAuthCallbackPort());
    callbackServerHost = DEFAULT_OAUTH_CALLBACK_HOST;
    setOAuthCallbackPath(DEFAULT_OAUTH_CALLBACK_PATH);

    // A bind already in progress may have reserved a state before settling.
    callbacks.clear();
  })();

  const operation = cleanup.finally(() => {
    if (stoppingPromise === operation) {
      stoppingPromise = undefined;
    }
  });
  stoppingPromise = operation;
  return operation;
}
