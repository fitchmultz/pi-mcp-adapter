import { isDeepStrictEqual } from "node:util";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type ServerDefinition, type ToolPrefix } from "./types.ts";
import type { ServerConnection } from "./server-manager.ts";
import { liveCatalog } from "./connection-discovery.ts";
import { buildToolMetadata, isUiResourceUri, preserveResolvedToolNames } from "./tool-metadata.ts";
import {
  computeServerHash,
  getMetadataCacheDiskRevision,
  isOlderCacheEntry,
  isServerCacheUsable,
  loadMetadataCache,
  saveMetadataCache,
  saveMetadataCacheAsync,
  reconstructPromptMetadata,
  serializeTools,
  serializeResources,
  serializeResourceTemplates,
  serializePrompts,
  serializeSkills,
  type MetadataCache,
  type MetadataCacheSaveRevisions,
  type ServerCacheEntry,
} from "./metadata-cache.ts";
import { cleanupServerSkills, syncConnectedServerSkills } from "./mcp-skills-store.ts";
import { logger } from "./logger.ts";
import { getFailureBackoffMap } from "./server-status.ts";
import { CACHE_VERSION } from "./metadata-cache-constants.ts";
import { getOwnRecordValue } from "./config-validation.ts";

export function clearFailure(state: McpExtensionState, serverName: string): void {
  state.failureTracker.delete(serverName);
  state.failureMessages.delete(serverName);
  state.recentStderr?.delete(serverName);
  state.lifecycle.resetReconnectBackoff(serverName);
  const entries = getFailureBackoffMap(state);
  const entry = entries?.get(serverName);
  if (entry?.timer) {
    clearTimeout(entry.timer);
  }
  entries?.delete(serverName);
}
export function markKeepAliveAfterConnect(state: McpExtensionState, serverName: string): void {
  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (!definition || isServerDisabled(definition)) {
    return;
  }
  if ((definition.lifecycle ?? "lazy") === "lazy-keep-alive") {
    state.lifecycle.markKeepAlive(serverName, definition);
  }
}

export function updateServerMetadata(state: McpExtensionState, serverName: string): void {
  const connection = state.manager.getConnection(serverName);
  if (!connection || connection.status !== "connected") {
    return;
  }

  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (!definition) {
    return;
  }
  if (isServerDisabled(definition)) {
    state.staleCachedServers?.delete(serverName);
    state.toolMetadata.delete(serverName);
    state.toolCatalogs?.delete(serverName);
    state.resourceCounts.delete(serverName);
    state.resourceTemplates.delete(serverName);
    state.promptMetadata.delete(serverName);
    state.promptMetadataLive.delete(serverName);
    state.serverInstructions.delete(serverName);
    cleanupServerSkills(state, serverName);
    return;
  }

  applyServerMetadata(state, { serverName, connection, definition });
}

function syncServerResources(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
  definition: ServerDefinition,
): void {
  if (definition.exposeResources === false) {
    state.resourceCounts.set(serverName, 0);
    state.resourceTemplates.set(serverName, []);
    return;
  }
  state.resourceCounts.set(
    serverName,
    connection.resources.filter((resource) => !isUiResourceUri(resource.uri)).length,
  );
  state.resourceTemplates.set(
    serverName,
    (connection.resourceTemplates ?? []).filter(
      (template) => !isUiResourceUri(template.uriTemplate),
    ),
  );
}

function syncServerInstructions(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
): void {
  if (connection.instructions !== undefined && connection.instructions.length > 0) {
    state.serverInstructions.set(serverName, connection.instructions);
  } else {
    state.serverInstructions.delete(serverName);
  }
}

const CATALOG_SNAPSHOT_KEYS = [
  "tools",
  "toolsFetchedAt",
  "toolsTtlMs",
  "toolsCacheScope",
  "authContextHash",
  "resources",
  "resourceTemplates",
  "prompts",
  "promptDiscoveryFailed",
  "skillDiscoveryFailed",
  "skills",
  "verifiedSkillBundles",
  "instructions",
  "priorDiscovery",
] as const;

