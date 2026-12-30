// metadata-cache.ts - Persistent MCP metadata cache
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getMetadataCachePath } from "./agent-dir.ts";
import { getOwnRecordValue, setOwnRecordValue } from "./config-validation.ts";
import {
  StorageLockBusyError,
  withAsyncStorageLock,
  withStorageLock,
  type AsyncStorageLockOptions,
} from "./storage-lock.ts";
import {
  type McpConfig,
  type MetadataCache,
  type ServerCacheEntry,
  type ServerEntry,
  type ToolMetadata,
  isServerDisabled,
  resolveToolPrefix,
  type ToolPrefix,
} from "./types.ts";
import { buildToolMetadata } from "./tool-metadata.ts";
import { hasDirectToolExposure, parseDirectToolSelectors } from "./tool-names.ts";
import { CACHE_VERSION } from "./metadata-cache-constants.ts";
import {
  CACHE_MAX_AGE_MS,
  readCacheEnvelope,
  reconstructPromptMetadata,
  serializePrompts,
  serializeResources,
  serializeResourceTemplates,
  serializeSkills,
  serializeTools,
} from "./metadata-cache-format.ts";
import { freezeMetadata } from "./metadata-freeze.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  buildConfigProjection,
  isFrozenCacheEntry,
  isServerCacheUsable,
  isServerCacheValid,
  isValidatedParsedCacheEntry,
  matchesProjection,
  type ConfigProjection,
} from "./metadata-cache-identity.ts";

export {
  bindServerWorkingDirectories,
  computeServerHash,
  getServerDefaultCwd,
  isServerCacheUsable,
  isServerCacheValid,
  normalizeHashValue,
} from "./metadata-cache-identity.ts";

type RawCacheEnvelope = { version: number; servers: Record<string, unknown> };
type CacheSnapshot = { path: string; revision: string } & (
  | { complete: true; rawEnvelope: RawCacheEnvelope | null }
  | { complete: false; configKey: string; projectedCache: MetadataCache }
);
let snapshot: CacheSnapshot | undefined;
// Only private JSON.parse results enter this map. Caller-owned descriptors can mutate.
const serializedEntries = new WeakMap<object, string>();
const toolProjections = new WeakMap<ServerCacheEntry, { key: string; metadata: ToolMetadata[] }>();

function cacheFileIdentity(statInfo: BigIntStats): string {
  return `${statInfo.dev}:${statInfo.ino}:${statInfo.size}:${statInfo.mtimeNs}`;
}

function cacheRevision(statInfo: BigIntStats): string {
  return `${cacheFileIdentity(statInfo)}:${statInfo.ctimeNs}`;
}

function projectFrozenEnvelope(
  envelope: RawCacheEnvelope,
  configHashes?: ReadonlyMap<string, readonly string[]>,
): { readonly cache: MetadataCache; readonly omitted: boolean } {
  const servers: Array<[string, ServerCacheEntry]> = [];
  let omitted = false;
  for (const [name, entry] of Object.entries(envelope.servers)) {
    if (configHashes !== undefined && !matchesProjection(configHashes, name, entry)) {
      omitted = true;
      continue;
    }
    if (isValidatedParsedCacheEntry(entry)) {
      servers.push([name, entry]);
    } else {
      omitted = true;
    }
  }
  return {
    cache: Object.freeze({
      version: envelope.version,
      servers: Object.freeze(Object.fromEntries(servers)),
    }),
    omitted,
  };
}

function tryLoadFromSnapshot(
  cachePath: string,
  revision: string,
  projection: ConfigProjection | undefined,
): { readonly hit: true; readonly cache: MetadataCache | null } | { readonly hit: false } {
  if (snapshot?.path !== cachePath || snapshot.revision !== revision) {
    return { hit: false };
  }
  if (!snapshot.complete) {
    return snapshot.configKey === projection?.key
      ? { hit: true, cache: snapshot.projectedCache }
      : { hit: false };
  }
  return {
    hit: true,
    cache:
      snapshot.rawEnvelope && projectFrozenEnvelope(snapshot.rawEnvelope, projection?.hashes).cache,
  };
}

