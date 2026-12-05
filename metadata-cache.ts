// metadata-cache.ts - Persistent MCP metadata cache
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAdapterPath } from "./agent-dir.ts";
import { isGlobalServerDefinition } from "./config-server-scope.ts";
import { StorageLockBusyError, withStorageLock } from "./storage-lock.ts";
import { hash } from "node:crypto";
import {
  type CachedPrompt,
  type CachedResource,
  type CachedResourceTemplate,
  type CachedSkill,
  type CachedTool,
  type McpConfig,
  type McpTool,
  type McpResource,
  type McpResourceTemplate,
  type McpPrompt,
  type McpPromptArgument,
  type MetadataCache,
  type ServerCacheEntry,
  type ServerEntry,
  type SkillMetadata,
  type ToolMetadata,
  type PromptMetadata,
  formatPromptCommandName,
  isServerDisabled,
  resolveToolPrefix,
  type ToolPrefix,
} from "./types.ts";
import { buildToolMetadata } from "./tool-metadata.ts";
import { hasDirectToolExposure } from "./tool-names.ts";
import {
  CACHE_MAX_AGE_MS,
  isCacheEntry,
  projectMetadataCache,
  readCacheEnvelope,
} from "./metadata-cache-format.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  interpolateEnvRecord,
  interpolateSecretExpression,
  resolveBearerToken,
  resolveConfigPath,
  resolveServerUrl,
} from "./utils.ts";

// Version 2 stores raw descriptors; version 1 readers cannot enforce raw UI visibility.
const CACHE_VERSION = 2;
let snapshot: { path: string; revision: string; cache: MetadataCache | null } | undefined;
const toolProjections = new WeakMap<ServerCacheEntry, { key: string; metadata: ToolMetadata[] }>();

function cacheRevision(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function freezeMetadata<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      freezeMetadata(child);
    }
    Object.freeze(value);
  }
  return value;
}

export type {
  CachedPrompt,
  CachedResource,
  CachedResourceTemplate,
  CachedTool,
  MetadataCache,
  ServerCacheEntry,
} from "./types.ts";

export function getMetadataCachePath(): string {
  return getAdapterPath("mcp-cache.json");
}

export function loadMetadataCache(enabled = true): MetadataCache | null {
  if (!enabled) {
    return null;
  }
  const cachePath = getMetadataCachePath();
  try {
    const revision = cacheRevision(statSync(cachePath, { bigint: true }));
    if (snapshot?.path === cachePath && snapshot.revision === revision) {
      return snapshot.cache;
    }
    const raw: unknown = JSON.parse(readFileSync(cachePath, "utf-8"));
    const cache = freezeMetadata(projectMetadataCache(raw));
    // A concurrent rename must not associate the old bytes with the new file's revision.
    snapshot =
      cacheRevision(statSync(cachePath, { bigint: true })) === revision
        ? { path: cachePath, revision, cache }
        : undefined;
    return cache;
  } catch {
    snapshot = undefined;
    return null;
  }
}

export function saveMetadataCache(
  cache: MetadataCache,
  enabled = true,
  selectedServers: Iterable<string> = [],
): "saved" | "busy" | "disabled" {
  if (!enabled) {
    return "disabled";
  }
  const cachePath = getMetadataCachePath();
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true });

  try {
    withStorageLock(`${cachePath}.lock.sqlite`, () => {
      const existing = readCacheForSave(cachePath);
      const existingServers = existing?.envelope.servers ?? {};
      const incoming = cache.servers;
      const now = Date.now();
      const { servers, pruned } = mergeCacheServers({
        existingServers,
        incoming,
        selectedServers,
        now,
      });
      if (
        !pruned &&
        existing?.envelope.version === CACHE_VERSION &&
        Object.entries(incoming).every(([name, entry]) =>
          matchesFreshEntry(existingServers[name], entry, now),
        )
      ) {
        if (snapshot?.path !== cachePath || snapshot.revision !== existing.revision) {
          snapshot = {
            path: cachePath,
            revision: existing.revision,
            cache: freezeMetadata(projectMetadataCache(existing.envelope)),
          };
        }
        return;
      }
      writeCacheSnapshot(cachePath, { version: CACHE_VERSION, servers });
    });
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
    if (protectedServers.has(name) || !isCacheEntry(entry)) {
      continue;
    }
    if (entry.cachedAt > now) {
      delete servers[name];
      pruned = true;
    }
  }
  return { servers, pruned };
}