const DEFINITION_SNAPSHOT_KEYS = [
  "exposeResources",
  "exposeSkills",
  "includeTools",
  "excludeTools",
  "toolPrefix",
  "toolExposure",
] as const;

type ConnectionCatalogSnapshot = {
  readonly connection: ServerConnection;
} & {
  readonly [K in (typeof CATALOG_SNAPSHOT_KEYS)[number]]: ServerConnection[K];
};

type DefinitionProjectionSnapshot = {
  readonly definition: ServerDefinition;
  readonly prefix: ToolPrefix | undefined;
} & {
  readonly [K in (typeof DEFINITION_SNAPSHOT_KEYS)[number]]: ServerDefinition[K];
};

interface AppliedMetadataSnapshot {
  readonly catalog: ConnectionCatalogSnapshot;
  readonly definition: DefinitionProjectionSnapshot;
  readonly instructionsApplied: boolean;
  readonly skippedCount: number;
}

function captureConnectionCatalog(connection: ServerConnection): ConnectionCatalogSnapshot {
  return {
    connection,
    tools: connection.tools,
    toolsFetchedAt: connection.toolsFetchedAt,
    toolsTtlMs: connection.toolsTtlMs,
    toolsCacheScope: connection.toolsCacheScope,
    authContextHash: connection.authContextHash,
    resources: connection.resources,
    resourceTemplates: connection.resourceTemplates,
    prompts: connection.prompts,
    promptDiscoveryFailed: connection.promptDiscoveryFailed,
    skillDiscoveryFailed: connection.skillDiscoveryFailed,
    skills: connection.skills,
    verifiedSkillBundles: connection.verifiedSkillBundles,
    instructions: connection.instructions,
    priorDiscovery: connection.priorDiscovery,
  };
}

function matchesConnectionCatalog(
  previous: ConnectionCatalogSnapshot,
  connection: ServerConnection,
): boolean {
  return (
    previous.connection === connection &&
    CATALOG_SNAPSHOT_KEYS.every((key) => previous[key] === connection[key])
  );
}

function captureDefinitionProjection(
  definition: ServerDefinition,
  prefix: ToolPrefix | undefined,
): DefinitionProjectionSnapshot {
  return {
    definition,
    prefix,
    exposeResources: definition.exposeResources,
    exposeSkills: definition.exposeSkills,
    includeTools: definition.includeTools,
    excludeTools: definition.excludeTools,
    toolPrefix: definition.toolPrefix,
    toolExposure: definition.toolExposure,
  };
}

function matchesDefinitionProjection(
  previous: DefinitionProjectionSnapshot,
  definition: ServerDefinition,
  prefix: ToolPrefix | undefined,
): boolean {
  return (
    previous.definition === definition &&
    previous.prefix === prefix &&
    DEFINITION_SNAPSHOT_KEYS.every((key) => previous[key] === definition[key])
  );
}

const appliedMetadata = new WeakMap<
  Readonly<McpExtensionState>,
  Map<string, AppliedMetadataSnapshot>
>();
const notifiedConnections = new WeakSet<ServerConnection>();

function getAppliedMetadataMap(
  state: Readonly<McpExtensionState>,
): Map<string, AppliedMetadataSnapshot> {
  let map = appliedMetadata.get(state);
  if (!map) {
    map = new Map();
    appliedMetadata.set(state, map);
  }
  return map;
}

function getCurrentAppliedSnapshot(
  state: McpExtensionState,
  serverName: string,
): AppliedMetadataSnapshot | undefined {
  if (state.staleCachedServers?.has(serverName) === true || !state.toolMetadata.has(serverName)) {
    return undefined;
  }
  return appliedMetadata.get(state)?.get(serverName);
}