export type {
  CachedPrompt,
  CachedResource,
  CachedResourceTemplate,
  CachedTool,
  MetadataCache,
  ServerCacheEntry,
} from "./types.ts";

export { getMetadataCachePath };

export function getMetadataCacheDiskRevision(agentDir?: string): string | undefined {
  try {
    return cacheRevision(statSync(getMetadataCachePath(agentDir), { bigint: true }));
  } catch {
    return undefined;
  }
}

export function loadMetadataCache(
  enabled = true,
  config?: McpConfig,
  agentDir?: string,
): MetadataCache | null {
  if (!enabled) {
    return null;
  }
  const cachePath = getMetadataCachePath(agentDir);
  try {
    const revision = cacheRevision(statSync(cachePath, { bigint: true }));
    const projection = config ? buildConfigProjection(config) : undefined;
    const cached = tryLoadFromSnapshot(cachePath, revision, projection);
    if (cached.hit) {
      return cached.cache;
    }
    const raw: unknown = JSON.parse(readFileSync(cachePath, "utf-8"));
    const rawEnvelope = readCacheEnvelope(raw);
    const projected = rawEnvelope && projectFrozenEnvelope(rawEnvelope, projection?.hashes);
    // A concurrent rename must not associate the old bytes with the new file's revision.
    if (cacheRevision(statSync(cachePath, { bigint: true })) !== revision) {
      snapshot = undefined;
    } else if (projection && projected?.omitted === true) {
      snapshot = {
        path: cachePath,
        revision,
        complete: false,
        configKey: projection.key,
        projectedCache: projected.cache,
      };
    } else {
      snapshot = { path: cachePath, revision, complete: true, rawEnvelope };
    }
    return projected?.cache ?? null;
  } catch {
    snapshot = undefined;
    return null;
  }
}

interface ExistingCacheForSave {
  revision: string;
  envelope: RawCacheEnvelope;
}

interface CacheWritePlan {
  serialized: string;
  rawEnvelope: RawCacheEnvelope;
}

interface CacheSavePreparation {
  plan: CacheWritePlan | undefined;
  savedEntries: ReadonlySet<string>;
}

function serializeEntry(entry: unknown): string {
  if (entry === null || typeof entry !== "object") {
    return JSON.stringify(entry);
  }
  let serialized = serializedEntries.get(entry);
  if (serialized === undefined) {
    serialized = JSON.stringify(entry);
    serializedEntries.set(entry, serialized);
  }
  return serialized;
}

// Serialize once and retain a private JSON-normalized snapshot, never the caller's object.
function snapshotIncomingEntry(entry: ServerCacheEntry): unknown {
  const serialized = JSON.stringify(entry);
  const copy: unknown = JSON.parse(serialized);
  if (typeof copy === "object" && copy !== null) {
    serializedEntries.set(copy, serialized);
  }
  return copy;
}

export function isOlderCacheEntry(
  incoming: ServerCacheEntry,
  current: ServerCacheEntry | undefined,
): boolean {
  return (
    current !== undefined &&
    incoming.toolsFetchedAt !== undefined &&
    current.configHash === incoming.configHash &&
    current.authContextHash === incoming.authContextHash &&
    (current.toolsFetchedAt ?? current.cachedAt) > incoming.toolsFetchedAt
  );
}

