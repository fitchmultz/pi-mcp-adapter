import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { throwIfAborted } from "./abort.ts";
import { isServerDisabled } from "./config-protocol.ts";
import type { DurableConfigDiscovery } from "./durable.ts";
import type { McpConfig, McpSettings, ServerEntry } from "./config-types.ts";
import {
  buildDurableServerInfo,
  createStaleGenerationError,
  formatDurablePoolError,
  resolveDurableScopeMeta,
  formatDurableConnectFailure,
  formatDurableConnectionError,
  isDurableActiveStatus,
  shouldCloseOnReconcile,
} from "./durable-prompt.ts";
import type {
  DurableContentBlock,
  DurableExecutionEnv,
  DurableMcpAdapterOptions,
  DurableTransportHooks,
  DurableJsonValue,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import {
  clearPendingAuth,
  getRuntimeState,
  shutdownOAuth,
  type McpOAuthRuntime,
} from "./mcp-oauth-runtime.ts";
import type { McpLifecycleManager } from "./lifecycle.ts";
import {
  guardMcpOutput,
  guardedMcpDetails,
  readMcpResult,
  resolveMcpOutputGuardOptions,
  retainMcpResult,
} from "./mcp-output-guard.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { isAbortError } from "./runtime-owner.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";
import { renderMcpResultContent } from "./tool-registrar.ts";
import type { ContentBlock } from "./types.ts";

export interface ScopedPool {
  readonly setHooks: (hooks: DurableTransportHooks | undefined) => void;
  readonly reuseBase: boolean;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly manager: McpServerManager;
  readonly lifecycle: McpLifecycleManager;
  readonly cwd: string;
  readonly envId: string;
  readonly serverName: string | undefined;
  config: McpConfig;
}

export interface ResolvedPool {
  readonly oauthRuntime: McpOAuthRuntime;
  readonly manager: McpServerManager;
  readonly lifecycle: McpLifecycleManager;
  readonly definition: ServerEntry;
  readonly config: McpConfig;
  readonly isBaseWorkspace: boolean;
  readonly error?: undefined;
}

export interface ListingScope {
  readonly config: McpConfig;
  readonly cwd: string;
  readonly envId: string;
  readonly pool: ScopedPool | undefined;
  readonly isBaseWorkspace: boolean;
}

interface ScopeRequest {
  readonly discovery: DurableConfigDiscovery;
  readonly options: DurableMcpAdapterOptions;
  readonly config: McpConfig;
  readonly baseCwd: string;
  readonly activeEnv: DurableExecutionEnv | undefined;
  readonly env: DurableExecutionEnv | undefined;
  readonly serverName: string | undefined;
  readonly generation: AbortSignal;
  readonly canReuseBase: (serverName: string, definition: ServerEntry) => boolean;
  readonly loadConfig: (
    cwd: string,
    env: DurableExecutionEnv | undefined,
  ) => Promise<{ config: McpConfig }>;
  readonly onMetadataChanged: (manager: McpServerManager, serverName: string) => void;
}

export class DurableScopedPoolStore {
  private readonly pools = new Map<string, ScopedPool>();
  private readonly pending = new Map<string, Promise<ScopedPool>>();

  get(envId: string, cwd: string, name: string): ScopedPool | undefined {
    return this.pools.get(`${envId}\0${cwd}\0${name}`);
  }

  async resolveScope(input: ScopeRequest): Promise<ListingScope> {
    const { baseCwd, activeEnv, env, serverName, options, discovery } = input;
    const meta = resolveDurableScopeMeta({
      baseCwd,
      activeEnv,
      env,
      server: serverName,
      hasTransportHooks: options.resolveTransportHooks !== undefined,
      isRemote: discovery.isRemoteEnv(env ?? activeEnv, options),
    });
    const { targetCwd: cwd, envId, isBaseWorkspace } = meta;
    const workspace = `${envId}\0${cwd}`;
    const pool = meta.distinctScope
      ? await this.getOrCreate({
          key: serverName === undefined ? workspace : `${workspace}\0${serverName}`,
          generation: input.generation,
          refresh: (cached) => refreshPoolHooks(cached, meta.effectiveEnv, input),
          create: async () => {
            const { config } =
              isBaseWorkspace && options.config !== undefined
                ? input
                : await input.loadConfig(cwd, meta.effectiveEnv);
            throwIfAborted(input.generation);
            return createScopedPool({ ...input, config, cwd, envId, env: meta.effectiveEnv });
          },
        })
      : undefined;
    return { config: pool?.config ?? input.config, cwd, envId, isBaseWorkspace, pool };
  }

  private async getOrCreate(input: {
    readonly key: string;
    readonly generation: AbortSignal;
    readonly refresh: (pool: ScopedPool) => Promise<void>;
    readonly create: () => Promise<ScopedPool>;
  }): Promise<ScopedPool> {
    const existing = this.pools.get(input.key) ?? this.pending.get(input.key);
    if (existing !== undefined) {
      const pool = await existing;
      throwIfAborted(input.generation);
      await input.refresh(pool);
      return pool;
    }
    const task = (async (): Promise<ScopedPool> => {
      const created = await input.create();
      if (input.generation.aborted) {
        await disposeScopedPool(created);
        throw createStaleGenerationError();
      }
      this.pools.set(input.key, created);
      return created;
    })();
    this.pending.set(input.key, task);
    try {
      return await task;
    } finally {
      if (this.pending.get(input.key) === task) {
        this.pending.delete(input.key);
      }
    }
  }

  drain(target?: {
    cwd: string;
    envId: string;
    servers: McpConfig["mcpServers"];
  }): Array<Promise<void>> {
    this.pending.clear();
    const ops: Array<Promise<void>> = [];
    for (const [key, pool] of this.pools) {
      const name = pool.serverName;
      if (
        target &&
        name !== undefined &&
        !pool.reuseBase &&
        pool.envId === target.envId &&
        pool.cwd === target.cwd &&
        canKeepScopedPool(pool, name, target.servers[name])
      ) {
        continue;
      }
      this.pools.delete(key);
      ops.push(disposeScopedPool(pool));
    }
    return ops;
  }

  resume(
    config: McpConfig | undefined,
    generation: AbortSignal,
    discovery: DurableConfigDiscovery,
    onLive: (conn: ServerConnection) => void,
  ): void {
    for (const pool of this.pools.values()) {
      const name = pool.serverName;
      pool.config = config ?? pool.config;
      const definition = name === undefined ? undefined : pool.config.mcpServers[name];
      if (name === undefined || !definition) {
        continue;
      }
      pool.manager.setRuntimeSignal(generation);
      discovery.applyConfigSettings(pool.manager, pool.lifecycle, {
        ...pool.config,
        mcpServers: { [name]: definition },
      });
      pool.lifecycle.startHealthChecks(generation);
      const connection = pool.manager.getConnection(name);
      if (connection) {
        onLive(connection);
      }
    }
  }
}

function canKeepScopedPool(
  pool: ScopedPool,
  name: string,
  definition: ServerEntry | undefined,
): boolean {
  if (
    !definition ||
    isServerDisabled(definition) ||
    !isDeepStrictEqual(pool.config.mcpServers[name], definition)
  ) {
    return false;
  }
  const state = getRuntimeState(pool.oauthRuntime);
  const pending = state.pendingAuths.get(name);
  const starting = state.pendingStarts.get(name);
  const target = buildDurableServerInfo(name, definition)?.authTarget;
  return (!pending || pending.serverUrl === target) && (!starting || starting.serverUrl === target);
}

export function findBaseLiveConnection(input: {
  readonly serverName: string;
  readonly baseManager: McpServerManager;
  readonly baseDef: ServerEntry | undefined;
  readonly baseCwd: string;
  readonly baseEnvId: string;
  readonly scopedPools: DurableScopedPoolStore;
}): ServerConnection | undefined {
  const baseConn = input.baseManager.getConnection(input.serverName);
  if (isDurableActiveStatus(baseConn?.status) || !input.baseDef) {
    return baseConn;
  }
  const pool = input.scopedPools.get(input.baseEnvId, input.baseCwd, input.serverName);
  if (!pool || !isDeepStrictEqual(pool.config.mcpServers[input.serverName], input.baseDef)) {
    return baseConn;
  }
  const connection = pool.manager.getConnection(input.serverName);
  return isDurableActiveStatus(connection?.status) ? connection : baseConn;
}

export function resolveScopeLiveConnection(input: {
  readonly scope: ListingScope | undefined;
  readonly serverName: string;
  readonly scopedPools: DurableScopedPoolStore;
  readonly findBase: (name: string) => ServerConnection | undefined;
  readonly canReuseBaseLocal: (name: string, def: ServerEntry | undefined) => boolean;
}): ServerConnection | undefined {
  const { scope, serverName } = input;
  if (!scope?.pool) {
    return input.findBase(serverName);
  }
  const perServer = input.scopedPools
    .get(scope.envId, scope.cwd, serverName)
    ?.manager.getConnection(serverName);
  if (isDurableActiveStatus(perServer?.status)) {
    return perServer;
  }
  const scopedConn = scope.pool.manager.getConnection(serverName) ?? perServer;
  if (
    !isDurableActiveStatus(scopedConn?.status) &&
    scope.envId === "local" &&
    input.canReuseBaseLocal(serverName, scope.config.mcpServers[serverName])
  ) {
    return input.findBase(serverName) ?? scopedConn;
  }
  return scopedConn;
}

export function isReusableBaseLocalServer(input: {
  readonly serverName: string;
  readonly baseServers: Readonly<Record<string, ServerEntry>>;
  readonly definition: ServerEntry | undefined;
  readonly hasTransportHooks: boolean;
  readonly isRemote: boolean;
  readonly isCwdSensitive: (definition: ServerEntry) => boolean;
}): boolean {
  if (
    input.definition === undefined ||
    input.hasTransportHooks ||
    input.isRemote ||
    input.isCwdSensitive(input.definition)
  ) {
    return false;
  }
  const baseDef = input.baseServers[input.serverName];
  return baseDef !== undefined && isDeepStrictEqual(baseDef, input.definition);
}

async function refreshPoolHooks(
  pool: ScopedPool,
  env: DurableExecutionEnv | undefined,
  input: ScopeRequest,
): Promise<void> {
  const { serverName, cwd, config } = pool;
  const resolve = input.options.resolveTransportHooks;
  if (!resolve || serverName === undefined || pool.reuseBase) {
    return;
  }
  const definition = config.mcpServers[serverName];
  if (!definition || isServerDisabled(definition)) {
    return;
  }
  const hooks = await resolve({ cwd, env, serverName, definition });
  throwIfAborted(input.generation);
  pool.setHooks(hooks);
}

async function createScopedPool(
  input: ScopeRequest & { readonly cwd: string; readonly envId: string },
): Promise<ScopedPool> {
  const { discovery, options, serverName, config, cwd, env, envId, generation: signal } = input;
  const definition = serverName === undefined ? undefined : config.mcpServers[serverName];
  const owned: McpConfig["mcpServers"] = {};
  let hooks;
  const reuseBase =
    serverName !== undefined &&
    definition !== undefined &&
    input.canReuseBase(serverName, definition);
  if (serverName !== undefined && definition && !isServerDisabled(definition) && !reuseBase) {
    owned[serverName] = definition;
    hooks = await options.resolveTransportHooks?.({ cwd, env, serverName, definition });
  }
  throwIfAborted(signal);
  // HTTP transports and OAuth providers capture fetch when constructed.
  let currentFetch = hooks?.fetch;
  const routedFetch: typeof globalThis.fetch = (request, init) =>
    (currentFetch ?? globalThis.fetch)(request, init);
  const bind = (next: DurableTransportHooks | undefined) => {
    currentFetch = next?.fetch;
    return options.resolveTransportHooks ? { ...next, fetch: routedFetch } : next;
  };
  const transport = bind(hooks);
  const pool = discovery.createPool({
    cwd,
    config: { ...config, mcpServers: owned },
    oauthRuntime: discovery.createOwnedOAuthRuntime(options.oauthCallbackHandler, transport?.fetch),
    runtimeSignal: signal,
    onMetadataChanged: input.onMetadataChanged,
    hooks: transport,
  });
  if (Object.keys(owned).length > 0) {
    pool.lifecycle.startHealthChecks(signal);
  }
  const setHooks = (next: DurableTransportHooks | undefined) => {
    const updated = bind(next);
    pool.manager.setTransportHooks(updated);
    getRuntimeState(pool.oauthRuntime).fetch = updated?.fetch;
  };
  return { ...pool, cwd, envId, config, reuseBase, serverName, setHooks };
}

async function disposeScopedPool(pool: ScopedPool): Promise<void> {
  await Promise.allSettled([pool.lifecycle.gracefulShutdown(), shutdownOAuth(pool.oauthRuntime)]);
}

export async function reconcileBaseAndScopedPools(input: {
  readonly previous: Readonly<Record<string, ServerEntry>>;
  readonly next: Readonly<Record<string, ServerEntry>>;
  readonly cwd: string;
  readonly envId: string;
  readonly cwdOrEnvChanged: boolean;
  readonly manager: McpServerManager;
  readonly scopedPools: DurableScopedPoolStore;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly isCwdSensitive: (definition: ServerEntry) => boolean;
}): Promise<ReadonlySet<string>> {
  const closeOps: Promise<unknown>[] = input.scopedPools.drain({
    cwd: input.cwd,
    envId: input.envId,
    servers: input.next,
  });
  const removed = new Set<string>();
  const state = getRuntimeState(input.oauthRuntime);
  for (const [name, prevDef] of Object.entries(input.previous)) {
    const next = input.next[name];
    const changed = shouldCloseOnReconcile(
      prevDef,
      next,
      input.cwdOrEnvChanged,
      input.isCwdSensitive,
    );
    const pending = state.pendingAuths.get(name);
    const starting = state.pendingStarts.get(name);
    if (
      starting &&
      (changed || starting.serverUrl !== buildDurableServerInfo(name, next)?.authTarget)
    ) {
      starting.controller.abort(createStaleGenerationError());
      closeOps.push(starting.operation);
    }
    if (
      pending &&
      (changed || pending.serverUrl !== buildDurableServerInfo(name, next)?.authTarget)
    ) {
      closeOps.push(clearPendingAuth(input.oauthRuntime, pending));
    }
    if (changed) {
      removed.add(name);
      closeOps.push(input.manager.close(name));
    }
  }
  await Promise.allSettled(closeOps);
  return removed;
}

export function resolveExecutionPool(
  scope: ListingScope,
  serverName: string,
  base: Pick<ResolvedPool, "manager" | "lifecycle" | "oauthRuntime">,
): ResolvedPool | { readonly error: DurableToolExecutionResult } {
  const definition = scope.config.mcpServers[serverName];
  if (!definition || isServerDisabled(definition)) {
    return { error: formatDurablePoolError(serverName, definition, scope.pool !== undefined) };
  }
  const pool = scope.pool?.reuseBase === true ? undefined : scope.pool;
  return {
    ...(pool ?? base),
    definition,
    config: scope.config,
    isBaseWorkspace: !pool || scope.isBaseWorkspace,
  };
}

export async function connectDurablePool(
  pool: ResolvedPool,
  serverName: string,
  signal: AbortSignal | undefined,
  isCurrent: () => boolean,
): Promise<ServerConnection> {
  throwIfAborted(signal);
  const connection = await pool.manager.connect(serverName, pool.definition, signal);
  if (!isCurrent()) {
    if (pool.manager.getConnection(serverName) === connection) {
      await pool.manager.close(serverName);
    }
    throw createStaleGenerationError();
  }
  return connection;
}

export async function ensureDurablePoolConnection(input: {
  readonly pool: ResolvedPool;
  readonly serverName: string;
  readonly signal: AbortSignal | undefined;
  readonly gen: number;
  readonly isGenerationCurrent: (gen: number) => boolean;
  readonly onConnected: (connection: ServerConnection, gen: number) => void;
  readonly onFailure: (message: string) => void;
}): Promise<DurableToolExecutionResult | undefined> {
  const { pool, serverName, signal, gen } = input;
  const existing = pool.manager.getConnection(serverName);
  if (existing?.status === "connected") {
    if (pool.definition.lifecycle === "lazy-keep-alive") {
      pool.lifecycle.markKeepAlive(serverName, pool.definition);
    }
    return undefined;
  }
  try {
    const connection = await connectDurablePool(pool, serverName, signal, () =>
      input.isGenerationCurrent(gen),
    );
    throwIfAborted(signal);
    if (connection.status !== "connected") {
      return formatDurableConnectionError(serverName, connection.status);
    }
    if (pool.definition.lifecycle === "lazy-keep-alive") {
      pool.lifecycle.markKeepAlive(serverName, pool.definition);
    }
    input.onConnected(connection, gen);
    return undefined;
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (pool.isBaseWorkspace && input.isGenerationCurrent(gen)) {
      input.onFailure(message);
    }
    return formatDurableConnectFailure(serverName, message);
  }
}

export function toStrictJsonValue(value: unknown): DurableJsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStrictJsonValue(item));
  }
  const record = asObjectRecord(value);
  if (record) {
    const entries: Array<[string, DurableJsonValue]> = [];
    for (const [key, entry] of Object.entries(record)) {
      if (entry !== undefined) {
        entries.push([key, toStrictJsonValue(entry)]);
      }
    }
    return Object.fromEntries(entries);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "symbol") {
    return value.description ?? "";
  }
  return null;
}

