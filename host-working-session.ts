import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { McpExtensionState } from "./state.ts";
import {
  branchToolChanges,
  getDeferredBranch,
  getDeferredEntry,
  pendingToolNames,
  type SavedToolContext,
  SAVED_TOOL_OWNERS,
} from "./tool-branch.ts";
import type { createToolLoader } from "./tool-loader.ts";
import type { McpConfig } from "./types.ts";
import { enabledServerPrefixes, guessOwnerByPrefix } from "./tool-names.ts";

function compileSavedToolOwners() {
  return Compile(Type.Array(Type.Object({ name: Type.String(), server: Type.String() })));
}

let savedToolOwners: ReturnType<typeof compileSavedToolOwners> | undefined;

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

type SavedToolRecoverySurface = {
  config: McpConfig;
  activate: () => Promise<{ state: McpExtensionState } | null>;
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">;
  serverForTool: ReturnType<typeof createToolLoader>["serverForTool"];
  syncToolSurface: () => void;
};

async function recoverConnections(
  state: McpExtensionState | null,
  servers: string[],
  surface: SavedToolRecoverySurface,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (servers.length === 0) {
    return false;
  }
  const live = state ?? (await surface.activate())?.state;
  if (!live) {
    return false;
  }
  live.owner.throwIfInactive();
  const alreadyConnected = servers.some(
    (server) => live.manager.getConnection(server)?.status === "connected",
  );
  const { lazyConnect } = await import("./init-catalog.ts");
  const attempts = Promise.all(servers.map((server) => lazyConnect(live, server, signal)));
  live.owner.track(attempts);
  await attempts;
  live.owner.throwIfInactive();
  if (alreadyConnected) {
    return true;
  }
  if (live.onToolMetadataUpdated !== undefined) {
    return false;
  }
  return servers.some((server) => live.manager.getConnection(server)?.status === "connected");
}

/** Distinguish an unreadable owner snapshot from an unrelated journal entry. */
function readSavedOwners(entry: SessionEntry) {
  if (entry.type !== "custom" || entry.customType !== SAVED_TOOL_OWNERS) {
    return;
  }
  savedToolOwners ??= compileSavedToolOwners();
  return savedToolOwners.Check(entry.data) ? entry.data : null;
}

/** Null means the recorded evidence names conflicting owners since the tool was last declared. */
function recordOwner(owners: Map<string, string | null>, name: string, server: string): void {
  const previous = owners.get(name);
  owners.set(name, previous === undefined || previous === server ? server : null);
}

function changedToolNames(entry: SessionEntry): string[] {
  const { toolsAdded, toolsRemoved } = branchToolChanges(entry) ?? {};
  return [...(toolsAdded ?? []), ...(toolsRemoved ?? [])].map(({ name }) => name);
}

function entryAffectsSavedOwners(entry: SessionEntry): boolean {
  return Boolean(readSavedOwners(entry)) || changedToolNames(entry).length > 0;
}

function branchAffectsSavedOwnersSince(
  manager: ExtensionContext["sessionManager"],
  previousLeafId: string | null,
  currentLeafId: string | null,
): boolean {
  if (previousLeafId === currentLeafId) {
    return false;
  }
  let id = currentLeafId;
  while (id !== null && id !== previousLeafId) {
    const entry = getDeferredEntry(manager, id);
    if (!entry) {
      return true;
    }
    if (entryAffectsSavedOwners(entry)) {
      return true;
    }
    id = entry.parentId;
  }
  return id !== previousLeafId;
}

function readBranchOwners(branch: readonly SessionEntry[]) {
  const saved = new Map<string, string | null>();
  const declared = new Set<string>();
  for (const entry of branch) {
    const snapshot = readSavedOwners(entry);
    if (snapshot) {
      saved.clear();
      for (const { name, server } of snapshot) {
        recordOwner(saved, name, server);
      }
    }
    const changes = branchToolChanges(entry);
    if (changes) {
      for (const name of changedToolNames(entry)) {
        declared.delete(name);
        saved.delete(name);
      }
      changes.toolsAdded?.forEach(({ name }) => {
        declared.add(name);
      });
    }
  }
  return { saved, declared };
}

function includeMissingSavedTools(
  ctx: SavedToolContext,
  pi: SavedToolRecoverySurface["pi"],
  { saved, declared }: ReturnType<typeof readBranchOwners>,
  pending: Set<string>,
): string[] {
  if (ctx.getPendingTools !== undefined) {
    return [];
  }
  const registered = new Map(pi.getAllTools().map(({ name, exposure }) => [name, exposure]));
  const hidden: string[] = [];
  for (const name of new Set([...saved.keys(), ...declared])) {
    if (!registered.has(name)) {
      pending.add(name);
    } else if (registered.get(name) === "hidden") {
      pending.add(name);
      hidden.push(name);
    }
  }
  return ctx.getPendingMcpTools === undefined ? [] : hidden;
}

