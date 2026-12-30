// metadata-cache.ts - Persistent MCP metadata cache
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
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
import { dirname, isAbsolute, resolve } from "node:path";
import { hasCwdSafeSshArgs, isSshBinary } from "./stdio-cwd.ts";
import { isDeepStrictEqual } from "node:util";
import { getMetadataCachePath } from "./agent-dir.ts";
import { isGlobalServerDefinition } from "./config-server-scope.ts";
import { getOwnRecordValue, setOwnRecordValue } from "./config-validation.ts";
import {
  StorageLockBusyError,
  withAsyncStorageLock,
  withStorageLock,
  type AsyncStorageLockOptions,
} from "./storage-lock.ts";
import { hash } from "node:crypto";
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
  isCacheEntry,
  isParsedCacheEntry,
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
  getMissingEnvVars,
  interpolateEnvRecord,
  interpolateSecretExpression,
  resolveBearerToken,
  resolveConfigPath,
  resolveServerUrl,
} from "./utils.ts";

type RawCacheEnvelope = { version: number; servers: Record<string, unknown> };
type CacheSnapshot = { path: string; revision: string } & (
  | { complete: true; rawEnvelope: RawCacheEnvelope | null }
  | { complete: false; configKey: string; projectedCache: MetadataCache }
);
let snapshot: CacheSnapshot | undefined;
// Only private JSON.parse results enter this map. Caller-owned descriptors can mutate.
const serializedEntries = new WeakMap<object, string>();
const validatedFrozenEntries = new WeakSet<object>();
const toolProjections = new WeakMap<ServerCacheEntry, { key: string; metadata: ToolMetadata[] }>();

function cacheFileIdentity(statInfo: BigIntStats): string {
  return `${statInfo.dev}:${statInfo.ino}:${statInfo.size}:${statInfo.mtimeNs}`;
}

function cacheRevision(statInfo: BigIntStats): string {
  return `${cacheFileIdentity(statInfo)}:${statInfo.ctimeNs}`;
}

function isFrozenCacheEntry(entry: unknown): entry is ServerCacheEntry {
  return typeof entry === "object" && entry !== null && validatedFrozenEntries.has(entry);
}

function isValidatedCacheEntry(entry: unknown): entry is ServerCacheEntry {
  return isFrozenCacheEntry(entry) || isCacheEntry(entry);
}

/** Only for cache-owned JSON.parse results, never for caller-owned entries. */
function isValidatedParsedCacheEntry(entry: unknown): entry is ServerCacheEntry {
  if (isFrozenCacheEntry(entry)) {
    return true;
  }
  if (isParsedCacheEntry(entry) && freezeMetadata(entry)) {
    validatedFrozenEntries.add(entry);
    return true;
  }
  return false;
}

function serverHashCandidates(definition: ServerEntry): readonly string[] | undefined {
  try {
    const identity = serverHashIdentity(definition);
    const defaultCwd = getServerDefaultCwd(definition);
    const portable = usesPortableStdioCache(definition);
    const primary = currentServerHash(identity, definition, portable ? undefined : defaultCwd);
    if (!portable) {
      return [primary];
    }
    const legacy = currentServerHash(identity, definition, defaultCwd);
    return legacy === primary ? [primary] : [primary, legacy];
  } catch {
    return undefined;
  }
}

interface ConfigProjection {
  readonly key: string;
  readonly hashes: ReadonlyMap<string, readonly string[]>;
}

function buildConfigProjection(config: McpConfig): ConfigProjection {
  const entries: Array<readonly [string, readonly string[] | null]> = [];
  const hashes = new Map<string, readonly string[]>();
  const sorted = Object.entries(config.mcpServers).sort(([left], [right]) =>
    left < right ? -1 : Number(left > right),
  );
  for (const [name, definition] of sorted) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const candidates = serverHashCandidates(definition);
    entries.push([name, candidates ?? null]);
    if (candidates !== undefined) {
      hashes.set(name, candidates);
    }
  }
  return {
    key: hash("sha256", JSON.stringify(entries), "hex"),
    hashes,
  };
}

function matchesProjection(
  hashes: ReadonlyMap<string, readonly string[]>,
  name: string,
  entry: unknown,
): boolean {
  const candidates = hashes.get(name);
  const hashValue = asObjectRecord(entry)?.configHash;
  return (
    candidates !== undefined && typeof hashValue === "string" && candidates.includes(hashValue)
  );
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
    if (entry === getOwnRecordValue(existingServers, name) && validatedFrozenEntries.has(entry)) {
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
    const cachedAt = asObjectRecord(entry)?.cachedAt;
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
    record.configHash !== incoming.configHash ||
    record.instructions !== incoming.instructions ||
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
    if (asObjectRecord(error)?.code !== "EEXIST") {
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
    if (asObjectRecord(error)?.code !== "EEXIST") {
      throw error;
    }
    await unlink(tmpPath);
    return open(tmpPath, CACHE_STAGE_FLAGS, 0o600);
  }
}

function writeCacheSnapshot(cachePath: string, plan: CacheWritePlan): string {
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  const fd = openCacheStageSync(tmpPath);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, plan.serialized, "utf-8");
      renameSync(tmpPath, cachePath);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Preserve the original write or rename error.
      }
      throw error;
    }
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
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  const handle = await openCacheStage(tmpPath);
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(plan.serialized, "utf-8");
      await rename(tmpPath, cachePath);
    } catch (error) {
      try {
        await unlink(tmpPath);
      } catch {
        // Preserve the original write or rename error.
      }
      throw error;
    }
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