export function toDurableContentBlocks(blocks: readonly ContentBlock[]): DurableContentBlock[] {
  const out: DurableContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      out.push({ type: "text", text: block.text });
    } else {
      out.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }
  return out;
}

export function ensurePrivateOutputDirectory(dir: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Best-effort permission tightening on non-POSIX mounts.
      }
    }
  }
  return dir;
}

export function durableTextResult(
  text: string,
  details?: Record<string, unknown>,
  isError = false,
): DurableToolExecutionResult {
  return {
    output: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
    ...(details !== undefined ? { details: toStrictJsonValue(details) } : {}),
  };
}

function tryParseJsonText(blocks: readonly DurableContentBlock[]): DurableJsonValue | undefined {
  for (const block of blocks) {
    if (block.type !== "text") {
      continue;
    }
    const trimmed = block.text.trim();
    if (trimmed === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return toStrictJsonValue(parsed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractStructuredOutput(
  rawResult: Record<string, unknown>,
  outputBlocks: readonly DurableContentBlock[],
  hasOutputSchema: boolean,
  isError: boolean,
): { readonly structuredOutput?: DurableJsonValue; readonly missingStructured: boolean } {
  if (isError) {
    return { missingStructured: false };
  }
  if (rawResult.structuredContent !== undefined) {
    return {
      structuredOutput: toStrictJsonValue(rawResult.structuredContent),
      missingStructured: false,
    };
  }
  if (!hasOutputSchema) {
    return { missingStructured: false };
  }
  const parsed = tryParseJsonText(outputBlocks);
  if (parsed !== undefined) {
    return { structuredOutput: parsed, missingStructured: false };
  }
  return { missingStructured: true };
}

export async function formatDurableToolCallOutcome(options: {
  readonly serverName: string;
  readonly toolName: string;
  readonly hasOutputSchema: boolean;
  readonly raw: unknown;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
}): Promise<DurableToolExecutionResult> {
  const { serverName, toolName, hasOutputSchema, raw, settings, outputDirectory } = options;
  const rawRecord = asObjectRecord(raw) ?? {};
  const isError = rawRecord.isError === true;
  const dir = ensurePrivateOutputDirectory(outputDirectory);
  const guardOpts = resolveMcpOutputGuardOptions(settings, dir);
  const retained = await retainMcpResult(rawRecord, guardOpts);
  const rendered = renderMcpResultContent(rawRecord, retained.payloadFiles);
  const guarded = await guardMcpOutput(rendered, {
    ...guardOpts,
    retainedMcpResult: retained,
    emptyTextFallback: "(empty tool response)",
  });
  const output = toDurableContentBlocks(guarded.content);
  const structured = extractStructuredOutput(rawRecord, output, hasOutputSchema, isError);
  const finalIsError = isError || structured.missingStructured;
  const details = toStrictJsonValue({
    server: serverName,
    tool: toolName,
    ...guardedMcpDetails(guarded),
  });
  return {
    output,
    ...(structured.structuredOutput !== undefined
      ? { structuredOutput: structured.structuredOutput }
      : {}),
    ...(finalIsError ? { isError: true } : {}),
    ...(structured.missingStructured
      ? {
          diagnostics: [
            {
              severity: "error" as const,
              code: "missing_structured_output",
              message: `MCP tool "${toolName}" declared outputSchema but returned no structuredContent.`,
            },
          ],
        }
      : {}),
    details,
  };
}

export async function readDurableSavedResult(
  args: Record<string, unknown>,
  settings: McpSettings | undefined,
  outputDirectory: string,
): Promise<DurableToolExecutionResult> {
  const outputDir = ensurePrivateOutputDirectory(outputDirectory);
  const readRes = await readMcpResult(args, resolveMcpOutputGuardOptions(settings, outputDir));
  const failed = "isError" in readRes && readRes.isError;
  return {
    output: toDurableContentBlocks(readRes.content),
    ...(failed ? { isError: true } : {}),
    details: toStrictJsonValue(readRes.details),
  };
}

export async function formatDurableResourceOutcome(options: {
  readonly server: string;
  readonly uri: string;
  readonly raw: unknown;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
}): Promise<DurableToolExecutionResult> {
  const { server, uri, raw, settings, outputDirectory } = options;
  const rawRecord = asObjectRecord(raw) ?? {};
  const dir = ensurePrivateOutputDirectory(outputDirectory);
  const guardOpts = resolveMcpOutputGuardOptions(settings, dir);
  const retained = await retainMcpResult(rawRecord, guardOpts);
  const rendered = renderMcpResultContent(rawRecord, retained.payloadFiles);
  const guarded = await guardMcpOutput(rendered, {
    ...guardOpts,
    retainedMcpResult: retained,
    emptyTextFallback: "(empty resource)",
  });
  return {
    output: toDurableContentBlocks(guarded.content),
    details: toStrictJsonValue({ server, uri, ...guardedMcpDetails(guarded) }),
  };
}