function matchesFreshEntry(existing: unknown, incoming: ServerCacheEntry, now: number): boolean {
  if (!isCacheEntry(existing) || existing.cachedAt > now) {
    return false;
  }
  return (
    now - existing.cachedAt <= CACHE_MAX_AGE_MS / 2 &&
    isDeepStrictEqual(existing, { ...incoming, cachedAt: existing.cachedAt })
  );
}

function writeCacheSnapshot(cachePath: string, merged: object): void {
  const serialized = JSON.stringify(merged);
  // Project the exact persisted data without freezing objects borrowed from callers.
  const raw: unknown = JSON.parse(serialized);
  const cache = freezeMetadata(projectMetadataCache(raw));
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  const fd = openSync(tmpPath, "w");
  try {
    writeFileSync(fd, serialized, "utf-8");
    renameSync(tmpPath, cachePath);
    // Read the renamed file's own revision even if another writer replaces the path.
    snapshot = { path: cachePath, revision: cacheRevision(fstatSync(fd, { bigint: true })), cache };
  } finally {
    closeSync(fd);
  }
}

function normalizeHashValue(value: unknown): unknown {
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
      definition.cwd === undefined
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
    cwd: resolveConfigPath(definition.cwd),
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
    args?.some((arg) => {
      if (!arg.startsWith("-")) {
        return isRelativeStdioPath(arg);
      }
      const equals = arg.indexOf("=");
      return equals !== -1 && isRelativeStdioPath(arg.slice(equals + 1));
    }) !== true
  );
}

