import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LiveServerToggleResult } from "./host-contract.ts";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type ServerEntry } from "./types.ts";
import {
  MAX_CONCURRENT_SERVER_CONNECTS,
  applyConnectionMetadata,
  updateStatusBar,
  recordFailure,
} from "./init-catalog.ts";
import { parallelLimit, sanitizeTerminalText } from "./utils.ts";
import { isAbortError } from "./runtime-owner.ts";
import type { ServerConnection } from "./server-manager.ts";
import { findUnavailableServerTarget } from "./mcp-inspection-commands.ts";
async function connectServer(
  state: McpExtensionState,
  name: string,
  definition: ServerEntry,
  afterAuth: boolean,
): Promise<ServerConnection> {
  const previous = afterAuth ? state.manager.getConnection(name) : undefined;
  state.manager.invalidatePriorDiscovery(name);
  if (!afterAuth) {
    await state.manager.close(name, "reconnect");
  }
  state.owner.throwIfInactive();
  const connection = previous
    ? await state.manager.reconnect(name, definition, previous, state.owner.signal)
    : await state.manager.connect(name, definition, state.owner.signal);
  state.owner.throwIfInactive();
  return connection;
}

function notifyReconnected(
  ui: ExtensionContext["ui"] | undefined,
  name: string,
  connection: ServerConnection,
  skippedCount: number,
): void {
  if (!ui) {
    return;
  }
  const displayName = sanitizeTerminalText(name);
  ui.notify(
    `MCP: Reconnected to ${displayName} (${connection.tools.length} tools, ${connection.resources.length} resources)`,
    "info",
  );
  if (skippedCount > 0) {
    ui.notify(`MCP: ${displayName} - ${skippedCount} tools skipped`, "warning");
  }
}

function handleReconnectFailure(
  state: McpExtensionState,
  ctx: ExtensionContext,
  name: string,
  error: unknown,
): false {
  const message = error instanceof Error ? error.message : String(error);
  recordFailure(state, name, message);
  if (ctx.hasUI) {
    ctx.ui.notify(
      `MCP: Failed to reconnect to ${sanitizeTerminalText(name)}: ${sanitizeTerminalText(message)}`,
      "error",
    );
  }
  updateStatusBar(state);
  return false;
}

function notifyAuthenticationRequired(
  state: McpExtensionState,
  ui: ExtensionContext["ui"] | undefined,
  name: string,
  afterAuth: boolean,
): false {
  if (ui) {
    const displayName = sanitizeTerminalText(name);
    ui.notify(
      afterAuth
        ? `MCP: ${displayName} still requires OAuth after authentication. The server rejected the newly exchanged credentials; check the server's OAuth or account access.`
        : `MCP: ${displayName} requires OAuth. Run /mcp-auth ${displayName} first.`,
      "warning",
    );
  }
  updateStatusBar(state);
  return false;
}

interface ReconnectSuccess {
  readonly connection: ServerConnection;
  readonly skippedCount: number;
}

async function reconnectServerCore(
  state: McpExtensionState,
  ctx: ExtensionContext,
  name: string,
  afterAuth: boolean,
): Promise<ReconnectSuccess | false> {
  state.owner.throwIfInactive();
  const definition = Object.hasOwn(state.config.mcpServers, name)
    ? state.config.mcpServers[name]
    : undefined;
  const ui = ctx.hasUI ? ctx.ui : undefined;
  const signal = state.owner.signal;
  if (!definition) {
    if (ui) {
      const unavailable = findUnavailableServerTarget({ state, ctx, targetServer: name });
      if (unavailable !== undefined) {
        ui.notify(unavailable.message, unavailable.level);
      } else {
        ui.notify(`Server "${sanitizeTerminalText(name)}" not found in config`, "error");
      }
    }
    return false;
  }
  if (isServerDisabled(definition)) {
    if (ui) {
      const displayName = sanitizeTerminalText(name);
      ui.notify(`MCP: ${displayName} is disabled. Run /mcp enable ${displayName}.`, "warning");
    }
    return false;
  }

  try {
    const connection = await connectServer(state, name, definition, afterAuth);
    state.owner.throwIfInactive();
    if (connection.status === "needs-auth") {
      return notifyAuthenticationRequired(state, ui, name, afterAuth);
    }

    const skippedCount = applyConnectionMetadata(state, {
      serverName: name,
      connection,
      definition,
      reason: "command-reconnect",
    });
    updateStatusBar(state);
    return { connection, skippedCount };
  } catch (error) {
    if (!state.owner.isActive() || isAbortError(error, signal)) {
      throw error;
    }
    return handleReconnectFailure(state, ctx, name, error);
  }
}