export function normalizeHashValue(value: unknown): unknown {
  if (typeof value === "string") {
    return interpolateSecretExpression(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeHashValue);
  }
  const record = asObjectRecord(value);
  if (record !== undefined) {
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [key, normalizeHashValue(entry)]),
    );
  }
  return value;
}

const defaultStdioDirectories = new WeakMap<ServerEntry, string>();

export function getServerDefaultCwd(definition: ServerEntry): string {
  return defaultStdioDirectories.get(definition) ?? process.cwd();
}

/** Record the transport's default cwd without turning it into an explicit config override. */
export function bindServerWorkingDirectories(config: McpConfig, cwd: string): McpConfig {
  for (const definition of Object.values(config.mcpServers)) {
    if (
      typeof definition.command === "string" &&
      definition.command !== "" &&
      !isAbsolute(resolveConfigPath(definition.cwd) ?? "")
    ) {
      defaultStdioDirectories.set(definition, cwd);
    }
  }
  return config;
}

function serverHashIdentity(definition: ServerEntry) {
  // Hash only fields that affect server identity and tool/resource output.
  // Exclude lifecycle, idleTimeout, requestTimeoutMs, debug — those are runtime behavior settings
  // that don't change which tools a server exposes.
  return {
    command: definition.command,
    args: definition.args,
    socket: resolveConfigPath(definition.socket),
    env: interpolateEnvRecord(definition.env),
    url: resolveServerUrl(definition),
    headers: interpolateEnvRecord(definition.headers),
    auth: definition.auth,
    oauth: normalizeHashValue(definition.oauth),
    bearerToken: resolveBearerToken(definition),
    bearerTokenEnv: definition.bearerTokenEnv,
    exposeResources: definition.exposeResources,
    exposeSkills: definition.exposeSkills,
    includeTools: definition.includeTools,
    excludeTools: definition.excludeTools,
    ...(definition.toolExposure !== undefined
      ? { toolExposure: Object.entries(definition.toolExposure) }
      : {}),
  };
}

function hashServerIdentity(identity: ReturnType<typeof serverHashIdentity>): string {
  return hash("sha256", stableStringify(identity), "hex");
}

function isRelativeStdioPath(value: string): boolean {
  // Direct stdio launches have no shell to expand "~". SSH interprets its own arguments below.
  return (
    !isAbsolute(value) &&
    !URL.canParse(value) &&
    !/^@[^/]+\/[^/]+$/.test(value) &&
    (value === "." || value === ".." || /[\\/]|\.(?:[cm]?[jt]s|py|sh)$/i.test(value))
  );
}

function usesPortableStdioCache(definition: ServerEntry): boolean {
  const { command, args, cwd } = definition;
  return (
    typeof command === "string" &&
    command !== "" &&
    cwd === undefined &&
    isGlobalServerDefinition(definition) &&
    !isRelativeStdioPath(command) &&
    (isSshBinary(command)
      ? hasCwdSafeSshArgs(args ?? [], definition.env)
      : args?.some((arg) => {
          if (!arg.startsWith("-")) {
            return isRelativeStdioPath(arg);
          }
          const equals = arg.indexOf("=");
          return equals !== -1 && isRelativeStdioPath(arg.slice(equals + 1));
        }) !== true)
  );
}

function effectiveStdioCwd(
  definition: ServerEntry,
  defaultCwd: string | undefined,
): string | undefined {
  if (typeof definition.command !== "string" || definition.command === "") {
    return resolveConfigPath(definition.cwd);
  }
  if (definition.cwd !== undefined && getMissingEnvVars(definition.cwd).length > 0) {
    return definition.cwd;
  }
  const configured = resolveConfigPath(definition.cwd);
  if (configured === undefined || configured === "") {
    return defaultCwd;
  }
  return isAbsolute(configured) || defaultCwd === undefined
    ? configured
    : resolve(defaultCwd, configured);
}

function currentServerHash(
  identity: ReturnType<typeof serverHashIdentity>,
  definition: ServerEntry,
  defaultCwd: string | undefined,
): string {
  const currentIdentity = {
    ...identity,
    cwd: effectiveStdioCwd(definition, defaultCwd),
    protocolVersion: definition.protocolVersion,
  };
  return hashServerIdentity(currentIdentity);
}

