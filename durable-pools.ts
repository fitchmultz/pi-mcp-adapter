import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { abortable, getAbortError, throwIfAborted } from "./abort.ts";
import { isServerDisabled } from "./config-protocol.ts";
import { serverDefinitionsEqual } from "./config-server-scope.ts";
import type { DurableConfigDiscovery } from "./durable.ts";
import type { McpConfig, McpSettings, ServerEntry } from "./config-types.ts";
import { toDurableContentBlocks, toStrictJsonValue } from "./durable-listings.ts";
export { toDurableContentBlocks, toStrictJsonValue } from "./durable-listings.ts";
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
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import type { McpServerManager, ServerConnection } from "./server-manager.ts";
import { renderMcpResultContent } from "./tool-registrar.ts";

export interface ScopedPool {
  readonly setHooks: (hooks: DurableTransportHooks | undefined) => void;
  readonly reuseBase: boolean;
  readonly oauthRuntime: McpOAuthRuntime;
  readonly manager: McpServerManager;
  readonly lifecycle: McpLifecycleManager;
  readonly cwd: string;
  readonly envId: string;
  env: DurableExecutionEnv | undefined;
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

export interface ScopedPoolConnectionChange {
  readonly manager: McpServerManager;
  readonly serverName: string;
  readonly workspace: { readonly cwd: string; readonly envId: string };
}

export interface DurableConnectionObserverHost {
  readonly getConfig: () => McpConfig;
  readonly isMetadataCacheEnabled: () => boolean;
  readonly discovery: Pick<DurableConfigDiscovery, "persistServerCache">;
  readonly catalog: {
    readonly pendingServers: Set<string>;
    readonly recordConnected: (serverName: string, connection: ServerConnection) => void;
  };
  readonly connectionGenerations: WeakMap<ServerConnection, number>;
  readonly currentGeneration: () => number;
  readonly isGenerationCurrent: (gen: number) => boolean;
  readonly isBaseWorkspace: (cwd: string, envId: string) => boolean;
  readonly publishStatus: () => void;
  readonly publishExtension: (gen: number) => void;
  readonly findLiveConnection: (serverName: string) => ServerConnection | undefined;
}

export class DurableConnectionObserver {
  private readonly host: DurableConnectionObserverHost;

  constructor(host: DurableConnectionObserverHost) {
    this.host = host;
  }

  handlePoolConnectionChanged(change: ScopedPoolConnectionChange): void {
    const gen = this.host.currentGeneration();
    if (!this.host.isGenerationCurrent(gen)) {
      return;
    }
    if (!this.host.isBaseWorkspace(change.workspace.cwd, change.workspace.envId)) {
      this.host.publishStatus();
      return;
    }
    const { manager, serverName } = change;
    const connection = manager.getConnection(serverName);
    const definition = this.host.getConfig().mcpServers[serverName];
    if (
      connection &&
      definition &&
      !isServerDisabled(definition) &&
      serverDefinitionsEqual(connection.definition, definition)
    ) {
      this.host.connectionGenerations.set(connection, gen);
      if (isDurableActiveStatus(connection.status)) {
        this.host.catalog.pendingServers.delete(serverName);
      }
      if (connection.status === "connected") {
        this.recordConnected(serverName, connection, definition);
      }
    }
    this.host.publishExtension(gen);
  }

  handleMetadataChanged(manager: McpServerManager, serverName: string): void {
    const conn = manager.getConnection(serverName);
    const connGen = conn ? this.host.connectionGenerations.get(conn) : undefined;
    const def = this.host.getConfig().mcpServers[serverName];
    if (
      conn?.status === "connected" &&
      connGen !== undefined &&
      this.host.isGenerationCurrent(connGen) &&
      def !== undefined &&
      !isServerDisabled(def) &&
      this.host.findLiveConnection(serverName) === conn
    ) {
      this.recordConnected(serverName, conn, def);
      this.host.publishExtension(connGen);
    }
  }

