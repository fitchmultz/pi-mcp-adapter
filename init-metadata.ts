import { isDeepStrictEqual } from "node:util";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type ServerDefinition, type ToolPrefix } from "./types.ts";
import type { ServerConnection } from "./server-manager.ts";
import { buildToolMetadata, isUiResourceUri, preserveResolvedToolNames } from "./tool-metadata.ts";
import {
  computeServerHash,
  getMetadataCacheDiskRevision,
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

export function clearFailure(state: McpExtensionState, serverName: string): void {
  state.failureTracker.delete(serverName);
  state.failureMessages.delete(serverName);
  state.lifecycle.resetReconnectBackoff(serverName);
  const entries = getFailureBackoffMap(state);
  const entry = entries?.get(serverName);
  if (entry?.timer) {
    clearTimeout(entry.timer);
  }
  entries?.delete(serverName);
}
export function markKeepAliveAfterConnect(state: McpExtensionState, serverName: string): void {
  const definition = state.config.mcpServers[serverName];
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

  const definition = state.config.mcpServers[serverName];
  if (!definition) {
    return;
  }
  if (isServerDisabled(definition)) {
    state.staleCachedServers?.delete(serverName);
    state.toolMetadata.delete(serverName);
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

interface AppliedMetadataSnapshot {
  readonly connection: ServerConnection;
  readonly catalogRevision: number | undefined;
  readonly tools: ServerConnection["tools"];
  readonly resources: ServerConnection["resources"];
  readonly resourceTemplates: ServerConnection["resourceTemplates"];
  readonly prompts: ServerConnection["prompts"];
  readonly promptDiscoveryFailed: ServerConnection["promptDiscoveryFailed"];
  readonly skills: ServerConnection["skills"];
  readonly instructions: ServerConnection["instructions"];
  readonly instructionsApplied: boolean;
  readonly definition: ServerDefinition;
  readonly exposeResources: ServerDefinition["exposeResources"];
  readonly exposeSkills: ServerDefinition["exposeSkills"];
  readonly includeTools: ServerDefinition["includeTools"];
  readonly excludeTools: ServerDefinition["excludeTools"];
  readonly toolPrefix: ServerDefinition["toolPrefix"];
  readonly toolExposure: ServerDefinition["toolExposure"];
  readonly prefix: ToolPrefix | undefined;
  readonly skippedCount: number;
}

const appliedMetadata = new WeakMap<
  Readonly<McpExtensionState>,
  Map<string, AppliedMetadataSnapshot>
>();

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

function matchesConnectionSnapshot(
  previous: AppliedMetadataSnapshot,
  connection: ServerConnection,
): boolean {
  return (
    previous.connection === connection &&
    previous.catalogRevision === connection.catalogRevision &&
    previous.tools === connection.tools &&
    previous.resources === connection.resources &&
    previous.resourceTemplates === connection.resourceTemplates &&
    previous.prompts === connection.prompts &&
    previous.promptDiscoveryFailed === connection.promptDiscoveryFailed &&
    previous.skills === connection.skills
  );
}

function matchesDefinitionSnapshot(
  previous: AppliedMetadataSnapshot,
  definition: ServerDefinition,
  prefix: AppliedMetadataSnapshot["prefix"],
): boolean {
  return (
    previous.definition === definition &&
    previous.prefix === prefix &&
    previous.exposeResources === definition.exposeResources &&
    previous.exposeSkills === definition.exposeSkills &&
    previous.includeTools === definition.includeTools &&
    previous.excludeTools === definition.excludeTools &&
    previous.toolPrefix === definition.toolPrefix &&
    previous.toolExposure === definition.toolExposure
  );
}

function instructionsSnapshotCurrent(
  previous: AppliedMetadataSnapshot,
  connection: ServerConnection,
  updateInstructions: boolean | undefined,
): boolean {
  return (
    updateInstructions === false ||
    (previous.instructionsApplied && previous.instructions === connection.instructions)
  );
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
  const { serverName, connection, definition } = input;
  if (state.staleCachedServers?.has(serverName) === true || !state.toolMetadata.has(serverName)) {
    return undefined;
  }
  const previous = appliedMetadata.get(state)?.get(serverName);
  if (!previous) {
    return undefined;
  }
  const prefix = state.config.settings?.toolPrefix;
  const current =
    matchesConnectionSnapshot(previous, connection) &&
    matchesDefinitionSnapshot(previous, definition, prefix) &&
    instructionsSnapshotCurrent(previous, connection, input.updateInstructions);
  return current ? previous : undefined;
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
    connection,
    catalogRevision: connection.catalogRevision,
    tools: connection.tools,
    resources: connection.resources,
    resourceTemplates: connection.resourceTemplates,
    prompts: connection.prompts,
    promptDiscoveryFailed: connection.promptDiscoveryFailed,
    skills: connection.skills,
    instructions: connection.instructions,
    instructionsApplied,
    definition,
    exposeResources: definition.exposeResources,
    exposeSkills: definition.exposeSkills,
    includeTools: definition.includeTools,
    excludeTools: definition.excludeTools,
    toolPrefix: definition.toolPrefix,
    toolExposure: definition.toolExposure,
    prefix,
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
  readonly connection: ServerConnection;
  readonly catalogRevision: number | undefined;
  readonly definition: ServerDefinition;
  readonly exposeSkillsGlobal: boolean;
  readonly tools: ServerConnection["tools"];
  readonly resources: ServerConnection["resources"];
  readonly resourceTemplates: ServerConnection["resourceTemplates"];
  readonly prompts: ServerConnection["prompts"];
  readonly promptDiscoveryFailed: ServerConnection["promptDiscoveryFailed"];
  readonly skillDiscoveryFailed: ServerConnection["skillDiscoveryFailed"];
  readonly skills: ServerConnection["skills"];
  readonly instructions: ServerConnection["instructions"];
  readonly priorDiscovery: ServerConnection["priorDiscovery"];
}

function matchesSavedCore(
  saved: SavedConnectionSnapshot,
  connection: ServerConnection,
  definition: ServerDefinition,
  exposeSkillsGlobal: boolean,
): boolean {
  return (
    saved.connection === connection &&
    saved.catalogRevision === connection.catalogRevision &&
    saved.definition === definition &&
    saved.exposeSkillsGlobal === exposeSkillsGlobal &&
    saved.tools === connection.tools &&
    saved.resources === connection.resources &&
    saved.resourceTemplates === connection.resourceTemplates
  );
}

function matchesSavedSnapshot(
  saved: SavedConnectionSnapshot,
  connection: ServerConnection,
  definition: ServerDefinition,
  exposeSkillsGlobal: boolean,
): boolean {
  return (
    matchesSavedCore(saved, connection, definition, exposeSkillsGlobal) &&
    saved.prompts === connection.prompts &&
    saved.promptDiscoveryFailed === connection.promptDiscoveryFailed &&
    saved.skillDiscoveryFailed === connection.skillDiscoveryFailed &&
    saved.skills === connection.skills &&
    saved.instructions === connection.instructions &&
    saved.priorDiscovery === connection.priorDiscovery
  );
}

export class MetadataCacheUpdates {
  readonly entries = new Map<string, ServerCacheEntry>();
  private readonly pendingSnapshots = new Map<string, SavedConnectionSnapshot>();
  private readonly savedSnapshots = new Map<string, SavedConnectionSnapshot>();
  private lastSavedDiskRevision: string | undefined;
  private existing: MetadataCache | null | undefined;
  private inFlightSave: Promise<void> | undefined;

  getExisting(state: Readonly<McpExtensionState>): MetadataCache | null {
    if (this.existing === undefined) {
      this.existing = loadMetadataCache(state.metadataCacheEnabled);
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

  isDiskRevisionUnchanged(): boolean {
    return (
      this.lastSavedDiskRevision !== undefined &&
      getMetadataCacheDiskRevision() === this.lastSavedDiskRevision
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
      this.commitSavedEntry(name, entry, batchSnapshots.get(name), recordSnapshot);
    }
  }

  save(state: Readonly<McpExtensionState>): void {
    if (this.entries.size === 0 || this.inFlightSave !== undefined) {
      return;
    }
    const batchEntries = [...this.entries.entries()];
    const batchSnapshots = new Map(this.pendingSnapshots);
    const servers = Object.fromEntries(batchEntries);
    this.existing = undefined;
    let revisions: MetadataCacheSaveRevisions | undefined;
    const result = saveMetadataCache(
      { version: 1, servers },
      state.metadataCacheEnabled,
      Object.keys(state.config.mcpServers),
      (observed) => {
        revisions = observed;
      },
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
    if (this.inFlightSave) {
      await this.inFlightSave.catch(() => {
        // Previous save failure is reported to its caller; drain any remaining entries below.
      });
    }
    if (this.entries.size === 0) {
      return;
    }
    const task = this.runAsyncSave(state).finally(() => {
      if (this.inFlightSave === task) {
        this.inFlightSave = undefined;
      }
    });
    this.inFlightSave = task;
    await task;
  }

  private async runAsyncSave(state: Readonly<McpExtensionState>): Promise<void> {
    while (this.entries.size > 0) {
      const batchEntries = [...this.entries.entries()];
      const batchSnapshots = new Map(this.pendingSnapshots);
      const servers = Object.fromEntries(batchEntries);
      this.existing = undefined;
      let revisions: MetadataCacheSaveRevisions | undefined;
      const result = await saveMetadataCacheAsync(
        { version: 1, servers },
        state.metadataCacheEnabled,
        Object.keys(state.config.mcpServers),
        {
          onSave: (observed) => {
            revisions = observed;
          },
        },
      );
      if (result === "saved") {
        this.commitSavedBatch(batchEntries, batchSnapshots, revisions);
      } else {
        if (result === "busy") {
          logger.warn(
            "MCP: metadata cache not saved because another process holds its lock; updates remain pending",
          );
        }
        return;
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

export function collectMetadataCacheUpdate(
  state: McpExtensionState,
  serverName: string,
  updates: MetadataCacheUpdates,
  options: { preserveEmptyResources?: boolean } = {},
): void {
  const connection = state.manager.getConnection(serverName);
  if (!connection || connection.status !== "connected") {
    return;
  }

  const definition = state.config.mcpServers[serverName];
  if (!definition || isServerDisabled(definition)) {
    return;
  }

  const exposeSkillsGlobal = state.config.settings?.exposeSkills !== false;
  const configHash = computeServerHash(definition);
  const existingEntry = updates.getExisting(state)?.servers[serverName];

  updates.entries.set(
    serverName,
    cacheEntry(
      {
        connection,
        definition,
        configHash,
        existingEntry,
        exposeSkillsGlobal,
      },
      options,
    ),
  );
  updates.recordPendingSnapshot(serverName, {
    connection,
    catalogRevision: connection.catalogRevision,
    definition,
    exposeSkillsGlobal,
    tools: connection.tools,
    resources: connection.resources,
    resourceTemplates: connection.resourceTemplates,
    prompts: connection.prompts,
    promptDiscoveryFailed: connection.promptDiscoveryFailed,
    skillDiscoveryFailed: connection.skillDiscoveryFailed,
    skills: connection.skills,
    instructions: connection.instructions,
    priorDiscovery: connection.priorDiscovery,
  });
}

function cacheSkills(
  exposeSkillsGlobal: boolean,
  definition: ServerDefinition,
  connection: ServerConnection,
  matchingEntry: ServerCacheEntry | undefined,
): ServerCacheEntry["skills"] | undefined {
  if (!exposeSkillsGlobal || definition.exposeSkills === false) {
    return undefined;
  }
  if (connection.skillDiscoveryFailed !== false) {
    return matchingEntry?.skills !== undefined && matchingEntry.skills.length > 0
      ? matchingEntry.skills
      : undefined;
  }
  const skills = serializeSkills(connection.skills ?? []);
  return skills.length > 0 ? skills : undefined;
}

function cacheEntry(
  {
    connection,
    definition,
    configHash,
    existingEntry,
    exposeSkillsGlobal,
  }: {
    connection: ServerConnection;
    definition: ServerDefinition;
    configHash: string;
    existingEntry: ServerCacheEntry | undefined;
    exposeSkillsGlobal: boolean;
  },
  options: { preserveEmptyResources?: boolean },
): ServerCacheEntry {
  const tools = serializeTools(connection.tools);
  const matchingEntry = existingEntry?.configHash === configHash ? existingEntry : undefined;
  const resources = cacheResources(
    definition,
    connection,
    matchingEntry,
    options.preserveEmptyResources !== false,
  );
  const resourceTemplates = cacheResourceTemplates(
    definition,
    connection,
    matchingEntry,
    options.preserveEmptyResources !== false,
  );
  const prompts =
    connection.promptDiscoveryFailed === true
      ? matchingEntry?.prompts
      : serializePrompts(connection.prompts);
  const skills = cacheSkills(exposeSkillsGlobal, definition, connection, matchingEntry);

  const entry: ServerCacheEntry = {
    configHash,
    tools,
    resources,
    resourceTemplates,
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

export function updateMetadataCache(
  state: McpExtensionState,
  serverName: string,
  options: { preserveEmptyResources?: boolean } = {},
): void {
  const updates = getMetadataCacheUpdates(state);
  collectMetadataCacheUpdate(state, serverName, updates, options);
  updates.save(state);
}

export function notifyToolMetadataUpdated(
  state: McpExtensionState,
  serverName: string,
  reason: string,
): void {
  try {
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
  const updates = getMetadataCacheUpdates(state);
  const exposeSkillsGlobal = state.config.settings?.exposeSkills !== false;
  const diskUnchanged = updates.isDiskRevisionUnchanged();
  try {
    for (const [name, connection] of state.manager.getAllConnections()) {
      if (connection.status !== "connected") {
        continue;
      }
      const definition = state.config.mcpServers[name];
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

function cacheResources(
  definition: ServerDefinition,
  connection: ServerConnection,
  existing: Partial<ServerCacheEntry> | undefined,
  preserveEmpty: boolean,
): ServerCacheEntry["resources"] {
  if (definition.exposeResources === false) {
    return [];
  }
  const resources = serializeResources(connection.resources);
  const cached = existing?.resources;
  if (resources.length === 0 && cached !== undefined && cached.length > 0 && preserveEmpty) {
    return cached;
  }
  return resources;
}

function cacheResourceTemplates(
  definition: ServerDefinition,
  connection: ServerConnection,
  existing: Partial<ServerCacheEntry> | undefined,
  preserveEmpty: boolean,
): NonNullable<ServerCacheEntry["resourceTemplates"]> {
  if (definition.exposeResources === false) {
    return [];
  }
  const templates = serializeResourceTemplates(connection.resourceTemplates ?? []);
  const cached = existing?.resourceTemplates;
  if (templates.length === 0 && cached !== undefined && cached.length > 0 && preserveEmpty) {
    return cached;
  }
  return templates;
}