function prepareCacheSave(options: {
  cachePath: string;
  existing: ExistingCacheForSave | undefined;
  incoming: MetadataCache["servers"];
  selectedServers: Iterable<string>;
}): CacheSavePreparation {
  const { cachePath, existing, selectedServers } = options;
  const existingServers = existing?.envelope.servers ?? {};
  const now = Date.now();
  // Check under the writer lock: another session may have published while our save was queued.
  const incoming = Object.fromEntries(
    Object.entries(options.incoming).filter(([name, entry]) => {
      const current = getOwnRecordValue(existingServers, name);
      return (
        entry.toolsFetchedAt === undefined ||
        !isValidatedParsedCacheEntry(current) ||
        !isOlderCacheEntry(entry, current)
      );
    }),
  );
  const { servers, pruned } = mergeCacheServers({
    existingServers,
    incoming,
    selectedServers,
    now,
  });
  const savedEntries = new Set(Object.keys(incoming));
  if (
    existing &&
    !pruned &&
    Object.entries(incoming).every(([name, entry]) =>
      matchesFreshEntry(getOwnRecordValue(existingServers, name), entry, now),
    )
  ) {
    if (snapshot?.path !== cachePath || snapshot.revision !== existing.revision) {
      snapshot = {
        path: cachePath,
        revision: existing.revision,
        complete: true,
        rawEnvelope: existing.envelope,
      };
    }
    return { plan: undefined, savedEntries };
  }
  for (const [name, entry] of Object.entries(incoming)) {
    if (entry === getOwnRecordValue(existingServers, name) && isFrozenCacheEntry(entry)) {
      continue;
    }
    setOwnRecordValue(servers, name, snapshotIncomingEntry(entry));
  }
  const members = Object.entries(servers).map(
    ([name, entry]) => `${JSON.stringify(name)}:${serializeEntry(entry)}`,
  );
  return {
    plan: {
      serialized: `{"version":${CACHE_VERSION},"servers":{${members.join(",")}}}`,
      rawEnvelope: { version: CACHE_VERSION, servers },
    },
    savedEntries,
  };
}

export interface MetadataCacheSaveRevisions {
  readonly inputRevision: string | undefined;
  readonly outputRevision: string | undefined;
  readonly savedEntries: ReadonlySet<string>;
}

export interface SaveMetadataCacheAsyncOptions extends Partial<AsyncStorageLockOptions> {
  readonly agentDir?: string;
  readonly onSave?: (revisions: MetadataCacheSaveRevisions) => void;
}

function revisionAfterChmod(path: string, before: BigIntStats, after: BigIntStats): string {
  const revision = cacheRevision(after);
  // chmod advances ctime. Carry a matching snapshot across our own permission
  // repair under the writer lock, never across a replacement or content change.
  if (
    snapshot?.path === path &&
    snapshot.revision === cacheRevision(before) &&
    cacheFileIdentity(before) === cacheFileIdentity(after)
  ) {
    snapshot.revision = revision;
  }
  return revision;
}

function privateCacheRevisionSync(cachePath: string): string {
  const stats = statSync(cachePath, { bigint: true });
  if (!stats.isFile() || (stats.mode & 0o777n) === 0o600n) {
    return cacheRevision(stats);
  }
  try {
    chmodSync(cachePath, 0o600);
  } catch {
    // Still merge existing entries when only an atomic replacement can set the mode.
    return cacheRevision(statSync(cachePath, { bigint: true }));
  }
  return revisionAfterChmod(cachePath, stats, statSync(cachePath, { bigint: true }));
}

async function privateCacheRevisionAsync(cachePath: string): Promise<string> {
  const stats = await stat(cachePath, { bigint: true });
  if (!stats.isFile() || (stats.mode & 0o777n) === 0o600n) {
    return cacheRevision(stats);
  }
  try {
    await chmod(cachePath, 0o600);
  } catch {
    // Still merge existing entries when only an atomic replacement can set the mode.
    return cacheRevision(await stat(cachePath, { bigint: true }));
  }
  return revisionAfterChmod(cachePath, stats, await stat(cachePath, { bigint: true }));
}

function enforcePrivateDirectorySync(cacheDir: string): void {
  try {
    const stats = lstatSync(cacheDir);
    if (stats.isDirectory() && (stats.mode & 0o777) !== 0o700) {
      chmodSync(cacheDir, 0o700);
    }
  } catch {
    // Missing or non-local directories are left as created by the write path.
  }
}