  private recordConnected(
    serverName: string,
    connection: ServerConnection,
    definition: ServerEntry,
  ): void {
    this.host.catalog.recordConnected(serverName, connection);
    if (this.host.isMetadataCacheEnabled()) {
      this.host.discovery.persistServerCache(serverName, connection, definition);
    }
  }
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
  readonly callerSignal?: AbortSignal | undefined;
  readonly canReuseBase: (serverName: string, definition: ServerEntry) => boolean;
  readonly loadConfig: (
    cwd: string,
    env: DurableExecutionEnv | undefined,
    signal: AbortSignal,
  ) => Promise<{ config: McpConfig }>;
  readonly onMetadataChanged: (manager: McpServerManager, serverName: string) => void;
  readonly seedPriorDiscovery?: (manager: McpServerManager, config: McpConfig) => void;
  readonly onConnectionChanged?: (change: ScopedPoolConnectionChange) => void;
}

interface PendingPoolFlight {
  readonly generation: AbortSignal;
  readonly controller: AbortController;
  readonly task: Promise<ScopedPool>;
  waiters: number;
}

interface ScopedPoolDrainTarget {
  readonly cwd: string;
  readonly envId: string;
  readonly servers: McpConfig["mcpServers"];
}

export class DurableScopedPoolStore {
  private readonly pools = new Map<string, ScopedPool>();
  private readonly pending = new Map<string, PendingPoolFlight>();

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
    let pool: ScopedPool | undefined;
    if (meta.distinctScope) {
      pool = await this.getOrCreate({
        key: serverName === undefined ? workspace : `${workspace}\0${serverName}`,
        generation: input.generation,
        callerSignal: input.callerSignal,
        refresh: (cached) => {
          cached.env = meta.effectiveEnv;
          return refreshPoolHooks(cached, meta.effectiveEnv, input);
        },
        create: async (flightSignal) => {
          const { config } = isBaseWorkspace
            ? { config: input.config }
            : await input.loadConfig(cwd, meta.effectiveEnv, flightSignal);
          throwIfAborted(flightSignal);
          return createScopedPool({
            ...input,
            config,
            cwd,
            envId,
            env: meta.effectiveEnv,
          });
        },
      });
    } else if (serverName !== undefined) {
      const existing = this.get(envId, cwd, serverName);
      if (existing !== undefined) {
        existing.env = meta.effectiveEnv;
        await abortable(refreshPoolHooks(existing, meta.effectiveEnv, input), input.callerSignal);
        pool = existing;
      }
    }
    return { config: pool?.config ?? input.config, cwd, envId, isBaseWorkspace, pool };
  }

  private async getOrCreate(input: {
    readonly key: string;
    readonly generation: AbortSignal;
    readonly callerSignal: AbortSignal | undefined;
    readonly refresh: (pool: ScopedPool) => Promise<void>;
    readonly create: (flightSignal: AbortSignal) => Promise<ScopedPool>;
  }): Promise<ScopedPool> {
    throwIfAborted(input.callerSignal);
    throwIfAborted(input.generation);
    const cached = this.pools.get(input.key);
    if (cached !== undefined) {
      await abortable(input.refresh(cached), input.callerSignal);
      return cached;
    }
    const pending = this.pending.get(input.key);
    if (pending?.generation === input.generation && !pending.controller.signal.aborted) {
      const pool = await this.awaitFlight(input.key, pending, input.callerSignal);
      throwIfAborted(input.callerSignal);
      throwIfAborted(input.generation);
      await abortable(input.refresh(pool), input.callerSignal);
      return pool;
    }
    const flight = this.startFlight(input.key, input.generation, input.create);
    return this.awaitFlight(input.key, flight, input.callerSignal);
  }

