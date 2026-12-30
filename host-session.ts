import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abort.ts";
import {
  isGlobalServerDefinition,
  serverDefinitionsEqual,
  serverToolExposureOrderEqual,
} from "./config-server-scope.ts";
import type { McpAdapterHost } from "./host-contract.ts";
import type { McpExtensionState } from "./state.ts";
import {
  INIT_WAIT_TIMED_OUT,
  INIT_WAIT_TIMEOUT_MS,
  isAbortError,
  type McpRuntimeOwner,
  waitForInitialization,
} from "./runtime-owner.ts";
import { isServerDisabled, type McpConfig } from "./types.ts";
import {
  getServerDefaultCwd,
  isServerCacheValid,
  loadMetadataCache,
  type MetadataCache,
} from "./metadata-cache.ts";
import { diskCatalog, verifiedCatalogEntry, sharedCatalogEntry } from "./catalog-auth.ts";
import { restoreCachedMetadata } from "./host-catalog.ts";

/** Hooks passed into `reconcileSessionState` without creating a static import cycle. */
export interface ReconcileRetryHooks {
  readonly interruptedServers: ReadonlyMap<string, boolean>;
  readonly onReconcileInterrupted: (name: string, wasConnected: boolean) => void;
  readonly onSurfaceChanged: () => void;
}

/** Coordinates serialized live session reconciliation and interrupted-close retries. */
export class HostReconcileCoordinator {
  private queue: Promise<void> = Promise.resolve();
  private pendingRetry = false;
  private readonly interruptedServers = new Map<string, boolean>();

  get retryPending(): boolean {
    return this.pendingRetry;
  }

  reset(): void {
    this.pendingRetry = false;
    this.interruptedServers.clear();
  }

  enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {
      // Keep the reconcile queue alive after an individual reconciliation failure.
    });
    return next;
  }

  async execute(
    runReconcile: (hooks: ReconcileRetryHooks) => Promise<void>,
    onSurfaceChanged: () => void,
    isStillCurrent: () => boolean,
  ): Promise<void> {
    if (!isStillCurrent()) {
      return;
    }
    try {
      await runReconcile({
        interruptedServers: this.interruptedServers,
        onReconcileInterrupted: (name, wasConnected) => {
          if (!isStillCurrent()) {
            return;
          }
          const prior = this.interruptedServers.get(name) === true;
          this.interruptedServers.set(name, prior || wasConnected);
        },
        onSurfaceChanged: () => {
          if (!isStillCurrent()) {
            return;
          }
          this.pendingRetry = false;
          this.interruptedServers.clear();
          onSurfaceChanged();
        },
      });
    } catch (error) {
      if (isStillCurrent()) {
        this.pendingRetry = true;
      }
      throw error;
    }
  }
}

type ToolStateUnavailable = {
  content: Array<{ type: "text"; text: string }>;
  details: { error: string; message?: string; timeoutMs?: number };
  isError: true;
};

function initializationFailure(error: unknown): string {
  return `MCP initialization failed: ${error instanceof Error ? error.message : String(error)}`;
}

function unavailableStateMessage(session: HostSession): string {
  const failure = session.failureMessage;
  return failure === null ? "MCP not initialized" : `MCP initialization failed: ${failure}`;
}

function cancelled(
  owner: McpRuntimeOwner | null,
  signal: AbortSignal | undefined,
  error: unknown,
): boolean {
  return signal?.aborted === true || (owner !== null && isAbortError(error, owner.signal));
}

export interface FrozenToolsSnapshot {
  readonly config: McpConfig;
  readonly configPath: string | undefined;
  readonly cacheEnabled: boolean | undefined;
}

/** Whether reconciliation can preserve the frozen tools and prompt snapshot. */
export function canPreserveFrozenTools(
  wasFrozen: boolean,
  previous: FrozenToolsSnapshot,
  next: FrozenToolsSnapshot,
): boolean {
  if (
    !wasFrozen ||
    next.config.settings?.freezeDirectTools !== true ||
    next.cacheEnabled !== previous.cacheEnabled ||
    next.configPath !== previous.configPath ||
    !isDeepStrictEqual(next.config.settings, previous.config.settings) ||
    !isDeepStrictEqual(next.config.imports, previous.config.imports) ||
    !isDeepStrictEqual(next.config.configErrors, previous.config.configErrors)
  ) {
    return false;
  }
  const nextEntries = Object.entries(next.config.mcpServers);
  if (nextEntries.length !== Object.keys(previous.config.mcpServers).length) {
    return false;
  }
  return nextEntries.every(([name, definition]) => {
    const prev = previous.config.mcpServers[name];
    return (
      prev !== undefined &&
      serverDefinitionsEqual(definition, prev) &&
      serverToolExposureOrderEqual(definition, prev) &&
      getServerDefaultCwd(definition) === getServerDefaultCwd(prev) &&
      isGlobalServerDefinition(definition) === isGlobalServerDefinition(prev)
    );
  });
}

