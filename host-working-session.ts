import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abort.ts";
import { isStringArray } from "./config-validation.ts";
import type { HostSession } from "./host-session.ts";
import { lazyConnect } from "./init-status.ts";
import { hasAnyPendingAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import { computeSafeServerHash } from "./metadata-cache.ts";
import type { McpExtensionState } from "./state.ts";
import {
  branchToolOwners,
  SAVED_TOOL_OWNERS_ENTRY,
  type OwnerEvidence,
  type SavedToolOwner,
} from "./saved-mcp-tool-owners.ts";
import type { CatalogBinding, CatalogReservations } from "./tool-loader-catalog.ts";
import { getBaseToolName } from "./tool-metadata.ts";
import { disambiguateToolName } from "./tool-names.ts";
import { isServerDisabled, type McpConfig } from "./types.ts";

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
  readonly catalogSync: boolean;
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
  private deferredCatalogSync = false;
  private deferredActivateToolSearch = false;
  private deferredPromptSync = false;
  private restoreContext: ExtensionContext | undefined;
  private restoreNames: ReadonlySet<string> = new Set();
  private savedOwners: ReadonlyMap<string, OwnerEvidence> = new Map();
  private readonly adoptedOwners = new Map<string, CatalogBinding>();

  prepareRestore(ctx: ExtensionContext, owners?: ReadonlyMap<string, OwnerEvidence>): void {
    this.restoreNames = new Set([...pendingMcpTools(ctx), ...(owners?.keys() ?? [])]);
    this.restoreContext = this.restoreNames.size > 0 ? ctx : undefined;
    this.savedOwners =
      owners ??
      (this.restoreNames.size > 0
        ? branchToolOwners(ctx.sessionManager, this.restoreNames)
        : new Map());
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

  deferCatalogSync(): void {
    this.deferredCatalogSync = true;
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
    this.deferredCatalogSync = false;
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
      catalogSync: this.deferredCatalogSync,
      activateToolSearch: this.deferredActivateToolSearch,
      promptSync: this.deferredPromptSync,
    };
    this.deferredSettlePins = false;
    this.deferredToolSync = false;
    this.deferredCatalogSync = false;
    this.deferredActivateToolSearch = false;
    this.deferredPromptSync = false;
    if (
      actions.settlePins ||
      actions.toolSync ||
      actions.catalogSync ||
      actions.activateToolSearch ||
      actions.promptSync
    ) {
      onFlush(actions);
    }
  }
}