  private startFlight(
    key: string,
    generation: AbortSignal,
    create: (flightSignal: AbortSignal) => Promise<ScopedPool>,
  ): PendingPoolFlight {
    const controller = new AbortController();
    const flightSignal = combineAbortSignals(generation, controller.signal) ?? controller.signal;
    const task = Promise.resolve().then(async (): Promise<ScopedPool> => {
      try {
        const created = await create(flightSignal);
        if (generation.aborted || controller.signal.aborted) {
          await disposeScopedPool(created);
          throw generation.aborted
            ? createStaleGenerationError()
            : getAbortError(controller.signal);
        }
        this.pools.set(key, created);
        return created;
      } finally {
        if (this.pending.get(key)?.controller === controller) {
          this.pending.delete(key);
        }
      }
    });
    // Keep detached rejections handled if every waiter aborts before the shared flight settles.
    task.catch(() => undefined);
    const flight: PendingPoolFlight = { generation, controller, task, waiters: 0 };
    this.pending.set(key, flight);
    return flight;
  }

  private async awaitFlight(
    key: string,
    flight: PendingPoolFlight,
    callerSignal: AbortSignal | undefined,
  ): Promise<ScopedPool> {
    flight.waiters += 1;
    let completed = false;
    try {
      const pool = await abortable(flight.task, callerSignal);
      completed = true;
      return pool;
    } finally {
      flight.waiters -= 1;
      if (!completed && flight.waiters === 0 && !flight.controller.signal.aborted) {
        if (this.pending.get(key) === flight) {
          this.pending.delete(key);
        }
        flight.controller.abort(
          callerSignal?.aborted === true ? getAbortError(callerSignal) : undefined,
        );
      }
    }
  }

  hasDrainablePools(target: ScopedPoolDrainTarget): boolean {
    for (const pool of this.pools.values()) {
      if (pool.serverName === undefined || pool.reuseBase) {
        continue;
      }
      if (!isKeptScopedPool(pool, target)) {
        return true;
      }
    }
    return false;
  }

  drain(target?: ScopedPoolDrainTarget): Array<Promise<void>> {
    const ops: Array<Promise<void>> = [];
    for (const [key, pool] of this.pools) {
      if (target && isKeptScopedPool(pool, target)) {
        continue;
      }
      this.pools.delete(key);
      ops.push(disposeScopedPool(pool));
    }
    return ops;
  }