function resolveRecoveryOwners(
  config: McpExtensionState["config"],
  pending: ReadonlySet<string>,
  owners: ReadonlyMap<string, string | null>,
): Map<string, string> {
  if (pending.size === 0) {
    return new Map();
  }
  const enabled = enabledServerPrefixes(config);
  const recovery = new Map<string, string>();
  for (const name of pending) {
    if (owners.has(name)) {
      const owner = owners.get(name);
      if (typeof owner === "string" && enabled.has(owner)) {
        recovery.set(name, owner);
      }
      continue;
    }
    const owner = guessOwnerByPrefix(name, enabled);
    if (typeof owner === "string") {
      recovery.set(name, owner);
    }
  }
  return recovery;
}

function activateRestoredTools(
  { pi, serverForTool }: SavedToolRecoverySurface,
  names: readonly string[],
  recovery: ReadonlyMap<string, string>,
): void {
  const registered = new Set(
    pi
      .getAllTools()
      .filter(({ exposure }) => exposure !== "hidden")
      .map(({ name }) => name),
  );
  const active = new Set(pi.getActiveTools());
  const restored = names.filter((name) => {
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

/** Records and restores tool ownership across branches and reports blockers to the host's save hook. */
export class WorkingSessionCoordinator {
  readonly savedToolNames = new Map<string, string | null>();
  private readonly restoredActiveOwners = new Map<string, string>();
  private pendingBranch: {
    readonly branch: ReturnType<typeof readBranchOwners>;
    readonly pending: ReadonlySet<string>;
    leafId: string | null;
    readonly sessionManager: ExtensionContext["sessionManager"];
  } | null = null;
  private savedOwnersCheckpoint: {
    readonly sessionManager: ExtensionContext["sessionManager"];
    readonly leafId: string | null;
    readonly previous: ReadonlyMap<string, string>;
    readonly invalidated: boolean;
  } | null = null;
  private checkSavedTools = true;
  private branchEpoch = 0;

  restoreBranch(
    ctx: SavedToolContext,
    { pi, serverForTool }: Pick<SavedToolRecoverySurface, "pi" | "serverForTool">,
  ): void {
    this.branchEpoch += 1;
    this.checkSavedTools = true;
    this.savedOwnersCheckpoint = null;
    const pending = new Set(pendingToolNames(ctx));
    const leafId = ctx.sessionManager.getLeafId();
    const branch = readBranchOwners(getDeferredBranch(ctx.sessionManager));
    this.pendingBranch = {
      branch,
      pending,
      leafId,
      sessionManager: ctx.sessionManager,
    };
    this.refreshSavedToolNames(branch, pending);
    this.restoredActiveOwners.clear();
    // Pi clears a selected name from its pending list if a lookalike is already registered.
    // Remember its owner before a catalog refresh can hide it.
    for (const name of pi.getActiveTools()) {
      const server = serverForTool(name);
      if (server !== undefined) {
        this.restoredActiveOwners.set(name, server);
      }
    }
  }

  reserveForConfig(config: McpExtensionState["config"]): void {
    const inspected = this.pendingBranch;
    if (inspected === null) {
      return;
    }
    let current = inspected;
    const leafId = inspected.sessionManager.getLeafId();
    if (branchAffectsSavedOwnersSince(inspected.sessionManager, inspected.leafId, leafId)) {
      const branch = readBranchOwners(getDeferredBranch(inspected.sessionManager));
      current = { ...inspected, branch, leafId };
      this.pendingBranch = current;
    } else {
      inspected.leafId = leafId;
    }
    this.refreshSavedToolNames(current.branch, current.pending, config);
  }

  private refreshSavedToolNames(
    branch: ReturnType<typeof readBranchOwners>,
    pending: ReadonlySet<string>,
    config?: McpExtensionState["config"],
  ): void {
    this.savedToolNames.clear();
    for (const [name, owner] of branch.saved) {
      this.savedToolNames.set(name, owner);
    }
    if (config === undefined) {
      return;
    }
    const enabled = enabledServerPrefixes(config);
    for (const name of new Set([...pending, ...branch.declared])) {
      if (this.savedToolNames.has(name)) {
        continue;
      }
      const owner = guessOwnerByPrefix(name, enabled);
      if (owner !== undefined) {
        this.savedToolNames.set(name, owner);
      }
    }
  }

  reset(): void {
    this.branchEpoch += 1;
    this.checkSavedTools = true;
    this.pendingBranch = null;
    this.savedOwnersCheckpoint = null;
    this.savedToolNames.clear();
    this.restoredActiveOwners.clear();
  }

  collectBlockers(state: McpExtensionState | null, authPending: boolean): string[] {
    const blockers: string[] = [];
    if (authPending) {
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

  private recordOwnersCheckpoint(
    manager: ExtensionContext["sessionManager"],
    leafId: string | null,
    previous: ReadonlyMap<string, string>,
    invalidated: boolean,
  ): { previous: ReadonlyMap<string, string>; invalidated: boolean } {
    this.savedOwnersCheckpoint = { sessionManager: manager, leafId, previous, invalidated };
    return { previous, invalidated };
  }

  private walkSavedOwners(
    manager: ExtensionContext["sessionManager"],
    leafId: string | null,
    checkpoint: WorkingSessionCoordinator["savedOwnersCheckpoint"],
  ): { previous: ReadonlyMap<string, string>; invalidated: boolean } {
    const changedAfter = new Set<string>();
    for (let id = leafId; id !== null;) {
      if (checkpoint !== null && id === checkpoint.leafId) {
        const invalidated =
          checkpoint.invalidated || [...changedAfter].some((name) => checkpoint.previous.has(name));
        return { previous: checkpoint.previous, invalidated };
      }
      const entry = getDeferredEntry(manager, id);
      if (!entry) {
        break;
      }
      const saved = readSavedOwners(entry);
      if (saved) {
        const previous = new Map(saved.map(({ name, server }) => [name, server]));
        return { previous, invalidated: [...changedAfter].some((name) => previous.has(name)) };
      }
      for (const name of changedToolNames(entry)) {
        changedAfter.add(name);
      }
      id = entry.parentId;
    }
    return { previous: new Map(), invalidated: false };
  }

  private findLatestSavedOwners(manager: ExtensionContext["sessionManager"]): {
    previous: ReadonlyMap<string, string>;
    invalidated: boolean;
  } {
    const leafId = manager.getLeafId();
    const checkpoint =
      this.savedOwnersCheckpoint?.sessionManager === manager ? this.savedOwnersCheckpoint : null;
    if (checkpoint?.leafId === leafId) {
      return { previous: checkpoint.previous, invalidated: checkpoint.invalidated };
    }
    const { previous, invalidated } = this.walkSavedOwners(manager, leafId, checkpoint);
    return this.recordOwnersCheckpoint(manager, leafId, previous, invalidated);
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
    const { previous, invalidated } = this.findLatestSavedOwners(manager);
    if (
      invalidated ||
      tools.length !== previous.size ||
      tools.some(({ name, server }) => previous.get(name) !== server)
    ) {
      event.appendEntry(SAVED_TOOL_OWNERS, tools);
    }
  }

  private includeWrongOwnerTools(
    { pi, serverForTool }: SavedToolRecoverySurface,
    pending: Set<string>,
    activate: string[],
  ): boolean {
    const active = new Set(pi.getActiveTools());
    let hasWrongOwner = false;
    for (const [name, owner] of this.savedToolNames) {
      const registered = serverForTool(name);
      const wrongOwner = registered !== undefined && registered !== owner;
      hasWrongOwner ||= wrongOwner;
      if (typeof owner !== "string") {
        continue;
      }
      const restored = this.restoredActiveOwners.get(name);
      const selectedLookalike = wrongOwner
        ? active.has(name)
        : restored !== undefined && restored !== owner;
      if (selectedLookalike && !pending.has(name)) {
        activate.push(name);
        pending.add(name);
      } else if (wrongOwner) {
        pending.add(name);
      }
    }
    return hasWrongOwner;
  }

  private inspectPendingBranch(ctx: SavedToolContext, pending: ReadonlySet<string>) {
    const inspected = this.pendingBranch;
    const leafId = ctx.sessionManager.getLeafId();
    // A still-pending name can retry recovery without scanning its branch again unless
    // new tool declarations or owner snapshots landed since.
    if (
      !this.checkSavedTools &&
      inspected !== null &&
      inspected.sessionManager === ctx.sessionManager &&
      [...pending].every((name) => inspected.pending.has(name)) &&
      !branchAffectsSavedOwnersSince(ctx.sessionManager, inspected.leafId, leafId)
    ) {
      inspected.leafId = leafId;
      return inspected.branch;
    }
    const branch = readBranchOwners(getDeferredBranch(ctx.sessionManager));
    this.pendingBranch = {
      branch,
      pending: new Set(pending),
      leafId,
      sessionManager: ctx.sessionManager,
    };
    return branch;
  }

  async recoverSavedMcpTools(
    state: McpExtensionState | null,
    ctx: SavedToolContext,
    surface: SavedToolRecoverySurface,
  ): Promise<void> {
    const pending = new Set(pendingToolNames(ctx));
    const checkSavedTools = this.checkSavedTools;
    const { config } = surface;
    if (!checkSavedTools && pending.size === 0) {
      return;
    }
    const branch = this.inspectPendingBranch(ctx, pending);
    this.checkSavedTools = false;
    this.refreshSavedToolNames(branch, pending, config);
    const activate = checkSavedTools
      ? includeMissingSavedTools(ctx, surface.pi, branch, pending)
      : [];
    const hasWrongOwner =
      checkSavedTools && this.includeWrongOwnerTools(surface, pending, activate);
    const recovery = resolveRecoveryOwners(config, pending, branch.saved);
    for (const [name, owner] of recovery) {
      this.savedToolNames.set(name, owner);
    }
    const epoch = this.branchEpoch;
    const servers = [...new Set(recovery.values())];
    const needsSync = await recoverConnections(state, servers, surface, ctx.signal);
    if (epoch !== this.branchEpoch) {
      return;
    }
    if (needsSync || hasWrongOwner) {
      surface.syncToolSurface();
    }
    if (activate.length > 0) {
      activateRestoredTools(surface, activate, recovery);
    }
  }
}