/**
 * Phases of one adapter session.
 *
 * The phase used to be inferred from which of the state, its initialization promise and the runtime
 * owner happened to be set. "Never started", "start failed" and "shut down" were then the same
 * observation, and a failed initialization lost its reason with its promise. Every transition below
 * is the only place those fields change.
 */
export type HostSessionPhase = "idle" | "starting" | "cached" | "initializing" | "ready" | "failed";

export class HostSession {
  private currentPhase: HostSessionPhase = "idle";
  private generation = 0;
  private owner: McpRuntimeOwner | null = null;
  private state: McpExtensionState | null = null;
  private initialization: {
    readonly promise: Promise<McpExtensionState>;
    readonly cache: MetadataCache | null;
    toolWait?: Promise<McpExtensionState | typeof INIT_WAIT_TIMED_OUT>;
  } | null = null;
  private failure: string | null = null;
  private deferred: {
    start: () => void;
    cache: MetadataCache | null;
    trusted: boolean;
  } | null = null;

  defer(start: () => void, cache: MetadataCache | null, trusted: boolean): void {
    this.currentPhase = "cached";
    this.deferred = { start, cache, trusted };
  }

  get hasCatalog(): boolean {
    return this.state !== null || this.deferred !== null;
  }

  private canAdoptCatalog(owner: McpRuntimeOwner | null): boolean {
    return this.isLiveOwner(owner) && this.hasCatalog && this.phase !== "initializing";
  }

  get projectTrusted(): boolean | undefined {
    return this.state?.projectTrusted ?? this.deferred?.trusted;
  }

  startLive(): Promise<McpExtensionState> | null {
    if (this.deferred && !this.initialization && this.isLiveOwner(this.owner)) {
      this.deferred.start();
    }
    return this.pendingInitialization;
  }

  get phase(): HostSessionPhase {
    return this.currentPhase;
  }

  get currentState(): McpExtensionState | null {
    return this.state;
  }

  get currentOwner(): McpRuntimeOwner | null {
    return this.owner;
  }

  get pendingInitialization(): Promise<McpExtensionState> | null {
    return this.initialization?.promise ?? null;
  }

  /** The cache that seeded this session, only until live metadata is available. */
  get startupCache(): MetadataCache | null {
    return this.state ? null : (this.initialization?.cache ?? this.deferred?.cache ?? null);
  }

  /** Synchronous rebuilds may use verified startup entries or shareable disk metadata. */
  surfaceCache(config: McpConfig, enabled: boolean, agentDir?: string): MetadataCache | null {
    const startup = this.startupCache;
    const disk = loadMetadataCache(enabled, config, agentDir ?? this.state?.agentDir);
    if (!disk) {
      return startup;
    }
    const servers = { ...startup?.servers };
    for (const [name, definition] of Object.entries(config.mcpServers)) {
      const entry = disk.servers[name];
      if (!entry || servers[name] || this.state?.toolMetadata.has(name) === true) {
        continue;
      }
      const shared = sharedCatalogEntry(name, definition, entry);
      if (shared) {
        servers[name] = shared;
      }
    }
    return Object.freeze({ version: disk.version, servers: Object.freeze(servers) });
  }

  private catalogConfig(fallback: McpConfig): McpConfig {
    return this.state?.config ?? fallback;
  }