  async resume(
    generation: AbortSignal,
    discovery: DurableConfigDiscovery,
    onLive: (conn: ServerConnection) => void,
    options: DurableMcpAdapterOptions,
    base: {
      readonly env: DurableExecutionEnv | undefined;
      readonly cwd: string;
      readonly config: McpConfig;
    },
  ): Promise<void> {
    const errors: unknown[] = [];
    const closeOps: Promise<unknown>[] = [];
    for (const [key, pool] of this.pools) {
      if (pool.envId === (base.env?.id ?? "local") && pool.cwd === base.cwd) {
        pool.env = base.env;
        pool.config = base.config;
      }
      const name = pool.serverName;
      const definition = name === undefined ? undefined : pool.config.mcpServers[name];
      if (name === undefined || !definition) {
        continue;
      }
      try {
        await refreshPoolHooksForResume(pool, definition, options, pool.env, generation);
      } catch (error) {
        if (generation.aborted) {
          break;
        }
        this.pools.delete(key);
        closeOps.push(disposeScopedPool(pool));
        errors.push(error);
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
    await Promise.allSettled(closeOps);
    if (errors.length === 1) {
      const error = errors[0];
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "MCP scoped pool resume failed");
    }
  }
}

function isKeptScopedPool(pool: ScopedPool, target: ScopedPoolDrainTarget): boolean {
  const name = pool.serverName;
  return (
    name !== undefined &&
    !pool.reuseBase &&
    pool.envId === target.envId &&
    pool.cwd === target.cwd &&
    canKeepScopedPool(pool, name, target.servers[name])
  );
}

function canKeepScopedPool(
  pool: ScopedPool,
  name: string,
  definition: ServerEntry | undefined,
): boolean {
  if (
    !definition ||
    isServerDisabled(definition) ||
    !serverDefinitionsEqual(pool.config.mcpServers[name], definition)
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
  if (!pool || !serverDefinitionsEqual(pool.config.mcpServers[input.serverName], input.baseDef)) {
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
  return serverDefinitionsEqual(baseDef, input.definition);
}

async function refreshPoolHooks(
  pool: ScopedPool,
  env: DurableExecutionEnv | undefined,
  input: ScopeRequest,
): Promise<void> {
  const { serverName, config } = pool;
  const definition = serverName === undefined ? undefined : config.mcpServers[serverName];
  if (!definition || isServerDisabled(definition)) {
    return;
  }
  await refreshPoolHooksForResume(pool, definition, input.options, env, input.generation);
}

async function refreshPoolHooksForResume(
  pool: ScopedPool,
  definition: ServerEntry,
  options: DurableMcpAdapterOptions | undefined,
  env: DurableExecutionEnv | undefined,
  generation: AbortSignal,
): Promise<void> {
  const { serverName, cwd } = pool;
  const resolve = options?.resolveTransportHooks;
  throwIfAborted(generation);
  if (!resolve || serverName === undefined || pool.reuseBase) {
    return;
  }
  const hooks = await resolve({ cwd, env, serverName, definition });
  throwIfAborted(generation);
  pool.setHooks(hooks);
}

async function createScopedPool(
  input: ScopeRequest & {
    readonly cwd: string;
    readonly envId: string;
  },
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
  const setHooks = (next: DurableTransportHooks | undefined) => {
    const updated = bind(next);
    pool.manager.setTransportHooks(updated);
    getRuntimeState(pool.oauthRuntime).fetch = updated?.fetch;
  };
  const scopedPool: ScopedPool = {
    ...pool,
    cwd,
    envId,
    env,
    config,
    reuseBase,
    serverName,
    setHooks,
  };
  input.seedPriorDiscovery?.(pool.manager, { ...config, mcpServers: owned });
  pool.manager.setConnectionStateListener((name) => {
    input.onConnectionChanged?.({
      manager: pool.manager,
      serverName: name,
      workspace: { cwd, envId },
    });
  });
  if (Object.keys(owned).length > 0) {
    pool.lifecycle.startHealthChecks(signal);
  }
  return scopedPool;
}

async function disposeScopedPool(pool: ScopedPool): Promise<void> {
  await settleCleanup(
    [pool.lifecycle.gracefulShutdown(), shutdownOAuth(pool.oauthRuntime)],
    "MCP scoped pool cleanup failed",
  );
}

export async function settleCleanup(
  operations: readonly Promise<unknown>[],
  message: string,
): Promise<void> {
  const results = await Promise.allSettled(operations);
  const errors: Error[] = [];
  for (const result of results) {
    if (result.status === "rejected") {
      errors.push(
        result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
      );
    }
  }
  const single = errors.length === 1 ? errors[0] : undefined;
  if (single !== undefined) {
    throw single;
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, message);
  }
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
  if (connection.status === "connected" && pool.definition.lifecycle === "lazy-keep-alive") {
    pool.lifecycle.markKeepAlive(serverName, pool.definition);
  }
  return connection;
}

export async function ensureDurablePoolConnection(input: {
  readonly pool: ResolvedPool;
  readonly serverName: string;
  readonly signal: AbortSignal | undefined;
  readonly gen: number;
  readonly isGenerationCurrent: (gen: number) => boolean;
  readonly onFailure: (message: string) => void;
  readonly includeGatewayTool?: boolean;
}): Promise<DurableToolExecutionResult | undefined> {
  const { pool, serverName, signal, gen } = input;
  const existing = pool.manager.getConnection(serverName);
  if (existing?.status === "connected") {
    return undefined;
  }
  try {
    const connection = await connectDurablePool(pool, serverName, signal, () =>
      input.isGenerationCurrent(gen),
    );
    throwIfAborted(signal);
    if (connection.status !== "connected") {
      return formatDurableConnectionError(serverName, connection.status, input.includeGatewayTool);
    }
    return undefined;
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (input.isGenerationCurrent(gen)) {
      input.onFailure(message);
    }
    return formatDurableConnectFailure(serverName, message);
  }
}

export async function connectRuntimePoolServer(input: {
  readonly serverName: string;
  readonly signal: AbortSignal | undefined;
  readonly gen: number;
  readonly forceReconnect: boolean;
  readonly runtimeSignal: AbortSignal;
  readonly resolvePool: () => Promise<
    ResolvedPool | { readonly error: DurableToolExecutionResult }
  >;
  readonly isGenerationCurrent: (gen: number) => boolean;
  readonly onBasePendingCleared: () => void;
  readonly onFailure: (pool: ResolvedPool, message: string) => void;
}): Promise<ServerConnection | undefined> {
  const { gen } = input;
  const pool = await input.resolvePool();
  if (pool.error !== undefined) {
    return undefined;
  }
  if (!input.isGenerationCurrent(gen)) {
    throw createStaleGenerationError();
  }
  try {
    return await acquireRuntimePoolConnection(input, pool);
  } catch (error) {
    handleRuntimeConnectError(input, pool, error);
    return;
  }
}

async function acquireRuntimePoolConnection(
  input: {
    readonly serverName: string;
    readonly signal: AbortSignal | undefined;
    readonly gen: number;
    readonly forceReconnect: boolean;
    readonly runtimeSignal: AbortSignal;
    readonly isGenerationCurrent: (gen: number) => boolean;
  },
  pool: ResolvedPool,
): Promise<ServerConnection> {
  const existing = pool.manager.getConnection(input.serverName);
  if (input.forceReconnect && existing !== undefined) {
    await pool.manager.close(input.serverName, "reconnect");
    if (!input.isGenerationCurrent(input.gen)) {
      throw createStaleGenerationError();
    }
  }
  const connection =
    !input.forceReconnect && existing?.status === "connected"
      ? existing
      : await connectDurablePool(
          pool,
          input.serverName,
          combineAbortSignals(input.signal, input.runtimeSignal),
          () => input.isGenerationCurrent(input.gen),
        );
  if (!input.isGenerationCurrent(input.gen)) {
    throw createStaleGenerationError();
  }
  return connection;
}

function handleRuntimeConnectError(
  input: {
    readonly signal: AbortSignal | undefined;
    readonly gen: number;
    readonly isGenerationCurrent: (gen: number) => boolean;
    readonly onBasePendingCleared: () => void;
    readonly onFailure: (pool: ResolvedPool, message: string) => void;
  },
  pool: ResolvedPool,
  error: unknown,
): void {
  if (!input.isGenerationCurrent(input.gen)) {
    throw createStaleGenerationError();
  }
  if (isAbortError(error, input.signal)) {
    if (pool.isBaseWorkspace) {
      input.onBasePendingCleared();
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
  input.onFailure(pool, error instanceof Error ? error.message : String(error));
  if (pool.isBaseWorkspace) {
    input.onBasePendingCleared();
  }
}

export function ensurePrivateOutputDirectory(dir: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      const stats = lstatSync(dir);
      if (stats.isDirectory() && (stats.mode & 0o777) !== 0o700) {
        chmodSync(dir, 0o700);
      }
    } catch {
      // Best-effort permission tightening on non-POSIX mounts.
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
  preserveStructuredContent: boolean,
  isError: boolean,
): { readonly structuredOutput?: DurableJsonValue; readonly missingStructured: boolean } {
  if (isError) {
    return { missingStructured: false };
  }
  if (rawResult.structuredContent !== undefined) {
    return hasOutputSchema || preserveStructuredContent
      ? {
          structuredOutput: toStrictJsonValue(rawResult.structuredContent),
          missingStructured: false,
        }
      : { missingStructured: false };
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
  readonly preserveStructuredContent?: boolean;
  readonly raw: unknown;
  readonly settings: McpSettings | undefined;
  readonly outputDirectory: string;
}): Promise<DurableToolExecutionResult> {
  const {
    serverName,
    toolName,
    hasOutputSchema,
    preserveStructuredContent = false,
    raw,
    settings,
    outputDirectory,
  } = options;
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
  const structured = extractStructuredOutput(
    rawRecord,
    rendered,
    hasOutputSchema,
    preserveStructuredContent,
    isError,
  );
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
  const structuredOutput =
    !failed && "structuredContent" in readRes
      ? toStrictJsonValue(readRes.structuredContent)
      : undefined;
  return {
    output: toDurableContentBlocks(readRes.content),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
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
