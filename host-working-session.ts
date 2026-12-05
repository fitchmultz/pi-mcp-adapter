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

type SavedToolRecoverySurface = {
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">;
  serverForTool: ReturnType<typeof createToolLoader>["serverForTool"];
  syncToolSurface: () => void;
};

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
    : undefined;
}

/** Null means the recorded evidence names conflicting owners since the tool was last declared. */
function recordOwner(owners: Map<string, string | null>, name: string, server: string): void {
  const previous = owners.get(name);
  owners.set(name, previous === undefined || previous === server ? server : null);
}

function changedToolNames(entry: SessionEntry): string[] {
  if (entry.type !== "message" || entry.message.role !== "system") {
    return [];
  }
  const { toolsAdded, toolsRemoved } = entry.message;
  return [...(toolsAdded ?? []), ...(toolsRemoved ?? [])].map(({ name }) => name);
}

function readBranchOwners(branch: readonly SessionEntry[], pending: ReadonlySet<string>) {
  const saved = new Map<string, string | null>();
  const legacy = new Map<string, string | null>();
  const calls = new Map<string, string>();
  for (const entry of branch) {
    const snapshot = readSavedOwners(entry);
    if (snapshot !== undefined) {
      saved.clear();
      for (const { name, server } of snapshot) {
        recordOwner(saved, name, server);
      }
    }
    if (entry.type !== "message") {
      continue;
    }
    const message = entry.message;
    if (message.role === "system") {
      for (const name of changedToolNames(entry)) {
        saved.delete(name);
        legacy.delete(name);
      }
    } else {
      const owner = readLegacyOwner(message, calls, pending);
      if (owner) {
        recordOwner(legacy, owner.name, owner.server);
      }
    }
  }
  return { saved, owners: new Map([...legacy, ...saved]) };
}

function includeMissingSavedTools(
  pi: SavedToolRecoverySurface["pi"],
  saved: ReadonlyMap<string, string | null>,
  pending: Set<string>,
): string[] {
  if (saved.size === 0) {
    return [];
  }
  const registered = new Map(pi.getAllTools().map(({ name, exposure }) => [name, exposure]));
  const hidden: string[] = [];
  for (const name of saved.keys()) {
    if (!registered.has(name)) {
      pending.add(name);
    } else if (registered.get(name) === "hidden") {
      pending.add(name);
      hidden.push(name);
    }
  }
  return hidden;
}

function resolveRecoveryOwners(
  config: McpExtensionState["config"],
  pending: ReadonlySet<string>,
  owners: ReadonlyMap<string, string | null>,
): Map<string, string> {
  if (pending.size === 0) {
    return new Map();
  }
  const enabled = new Map(
    Object.entries(config.mcpServers)
      .filter(([, definition]) => !isServerDisabled(definition))
      .map(([server, definition]) => [
        server,
        getServerToolPrefix(server, resolveToolPrefix(definition, config.settings?.toolPrefix)),
      ]),
  );
  const recovery = new Map<string, string>();
  for (const name of pending) {
    if (owners.has(name)) {
      const owner = owners.get(name);
      if (typeof owner === "string" && enabled.has(owner)) {
        recovery.set(name, owner);
      }
      continue;
    }
    const matches = [...enabled].filter(([, prefix]) => matchesServerToolNamePrefix(name, prefix));
    const [match] = matches;
    if (match !== undefined && matches.length === 1) {
      recovery.set(name, match[0]);
    }
  }
  return recovery;
}

function activateRestoredHiddenTools(
  { pi, serverForTool }: SavedToolRecoverySurface,
  hidden: readonly string[],
  recovery: ReadonlyMap<string, string>,
): void {
  // Pi considers a hidden registration present, so it doesn't keep the name pending.
  const registered = new Set(
    pi
      .getAllTools()
      .filter(({ exposure }) => exposure !== "hidden")
      .map(({ name }) => name),
  );
  const active = new Set(pi.getActiveTools());
  const restored = hidden.filter((name) => {
    const owner = recovery.get(name);
    return (
      owner !== undefined &&
      owner === serverForTool(name) &&
      registered.has(name) &&
      !active.has(name)
    );
  });
  if (restored.length > 0) {
    pi.setActiveTools([...active, ...restored]);
  }
}

/**
 * Coordinates with Pi's `working_session_save` hold so managed restarts never race tool
 * registrations or active-tool updates while a working-session snapshot is being captured.
 */
export class WorkingSessionCoordinator {
  private readonly activeSignals = new Set<AbortSignal>();
  readonly savedToolNames = new Map<string, string>();
  private checkSavedTools = true;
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

  restoreBranch(): void {
    this.checkSavedTools = true;
    this.savedToolNames.clear();
  }

  reset(): void {
    this.restoreBranch();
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
    const branch = getDeferredBranch(manager);
    const latest = branch.findLastIndex((entry) => readSavedOwners(entry) !== undefined);
    const latestEntry = branch[latest];
    const previous = new Map(
      (latestEntry === undefined ? [] : (readSavedOwners(latestEntry) ?? [])).map(
        ({ name, server }) => [name, server],
      ),
    );
    if (
      tools.length !== previous.size ||
      tools.some(({ name, server }) => previous.get(name) !== server) ||
      branch
        .slice(latest + 1)
        .some((entry) => changedToolNames(entry).some((name) => previous.has(name)))
    ) {
      event.appendEntry(SAVED_TOOL_OWNERS, tools);
    }
  }

  async recoverSavedMcpTools(
    state: McpExtensionState | null,
    ctx: ExtensionContext & { readonly getPendingMcpTools?: () => readonly string[] },
    surface: SavedToolRecoverySurface,
  ): Promise<void> {
    const pending = new Set(ctx.getPendingMcpTools?.() ?? []);
    const checkSavedTools = this.checkSavedTools;
    if (!state || (!checkSavedTools && pending.size === 0)) {
      return;
    }
    this.checkSavedTools = false;
    const { saved, owners } = readBranchOwners(getDeferredBranch(ctx.sessionManager), pending);
    const hidden = checkSavedTools ? includeMissingSavedTools(surface.pi, saved, pending) : [];
    const recovery = resolveRecoveryOwners(state.config, pending, owners);
    for (const [name, owner] of recovery) {
      this.savedToolNames.set(name, owner);
    }
    const servers = [...new Set(recovery.values())];
    const alreadyConnected = servers.some(
      (server) => state.manager.getConnection(server)?.status === "connected",
    );
    await Promise.all(servers.map((server) => lazyConnect(state, server, ctx.signal)));
    if (alreadyConnected) {
      surface.syncToolSurface();
    }
    if (hidden.length > 0) {
      activateRestoredHiddenTools(surface, hidden, recovery);
    }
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