async function enforcePrivateDirectoryAsync(cacheDir: string): Promise<void> {
  try {
    const stats = await lstat(cacheDir);
    if (stats.isDirectory() && (stats.mode & 0o777) !== 0o700) {
      await chmod(cacheDir, 0o700);
    }
  } catch {
    // Missing or non-local directories are left as created by the write path.
  }
}

export function saveMetadataCache(
  cache: MetadataCache,
  enabled = true,
  selectedServers: Iterable<string> = [],
  onSave?: (revisions: MetadataCacheSaveRevisions) => void,
  agentDir?: string,
): "saved" | "busy" | "disabled" {
  if (!enabled) {
    return "disabled";
  }
  const cachePath = getMetadataCachePath(agentDir);
  const cacheDir = dirname(cachePath);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  enforcePrivateDirectorySync(cacheDir);

  try {
    let revisions: MetadataCacheSaveRevisions | undefined;
    withStorageLock(`${cachePath}.lock.sqlite`, () => {
      const existing = readCacheForSave(cachePath);
      const { plan, savedEntries } = prepareCacheSave({
        cachePath,
        existing,
        incoming: cache.servers,
        selectedServers,
      });
      const outputRevision = plan ? writeCacheSnapshot(cachePath, plan) : existing?.revision;
      revisions = { inputRevision: existing?.revision, outputRevision, savedEntries };
    });
    if (revisions) {
      onSave?.(revisions);
    }
    return "saved";
  } catch (error) {
    if (error instanceof StorageLockBusyError) {
      return "busy";
    }
    throw error;
  }
}

const DEFAULT_ASYNC_CACHE_LOCK: AsyncStorageLockOptions = {
  timeoutMs: 0,
};

export async function saveMetadataCacheAsync(
  cache: MetadataCache,
  enabled = true,
  selectedServers: Iterable<string> = [],
  options?: SaveMetadataCacheAsyncOptions,
): Promise<"saved" | "busy" | "disabled"> {
  if (!enabled) {
    return "disabled";
  }
  const cachePath = getMetadataCachePath(options?.agentDir);
  const cacheDir = dirname(cachePath);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await enforcePrivateDirectoryAsync(cacheDir);
  const lockOptions: AsyncStorageLockOptions = { ...DEFAULT_ASYNC_CACHE_LOCK, ...options };

  try {
    let revisions: MetadataCacheSaveRevisions | undefined;
    await withAsyncStorageLock(
      `${cachePath}.lock.sqlite`,
      async () => {
        const existing = await readCacheForSaveAsync(cachePath);
        const { plan, savedEntries } = prepareCacheSave({
          cachePath,
          existing,
          incoming: cache.servers,
          selectedServers,
        });
        const outputRevision = plan
          ? await writeCacheSnapshotAsync(cachePath, plan)
          : existing?.revision;
        revisions = { inputRevision: existing?.revision, outputRevision, savedEntries };
      },
      lockOptions,
    );
    if (revisions) {
      options?.onSave?.(revisions);
    }
    return "saved";
  } catch (error) {
    if (error instanceof StorageLockBusyError) {
      return "busy";
    }
    throw error;
  }
}

function mergeCacheServers(options: {
  existingServers: Record<string, unknown>;
  incoming: MetadataCache["servers"];
  selectedServers: Iterable<string>;
  now: number;
}): { servers: Record<string, unknown>; pruned: boolean } {
  const { existingServers, incoming, selectedServers, now } = options;
  const servers = { ...existingServers, ...incoming };
  const protectedServers = new Set([...selectedServers, ...Object.keys(incoming)]);
  let pruned = false;
  for (const [name, entry] of Object.entries(servers)) {
    if (protectedServers.has(name)) {
      continue;
    }
    const cachedAt = asObjectRecord(entry)?.["cachedAt"];
    if (typeof cachedAt === "number" && cachedAt > now && isValidatedParsedCacheEntry(entry)) {
      delete servers[name];
      pruned = true;
    }
  }
  return { servers, pruned };
}