  private async diskCandidates(config: McpConfig, disk: MetadataCache) {
    const prefix = config.settings?.toolPrefix;
    return Promise.all(
      Object.entries(config.mcpServers).map(async ([name, definition]) => {
        const entry = disk.servers[name];
        if (
          !entry ||
          isServerDisabled(definition) ||
          !this.isNewer(name, entry) ||
          !isServerCacheValid(entry, definition)
        ) {
          return;
        }
        if (this.state?.manager.getConnection(name)?.status === "connected") {
          return "retry" as const;
        }
        const cachedEntry = await verifiedCatalogEntry(name, definition, entry);
        return cachedEntry !== undefined && cachedEntry !== "retry"
          ? { name, definition, cachedEntry, prefix }
          : cachedEntry;
      }),
    );
  }

  /** Retry the same revision when a connection, credentials or config blocked adoption. */
  async adoptDiskCatalog(
    fallback: McpConfig,
    agentDir?: string,
  ): Promise<{ changed: boolean; complete: boolean } | undefined> {
    const owner = this.owner;
    if (!this.canAdoptCatalog(owner)) {
      return;
    }
    const config = this.catalogConfig(fallback);
    const disk = loadMetadataCache(true, config, agentDir ?? this.state?.agentDir);
    if (!disk) {
      return { changed: false, complete: true };
    }
    const candidates = await this.diskCandidates(config, disk);
    if (!this.canAdoptCatalog(owner)) {
      return;
    }
    if (this.catalogConfig(fallback) !== config) {
      return { changed: false, complete: false };
    }
    let changed = false;
    let complete = candidates.every(
      (candidate) =>
        typeof candidate !== "object" || !diskCatalog(candidate.cachedEntry).authPending,
    );
    for (const candidate of candidates) {
      if (candidate === undefined) {
        continue;
      }
      if (candidate === "retry" || !this.canPublish(candidate.name, candidate.definition)) {
        complete = false;
        continue;
      }
      if (this.isNewer(candidate.name, candidate.cachedEntry)) {
        this.publishCandidate(candidate, disk.version);
        changed = true;
      }
    }
    return { changed, complete };
  }

  private publishCandidate(
    candidate: {
      name: string;
      definition: McpConfig["mcpServers"][string];
      cachedEntry: MetadataCache["servers"][string];
      prefix: Parameters<typeof restoreCachedMetadata>[1]["prefix"];
    },
    version: number,
  ): void {
    if (this.state) {
      restoreCachedMetadata(this.state, candidate);
      this.state.promptMetadataLive.delete(candidate.name);
    } else if (this.deferred) {
      this.deferred.cache = Object.freeze({
        version,
        servers: Object.freeze({
          ...this.deferred.cache?.servers,
          [candidate.name]: candidate.cachedEntry,
        }),
      });
    }
  }

  private canPublish(name: string, definition: McpConfig["mcpServers"][string]): boolean {
    return (
      !this.state ||
      (this.state.config.mcpServers[name] === definition &&
        !isServerDisabled(definition) &&
        this.state.manager.getConnection(name)?.status !== "connected")
    );
  }

  private isNewer(name: string, entry: MetadataCache["servers"][string]): boolean {
    const cached = this.startupCache?.servers[name];
    const current = cached ? diskCatalog(cached) : this.state?.toolCatalogs?.get(name);
    if (!current) {
      return true;
    }
    const incoming = diskCatalog(entry);
    return (
      incoming.fetchedAt > current.fetchedAt ||
      (incoming.fetchedAt === current.fetchedAt &&
        current.authPending === true &&
        !incoming.authPending)
    );
  }

  /** Why the current session's initialization failed, or null. */
  get failureMessage(): string | null {
    return this.failure;
  }

  /** Starts a session and returns the generation that owns it. */
  begin(owner: McpRuntimeOwner): number {
    this.generation += 1;
    this.currentPhase = "starting";
    this.owner = owner;
    this.state = null;
    this.deferred = null;
    this.initialization = null;
    this.failure = null;
    return this.generation;
  }

  /** Whether this owner and generation still own the runtime. */
  owns(owner: McpRuntimeOwner | null, generation: number): boolean {
    return (
      owner !== null && owner === this.owner && generation === this.generation && owner.isActive()
    );
  }

  /** Records the initialization that carries a starting session to ready or failed. */
  initialize(
    generation: number,
    promise: Promise<McpExtensionState>,
    cache: MetadataCache | null,
  ): void {
    if (generation !== this.generation) {
      return;
    }
    this.currentPhase = "initializing";
    this.initialization = { promise, cache };
  }

  /** Publishes a state whose initialization resolved, without settling the session yet. */
  adopt(state: McpExtensionState): void {
    this.state = state;
  }

