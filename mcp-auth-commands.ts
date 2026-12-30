import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type McpConfig, type McpAuthResult, type ServerEntry } from "./types.ts";
import { supportsOAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import { updateStatusBar } from "./init-catalog.ts";
import { isLiteralRecordKey } from "./literal-secrets.ts";
import {
  interpolateSecretExpression,
  resolveBearerToken,
  hasServerUrl,
  resolveServerUrl,
} from "./utils.ts";
import { isAbortError } from "./runtime-owner.ts";
import { findUnavailableServerTarget, sanitizeCommandText } from "./mcp-inspection-commands.ts";

export function authEligibility(definition: ServerEntry): "eligible" | "disabled" | "unsupported" {
  if (isServerDisabled(definition)) {
    return "disabled";
  }
  return supportsOAuth(definition) ? "eligible" : "unsupported";
}

function unsupportedOAuthReason(definition: ServerEntry): string {
  const hasLocalTransport = [definition.command, definition.socket].some(
    (value) => typeof value === "string" && value.length > 0,
  );
  if (!hasServerUrl(definition) || hasLocalTransport) {
    return "OAuth authentication requires an HTTP server URL; stdio and socket servers do not support OAuth.";
  }
  if (definition.auth === false) {
    return 'Authentication is disabled by "auth": false. Remove it to use OAuth.';
  }
  if (definition.oauth === false) {
    return 'OAuth is disabled by "oauth": false. Remove it to use OAuth.';
  }
  if (hasConfiguredBearer(definition)) {
    return "This server is configured for bearer authentication; OAuth is not used while bearer credentials are configured.";
  }
  if (definition.headers && Object.keys(definition.headers).length > 0) {
    return 'Custom headers disable OAuth auto-detection. Set "auth": "oauth" to use OAuth with this server.';
  }
  return 'Set "auth": "oauth" to use OAuth for this HTTP server.';
}

function hasConfiguredBearer(definition: ServerEntry): boolean {
  const bearerTokenActive =
    definition.auth === "bearer" && (resolveBearerToken(definition)?.trim() ?? "") !== "";
  return (
    bearerTokenActive ||
    Object.entries(definition.headers ?? {}).some(
      ([key, value]) =>
        key.toLowerCase() === "authorization" &&
        /^Bearer\s+\S/i.test(
          (isLiteralRecordKey(definition.headers, key)
            ? value
            : interpolateSecretExpression(value)
          ).trim(),
        ),
    )
  );
}

function authPreconditionFailure(
  displayName: string,
  definition: ServerEntry,
  ui: ExtensionContext["ui"],
): McpAuthResult | undefined {
  const eligibility = authEligibility(definition);
  if (eligibility === "disabled") {
    const message = supportsOAuth(definition)
      ? `Server "${displayName}" is disabled. Run /mcp enable ${displayName} to enable it before authenticating.`
      : `Server "${displayName}" is disabled and cannot use OAuth authentication. ${unsupportedOAuthReason(definition)}`;
    ui.notify(message, "warning");
    return { ok: false, message };
  }

  if (eligibility === "unsupported") {
    const message = `Server "${displayName}" cannot use OAuth authentication. ${unsupportedOAuthReason(definition)}`;
    ui.notify(message, "error");
    return { ok: false, message };
  }

  return;
}

async function runAuthentication(input: {
  serverName: string;
  serverUrl: string;
  definition: ServerEntry;
  ctx: ExtensionContext;
  signal: AbortSignal | undefined;
  runtime: McpOAuthRuntime;
}): Promise<McpAuthResult> {
  const { serverName, serverUrl, definition, ctx, signal, runtime } = input;
  const ui = ctx.ui;
  const displayName = sanitizeCommandText(serverName);
  const { authenticate } = await import("./mcp-auth-flow.ts");
  await authenticate(serverName, serverUrl, definition, {
    onAuthorizationUrl: (authorizationUrl) => {
      ui.notify(
        `Open this URL to authenticate ${displayName}:\n\n${sanitizeCommandText(authorizationUrl)}\n\n` +
          "After approving, return to Pi; the local callback will complete automatically. " +
          "If the browser cannot reach localhost on this Pi session, use auth-start and auth-complete with the full redirected URL.",
        "info",
      );
    },
    ...(signal ? { signal } : {}),
    runtime,
  });
  if (signal?.aborted === true) {
    signal.throwIfAborted();
  }

  const message = `OAuth authentication successful for "${displayName}".`;
  ui.notify(message, "info");
  return { ok: true, message };
}

async function authenticationAttempt(
  input: Omit<Parameters<typeof runAuthentication>[0], "serverUrl">,
): Promise<McpAuthResult> {
  const { serverName, definition, ctx, signal: authSignal, runtime } = input;
  const ui = ctx.ui;
  const displayName = sanitizeCommandText(serverName);
  try {
    const serverUrl = resolveServerUrl(definition);
    if (serverUrl === undefined || serverUrl.length === 0) {
      const message = `Server "${displayName}" has no URL configured (OAuth requires HTTP transport)`;
      ui.notify(message, "error");
      return { ok: false, message };
    }

    ui.setStatus("mcp-auth", `Authenticating ${displayName}...`);
    return await runAuthentication({
      serverName,
      serverUrl,
      definition,
      ctx,
      signal: authSignal,
      runtime,
    });
  } catch (error) {
    if (authSignal?.aborted === true) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    ui.notify(`Failed to authenticate "${displayName}": ${sanitizeCommandText(message)}`, "error");
    return { ok: false, message };
  } finally {
    if (authSignal?.aborted !== true) {
      ui.setStatus("mcp-auth", undefined);
    }
  }
}

export async function authenticateServer(input: {
  serverName: string;
  config: McpConfig;
  ctx: ExtensionContext;
  signal?: AbortSignal | undefined;
  runtime: McpOAuthRuntime;
  state?: McpExtensionState | undefined;
}): Promise<McpAuthResult> {
  const { serverName, config, ctx, signal, runtime, state } = input;
  const ui = ctx.hasUI ? ctx.ui : undefined;
  const authSignal = signal ?? ctx.signal;
  if (!ui) {
    return { ok: false, message: "OAuth authentication requires an interactive session." };
  }

  const displayName = sanitizeCommandText(serverName);
  const definition = Object.hasOwn(config.mcpServers, serverName)
    ? config.mcpServers[serverName]
    : undefined;
  if (!definition) {
    const unavailable = state
      ? findUnavailableServerTarget({ state, ctx, targetServer: serverName })
      : undefined;
    const message = unavailable?.message ?? `Server "${displayName}" not found in config`;
    ui.notify(message, unavailable?.level ?? "error");
    return { ok: false, message };
  }
  const failure = authPreconditionFailure(displayName, definition, ui);
  if (failure) {
    return failure;
  }

  return authenticationAttempt({
    serverName,
    definition,
    ctx,
    signal: authSignal,
    runtime,
  });
}

async function removeCredentials(
  serverName: string,
  state: McpExtensionState,
  ui: ExtensionContext["ui"] | undefined,
): Promise<{ ok: boolean; message: string } | undefined> {
  const signal = state.owner.signal;
  try {
    const { removeAuth } = await import("./mcp-auth-flow.ts");
    const definition = Object.hasOwn(state.config.mcpServers, serverName)
      ? state.config.mcpServers[serverName]
      : undefined;
    const serverUrl = definition ? resolveServerUrl(definition) : undefined;
    if (serverUrl === undefined) {
      throw new Error("Cannot clear OAuth credentials without a configured MCP server URL");
    }
    await removeAuth(
      { serverName, serverUrl },
      {
        signal,
        runtime: state.oauthRuntime,
      },
    );
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (ui) {
      ui.notify(
        `Failed to clear OAuth credentials for "${sanitizeCommandText(serverName)}": ${sanitizeCommandText(message)}`,
        "error",
      );
    }
    return { ok: false, message };
  }

  return;
}

function logoutMessage(displayName: string, definition: ServerEntry): string {
  const message = `OAuth credentials cleared for "${displayName}".`;
  if (authEligibility(definition) === "eligible") {
    return message + ` Run /mcp-auth ${displayName} to authenticate again.`;
  }
  if (hasConfiguredBearer(definition)) {
    return message + " Configured bearer credentials remain active.";
  }
  if (definition.headers && Object.keys(definition.headers).length > 0) {
    return message + " Custom headers are still configured.";
  }
  return message;
}

export async function logoutServer(
  serverName: string,
  state: McpExtensionState,
  ctx: ExtensionContext,
): Promise<{ ok: boolean; message: string }> {
  const displayName = sanitizeCommandText(serverName);
  const definition = Object.hasOwn(state.config.mcpServers, serverName)
    ? state.config.mcpServers[serverName]
    : undefined;
  const ui = ctx.hasUI ? ctx.ui : undefined;
  if (!definition) {
    const unavailable = findUnavailableServerTarget({ state, ctx, targetServer: serverName });
    const message = unavailable?.message ?? `Server "${displayName}" not found in config`;
    ui?.notify(message, unavailable?.level ?? "error");
    return { ok: false, message };
  }

  const signal = state.owner.signal;
  const failure = await removeCredentials(serverName, state, ui);
  if (failure) {
    return failure;
  }

  state.owner.throwIfInactive();
  state.manager.invalidatePriorDiscovery(serverName);
  try {
    await state.manager.close(serverName);
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (ui) {
      ui.notify(
        `OAuth credentials were cleared for "${displayName}", but its connection could not be closed: ${sanitizeCommandText(message)}`,
        "error",
      );
    }
    return { ok: false, message };
  }

  state.owner.throwIfInactive();
  updateStatusBar(state);

  const message = logoutMessage(displayName, definition);
  ui?.notify(message, "info");
  return { ok: true, message };
}