function isAppliedMetadataCurrent(
  state: McpExtensionState,
  input: {
    readonly serverName: string;
    readonly connection: ServerConnection;
    readonly definition: ServerDefinition;
    readonly updateInstructions?: boolean;
  },
): AppliedMetadataSnapshot | undefined {
  const previous = getCurrentAppliedSnapshot(state, input.serverName);
  if (!previous || (input.updateInstructions !== false && !previous.instructionsApplied)) {
    return undefined;
  }
  const matches =
    matchesConnectionCatalog(previous.catalog, input.connection) &&
    matchesDefinitionProjection(
      previous.definition,
      input.definition,
      state.config.settings?.toolPrefix,
    );
  return matches ? previous : undefined;
}

export function isConnectionMetadataApplied(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
): boolean {
  return (
    appliedMetadata.get(state)?.get(serverName)?.catalog.connection === connection &&
    notifiedConnections.has(connection)
  );
}

export function applyServerMetadata(
  state: McpExtensionState,
  input: {
    readonly serverName: string;
    readonly connection: ServerConnection;
    readonly definition: ServerDefinition;
    readonly preserveToolMetadataIdentity?: boolean;
    readonly updateInstructions?: boolean;
  },
): number {
  const cached = isAppliedMetadataCurrent(state, input);
  if (cached) {
    return cached.skippedCount;
  }
  const { serverName, connection, definition } = input;
  state.toolCatalogs?.set(serverName, liveCatalog(connection));
  state.staleCachedServers?.delete(serverName);
  const prefix = state.config.settings?.toolPrefix;

  const { metadata, failedTools } = buildToolMetadata({
    tools: connection.tools,
    resources: connection.resources,
    definition,
    serverName,
    prefix,
  });
  const preserved = preserveResolvedToolNames(state.toolMetadata.get(serverName), metadata);
  if (
    input.preserveToolMetadataIdentity !== true ||
    !isDeepStrictEqual(state.toolMetadata.get(serverName), preserved)
  ) {
    state.toolMetadata.set(serverName, preserved);
  }
  syncServerResources(state, serverName, connection, definition);
  if (connection.promptDiscoveryFailed !== true) {
    state.promptMetadata.set(
      serverName,
      reconstructPromptMetadata(serverName, connection.prompts, prefix, definition),
    );
    state.promptMetadataLive.add(serverName);
  }
  const instructionsApplied = input.updateInstructions !== false;
  if (instructionsApplied) {
    syncServerInstructions(state, serverName, connection);
  }
  syncConnectedServerSkills(state, serverName, connection);
  getAppliedMetadataMap(state).set(serverName, {
    catalog: captureConnectionCatalog(connection),
    definition: captureDefinitionProjection(definition, prefix),
    instructionsApplied,
    skippedCount: failedTools.length,
  });
  return failedTools.length;
}

export interface ApplyConnectionMetadataInput {
  readonly serverName: string;
  readonly connection: ServerConnection;
  readonly definition: ServerDefinition;
  readonly reason: string;
  readonly preserveToolMetadataIdentity?: boolean;
  readonly updateInstructions?: boolean;
  readonly deferCacheSave?: boolean;
}

export function applyConnectionMetadata(
  state: McpExtensionState,
  input: ApplyConnectionMetadataInput,
): number {
  const skippedCount = applyServerMetadata(state, input);
  if (input.deferCacheSave === true) {
    collectMetadataCacheUpdate(state, input.serverName, getMetadataCacheUpdates(state));
  } else {
    updateMetadataCache(state, input.serverName);
  }
  notifyToolMetadataUpdated(state, input.serverName, input.reason);
  markKeepAliveAfterConnect(state, input.serverName);
  clearFailure(state, input.serverName);
  return skippedCount;
}

interface SavedConnectionSnapshot {
  readonly catalog: ConnectionCatalogSnapshot;
  readonly definition: ServerDefinition;
  readonly exposeSkillsGlobal: boolean;
}

