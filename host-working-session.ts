import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { isServerDisabled } from "./config-protocol.ts";
import { lazyConnect } from "./init-status.ts";
import { hasAnyPendingAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type { McpExtensionState } from "./state.ts";
import { getDeferredBranch, type createToolLoader } from "./tool-loader.ts";
import {
  getServerToolPrefix,
  matchesServerToolNamePrefix,
  resolveToolPrefix,
} from "./tool-names.ts";

const SAVED_TOOL_OWNERS = "mcp-adapter:saved-tool-owners/v1";
const savedToolOwners = Compile(
  Type.Array(Type.Object({ name: Type.String(), server: Type.String() })),
);
const legacyToolResult = Compile(
  Type.Object({
    server: Type.String(),
    tool: Type.String(),
    mode: Type.Optional(Type.Undefined()),
    mcpResult: Type.Object({}),
  }),
);

export interface WorkingSessionSaveEvent {
  readonly type: "working_session_save";
  readonly boundary: "turn" | "settled";
  readonly signal: AbortSignal;
  readonly invalidate?: (reason: string) => void;
  readonly appendEntry?: (customType: string, data: unknown) => void;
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

function readLegacyOwner(
  message: Extract<SessionEntry, { type: "message" }>["message"],
  calls: Map<string, string>,
  names: ReadonlySet<string>,
): { name: string; server: string } | undefined {
  if (message.role === "assistant") {
    for (const part of message.content) {
      if (part.type === "toolCall" && names.has(part.name)) {
        calls.set(part.id, part.name);
      }
    }
  }
  if (message.role === "toolResult") {
    const name = calls.get(message.toolCallId);
    calls.delete(message.toolCallId);
    if (!message.isError && name === message.toolName && legacyToolResult.Check(message.details)) {
      return { name, server: message.details.server };
    }
  }
  return;
}

function readSavedOwners(entry: SessionEntry) {
  return entry.type === "custom" &&
    entry.customType === SAVED_TOOL_OWNERS &&
    savedToolOwners.Check(entry.data)
    ? entry.data
    : [];
}

/** Null means the branch names conflicting owners since the tool was last declared. */
function readBranchOwners(
  manager: ExtensionContext["sessionManager"],
  names: ReadonlySet<string>,
  mode: "saved" | "recovery",
): Map<string, string | null> {
  const owners = new Map<string, string | null>();
  const calls = new Map<string, string>();
  const record = (name: string, server: string) => {
    if (!names.has(name)) {
      return;
    }
    const previous = owners.get(name);
    owners.set(
      name,
      mode === "saved" || previous === undefined || previous === server ? server : null,
    );
  };
  for (const entry of getDeferredBranch(manager)) {
    for (const { name, server } of readSavedOwners(entry)) {
      record(name, server);
    }
    if (entry.type !== "message") {
      continue;
    }
    const message = entry.message;
    if (message.role === "system") {
      message.toolsAdded?.forEach((tool) => owners.delete(tool.name));
      message.toolsRemoved?.forEach((tool) => owners.delete(tool.name));
    } else if (mode === "recovery") {
      const owner = readLegacyOwner(message, calls, names);
      if (owner) {
        record(owner.name, owner.server);
      }
    }
  }
  return owners;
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

  saveToolOwners(
    event: WorkingSessionSaveEvent,
    manager: ExtensionContext["sessionManager"],
    pi: Pick<ExtensionAPI, "getActiveTools">,
    { serverForTool }: Pick<ReturnType<typeof createToolLoader>, "serverForTool">,
  ): void {
    if (!event.appendEntry) {
      return;
    }
    const tools = pi.getActiveTools().flatMap((name) => {
      const server = serverForTool(name);
      return server === undefined ? [] : [{ name, server }];
    });
    if (tools.length === 0) {
      return;
    }
    const previous = readBranchOwners(manager, new Set(tools.map((tool) => tool.name)), "saved");
    const changed = tools.filter(({ name, server }) => previous.get(name) !== server);
    if (changed.length > 0) {
      event.appendEntry(SAVED_TOOL_OWNERS, changed);
    }
  }

  async recoverSavedMcpTools(
    state: McpExtensionState | null,
    ctx: ExtensionContext & { readonly getPendingMcpTools?: () => readonly string[] },
  ): Promise<void> {
    const pending = typeof ctx.getPendingMcpTools === "function" ? ctx.getPendingMcpTools() : [];
    if (!state || pending.length === 0) {
      return;
    }
    const owners = readBranchOwners(ctx.sessionManager, new Set(pending), "recovery");
    const enabled = new Map(
      Object.entries(state.config.mcpServers)
        .filter(([, definition]) => !isServerDisabled(definition))
        .map(([server, definition]) => [
          server,
          getServerToolPrefix(
            server,
            resolveToolPrefix(definition, state.config.settings?.toolPrefix),
          ),
        ]),
    );
    const servers = new Set<string>();
    for (const name of pending) {
      const owner = owners.get(name);
      if (typeof owner === "string" && enabled.has(owner)) {
        servers.add(owner);
        continue;
      }
      const matches = [...enabled].filter(([, prefix]) =>
        matchesServerToolNamePrefix(name, prefix),
      );
      const [match] = matches;
      if (match !== undefined && matches.length === 1) {
        servers.add(match[0]);
      }
    }
    await Promise.all([...servers].map((server) => lazyConnect(state, server, ctx.signal)));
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
