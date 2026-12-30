import { updateStatusBar } from "./host-catalog.ts";
export { updateStatusBar };
import type { McpExtensionState } from "./state.ts";
import type { ServerConnection } from "./server-manager.ts";
import { isServerDisabled } from "./types.ts";
import { publishMcpStatusSnapshot } from "./mcp-status.ts";
import { formatMcpStatus, sanitizeTerminalText } from "./utils.ts";
import { logger } from "./logger.ts";
import { throwIfAborted } from "./abort.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { getOwnRecordValue } from "./config-validation.ts";
import {
  ensureFailureBackoffMap,
  failureAgeSeconds,
  failureBackoffMs,
  failureRemainingSeconds,
  serverFailureBackoffMs,
  type FailureBackoffEntry,
} from "./server-status.ts";
import {
  applyConnectionMetadata,
  markKeepAliveAfterConnect,
  updateServerMetadata,
} from "./init-metadata.ts";
export { clearFailure } from "./init-metadata.ts";
const MAX_FAILURE_MESSAGE_CHARS = 8 * 1024;

function getFailureBackoffs(state: McpExtensionState): Map<string, FailureBackoffEntry> {
  return ensureFailureBackoffMap(state, (ownedEntries) => {
    state.owner.addCleanup(() => {
      for (const entry of ownedEntries.values()) {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
      }
      ownedEntries.clear();
    });
  });
}

function readStderrTail(state: McpExtensionState, serverName: string): string {
  try {
    return state.manager.getStderrTail(serverName);
  } catch {
    return "";
  }
}

export function recordFailure(state: McpExtensionState, serverName: string, message: string): void {
  const entries = getFailureBackoffs(state);
  const previous = entries.get(serverName);
  if (previous?.timer) {
    clearTimeout(previous.timer);
  }
  const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
  const backoffMs = failureBackoffMs(consecutiveFailures);
  const failedAt = Date.now();
  state.failureTracker.set(serverName, failedAt);
  state.failureMessages.set(serverName, message.slice(0, MAX_FAILURE_MESSAGE_CHARS));
  const tail = readStderrTail(state, serverName);
  if (tail.length > 0) {
    state.recentStderr?.set(serverName, tail);
  }
  const entry: FailureBackoffEntry = { consecutiveFailures, backoffMs, timer: undefined };
  const timer = setTimeout(() => {
    entry.timer = undefined;
    if (!state.owner.isActive()) {
      entries.delete(serverName);
      return;
    }
    if (state.failureTracker.get(serverName) === failedAt) {
      state.failureTracker.delete(serverName);
      publishMcpStatusSnapshot(state);
    }
  }, backoffMs);
  timer.unref();
  entry.timer = timer;
  entries.set(serverName, entry);
}

export function getFailureAgeSeconds(state: McpExtensionState, serverName: string): number | null {
  return failureAgeSeconds(
    state.failureTracker.get(serverName),
    Date.now(),
    serverFailureBackoffMs(state, serverName),
  );
}

export function getFailureRemainingSeconds(
  state: McpExtensionState,
  serverName: string,
): number | null {
  return failureRemainingSeconds(
    state.failureTracker.get(serverName),
    Date.now(),
    serverFailureBackoffMs(state, serverName),
  );
}

export function getFailureMessage(state: McpExtensionState, serverName: string): string | null {
  return state.failureMessages.get(serverName) ?? null;
}

async function canReconnectNeedsAuth(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
): Promise<NonNullable<McpExtensionState["config"]["mcpServers"][string]> | undefined> {
  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (
    !definition ||
    isServerDisabled(definition) ||
    !(await state.manager.hasFreshOAuthCredentials(serverName, definition, connection))
  ) {
    return undefined;
  }
  return definition;
}

function refreshConnectedServer(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
): void {
  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (
    state.staleCachedServers?.has(serverName) === true &&
    definition &&
    !isServerDisabled(definition)
  ) {
    applyConnectionMetadata(state, {
      serverName,
      connection,
      definition,
      reason: "stale-cache-refresh",
    });
    return;
  }
  updateServerMetadata(state, serverName);
  markKeepAliveAfterConnect(state, serverName);
}

export async function lazyConnect(
  state: McpExtensionState,
  serverName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  throwIfAborted(ownedSignal);
  const connection = state.manager.getConnection(serverName);
  if (connection?.status === "needs-auth") {
    const definition = await canReconnectNeedsAuth(state, serverName, connection);
    throwIfAborted(ownedSignal);
    return definition
      ? connectLazyServer(state, serverName, {
          definition,
          ownedSignal,
          staleConnection: connection,
        })
      : false;
  }
  if (connection?.status === "connected") {
    refreshConnectedServer(state, serverName, connection);
    return true;
  }

  const failedAgo = getFailureAgeSeconds(state, serverName);
  if (failedAgo !== null) {
    return false;
  }

  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (!definition || isServerDisabled(definition)) {
    return false;
  }

  return connectLazyServer(state, serverName, { definition, ownedSignal });
}

function activeServerDefinition(state: McpExtensionState, serverName: string) {
  const current = getOwnRecordValue(state.config.mcpServers, serverName);
  return state.owner.isActive() && current && !isServerDisabled(current) ? current : undefined;
}

async function connectLazyServer(
  state: McpExtensionState,
  serverName: string,
  {
    definition,
    ownedSignal,
    staleConnection,
  }: {
    definition: NonNullable<McpExtensionState["config"]["mcpServers"][string]>;
    ownedSignal: AbortSignal | undefined;
    staleConnection?: ServerConnection;
  },
): Promise<boolean> {
  try {
    if (state.ui) {
      const status = formatMcpStatus(state.config, `connecting to ${serverName}...`);
      state.ui.setStatus("mcp", status);
    }
    const newConnection = staleConnection
      ? await state.manager.reconnect(serverName, definition, staleConnection, ownedSignal)
      : await state.manager.connect(serverName, definition, ownedSignal);
    if (ownedSignal?.aborted === true) {
      return false;
    }
    const current = activeServerDefinition(state, serverName);
    if (!current || state.manager.getConnection(serverName) !== newConnection) {
      return false;
    }
    if (newConnection.status === "needs-auth") {
      return false;
    }
    applyConnectionMetadata(state, {
      serverName,
      connection: newConnection,
      definition: current,
      reason: "lazy-connect",
    });
    return true;
  } catch (error) {
    if (isAbortError(error, ownedSignal)) {
      throwIfAborted(ownedSignal);
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(`MCP: lazy connect failed for ${serverName}: ${sanitizeTerminalText(message)}`);
    if (activeServerDefinition(state, serverName)) {
      recordFailure(state, serverName, message);
    }
    return false;
  } finally {
    if (state.owner.isActive()) {
      updateStatusBar(state);
    }
  }
}

export function getEffectiveIdleTimeoutMinutes(
  state: McpExtensionState,
  serverName: string,
): number {
  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (!definition) {
    return typeof state.config.settings?.idleTimeout === "number"
      ? state.config.settings.idleTimeout
      : 10;
  }
  if (typeof definition.idleTimeout === "number") {
    return definition.idleTimeout;
  }
  const mode = definition.lifecycle ?? "lazy";
  if (mode === "eager" || mode === "lazy-keep-alive") {
    return 0;
  }
  return typeof state.config.settings?.idleTimeout === "number"
    ? state.config.settings.idleTimeout
    : 10;
}