function matchesFreshEntry(existing: unknown, incoming: ServerCacheEntry, now: number): boolean {
  const record = asObjectRecord(existing);
  if (
    !record ||
    record["configHash"] !== incoming.configHash ||
    record["instructions"] !== incoming.instructions ||
    !isValidatedParsedCacheEntry(existing) ||
    existing.cachedAt > now
  ) {
    return false;
  }
  return (
    now - existing.cachedAt <= CACHE_MAX_AGE_MS / 2 &&
    (existing === incoming ||
      isDeepStrictEqual(existing, { ...incoming, cachedAt: existing.cachedAt }))
  );
}

const NO_FOLLOW = Object.hasOwn(constants, "O_NOFOLLOW") ? constants.O_NOFOLLOW : 0;
const CACHE_STAGE_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW;

function openCacheStageSync(tmpPath: string): number {
  try {
    return openSync(tmpPath, CACHE_STAGE_FLAGS, 0o600);
  } catch (error) {
    if (asObjectRecord(error)?.["code"] !== "EEXIST") {
      throw error;
    }
    unlinkSync(tmpPath);
    return openSync(tmpPath, CACHE_STAGE_FLAGS, 0o600);
  }
}

async function openCacheStage(tmpPath: string): ReturnType<typeof open> {
  try {
    return await open(tmpPath, CACHE_STAGE_FLAGS, 0o600);
  } catch (error) {
    if (asObjectRecord(error)?.["code"] !== "EEXIST") {
      throw error;
    }
    await unlink(tmpPath);
    return open(tmpPath, CACHE_STAGE_FLAGS, 0o600);
  }
}

function isUnsupportedDirectorySync(error: unknown): boolean {
  const code = asObjectRecord(error)?.["code"];
  return (
    code === "EINVAL" ||
    code === "EPERM" ||
    code === "EBADF" ||
    code === "EISDIR" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP"
  );
}

function syncCacheDirectorySync(directory: string): void {
  try {
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (!isUnsupportedDirectorySync(error)) {
      throw error;
    }
  }
}

async function syncCacheDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!isUnsupportedDirectorySync(error)) {
      throw error;
    }
  }
}

function writeCacheSnapshot(cachePath: string, plan: CacheWritePlan): string {
  const directory = dirname(cachePath);
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  const fd = openCacheStageSync(tmpPath);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, plan.serialized, "utf-8");
      fsyncSync(fd);
      syncCacheDirectorySync(directory);
      renameSync(tmpPath, cachePath);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Preserve the original write or rename error.
      }
      throw error;
    }
    syncCacheDirectorySync(directory);
    // Read the renamed file's own revision even if another writer replaces the path.
    const revision = cacheRevision(fstatSync(fd, { bigint: true }));
    snapshot = {
      path: cachePath,
      revision,
      rawEnvelope: plan.rawEnvelope,
      complete: true,
    };
    return revision;
  } finally {
    closeSync(fd);
  }
}

async function writeCacheSnapshotAsync(cachePath: string, plan: CacheWritePlan): Promise<string> {
  const directory = dirname(cachePath);
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  const handle = await openCacheStage(tmpPath);
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(plan.serialized, "utf-8");
      await handle.sync();
      await syncCacheDirectory(directory);
      await rename(tmpPath, cachePath);
    } catch (error) {
      try {
        await unlink(tmpPath);
      } catch {
        // Preserve the original write or rename error.
      }
      throw error;
    }
    await syncCacheDirectory(directory);
    const revision = cacheRevision(await handle.stat({ bigint: true }));
    snapshot = {
      path: cachePath,
      revision,
      rawEnvelope: plan.rawEnvelope,
      complete: true,
    };
    return revision;
  } finally {
    await handle.close();
  }
}

function existingFromSnapshot(path: string, revision: string): ExistingCacheForSave | undefined {
  return snapshot?.path === path &&
    snapshot.revision === revision &&
    snapshot.complete &&
    snapshot.rawEnvelope
    ? { revision, envelope: snapshot.rawEnvelope }
    : undefined;
}

