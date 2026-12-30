import type { McpExtensionState } from "./state.ts";
import { type ProxyToolResult, disabledResult } from "./proxy-result.ts";
import { isServerDisabled, isNonInteractiveOAuth, type ServerDefinition } from "./types.ts";
import { formatAuthRequiredMessage, resolveServerUrl } from "./utils.ts";
import { supportsOAuth } from "./mcp-oauth-runtime.ts";
import { isAbortError, combineAbortSignals } from "./runtime-owner.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { clearFailure, updateStatusBar } from "./init-catalog.ts";
import { resolveConfiguredCallbackPort } from "./connection-stdio.ts";
type AutoAuthResult =
  | { status: "skipped" }
  | { status: "success" }
  | { status: "failed"; message: string };

export function getConfiguredServer(
  state: McpExtensionState,
  serverName: string,
): ServerDefinition | undefined {
  const servers = state.config.mcpServers;
  return Object.hasOwn(servers, serverName) ? servers[serverName] : undefined;
}

function oauthRecoverySentence(serverName: string): string {
  return `Server "${serverName}" requires OAuth authentication. Run mcp({ action: "auth-start", server: "${serverName}" }) to get a browser URL, or /mcp-auth ${serverName} in an interactive local session.`;
}

export function getAuthRequiredMessage(
  state: McpExtensionState,
  serverName: string,
  defaultMessage?: string,
): string {
  const oauth = getConfiguredServer(state, serverName)?.oauth;
  if (typeof oauth === "object" && oauth.crossAppAccess !== undefined) {
    return formatAuthRequiredMessage(
      state.config,
      serverName,
      `Server "${serverName}" requires enterprise authorization. Check oauth.crossAppAccess IdP configuration and ID-token source, then retry.`,
    );
  }
  return formatAuthRequiredMessage(
    state.config,
    serverName,
    defaultMessage ?? oauthRecoverySentence(serverName),
  );
}

function getAuthFailedMessage(
  state: McpExtensionState,
  serverName: string,
  message: string,
): string {
  const customGuidance = state.config.settings?.authRequiredMessage;
  const oauth = getConfiguredServer(state, serverName)?.oauth;
  if (
    (customGuidance ?? "").length > 0 ||
    (typeof oauth === "object" && oauth.crossAppAccess !== undefined)
  ) {
    return `OAuth authentication failed for "${serverName}": ${message}. ${getAuthRequiredMessage(state, serverName)}`;
  }
  return `OAuth authentication failed for "${serverName}": ${message}. ${oauthRecoverySentence(serverName)}`;
}

function appendSharedCallbackPortHint(
  state: McpExtensionState,
  serverName: string,
  message: string,
): string {
  if (!/already in use|EADDRINUSE/i.test(message)) {
    return message;
  }
  const definition = getConfiguredServer(state, serverName);
  const port = definition ? resolveConfiguredCallbackPort(definition) : undefined;
  if (port === undefined) {
    return message;
  }
  const siblings = Object.entries(state.config.mcpServers)
    .filter(
      ([otherName, otherDef]) =>
        otherName !== serverName &&
        !isServerDisabled(otherDef) &&
        resolveConfiguredCallbackPort(otherDef) === port,
    )
    .map(([otherName]) => otherName);
  return siblings.length > 0
    ? `${message} (port ${port} is also configured on: ${siblings.join(", ")})`
    : message;
}

function getRedirectPort(authorizationUrl: string): number | undefined {
  try {
    const redirectUri = new URL(authorizationUrl).searchParams.get("redirect_uri");
    if (redirectUri === null || redirectUri.length === 0) {
      return undefined;
    }
    const port = Number.parseInt(new URL(redirectUri).port, 10);
    return Number.isInteger(port) ? port : undefined;
  } catch {
    return undefined;
  }
}

function formatManualAuthInstructions(serverName: string, authorizationUrl: string): string {
  const port = getRedirectPort(authorizationUrl);
  const portNote =
    port !== undefined && port !== 0
      ? `\nThe redirect URL will use local port ${port}. On a remote server it is expected for that localhost page to fail locally; copy the address bar URL anyway.`
      : "";

  return [
    `MCP OAuth required for "${serverName}".`,
    "",
    "Open this URL in your local browser:",
    "",
    authorizationUrl,
    "",
    "After approval reaches this Pi session's callback, complete without copying the callback URL or code:",
    `mcp({ action: "auth-complete", server: "${serverName}" })`,
    "",
    "If the browser cannot reach the callback, copy the full redirected localhost URL from your address bar and send it back with:",
    `mcp({ action: "auth-complete", server: "${serverName}", args: { redirectUrl: "PASTE_REDIRECT_URL_HERE" } })`,
    "",
    'You can also pass just the `code` query parameter as `args: { code: "PASTE_CODE_HERE" }`.',
    portNote.trimEnd(),
  ]
    .filter(Boolean)
    .join("\n");
}