export async function reconnectServer(
  state: McpExtensionState,
  ctx: ExtensionContext,
  name: string,
  afterAuth = false,
): Promise<boolean> {
  const success = await reconnectServerCore(state, ctx, name, afterAuth);
  if (success === false) {
    return false;
  }
  state.owner.throwIfInactive();
  notifyReconnected(ctx.hasUI ? ctx.ui : undefined, name, success.connection, success.skippedCount);
  return true;
}

export async function reconnectServers(
  state: McpExtensionState,
  ctx: ExtensionContext,
  targetServer?: string,
): Promise<void> {
  if (
    targetServer !== undefined &&
    targetServer.length > 0 &&
    !Object.hasOwn(state.config.mcpServers, targetServer)
  ) {
    if (ctx.hasUI) {
      const unavailable = findUnavailableServerTarget({ state, ctx, targetServer });
      if (unavailable !== undefined) {
        ctx.ui.notify(unavailable.message, unavailable.level);
      } else {
        ctx.ui.notify(
          `Server "${sanitizeTerminalText(targetServer)}" not found in config`,
          "error",
        );
      }
    }
    return;
  }

  if (targetServer !== undefined && targetServer.length > 0) {
    await reconnectServer(state, ctx, targetServer);
    state.owner.throwIfInactive();
    await state.manager.waitForSkills([targetServer]);
    state.owner.throwIfInactive();
    updateStatusBar(state);
    return;
  }

  const names = Object.entries(state.config.mcpServers)
    .filter(([, entry]) => !isServerDisabled(entry))
    .map(([name]) => name);
  if (names.length === 0) {
    if (ctx.hasUI) {
      ctx.ui.notify("MCP: No enabled servers to reconnect.", "info");
    }
    updateStatusBar(state);
    return;
  }
  const outcomes = await parallelLimit(names, MAX_CONCURRENT_SERVER_CONNECTS, (name) =>
    reconnectServerCore(state, ctx, name, false),
  );
  state.owner.throwIfInactive();
  // The explicit reconnect command may reload Pi to show the newly verified skills.
  await state.manager.waitForSkills(names);
  state.owner.throwIfInactive();

  if (ctx.hasUI) {
    const summary = outcomes.flatMap((outcome, index) => {
      if (outcome === false) {
        return [];
      }
      const name = sanitizeTerminalText(names[index] ?? "");
      const skipped = outcome.skippedCount > 0 ? `, ${outcome.skippedCount} tools skipped` : "";
      return [
        `${name} (${outcome.connection.tools.length} tools, ${outcome.connection.resources.length} resources${skipped})`,
      ];
    });
    if (summary.length > 0) {
      ctx.ui.notify(
        `MCP: Reconnected ${summary.length} server${summary.length === 1 ? "" : "s"}: ${summary.join("; ")}`,
        "info",
      );
    }
  }

  updateStatusBar(state);
}

export async function connectEnabledServerLive(
  state: McpExtensionState,
  name: string,
  definition: ServerEntry,
  signal: AbortSignal | undefined,
): Promise<LiveServerToggleResult> {
  const existing = state.manager.getConnection(name);
  if (existing?.status === "connected") {
    return { applied: true, outcome: "connected", toolCount: existing.tools.length };
  }
  try {
    const connection = await state.manager.connect(name, definition, signal);
    state.owner.throwIfInactive();
    if (connection.status === "needs-auth") {
      return { applied: true, outcome: "needs-auth" };
    }
    applyConnectionMetadata(state, {
      serverName: name,
      connection,
      definition,
      reason: "command-enable",
    });
    return { applied: true, outcome: "connected", toolCount: connection.tools.length };
  } catch (error) {
    if (!state.owner.isActive() || isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    recordFailure(state, name, message);
    return { applied: true, outcome: "failed", errorMessage: message };
  }
}