function currentServerHash(
  identity: ReturnType<typeof serverHashIdentity>,
  definition: ServerEntry,
  defaultCwd: string | undefined,
): string {
  const currentIdentity = {
    ...identity,
    cwd:
      identity.cwd ??
      (typeof definition.command === "string" && definition.command !== ""
        ? defaultCwd
        : undefined),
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

function matchesServerHash(
  configHash: string,
  definition: ServerEntry,
  allowGlobalLegacy: boolean,
): boolean {
  try {
    const identity = serverHashIdentity(definition);
    const defaultCwd = getServerDefaultCwd(definition);
    const portable = usesPortableStdioCache(definition);
    return (
      configHash === currentServerHash(identity, definition, portable ? undefined : defaultCwd) ||
      // Accept the previous cwd-scoped identity in its original workspace until discovery rewrites it.
      (portable && configHash === currentServerHash(identity, definition, defaultCwd)) ||
      (allowGlobalLegacy &&
        isGlobalServerDefinition(definition) &&
        // Before 8.0.76 the writer omitted both the default cwd and the protocol key.
        configHash === hashServerIdentity(identity))
    );
  } catch {
    return false;
  }
}

function matchesServerCache(
  entry: unknown,
  definition: ServerEntry,
  { maxAgeMs, allowGlobalLegacy = false }: { maxAgeMs: number; allowGlobalLegacy?: boolean },
): boolean {
  if (!isCacheEntry(entry)) {
    return false;
  }
  const age = Date.now() - entry.cachedAt;
  return (
    age >= 0 &&
    (maxAgeMs <= 0 || age <= maxAgeMs) &&
    matchesServerHash(entry.configHash, definition, allowGlobalLegacy)
  );
}

export function isServerCacheValid(
  entry: unknown,
  definition: ServerEntry,
  maxAgeMs: number = CACHE_MAX_AGE_MS,
): boolean {
  return matchesServerCache(entry, definition, { maxAgeMs });
}

/**
 * Age-expired metadata and pre-8.0.76 global metadata can seed deferred discovery.
 * Pins and prior protocol negotiation require a fresh, exact current identity.
 */
export function isServerCacheUsable(entry: unknown, definition: ServerEntry): boolean {
  return (
    !isServerDisabled(definition) &&
    matchesServerCache(entry, definition, { maxAgeMs: 0, allowGlobalLegacy: true })
  );
}

function readCacheForSave(
  path: string,
): { revision: string; envelope: NonNullable<ReturnType<typeof readCacheEnvelope>> } | undefined {
  try {
    const revision = cacheRevision(statSync(path, { bigint: true }));
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    const envelope = readCacheEnvelope(raw);
    if (envelope) {
      return { revision, envelope };
    }
  } catch {
    // Malformed cache envelopes do not prevent a fresh cache write.
  }
  return undefined;
}

export function parseDirectToolSelectors(selectors: string[]): {
  servers: Set<string>;
  tools: Map<string, Set<string>>;
} {
  const servers = new Set<string>();
  const tools = new Map<string, Set<string>>();

  for (let selector of selectors) {
    selector = selector.replace(/\/+$/, "");
    if (selector.includes("/")) {
      const [server = "", tool = ""] = selector.split("/", 2);
      if (server !== "" && tool !== "") {
        const serverTools = tools.get(server) ?? new Set<string>();
        serverTools.add(tool);
        tools.set(server, serverTools);
      } else if (server !== "") {
        servers.add(server);
      }
    } else if (selector !== "") {
      servers.add(selector);
    }
  }

  return { servers, tools };
}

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

    const serverCache = cache?.servers[serverName];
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
  if (Object.isFrozen(entry) && previous?.key === key) {
    return previous.metadata;
  }
  const metadata = buildToolMetadata({
    tools: entry.tools.filter((tool) => tool.name !== "").map(restoreCachedTool),
    resources: entry.resources,
    definition,
    serverName,
    prefix: effectivePrefix,
  }).metadata;
  if (Object.isFrozen(entry)) {
    toolProjections.set(entry, { key, metadata: freezeMetadata(metadata) });
  }
  return metadata;
}

function restoreCachedTool(tool: CachedTool): McpTool {
  const { uiResourceUri, uiVisibility, uiStreamMode, ...descriptor } = tool;
  if (
    descriptor._meta !== undefined ||
    (uiResourceUri === undefined && uiVisibility === undefined && uiStreamMode === undefined)
  ) {
    return descriptor;
  }
  return {
    ...descriptor,
    _meta: {
      ui: {
        ...(uiResourceUri !== undefined ? { resourceUri: uiResourceUri } : {}),
        ...(uiVisibility !== undefined ? { visibility: uiVisibility } : {}),
        ...(uiStreamMode !== undefined ? { "pi-mcp-adapter.streamMode": uiStreamMode } : {}),
      },
    },
  };
}

export function serializeTools(tools: McpTool[]): CachedTool[] {
  return tools.filter((tool) => tool.name !== "");
}

export function serializeResources(resources: McpResource[]): CachedResource[] {
  return resources.filter((resource) => resource.name !== "" && resource.uri !== "");
}

export function serializeResourceTemplates(
  templates: McpResourceTemplate[],
): CachedResourceTemplate[] {
  return templates.filter((template) => template.name !== "" && template.uriTemplate !== "");
}

export function serializePrompts(prompts: McpPrompt[]): CachedPrompt[] {
  const result: CachedPrompt[] = [];
  for (const prompt of prompts) {
    if (prompt.name === "") {
      continue;
    }
    result.push({
      name: prompt.name,
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      ...(prompt.description !== undefined ? { description: prompt.description } : {}),
      ...(Array.isArray(prompt.arguments)
        ? { arguments: copyPromptArguments(prompt.arguments) }
        : {}),
    });
  }
  return result;
}

export function serializeSkills(skills: readonly SkillMetadata[]): CachedSkill[] {
  return skills
    .filter((skill) => skill.name !== "" && skill.uri !== "")
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      uri: skill.uri,
    }));
}

function copyPromptArguments(args: McpPromptArgument[]): NonNullable<CachedPrompt["arguments"]> {
  const result: NonNullable<CachedPrompt["arguments"]> = [];
  for (const argument of args) {
    if (argument.name !== "") {
      result.push({
        name: argument.name,
        ...(argument.description !== undefined ? { description: argument.description } : {}),
        ...(argument.required !== undefined ? { required: argument.required } : {}),
      });
    }
  }
  return result;
}

export function reconstructPromptMetadata(
  serverName: string,
  prompts: ReadonlyArray<McpPrompt | CachedPrompt>,
  prefix: ToolPrefix | undefined,
  definition?: Pick<ServerEntry, "toolPrefix">,
): PromptMetadata[] {
  const effectivePrefix = resolveToolPrefix(definition, prefix);
  const result: PromptMetadata[] = [];
  for (const prompt of prompts) {
    if (prompt.name === "") {
      continue;
    }
    result.push({
      serverName,
      originalName: prompt.name,
      commandName: formatPromptCommandName(prompt.name, serverName, effectivePrefix),
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      description: prompt.description ?? "",
      arguments: Array.isArray(prompt.arguments) ? copyPromptArguments(prompt.arguments) : [],
    });
  }
  return result;
}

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