export function computeServerHash(
  definition: ServerEntry,
  defaultCwd = getServerDefaultCwd(definition),
): string {
  return currentServerHash(
    serverHashIdentity(definition),
    definition,
    usesPortableStdioCache(definition) ? undefined : defaultCwd,
  );
}

function matchesServerHash(configHash: string, definition: ServerEntry): boolean {
  try {
    const identity = serverHashIdentity(definition);
    const defaultCwd = getServerDefaultCwd(definition);
    const portable = usesPortableStdioCache(definition);
    return (
      configHash === currentServerHash(identity, definition, portable ? undefined : defaultCwd) ||
      // Accept the previous cwd-scoped identity in its original workspace until discovery rewrites it.
      (portable && configHash === currentServerHash(identity, definition, defaultCwd))
    );
  } catch {
    return false;
  }
}

function matchesServerHashWithAge(
  entry: ServerCacheEntry,
  definition: ServerEntry,
  maxAgeMs: number,
): boolean {
  const age = Date.now() - entry.cachedAt;
  return (
    age >= 0 &&
    (maxAgeMs <= 0 || age <= maxAgeMs) &&
    matchesServerHash(entry.configHash, definition)
  );
}

export function isServerCacheValid(
  entry: unknown,
  definition: ServerEntry,
  maxAgeMs: number = CACHE_MAX_AGE_MS,
): boolean {
  return isValidatedCacheEntry(entry) && matchesServerHashWithAge(entry, definition, maxAgeMs);
}

interface UsableCacheMemoEntry {
  readonly fields: readonly unknown[];
  readonly usable: boolean;
}

const usableCacheMemo = new WeakMap<ServerCacheEntry, WeakMap<ServerEntry, UsableCacheMemoEntry>>();

function hasDynamicExpression(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes("${") || value.includes("$env:") || value.includes("{env:");
  }
  if (Array.isArray(value)) {
    return value.some(hasDynamicExpression);
  }
  const record = asObjectRecord(value);
  return record !== undefined && Object.values(record).some(hasDynamicExpression);
}

function usableDefinitionFields(d: ServerEntry, defaultCwd: string): readonly unknown[] {
  return [
    defaultCwd,
    isGlobalServerDefinition(d),
    d.command,
    d.args,
    d.socket,
    d.env,
    d.cwd,
    d.url,
    d.headers,
    d.auth,
    d.oauth,
    d.bearerToken,
    d.exposeResources,
    d.exposeSkills,
    d.includeTools,
    d.excludeTools,
    d.toolExposure === undefined ? undefined : Object.entries(d.toolExposure),
    d.protocolVersion,
  ];
}

function isMemoizableDefinition(definition: ServerEntry): boolean {
  return (
    !(typeof definition.command === "string" && isSshBinary(definition.command)) &&
    definition.bearerTokenEnv === undefined &&
    definition.cwd?.startsWith("~") !== true &&
    definition.socket?.startsWith("~") !== true &&
    ![
      definition.url,
      definition.cwd,
      definition.socket,
      definition.env,
      definition.headers,
      definition.oauth,
      definition.bearerToken,
    ].some(hasDynamicExpression)
  );
}

function canMemoizeUsable(entry: ServerCacheEntry, definition: ServerEntry): boolean {
  return (
    Object.isFrozen(entry) &&
    validatedFrozenEntries.has(entry) &&
    entry.cachedAt <= Date.now() &&
    isMemoizableDefinition(definition)
  );
}

/**
 * Age-expired v2 metadata can seed deferred discovery.
 * Pins and prior protocol negotiation require a fresh, exact current identity.
 */
export function isServerCacheUsable(entry: unknown, definition: ServerEntry): boolean {
  if (isServerDisabled(definition) || !isValidatedCacheEntry(entry)) {
    return false;
  }
  if (!canMemoizeUsable(entry, definition)) {
    return matchesServerHashWithAge(entry, definition, 0);
  }
  const fields = usableDefinitionFields(definition, getServerDefaultCwd(definition));
  const byDef = usableCacheMemo.get(entry);
  const cached = byDef?.get(definition);
  if (cached && isDeepStrictEqual(cached.fields, fields)) {
    return cached.usable;
  }
  const usable = matchesServerHashWithAge(entry, definition, 0);
  const nextMap = byDef ?? new WeakMap<ServerEntry, UsableCacheMemoEntry>();
  nextMap.set(definition, { fields: structuredClone(fields), usable });
  if (!byDef) {
    usableCacheMemo.set(entry, nextMap);
  }
  return usable;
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
  if (validatedFrozenEntries.has(entry) && previous?.key === key) {
    return previous.metadata;
  }
  const metadata = buildToolMetadata({
    tools: entry.tools.filter((tool) => tool.name !== ""),
    resources: entry.resources,
    definition,
    serverName,
    prefix: effectivePrefix,
  }).metadata;
  if (validatedFrozenEntries.has(entry) && freezeMetadata(metadata)) {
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

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const serialized: unknown = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(asObjectRecord(value) ?? {}).sort(([left], [right]) =>
    left < right ? -1 : Number(left > right),
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}
