import { hash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isGlobalServerDefinition } from "./config-server-scope.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { CACHE_MAX_AGE_MS, isCacheEntry, isParsedCacheEntry } from "./metadata-cache-format.ts";
import { freezeMetadata } from "./metadata-freeze.ts";
import { hasCwdSafeSshArgs, isSshBinary } from "./stdio-cwd.ts";
import {
  type McpConfig,
  type ServerCacheEntry,
  type ServerEntry,
  isServerDisabled,
} from "./types.ts";
import {
  getMissingEnvVars,
  interpolateEnvRecord,
  interpolateSecretExpression,
  resolveBearerToken,
  resolveConfigPath,
  resolveServerUrl,
} from "./utils.ts";

const validatedFrozenEntries = new WeakSet<object>();

export function isFrozenCacheEntry(entry: unknown): boolean {
  return typeof entry === "object" && entry !== null && validatedFrozenEntries.has(entry);
}

function isValidatedCacheEntry(entry: unknown): entry is ServerCacheEntry {
  return isFrozenCacheEntry(entry) || isCacheEntry(entry);
}

/** Only for cache-owned JSON.parse results, never for caller-owned entries. */
export function isValidatedParsedCacheEntry(entry: unknown): entry is ServerCacheEntry {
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

export interface ConfigProjection {
  readonly key: string;
  readonly hashes: ReadonlyMap<string, readonly string[]>;
}

export function buildConfigProjection(config: McpConfig): ConfigProjection {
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

export function matchesProjection(
  hashes: ReadonlyMap<string, readonly string[]>,
  name: string,
  entry: unknown,
): boolean {
  const candidates = hashes.get(name);
  const hashValue = asObjectRecord(entry)?.["configHash"];
  return (
    candidates !== undefined && typeof hashValue === "string" && candidates.includes(hashValue)
  );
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