function resolveAutoAuthUrl(
  state: McpExtensionState,
  serverName: string,
  definition: ServerDefinition,
): string | AutoAuthResult {
  let serverUrl: string | undefined;
  try {
    serverUrl = resolveServerUrl(definition);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", message: getAuthFailedMessage(state, serverName, message) };
  }
  if (serverUrl === undefined || serverUrl.length === 0) {
    return { status: "skipped" };
  }

  return serverUrl;
}
export async function attemptAutoAuth(
  state: McpExtensionState,
  serverName: string,
  signal?: AbortSignal,
  onAuthenticate?: () => void,
): Promise<AutoAuthResult> {
  if (state.config.settings?.autoAuth !== true) {
    return { status: "skipped" };
  }

  const definition = getConfiguredServer(state, serverName);
  if (!definition || isServerDisabled(definition) || !supportsOAuth(definition)) {
    return { status: "skipped" };
  }

  const target = resolveAutoAuthUrl(state, serverName, definition);
  if (typeof target !== "string") {
    return target;
  }
  const serverUrl = target;
  if (!state.ui && !isNonInteractiveOAuth(definition.oauth)) {
    return { status: "failed", message: getAuthRequiredMessage(state, serverName) };
  }

  const ownedSignal =
    combineAbortSignals(
      state.oauthRuntime.signal,
      combineAbortSignals(state.owner.signal, signal),
    ) ?? state.oauthRuntime.signal;
  throwIfAborted(ownedSignal);
  onAuthenticate?.();
  try {
    await awaitAutoAuth(state, { serverName, serverUrl, definition, signal: ownedSignal });
    return { status: "success" };
  } catch (error) {
    if (
      isAbortError(error, signal) ||
      !state.owner.isActive() ||
      state.oauthRuntime.signal.aborted
    ) {
      throw error;
    }
    return autoAuthFailure(state, serverName, error);
  }
}

function autoAuthFailure(
  state: McpExtensionState,
  serverName: string,
  error: unknown,
): AutoAuthResult {
  const message = appendSharedCallbackPortHint(
    state,
    serverName,
    error instanceof Error ? error.message : String(error),
  );
  return { status: "failed", message: getAuthFailedMessage(state, serverName, message) };
}

type AutoAuthTarget = { serverName: string; serverUrl: string; definition: ServerDefinition };
type AutoAuthFlight = {
  controller: AbortController;
  operation: Promise<unknown>;
  waiters: number;
};
const autoAuthFlights = new WeakMap<
  McpExtensionState["oauthRuntime"],
  Map<string, AutoAuthFlight>
>();

async function awaitAutoAuth(
  state: McpExtensionState,
  target: AutoAuthTarget & { signal: AbortSignal },
): Promise<void> {
  const { signal, serverName, serverUrl } = target;
  const runtime = state.oauthRuntime;
  let flights = autoAuthFlights.get(runtime);
  if (!flights) {
    flights = new Map();
    autoAuthFlights.set(runtime, flights);
  }
  const key = JSON.stringify([serverName, serverUrl]);
  let flight = flights.get(key);
  // Let an abandoned flow release its callback port and runtime slot before starting again.
  while (flight?.controller.signal.aborted === true) {
    await abortable(Promise.allSettled([flight.operation]), signal);
    throwIfAborted(signal);
    flight = flights.get(key);
  }
  throwIfAborted(signal);
  if (!flight) {
    const controller = new AbortController();
    const flowSignal = AbortSignal.any([state.owner.signal, controller.signal]);
    const operation = authenticateConnection(state, target, flowSignal).finally(() => {
      flights.delete(key);
    });
    flight = { controller, operation, waiters: 0 };
    flights.set(key, flight);
  }
  flight.waiters++;
  try {
    await abortable(flight.operation, signal);
    throwIfAborted(signal);
  } finally {
    flight.waiters--;
    if (flight.waiters === 0 && flights.get(key) === flight) {
      flight.controller.abort(signal.reason);
    }
  }
}

