import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abort.ts";
import { isStringArray } from "./config-validation.ts";
import type { HostSession } from "./host-session.ts";
import { lazyConnect } from "./init-status.ts";
import { hasAnyPendingAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import { asObjectRecord, isUnknownArray } from "./mcp-output-values.ts";
import { computeSafeServerHash } from "./metadata-cache.ts";
import type { McpExtensionState } from "./state.ts";
import { getDeferredBranch } from "./tool-loader.ts";
import type { CatalogBinding, CatalogReservations, Selection } from "./tool-loader-catalog.ts";
import { getBaseToolName } from "./tool-metadata.ts";
import { disambiguateToolName } from "./tool-names.ts";
import { isServerDisabled, type McpConfig } from "./types.ts";

const SAVED_TOOL_OWNERS_ENTRY = "mcp-adapter:saved-tool-owners/v1";
type SavedToolOwner = Selection & { name: string; configHash: string };
type OwnerEvidence =
  | ({ kind: "saved" } & SavedToolOwner)
  | ({ kind: "legacy" } & Selection)
  | { kind: "conflict" };
type BranchMessage = Extract<SessionEntry, { type: "message" }>["message"];
type LegacyResult = Extract<BranchMessage, { role: "toolResult" }>;
type OwnerScan = {
  readonly names: ReadonlySet<string>;
  readonly owners: Map<string, OwnerEvidence>;
  readonly calls: Map<string, string>;
};

function parseSavedToolOwner(value: unknown): SavedToolOwner | undefined {
  const record = asObjectRecord(value);
  if (!record) {
    return;
  }
  const { name, server, tool, configHash } = record;
  return typeof name === "string" &&
    typeof server === "string" &&
    typeof tool === "string" &&
    typeof configHash === "string"
    ? { name, server, tool, configHash }
    : undefined;
}

function recordSavedOwners(scan: OwnerScan, data: unknown): void {
  if (!isUnknownArray(data)) {
    return;
  }
  const saved = Array.from(data, parseSavedToolOwner);
  if (!saved.every((owner) => owner !== undefined)) {
    return;
  }
  for (const owner of saved) {
    if (scan.names.has(owner.name)) {
      scan.owners.set(owner.name, { kind: "saved", ...owner });
    }
  }
}

function resultToolSelection(details: unknown): Selection | undefined {
  const record = asObjectRecord(details);
  // Direct adapter results author `server`/`tool` themselves; remote data sits under mcpResult.
  return record &&
    typeof record.server === "string" &&
    typeof record.tool === "string" &&
    record.mode === undefined &&
    asObjectRecord(record.mcpResult)
    ? { server: record.server, tool: record.tool }
    : undefined;
}

function recordLegacyResult(scan: OwnerScan, message: LegacyResult): void {
  const name = scan.calls.get(message.toolCallId);
  scan.calls.delete(message.toolCallId);
  if (name === undefined || name !== message.toolName || message.isError) {
    return;
  }
  const selection = resultToolSelection(message.details);
  if (selection === undefined) {
    return;
  }
  const previous = scan.owners.get(name);
  if (!previous) {
    scan.owners.set(name, { kind: "legacy", ...selection });
  } else if (
    previous.kind !== "conflict" &&
    (previous.server !== selection.server || previous.tool !== selection.tool)
  ) {
    scan.owners.set(name, { kind: "conflict" });
  }
}

function replayOwnerEvidence(scan: OwnerScan, message: BranchMessage): void {
  if (message.role === "system") {
    // A prior binding cannot attest to a later selection of the same name.
    for (const tool of [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])]) {
      scan.owners.delete(tool.name);
    }
  } else if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "toolCall" && scan.names.has(block.name)) {
        scan.calls.set(block.id, block.name);
      }
    }
  } else if (message.role === "toolResult") {
    recordLegacyResult(scan, message);
  }
}

function branchToolOwners(
  manager: ExtensionContext["sessionManager"],
  names: ReadonlySet<string>,
): ReadonlyMap<string, OwnerEvidence> {
  const scan: OwnerScan = { names, owners: new Map(), calls: new Map() };
  for (const entry of getDeferredBranch(manager)) {
    if (entry.type === "custom" && entry.customType === SAVED_TOOL_OWNERS_ENTRY) {
      recordSavedOwners(scan, entry.data);
    } else if (entry.type === "message") {
      replayOwnerEvidence(scan, entry.message);
    }
  }
  return scan.owners;
}