function matchesSavedSnapshot(
  saved: SavedConnectionSnapshot,
  connection: ServerConnection,
  definition: ServerDefinition,
  exposeSkillsGlobal: boolean,
): boolean {
  return (
    saved.definition === definition &&
    saved.exposeSkillsGlobal === exposeSkillsGlobal &&
    matchesConnectionCatalog(saved.catalog, connection)
  );
}

export class MetadataCacheUpdates {
  readonly entries = new Map<string, ServerCacheEntry>();
  private readonly pendingSnapshots = new Map<string, SavedConnectionSnapshot>();
  private readonly savedSnapshots = new Map<string, SavedConnectionSnapshot>();
  private lastSavedDiskRevision: string | undefined;
  private existing: MetadataCache | null | undefined;
  private inFlightSave: Promise<void> | undefined;
  private saveRequestedWhileInFlight = false;
  private scheduled = false;

  schedule(state: Readonly<McpExtensionState>): void {
    if (this.scheduled) {
      return;
    }
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      try {
        this.save(state);
      } catch (error) {
        logger.warn(`MCP: metadata cache update failed: ${String(error)}`);
      }
    });
  }

  getExisting(state: Readonly<McpExtensionState>): MetadataCache | null {
    if (this.existing === undefined) {
      this.existing = loadMetadataCache(state.metadataCacheEnabled, state.config, state.agentDir);
    }
    return this.existing;
  }

  recordPendingSnapshot(serverName: string, snapshot: SavedConnectionSnapshot): void {
    this.pendingSnapshots.set(serverName, snapshot);
  }

  isUnchangedSinceSave(
    serverName: string,
    connection: ServerConnection,
    definition: ServerDefinition,
    exposeSkillsGlobal: boolean,
  ): boolean {
    if (this.entries.has(serverName)) {
      return false;
    }
    const saved = this.savedSnapshots.get(serverName);
    return (
      saved !== undefined && matchesSavedSnapshot(saved, connection, definition, exposeSkillsGlobal)
    );
  }

  isDiskRevisionUnchanged(agentDir: string): boolean {
    return (
      this.lastSavedDiskRevision !== undefined &&
      getMetadataCacheDiskRevision(agentDir) === this.lastSavedDiskRevision
    );
  }

  private commitSavedEntry(
    name: string,
    entry: ServerCacheEntry,
    snap: SavedConnectionSnapshot | undefined,
    recordSnapshot: boolean,
  ): void {
    if (this.entries.get(name) === entry) {
      this.entries.delete(name);
    }
    if (!snap) {
      return;
    }
    if (recordSnapshot) {
      this.savedSnapshots.set(name, snap);
    }
    if (this.pendingSnapshots.get(name) === snap) {
      this.pendingSnapshots.delete(name);
    }
  }

  private commitSavedBatch(
    batchEntries: ReadonlyArray<readonly [string, ServerCacheEntry]>,
    batchSnapshots: ReadonlyMap<string, SavedConnectionSnapshot>,
    revisions: MetadataCacheSaveRevisions | undefined,
  ): void {
    const inputMatched =
      this.lastSavedDiskRevision !== undefined &&
      revisions?.inputRevision === this.lastSavedDiskRevision;
    if (!inputMatched) {
      this.savedSnapshots.clear();
    }
    const outputRevision = revisions?.outputRevision;
    this.lastSavedDiskRevision = outputRevision;
    const recordSnapshot = outputRevision !== undefined;
    for (const [name, entry] of batchEntries) {
      if (revisions === undefined || revisions.savedEntries.has(name)) {
        this.commitSavedEntry(name, entry, batchSnapshots.get(name), recordSnapshot);
      }
    }
  }

  save(state: Readonly<McpExtensionState>): void {
    if (this.entries.size === 0) {
      return;
    }
    if (this.inFlightSave !== undefined) {
      this.saveRequestedWhileInFlight = true;
      return;
    }
    const batchEntries = [...this.entries.entries()];
    const batchSnapshots = new Map(this.pendingSnapshots);
    const servers = Object.fromEntries(batchEntries);
    this.existing = undefined;
    let revisions: MetadataCacheSaveRevisions | undefined;
    const result = saveMetadataCache(
      { version: CACHE_VERSION, servers },
      state.metadataCacheEnabled,
      Object.keys(state.config.mcpServers),
      (observed) => {
        revisions = observed;
      },
      state.agentDir,
    );
    if (result === "saved") {
      this.commitSavedBatch(batchEntries, batchSnapshots, revisions);
    } else if (result === "busy") {
      logger.warn(
        "MCP: metadata cache not saved because another process holds its lock; updates remain pending",
      );
    }
  }

  async saveAsync(state: Readonly<McpExtensionState>): Promise<void> {
    while (this.inFlightSave !== undefined) {
      try {
        await this.inFlightSave;
        return;
      } catch {
        // The first caller reports the failure; an explicit waiter can drain remaining entries.
      }
    }
    if (this.entries.size === 0) {
      return;
    }
    // Publish ownership before starting the drain, even if preparing its first batch throws.
    this.inFlightSave = Promise.resolve().then(() => this.runAsyncSave(state));
    await this.inFlightSave;
  }

  private async runAsyncSave(state: Readonly<McpExtensionState>): Promise<void> {
    let busy = false;
    // Freshness rejections remain pending, but only new entries should extend this drain.
    const attempted = new Map<string, ServerCacheEntry>();
    try {
      while (true) {
        const batchEntries = [...this.entries].filter(
          ([name, entry]) => attempted.get(name) !== entry,
        );
        if (batchEntries.length === 0) {
          return;
        }
        for (const [name, entry] of batchEntries) {
          attempted.set(name, entry);
        }
        const batchSnapshots = new Map(this.pendingSnapshots);
        const servers = Object.fromEntries(batchEntries);
        this.existing = undefined;
        let revisions: MetadataCacheSaveRevisions | undefined;
        const result = await saveMetadataCacheAsync(
          { version: CACHE_VERSION, servers },
          state.metadataCacheEnabled,
          Object.keys(state.config.mcpServers),
          {
            agentDir: state.agentDir,
            onSave: (observed) => {
              revisions = observed;
            },
          },
        );
        busy = result === "busy";
        if (busy) {
          logger.warn(
            "MCP: metadata cache not saved because another process holds its lock; updates remain pending",
          );
        }
        if (result !== "saved") {
          return;
        }
        this.commitSavedBatch(batchEntries, batchSnapshots, revisions);
      }
    } finally {
      this.inFlightSave = undefined;
      const requested = this.saveRequestedWhileInFlight;
      this.saveRequestedWhileInFlight = false;
      if (requested && !busy && this.entries.size > 0) {
        this.schedule(state);
      }
    }
  }
}

