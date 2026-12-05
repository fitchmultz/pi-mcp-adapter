import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abort.ts";
import { isStringArray } from "./config-validation.ts";
import type { HostSession } from "./host-session.ts";
import { lazyConnect } from "./init-status.ts";
import { hasAnyPendingAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { McpExtensionState } from "./state.ts";
import {
  getServerToolPrefix,
  matchesServerToolNamePrefix,
  resolveToolPrefix,
} from "./tool-names.ts";
import { isServerDisabled } from "./types.ts";

export async function recoverSavedMcpTools(
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
  session: HostSession,
): Promise<void> {
  if (!("pendingMcpTools" in event) || !isStringArray(event.pendingMcpTools)) {
    return;
  }
  const pending = event.pendingMcpTools;
  if (pending.length === 0) {
    return;
  }
  const ready = await abortable(session.awaitReadyState(), ctx.signal);
  if (!ready) {
    return;
  }
  const { state } = ready;
  const definitions = Object.entries(state.config.mcpServers).map(([server, definition]) => ({
    server,
    definition,
    prefix: getServerToolPrefix(
      server,
      resolveToolPrefix(definition, state.config.settings?.toolPrefix),
    ),
  }));
  const servers = new Set<string>();
  for (const name of pending) {
    const matches = definitions.filter(({ prefix }) => matchesServerToolNamePrefix(name, prefix));
    const [match] = matches;
    // A saved name alone cannot distinguish colliding server prefixes.
    if (matches.length === 1 && match && !isServerDisabled(match.definition)) {
      servers.add(match.server);
    }
  }
  await Promise.all([...servers].map((server) => lazyConnect(state, server, ctx.signal)));
}

export interface WorkingSessionSaveEvent {
  readonly type: "working_session_save";
  readonly boundary: "turn" | "settled";
  readonly signal: AbortSignal;
  readonly invalidate?: (reason: string) => void;
}

export interface WorkingSessionReadiness {
  readonly blockers?: string[];
}

export interface DeferredToolSurfaceActions {
  readonly settlePins: boolean;
  readonly toolSync: boolean;
  readonly activateToolSearch: boolean;
  readonly promptSync: boolean;
}

/**
 * Coordinates with Pi's `working_session_save` hold so managed restarts never race tool
 * registrations or active-tool updates while a working-session snapshot is being captured.
 */
export class WorkingSessionCoordinator {
  private readonly activeSignals = new Set<AbortSignal>();
  private deferredSettlePins = false;
  private deferredToolSync = false;
  private deferredActivateToolSearch = false;
  private deferredPromptSync = false;

  isSaving(): boolean {
    return this.activeSignals.size > 0;
  }

  deferSettlePins(): void {
    this.deferredSettlePins = true;
  }

  deferToolSync(): void {
    this.deferredToolSync = true;
  }

  deferActivateToolSearch(): void {
    this.deferredActivateToolSearch = true;
  }

  deferPromptSync(): void {
    this.deferredPromptSync = true;
  }

  reset(): void {
    this.activeSignals.clear();
    this.deferredSettlePins = false;
    this.deferredToolSync = false;
    this.deferredActivateToolSearch = false;
    this.deferredPromptSync = false;
  }

  collectBlockers(state: McpExtensionState | null, oauthRuntime: McpOAuthRuntime | null): string[] {
    const blockers: string[] = [];
    if (oauthRuntime && hasAnyPendingAuth(oauthRuntime)) {
      blockers.push("MCP OAuth authentication is in progress");
    }
    if (state) {
      for (const [name, connection] of state.manager.getAllConnections()) {
        if (state.manager.inFlightCount(connection) > 0) {
          blockers.push(`MCP requests to ${name} are in progress`);
        }
      }
      if (state.activeScripts > 0) {
        blockers.push("MCP script execution is in progress");
      }
    }
    return blockers;
  }

  handleSave(
    event: WorkingSessionSaveEvent,
    blockers: string[],
    onFlush: (actions: DeferredToolSurfaceActions) => void,
  ): WorkingSessionReadiness {
    if (!event.signal.aborted) {
      this.activeSignals.add(event.signal);
      event.signal.addEventListener(
        "abort",
        () => {
          this.activeSignals.delete(event.signal);
          if (this.activeSignals.size === 0) {
            this.flush(onFlush);
          }
        },
        { once: true },
      );
    }
    return { blockers };
  }

  private flush(onFlush: (actions: DeferredToolSurfaceActions) => void): void {
    const actions: DeferredToolSurfaceActions = {
      settlePins: this.deferredSettlePins,
      toolSync: this.deferredToolSync,
      activateToolSearch: this.deferredActivateToolSearch,
      promptSync: this.deferredPromptSync,
    };
    this.deferredSettlePins = false;
    this.deferredToolSync = false;
    this.deferredActivateToolSearch = false;
    this.deferredPromptSync = false;
    if (
      actions.settlePins ||
      actions.toolSync ||
      actions.activateToolSearch ||
      actions.promptSync
    ) {
      onFlush(actions);
    }
  }
}