export function captureSavedMcpToolOwners(
  event: WorkingSessionSaveEvent,
  manager: ExtensionContext["sessionManager"],
  active: readonly string[],
  ownerForTool: (name: string) => CatalogBinding | undefined,
): void {
  if (!event.appendEntry) {
    return;
  }

  const selected: SavedToolOwner[] = [];
  for (const name of active) {
    const owner = ownerForTool(name);
    if (owner?.configHash !== undefined) {
      const { server, tool, configHash } = owner;
      selected.push({ name, server, tool, configHash });
    }
  }
  if (selected.length === 0) {
    return;
  }
  const previous = branchToolOwners(manager, new Set(selected.map(({ name }) => name)));
  const changed = selected.filter(({ name, server, tool, configHash }) => {
    const seen = previous.get(name);
    return (
      seen?.kind !== "saved" ||
      seen.server !== server ||
      seen.tool !== tool ||
      seen.configHash !== configHash
    );
  });
  if (changed.length > 0) {
    event.appendEntry(SAVED_TOOL_OWNERS_ENTRY, changed);
  }
}

function recoveryServer(config: McpConfig, evidence: OwnerEvidence): string | undefined {
  if (evidence.kind === "conflict" || !Object.hasOwn(config.mcpServers, evidence.server)) {
    return undefined;
  }
  const definition = config.mcpServers[evidence.server];
  if (!definition || isServerDisabled(definition)) {
    return undefined;
  }
  return evidence.kind === "legacy" || evidence.configHash === computeSafeServerHash(definition)
    ? evidence.server
    : undefined;
}

function supportsPendingMcpTools(
  ctx: ExtensionContext,
): ctx is ExtensionContext & { readonly getPendingMcpTools: () => unknown } {
  return "getPendingMcpTools" in ctx && typeof ctx.getPendingMcpTools === "function";
}

function pendingMcpTools(ctx: ExtensionContext): readonly string[] {
  if (!supportsPendingMcpTools(ctx)) {
    return [];
  }
  const pending: unknown = ctx.getPendingMcpTools();
  return isStringArray(pending) ? pending : [];
}

async function recoverSavedMcpTools(
  ctx: ExtensionContext,
  session: HostSession,
  owners: ReadonlyMap<string, OwnerEvidence>,
): Promise<void> {
  const pending = pendingMcpTools(ctx);
  if (pending.length === 0) {
    return;
  }
  const ready = await abortable(session.awaitReadyState(), ctx.signal);
  if (!ready) {
    return;
  }
  const { state } = ready;
  const servers = new Set<string>();
  for (const name of pending) {
    const evidence = owners.get(name);
    const server = evidence && recoveryServer(state.config, evidence);
    if (server !== undefined) {
      servers.add(server);
    }
  }
  await Promise.all([...servers].map((server) => lazyConnect(state, server, ctx.signal)));
}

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
  private restoreContext: ExtensionContext | undefined;
  private restoreNames: ReadonlySet<string> = new Set();
  private savedOwners: ReadonlyMap<string, OwnerEvidence> = new Map();
  private readonly adoptedOwners = new Map<string, CatalogBinding>();

  prepareRestore(ctx: ExtensionContext): void {
    const pending = pendingMcpTools(ctx);
    this.restoreContext = pending.length > 0 ? ctx : undefined;
    this.restoreNames = new Set(pending);
    this.savedOwners =
      pending.length > 0 ? branchToolOwners(ctx.sessionManager, this.restoreNames) : new Map();
    this.adoptedOwners.clear();
  }

  catalogReservations(active: readonly string[]): CatalogReservations {
    if (!this.restoreContext) {
      return new Map();
    }
    const selected = new Set([...active, ...pendingMcpTools(this.restoreContext)]);
    const reservations = new Map<string, CatalogBinding | null>();
    for (const name of this.restoreNames) {
      if (selected.has(name)) {
        const owner = this.savedOwners.get(name);
        reservations.set(
          name,
          this.adoptedOwners.get(name) ?? (owner && owner.kind !== "conflict" ? owner : null),
        );
      }
    }
    return reservations;
  }

  adoptReconnectedTools(state: McpExtensionState, server: string): boolean {
    if (!this.restoreContext) {
      return false;
    }
    const configHash = state.toolCatalogHashes?.get(server);
    const tools = state.toolMetadata.get(server);
    if (configHash === undefined || tools === undefined) {
      return false;
    }
    let changed = false;
    for (const name of pendingMcpTools(this.restoreContext)) {
      if (this.savedOwners.has(name) || this.adoptedOwners.has(name)) {
        continue;
      }
      const matches = tools.filter((tool) => {
        if (tool.resourceUri !== undefined && tool.resourceUri !== "") {
          return false;
        }
        const base = getBaseToolName(tool);
        return (
          name === base ||
          name === tool.name ||
          name === disambiguateToolName(base, `${server}\0${tool.originalName}`)
        );
      });
      const [tool] = matches;
      if (matches.length === 1 && tool) {
        this.adoptedOwners.set(name, { server, tool: tool.originalName, configHash });
        changed = true;
      }
    }
    return changed;
  }

  recover(ctx: ExtensionContext, session: HostSession): Promise<void> {
    return recoverSavedMcpTools(ctx, session, this.savedOwners);
  }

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
    this.restoreContext = undefined;
    this.restoreNames = new Set();
    this.savedOwners = new Map();
    this.adoptedOwners.clear();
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