const metadataCacheUpdates = new WeakMap<Readonly<McpExtensionState>, MetadataCacheUpdates>();

export function getMetadataCacheUpdates(state: Readonly<McpExtensionState>): MetadataCacheUpdates {
  let updates = metadataCacheUpdates.get(state);
  if (!updates) {
    updates = new MetadataCacheUpdates();
    metadataCacheUpdates.set(state, updates);
  }
  return updates;
}

/** Disk cache overlaid with completed updates that are still queued for persistence. */
export function loadLiveMetadataCache(state: Readonly<McpExtensionState>): MetadataCache | null {
  if (!state.metadataCacheEnabled) {
    return null;
  }
  const cache = loadMetadataCache(state.metadataCacheEnabled, state.config, state.agentDir);
  const entries = getMetadataCacheUpdates(state).entries;
  if (cache === null && entries.size === 0) {
    return null;
  }
  const servers = new Map<string, ServerCacheEntry>();
  for (const [name, entry] of Object.entries(cache?.servers ?? {})) {
    const definition = getOwnRecordValue(state.config.mcpServers, name);
    if (definition && isServerCacheUsable(entry, definition)) {
      servers.set(name, entry);
    }
  }
  for (const [name, entry] of entries) {
    const definition = getOwnRecordValue(state.config.mcpServers, name);
    const current = servers.get(name);
    if (
      definition &&
      !isOlderCacheEntry(entry, current) &&
      isServerCacheUsable(entry, definition)
    ) {
      servers.set(name, entry);
    }
  }
  return Object.freeze({
    version: cache?.version ?? CACHE_VERSION,
    servers: Object.freeze(Object.fromEntries(servers)),
  });
}