  /** Settles the session as ready; also clears a promise whose completion work failed later. */
  ready(state: McpExtensionState): void {
    this.state = state;
    this.initialization = null;
    this.deferred = null;
    this.currentPhase = "ready";
  }

  /** Records a rejected initialization for a session that never published a state. */
  fail(message: string): void {
    this.deferred = null;
    this.currentPhase = "failed";
    this.initialization = null;
    this.failure = message;
  }

  /** Ends the session; its owner, state and diagnostics do not survive it. */
  end(): void {
    this.generation += 1;
    this.currentPhase = "idle";
    this.owner = null;
    this.state = null;
    this.deferred = null;
    this.initialization = null;
    this.failure = null;
  }

  isLiveOwner(owner: McpRuntimeOwner | null): boolean {
    return owner !== null && owner === this.owner && owner.isActive();
  }

  async awaitReadyState(): Promise<{
    readonly state: McpExtensionState;
    readonly owner: McpRuntimeOwner;
  } | null> {
    const owner = this.owner;
    if (owner === null || !this.isLiveOwner(owner)) {
      return null;
    }
    const pending = this.startLive();
    if (!this.state && pending) {
      const initialized = await pending.catch(() => null);
      if (!initialized || !this.isLiveOwner(owner)) {
        return null;
      }
      this.adopt(initialized);
    }
    return this.state && this.isLiveOwner(owner) ? { state: this.state, owner } : null;
  }

  async ensureCommandState(
    owner: McpRuntimeOwner | null,
    ctx: ExtensionContext,
  ): Promise<McpExtensionState | null> {
    if (owner !== this.owner) {
      return null;
    }
    const pending = this.startLive();
    if (!this.state && pending) {
      try {
        const initialized = await pending;
        if (!this.isLiveOwner(owner)) {
          return null;
        }
        this.adopt(initialized);
      } catch (error) {
        if (this.isLiveOwner(owner) && ctx.hasUI) {
          ctx.ui.notify(initializationFailure(error), "error");
        }
        return null;
      }
    }
    if (!this.state && ctx.hasUI) {
      ctx.ui.notify(unavailableStateMessage(this), "error");
    }
    return this.state;
  }

  private startToolWait(): Promise<McpExtensionState | typeof INIT_WAIT_TIMED_OUT> | null {
    const pending = this.startLive();
    if (this.state || !pending || !this.initialization) {
      return null;
    }
    // One startup budget per session. A caller only cancels its own wait.
    this.initialization.toolWait ??= waitForInitialization(pending);
    return this.initialization.toolWait;
  }

  async getToolState(signal?: AbortSignal): ReturnType<McpAdapterHost["getToolState"]> {
    const owner = this.owner;
    const pending = this.startToolWait();
    if (pending) {
      try {
        const initialized = await abortable(pending, signal);
        if (initialized === INIT_WAIT_TIMED_OUT) {
          return {
            content: [
              { type: "text", text: "MCP initialization is still in progress. Try again shortly." },
            ],
            details: { error: "init_timeout", timeoutMs: INIT_WAIT_TIMEOUT_MS },
            isError: true,
          };
        }
        owner?.throwIfInactive();
        if (owner !== this.owner) {
          throw new Error("MCP session replaced");
        }
        this.adopt(initialized);
      } catch (error) {
        if (signal?.aborted === true) {
          throw error;
        }
        if (owner !== this.owner) {
          throw error;
        }
        if (this.currentPhase === "failed") {
          return this.toolStateReport();
        }
        if (cancelled(owner, signal, error)) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `MCP initialization failed: ${message}` }],
          details: { error: "init_failed", message },
          isError: true,
        };
      }
    }
    if (this.currentPhase === "failed" && owner === this.owner) {
      return this.toolStateReport();
    }
    owner?.throwIfInactive();
    return this.toolStateReport();
  }

  private toolStateReport(): McpExtensionState | ToolStateUnavailable {
    if (this.state) {
      return this.state;
    }
    if (this.failure === null) {
      return {
        content: [{ type: "text", text: "MCP not initialized" }],
        details: { error: "not_initialized" },
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: `MCP initialization failed: ${this.failure}` }],
      details: { error: "init_failed", message: this.failure },
      isError: true,
    };
  }
}