async function authenticateConnection(
  state: McpExtensionState,
  { serverName, serverUrl, definition }: AutoAuthTarget,
  signal: AbortSignal,
): Promise<void> {
  const ui = state.ui;
  const { authenticate } = await import("./mcp-auth-flow.ts");
  state.owner.throwIfInactive();
  throwIfAborted(signal);
  await authenticate(serverName, serverUrl, definition, {
    runtime: state.oauthRuntime,
    ...(ui
      ? {
          onAuthorizationUrl: (authorizationUrl: string) => {
            state.owner.throwIfInactive();
            ui.notify(
              `Open this URL to authenticate ${serverName}:\n\n${authorizationUrl}\n\n` +
                "After approving, return to Pi; sign-in will complete automatically.",
              "info",
            );
          },
        }
      : {}),
    signal,
  });
}

export async function executeAuthStart(
  state: McpExtensionState,
  serverName: string,
  signal?: AbortSignal,
): Promise<ProxyToolResult> {
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  throwIfAborted(ownedSignal);
  const definition = getConfiguredServer(state, serverName);
  if (!definition) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Server "${serverName}" not found. Use mcp({ action: "status" }) to see available servers.`,
        },
      ],
      details: { mode: "auth-start", error: "not_found", server: serverName },
    };
  }
  if (isServerDisabled(definition)) {
    return disabledResult("auth-start", serverName);
  }

  try {
    const serverUrl = resolveServerUrl(definition);
    if (serverUrl === undefined || serverUrl.length === 0 || !supportsOAuth(definition)) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Server "${serverName}" is not configured for OAuth over HTTP.`,
          },
        ],
        details: { mode: "auth-start", error: "oauth_not_supported", server: serverName },
      };
    }

    const { startAuth } = await import("./mcp-auth-flow.ts");
    throwIfAborted(ownedSignal);
    const { authorizationUrl } = await startAuth(serverName, serverUrl, definition, {
      runtime: state.oauthRuntime,
      ...(ownedSignal ? { signal: ownedSignal } : {}),
    });
    state.owner.throwIfInactive();
    throwIfAborted(ownedSignal);
    if (authorizationUrl.length === 0) {
      return {
        content: [
          { type: "text" as const, text: `OAuth authentication successful for "${serverName}".` },
        ],
        details: { mode: "auth-start", server: serverName, authenticated: true },
      };
    }

    return {
      content: [
        { type: "text" as const, text: formatManualAuthInstructions(serverName, authorizationUrl) },
      ],
      details: { mode: "auth-start", server: serverName, authorizationUrl },
    };
  } catch (error) {
    if (!state.owner.isActive() || isAbortError(error, ownedSignal)) {
      throw error;
    }
    const message = appendSharedCallbackPortHint(
      state,
      serverName,
      error instanceof Error ? error.message : String(error),
    );
    return {
      content: [
        { type: "text" as const, text: `Failed to start OAuth for "${serverName}": ${message}` },
      ],
      details: { mode: "auth-start", error: "auth_start_failed", server: serverName, message },
    };
  }
}

export async function executeAuthComplete(
  state: McpExtensionState,
  serverName: string,
  input?: string,
  signal?: AbortSignal,
): Promise<ProxyToolResult> {
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  throwIfAborted(ownedSignal);
  const definition = getConfiguredServer(state, serverName);
  if (!definition) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Server "${serverName}" not found. Use mcp({ action: "status" }) to see available servers.`,
        },
      ],
      details: { mode: "auth-complete", error: "not_found", server: serverName },
    };
  }
  if (isServerDisabled(definition)) {
    return disabledResult("auth-complete", serverName);
  }

  try {
    const { completeAuthFromInput } = await import("./mcp-auth-flow.ts");
    throwIfAborted(ownedSignal);
    const previousConnection = state.manager.getConnection(serverName);
    // Completion either authenticates or throws; there is no partial result to report.
    await completeAuthFromInput(serverName, input, {
      runtime: state.oauthRuntime,
      ...(ownedSignal ? { signal: ownedSignal } : {}),
    });

    state.owner.throwIfInactive();
    throwIfAborted(ownedSignal);
    if (previousConnection) {
      state.manager.retire(serverName, previousConnection);
    }
    clearFailure(state, serverName);
    updateStatusBar(state);
    return {
      content: [
        {
          type: "text" as const,
          text: `OAuth authentication successful for "${serverName}". Run mcp({ action: "connect", server: "${serverName}" }) to connect with the new token.`,
        },
      ],
      details: { mode: "auth-complete", server: serverName, authenticated: true },
    };
  } catch (error) {
    if (!state.owner.isActive() || isAbortError(error, ownedSignal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [
        { type: "text" as const, text: `Failed to complete OAuth for "${serverName}": ${message}` },
      ],
      details: {
        mode: "auth-complete",
        error: "auth_complete_failed",
        server: serverName,
        message,
      },
    };
  }
}