export function collectMetadataCacheUpdate(
  state: McpExtensionState,
  serverName: string,
  updates: MetadataCacheUpdates,
  options: { preserveEmptyResources?: boolean } = {},
): void {
  if (!state.metadataCacheEnabled) {
    return;
  }
  const connection = state.manager.getConnection(serverName);
  if (!connection || connection.status !== "connected") {
    return;
  }

  const definition = getOwnRecordValue(state.config.mcpServers, serverName);
  if (!definition || isServerDisabled(definition)) {
    return;
  }

  const exposeSkillsGlobal = state.config.settings?.exposeSkills !== false;
  let configHash: string;
  try {
    configHash = computeServerHash(definition);
  } catch (error) {
    logger.debug(`MCP: skipping metadata cache update for ${serverName}: ${String(error)}`);
    return;
  }
  updates.entries.set(
    serverName,
    cacheEntry(
      {
        connection,
        definition,
        configHash,
        getExistingEntry: () => {
          const pending = updates.entries.get(serverName);
          if (pending !== undefined && pending.toolsFetchedAt === undefined) {
            // A timestamp-less entry cannot be rejected on freshness.
            return pending;
          }
          const existing = updates.getExisting(state);
          const diskEntry = existing ? getOwnRecordValue(existing.servers, serverName) : undefined;
          return pending !== undefined && !isOlderCacheEntry(pending, diskEntry)
            ? pending
            : diskEntry;
        },
        exposeSkillsGlobal,
      },
      options,
    ),
  );
  updates.recordPendingSnapshot(serverName, {
    catalog: captureConnectionCatalog(connection),
    definition,
    exposeSkillsGlobal,
  });
}

function cacheSkills(
  exposeSkillsGlobal: boolean,
  definition: ServerDefinition,
  connection: ServerConnection,
  getMatchingEntry: () => ServerCacheEntry | undefined,
): ServerCacheEntry["skills"] | undefined {
  if (!exposeSkillsGlobal || definition.exposeSkills === false) {
    return undefined;
  }
  if (connection.skillDiscoveryFailed !== false) {
    const skills = getMatchingEntry()?.skills;
    return skills !== undefined && skills.length > 0 ? skills : undefined;
  }
  const skills = serializeSkills(connection.skills ?? []);
  return skills.length > 0 ? skills : undefined;
}

function cacheToolPolicy(connection: ServerConnection) {
  const { toolsFetchedAt, toolsTtlMs, toolsCacheScope, authContextHash } = connection;
  return {
    ...(toolsFetchedAt !== undefined ? { toolsFetchedAt } : {}),
    ...(toolsTtlMs !== undefined ? { toolsTtlMs } : {}),
    ...(toolsCacheScope !== undefined ? { toolsCacheScope } : {}),
    ...(authContextHash !== undefined ? { authContextHash } : {}),
  };
}