function readCacheForSave(path: string): ExistingCacheForSave | undefined {
  try {
    const revision = privateCacheRevisionSync(path);
    const cached = existingFromSnapshot(path, revision);
    if (cached) {
      return cached;
    }
    const envelope = readCacheEnvelope(JSON.parse(readFileSync(path, "utf-8")));
    return envelope ? { revision, envelope } : undefined;
  } catch {
    return undefined;
  }
}

async function readCacheForSaveAsync(path: string): Promise<ExistingCacheForSave | undefined> {
  try {
    const revision = await privateCacheRevisionAsync(path);
    const cached = existingFromSnapshot(path, revision);
    if (cached) {
      return cached;
    }
    const envelope = readCacheEnvelope(JSON.parse(await readFile(path, "utf-8")));
    return envelope ? { revision, envelope } : undefined;
  } catch {
    return undefined;
  }
}

export { parseDirectToolSelectors };

export function getMissingConfiguredDirectToolServers(
  config: McpConfig,
  cache: MetadataCache | null,
  envOverride?: string[],
): string[] {
  const missing: string[] = [];
  const globalDirect = config.settings?.directTools;
  const envSelection = envOverride ? parseDirectToolSelectors(envOverride) : null;

  for (const [serverName, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const hasDirectTools = selectedDirectTools(
      serverName,
      definition.directTools ?? globalDirect,
      envSelection,
      definition.toolExposure,
    );

    if (!hasDirectTools) {
      continue;
    }

    const serverCache = cache ? getOwnRecordValue(cache.servers, serverName) : undefined;
    if (!canDeferDirectToolBootstrap(serverCache, definition)) {
      missing.push(serverName);
    }
  }

  return missing;
}

function canDeferDirectToolBootstrap(
  entry: ServerCacheEntry | undefined,
  definition: ServerEntry,
): boolean {
  // Age-expired catalogs stay lazy. Fresh legacy metadata needs discovery to verify pins.
  return entry !== undefined && Date.now() - entry.cachedAt > CACHE_MAX_AGE_MS
    ? isServerCacheUsable(entry, definition)
    : isServerCacheValid(entry, definition);
}

function selectedDirectTools(
  serverName: string,
  configured: ServerEntry["directTools"],
  selection: ReturnType<typeof parseDirectToolSelectors> | null,
  toolExposure?: ServerEntry["toolExposure"],
): boolean {
  return selection
    ? selection.servers.has(serverName) || selection.tools.has(serverName)
    : Boolean(configured) || hasDirectToolExposure(toolExposure);
}

export function reconstructToolMetadata(
  serverName: string,
  entry: ServerCacheEntry,
  prefix: ToolPrefix | undefined,
  definition: Pick<
    ServerEntry,
    "exposeResources" | "includeTools" | "excludeTools" | "toolExposure" | "toolPrefix" | "disabled"
  >,
): ToolMetadata[] {
  const effectivePrefix = resolveToolPrefix(definition, prefix);
  const key = JSON.stringify([
    serverName,
    effectivePrefix,
    definition.exposeResources,
    definition.includeTools,
    definition.excludeTools,
    definition.toolExposure !== undefined ? Object.entries(definition.toolExposure) : undefined,
    definition.toolPrefix,
    definition.disabled,
  ]);
  const previous = toolProjections.get(entry);
  if (isFrozenCacheEntry(entry) && previous?.key === key) {
    return previous.metadata;
  }
  const metadata = buildToolMetadata({
    tools: entry.tools.filter((tool) => tool.name !== ""),
    resources: entry.resources,
    definition,
    serverName,
    prefix: effectivePrefix,
  }).metadata;
  if (isFrozenCacheEntry(entry) && freezeMetadata(metadata)) {
    toolProjections.set(entry, { key, metadata });
  }
  return metadata;
}

export {
  reconstructPromptMetadata,
  serializePrompts,
  serializeResources,
  serializeResourceTemplates,
  serializeSkills,
  serializeTools,
};