function cacheEntry(
  {
    connection,
    definition,
    configHash,
    getExistingEntry,
    exposeSkillsGlobal,
  }: {
    connection: ServerConnection;
    definition: ServerDefinition;
    configHash: string;
    getExistingEntry: () => ServerCacheEntry | undefined;
    exposeSkillsGlobal: boolean;
  },
  options: { preserveEmptyResources?: boolean },
): ServerCacheEntry {
  const tools = serializeTools(connection.tools);
  let matchingEntry: ServerCacheEntry | null | undefined;
  const getMatchingEntry = () => {
    if (matchingEntry === undefined) {
      const existing = getExistingEntry();
      matchingEntry =
        existing?.configHash === configHash &&
        existing.authContextHash === connection.authContextHash
          ? existing
          : null;
    }
    return matchingEntry ?? undefined;
  };
  const resourceCatalog = cacheResourceCatalog(
    connection,
    definition,
    options.preserveEmptyResources !== false,
    getMatchingEntry,
  );
  const prompts =
    connection.promptDiscoveryFailed === true
      ? getMatchingEntry()?.prompts
      : serializePrompts(connection.prompts);
  const skills = cacheSkills(exposeSkillsGlobal, definition, connection, getMatchingEntry);

  const entry: ServerCacheEntry = {
    configHash,
    ...cacheToolPolicy(connection),
    tools,
    ...resourceCatalog,
    ...(prompts !== undefined ? { prompts } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(connection.instructions !== undefined ? { instructions: connection.instructions } : {}),
    ...(connection.priorDiscovery !== undefined
      ? { priorDiscovery: connection.priorDiscovery }
      : {}),
    cachedAt: Date.now(),
  };

  return entry;
}

function cacheResourceCatalog(
  connection: ServerConnection,
  definition: ServerDefinition,
  preserveEmpty: boolean,
  getMatchingEntry: () => ServerCacheEntry | undefined,
): Pick<ServerCacheEntry, "resources" | "resourceTemplates"> {
  if (definition.exposeResources === false) {
    return { resources: [], resourceTemplates: [] };
  }
  const resources = serializeResources(connection.resources);
  const resourceTemplates = serializeResourceTemplates(connection.resourceTemplates ?? []);
  const cachedResources =
    preserveEmpty && resources.length === 0 ? getMatchingEntry()?.resources : undefined;
  const cachedTemplates =
    preserveEmpty && resourceTemplates.length === 0
      ? getMatchingEntry()?.resourceTemplates
      : undefined;
  return {
    resources: cachedResources ?? resources,
    resourceTemplates: cachedTemplates ?? resourceTemplates,
  };
}

export function updateMetadataCache(
  state: McpExtensionState,
  serverName: string,
  options: { preserveEmptyResources?: boolean; coalesce?: boolean } = {},
): void {
  const updates = getMetadataCacheUpdates(state);
  collectMetadataCacheUpdate(state, serverName, updates, options);
  if (options.coalesce === true) {
    updates.schedule(state);
  } else {
    updates.save(state);
  }
}

export function notifyToolMetadataUpdated(
  state: McpExtensionState,
  serverName: string,
  reason: string,
): void {
  try {
    const connection = state.manager.getConnection(serverName);
    if (connection) {
      notifiedConnections.add(connection);
    }
    const result = state.onToolMetadataUpdated?.(serverName, reason);
    if (result && typeof result.catch === "function") {
      result.catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`MCP: metadata update hook failed for ${serverName}: ${message}`);
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(`MCP: metadata update hook failed for ${serverName}: ${message}`);
  }
}

export function flushMetadataCache(state: McpExtensionState): void {
  if (!state.metadataCacheEnabled) {
    return;
  }
  const updates = getMetadataCacheUpdates(state);
  const exposeSkillsGlobal = state.config.settings?.exposeSkills !== false;
  const diskUnchanged = updates.isDiskRevisionUnchanged(state.agentDir);
  try {
    for (const [name, connection] of state.manager.getAllConnections()) {
      if (connection.status !== "connected") {
        continue;
      }
      const definition = getOwnRecordValue(state.config.mcpServers, name);
      if (
        diskUnchanged &&
        definition &&
        !isServerDisabled(definition) &&
        updates.isUnchangedSinceSave(name, connection, definition, exposeSkillsGlobal)
      ) {
        continue;
      }
      collectMetadataCacheUpdate(state, name, updates);
    }
  } finally {
    updates.save(state);
  }
}
