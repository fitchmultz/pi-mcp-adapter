import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  createHost,
  defineFacet,
  type KindName,
  memoryLinkPair,
  type NativeWatchable,
  NO_KIND,
  type PluginName,
  type RefState,
  Server,
  Session,
  type SessionId,
  ThingKindsView,
} from "@earendil-works/pi-roam/v1";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { FileError, type ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  type ExecutionEnv,
  type Extension,
  WorkerBusy,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  MachineFetches,
  type MachineProcess,
  MachineProcesses,
} from "@earendil-works/pi-roam/v1/worker/environments";
import {
  HarnessPlugins,
  type HeldThing,
  type Holding,
  type OpenHarness,
  type SessionObjects,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { afterAll, expect } from "vitest";
import type {
  DurableContext,
  DurableExtension,
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableServerInfo,
  DurableStdioTransportInput,
  DurableToolExecutionResult,
} from "../../durable-types.ts";
import type { Ownership } from "../../roam/coexistence.ts";
import { McpAdapterSettingsKind, type McpAdapterSettingsId } from "../../roam/settings-contract.ts";
import { type AdapterStatus, McpAdapterReport } from "../../roam/status-contract.ts";
import { StatusWorker } from "../../roam/status-worker.ts";

type FacetHost = Parameters<Parameters<typeof defineFacet>[0]>[0];

export async function createRoamCoreTempRoot(): Promise<string> {
  const tempRoot = await mkdtemp(join(tmpdir(), "roam-core-"));
  afterAll(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });
  return tempRoot;
}

export const activeOwnership: Ownership = {
  active: true,
  servers: [],
  machineFile: true,
  projectFile: true,
};

export const EMPTY_SETTINGS_VALUES = {
  includeNativePi: null,
  hostConfigDiscovery: null,
  toolPrefix: null,
  disableProxyTool: null,
  directTools: null,
  freezeDirectTools: null,
  exposeResources: null,
  exposeSkills: null,
  autoAuth: null,
  traceEnabled: null,
  idleTimeout: null,
  requestTimeoutMs: null,
} as const;

export function delay(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms);
  });
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isWorkerRuntime(value: unknown): value is WorkerRuntime {
  return isObject(value);
}

function isServerRuntime(value: unknown): value is ServerRuntime {
  return isObject(value);
}

function isOpenHarness(value: unknown): value is OpenHarness {
  return isObject(value);
}

function isExecutionEnv(value: unknown): value is ExecutionEnv {
  return isObject(value);
}

function isMachineProcess(value: unknown): value is MachineProcess {
  return isObject(value);
}

function isHeldRef(value: unknown): value is HeldThing["ref"] {
  return isObject(value);
}

function isHoldingHere(value: unknown): value is Holding["here"] {
  return isObject(value);
}

function isHoldingAgent(value: unknown): value is Holding["agent"] {
  return isObject(value);
}

function isSessionObjects(value: unknown): value is SessionObjects {
  return isObject(value);
}

function isRefState(value: unknown): value is RefState {
  return isObject(value);
}

function isDurableMcpAdapter(value: unknown): value is DurableMcpAdapter {
  return isObject(value);
}

function isKindName(value: unknown): value is KindName {
  return typeof value === "string";
}

function isPluginName(value: unknown): value is PluginName {
  return typeof value === "string";
}

function asKindName(value: string): KindName {
  assert(isKindName(value));
  return value;
}

function asPluginName(value: string): PluginName {
  assert(isPluginName(value));
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value);
}

type RoamHost = WorkerRuntime["host"];

function isRoamHost(value: unknown): value is RoamHost {
  return isObject(value);
}

function asWorkerRuntime(stub: object): WorkerRuntime {
  assert(isWorkerRuntime(stub));
  return stub;
}

export function asServerRuntime(stub: object): ServerRuntime {
  assert(isServerRuntime(stub));
  return stub;
}

export function asOpenHarness(stub: object): OpenHarness {
  assert(isOpenHarness(stub));
  return stub;
}

export function asMachineProcess(stub: object): MachineProcess {
  assert(isMachineProcess(stub));
  return stub;
}

export function asHeldRef(stub: object): HeldThing["ref"] {
  assert(isHeldRef(stub));
  return stub;
}

export function asHoldingHere(stub: object): Holding["here"] {
  assert(isHoldingHere(stub));
  return stub;
}

export function asHoldingAgent(stub: object): Holding["agent"] {
  assert(isHoldingAgent(stub));
  return stub;
}

export function emptySessionObjects(): SessionObjects {
  const stub = {};
  assert(isSessionObjects(stub));
  return stub;
}

export function makeEndedRefState(): RefState {
  const stub = { kind: "ended", error: { code: "released", message: "ended" } };
  assert(isRefState(stub));
  return stub;
}

export function makeConstantWatchable<T>(value: T): NativeWatchable<T> {
  return {
    value,
    watch: async (watchCtx) => {
      const closed = Promise.withResolvers<{ readonly kind: "stopped" | "aborted" }>();
      const onAbort = () => closed.resolve({ kind: "aborted" });
      if (watchCtx.abortSignal?.aborted === true) {
        closed.resolve({ kind: "aborted" });
      } else {
        watchCtx.abortSignal?.addEventListener("abort", onAbort, { once: true });
      }
      return {
        value,
        start: () => undefined,
        stop: async () => {
          watchCtx.abortSignal?.removeEventListener("abort", onAbort);
          closed.resolve({ kind: "stopped" });
          return { kind: "stopped" as const };
        },
        closed: closed.promise,
      };
    },
  };
}

export function makeWorkerHost(session: SessionId): RoamHost {
  const host = createHost({
    address: Session({ session }),
    principal: { kind: "worker", session },
    onError: () => undefined,
  });
  assert(isRoamHost(host));
  return host;
}

export function makeServerHost(): RoamHost {
  const host = createHost({
    address: Server(),
    principal: { kind: "server" },
    onError: () => undefined,
  });
  assert(isRoamHost(host));
  return host;
}

function composePlugins(
  table: readonly { readonly plugin: string; readonly value: readonly Extension[] }[],
): ReadonlyMap<string, { readonly plugin: string; readonly value: Extension }> {
  const result = new Map<string, { readonly plugin: string; readonly value: Extension }>();
  for (const entry of table) {
    for (const [index, extension] of entry.value.entries()) {
      result.set(`${entry.plugin}:${index}`, { plugin: entry.plugin, value: extension });
    }
  }
  return result;
}

function composeBusy(table: readonly { readonly value: number }[]): number {
  return table.reduce((sum, entry) => sum + entry.value, 0);
}

function makeSettingsRef(revision: NativeWatchable<number>): HeldThing["ref"] {
  const ref: Record<string, unknown> = {
    state: makeConstantWatchable<RefState>({ kind: "live" }),
    granted: new Set(["read"]),
    servers: constant({}),
    revision,
    secretsRevision: constant("1"),
  };
  for (const key of Object.keys(EMPTY_SETTINGS_VALUES)) {
    ref[key] = constant(null);
  }
  return asHeldRef(ref);
}

export function makeSettingsHeldThing(
  settingId: McpAdapterSettingsId,
  revision: NativeWatchable<number>,
): HeldThing {
  return {
    thing: settingId,
    workspace: ids.workspace("ws"),
    depth: 0,
    kind: McpAdapterSettingsKind.name,
    implements: NO_KIND,
    ref: makeSettingsRef(revision),
    granted: new Set(["read"]),
  };
}

export function makeHolding(
  entries: readonly (readonly [string, readonly HeldThing[]])[],
): Holding {
  const liveRefState = makeConstantWatchable<RefState>({ kind: "live" });
  return {
    here: asHoldingHere({ state: liveRefState }),
    agent: asHoldingAgent({ state: liveRefState }),
    things: new Map(entries),
  };
}

export function makeFilesHolding(options: {
  readonly machineFile: boolean;
  readonly projectFile: boolean;
  readonly extraThings?: readonly (readonly [string, readonly HeldThing[]])[];
}): Holding {
  const liveRefState = makeConstantWatchable<RefState>({ kind: "live" });
  const filesRef = asHeldRef({
    state: liveRefState,
    granted: new Set(["read"]),
    machineFile: constant(options.machineFile),
    projectFile: constant(options.projectFile),
  });
  const filesThing: HeldThing = {
    thing: ids.thing("files", McpServerKind),
    workspace: ids.workspace("ws"),
    depth: 0,
    kind: asKindName("pi.mcp.files"),
    implements: NO_KIND,
    ref: filesRef,
    granted: new Set(["read"]),
  };
  return makeHolding([["pi.mcp.files", [filesThing]], ...(options.extraThings ?? [])]);
}

export function makeStdioInput(
  overrides?: Partial<DurableStdioTransportInput>,
): DurableStdioTransportInput {
  return {
    serverName: "test-server",
    command: overrides?.command ?? "node",
    args: overrides?.args ?? [],
    cwd: overrides?.cwd ?? "/work",
    env: overrides?.env ?? {},
    definition: overrides?.definition ?? {},
    ...(overrides?.envOverrides !== undefined ? { envOverrides: overrides.envOverrides } : {}),
    ...(overrides?.signal !== undefined ? { signal: overrides.signal } : {}),
    ...(overrides?.onStderr !== undefined ? { onStderr: overrides.onStderr } : {}),
  };
}

export function makeManualWatchable<T>(initial: T): {
  readonly watchable: NativeWatchable<T>;
  readonly getValue: () => T;
  readonly setValue: (next: T, notify?: boolean) => void;
  readonly closeCurrent: () => void;
  readonly watchCalls: () => number;
} {
  let current = initial;
  let calls = 0;
  let onValue: ((call: { readonly kind: "value"; readonly value: T }) => Promise<void>) | undefined;
  let closeResolver: (() => void) | undefined;
  const watchable: NativeWatchable<T> = {
    get value(): T {
      return current;
    },
    watch: async () => {
      calls += 1;
      const closed = Promise.withResolvers<undefined>();
      closeResolver = () => closed.resolve(undefined);
      return {
        value: current,
        start: (handler) => {
          onValue = async (call) => {
            await handler(call, context);
          };
        },
        stop: async () => {
          onValue = undefined;
          closed.resolve(undefined);
          return { kind: "stopped" as const };
        },
        closed: closed.promise.then(() => ({ kind: "ended" as const })),
      };
    },
  };
  return {
    watchable,
    getValue: () => current,
    setValue: (next, notify = true) => {
      current = next;
      if (notify && onValue) {
        onValue({ kind: "value", value: next }).catch(() => undefined);
      }
    },
    closeCurrent: () => {
      onValue = undefined;
      closeResolver?.();
      closeResolver = undefined;
    },
    watchCalls: () => calls,
  };
}

export interface FakeServerRow {
  readonly name: string;
  readonly status: "connected" | "failed" | "not-connected" | "cached" | "needs-auth";
  readonly disabled?: boolean;
  readonly toolCount: number;
  readonly resourceCount?: number;
}

export function makeFakeAdapter(overrides?: {
  readonly servers?: () => readonly FakeServerRow[];
  readonly serverInfo?: (name: string) => DurableServerInfo | undefined;
  readonly refresh?: (serverName?: string, ctx?: DurableContext) => Promise<void>;
  readonly start?: (ctx?: DurableContext) => Promise<void>;
  readonly reconcile?: (input?: Parameters<DurableMcpAdapter["reconcile"]>[0]) => Promise<void>;
  readonly close?: (ctx?: DurableContext) => Promise<void>;
  readonly gatewayExecute?: (
    input: Record<string, unknown>,
    ctx: DurableContext,
  ) => Promise<DurableToolExecutionResult>;
}): DurableMcpAdapter {
  const getServers: () => readonly FakeServerRow[] =
    overrides?.servers ??
    (() => [{ name: "alpha", status: "connected", toolCount: 1, resourceCount: 0 }]);
  let phase: DurableMcpAdapter["phase"] = "ready";
  const extension: DurableExtension = {
    name: "fitch-mcp-adapter-test",
    tools: [
      {
        name: "mcp",
        description: "gateway",
        parameters: { type: "object", properties: {} },
        execute: async (input, _meta, ctx) => {
          if (overrides?.gatewayExecute) {
            return overrides.gatewayExecute(isRecord(input) ? input : {}, ctx);
          }
          return {
            output: [{ type: "text", text: "ok" }],
            details: { authorizationUrl: "" },
          };
        },
      },
    ],
  };
  const adapter = {
    extensionName: "fitch-mcp-adapter-test",
    generation: 1,
    get phase() {
      return phase;
    },
    get extension() {
      return extension;
    },
    start: async (ctx?: DurableContext) => {
      if (overrides?.start) {
        await overrides.start(ctx);
      }
      phase = "ready";
    },
    reconcile: async (input?: Parameters<DurableMcpAdapter["reconcile"]>[0]) => {
      if (overrides?.reconcile) {
        await overrides.reconcile(input);
      }
      phase = "ready";
    },
    close: async (ctx?: DurableContext) => {
      phase = "closed";
      if (overrides?.close) {
        await overrides.close(ctx);
      }
    },
    refresh: async (name?: string, ctx?: DurableContext) => {
      if (overrides?.refresh) {
        await overrides.refresh(name, ctx);
      }
    },
    status: () => {
      const servers = getServers().map((server) => ({
        name: server.name,
        status: server.status,
        disabled: server.disabled === true,
        toolCount: server.toolCount,
        resourceCount: server.resourceCount ?? 0,
      }));
      return {
        version: 1,
        servers,
        totalTools: servers.reduce((sum, item) => sum + item.toolCount, 0),
        totalResources: servers.reduce((sum, item) => sum + item.resourceCount, 0),
        connectedCount: servers.filter((item) => item.status === "connected").length,
        disabledCount: servers.filter((item) => item.disabled).length,
      };
    },
    configDiagnostics: () => [],
    serverInfo: (name: string) =>
      overrides?.serverInfo?.(name) ?? {
        name,
        supportsAuth: true,
        authTarget: `https://${name}.example/mcp`,
      },
  };
  assert(isDurableMcpAdapter(adapter));
  return adapter;
}

export function makeFakeExecutionEnv(
  id: string,
  cwd: string,
  overrides?: Partial<ExecutionEnv>,
): ExecutionEnv {
  const stub = {
    id,
    cwd,
    absolutePath: async (value: string) => ({
      ok: true as const,
      value: value.startsWith("~") ? value.replace(/^~/u, "/home/remote") : value,
    }),
    joinPath: async (parts: readonly string[]) => ({
      ok: true as const,
      value: parts.join("/"),
    }),
    readTextFile: async () => ({
      ok: false as const,
      error: new FileError("not_found", "not found"),
    }),
    ...overrides,
  };
  assert(isExecutionEnv(stub));
  return stub;
}

export async function linkServerHost(
  workerHost: ReturnType<typeof makeWorkerHost>,
  session: SessionId,
  serverStubFacet: ReturnType<typeof defineFacet>,
): Promise<ReturnType<typeof makeServerHost>> {
  const serverHost = makeServerHost();
  const loaded = await serverHost.load([{ name: "server-stubs", facet: serverStubFacet }], context);
  expect(loaded.failed).toEqual([]);
  const [up, down] = memoryLinkPair();
  workerHost.connect(up, { principal: { kind: "server" }, trusted: true }, context);
  serverHost.accept(down, { principal: { kind: "worker", session }, trusted: true }, context);
  return serverHost;
}

export function serveMcpServerKind(host: FacetHost): void {
  host.serve(ThingKindsView, (_p, _pr, self) => ({
    kinds: self.derive([], () => ({
      [McpServerKind.name]: {
        name: McpServerKind.name,
        plugin: asPluginName("pi.mcp"),
        version: 1,
        ticks: [],
        make: null,
        roles: [],
        override: false,
        appliesOnlyBelow: false,
        implements: NO_KIND,
        served: [],
      },
    })),
    workspaceKinds: self.derive([], () => ({})),
    interfaces: self.derive([], () => ({})),
    policies: self.derive([], () => ({})),
  }));
}

export function serveMcpAdapterReport(
  host: FacetHost,
  onReport: (value: {
    readonly status: AdapterStatus;
    readonly signInLinks: Record<string, string>;
  }) => Promise<null>,
): void {
  host.serve(
    McpAdapterReport,
    (_params, _principal, _admitted, self) => ({
      missing: self.derive([], () => false),
      report: onReport,
    }),
    { admit: () => constant(allow({})) },
  );
}

export function serveWorkerRuntime(
  host: FacetHost,
  options: {
    readonly session: SessionId;
    readonly dir: string;
    readonly workerHost: object;
    readonly atEnd?: (cb: () => Promise<void>) => () => void;
  },
): void {
  host.serve(WorkerRuntime, {
    compose: () =>
      asWorkerRuntime({
        session: options.session,
        dir: options.dir,
        ending: false,
        host: options.workerHost,
        atEnd: options.atEnd ?? (() => () => undefined),
      }),
  });
}

export function serveBaseWorkerRegistries(host: FacetHost): void {
  host.serve(HarnessPlugins, { compose: composePlugins });
  host.serve(WorkerBusy, { compose: composeBusy });
}

export function serveNoopMachines(host: FacetHost): void {
  host.serve(MachineFetches, {
    compose: () => ({ fetch: () => globalThis.fetch }),
  });
  host.serve(MachineProcesses, {
    compose: () => ({
      start: async () => {
        throw new Error("unused");
      },
    }),
  });
}

export function serveThingHarnessParts(host: FacetHost): void {
  host.serve(ThingHarnessParts, {
    compose: (table) =>
      new Map(
        table.flatMap((entry) => entry.value.map((item) => [item.kind, { ...entry, value: item }])),
      ),
  });
}

export async function createFakeDurableManifest(
  tempRoot: string,
  factory: (options: DurableMcpAdapterOptions) => DurableMcpAdapter,
): Promise<{
  readonly manifestPath: string;
  readonly dispose: () => void;
}> {
  const dir = await mkdtemp(join(tempRoot, "fake-plugin-"));
  await mkdir(join(dir, "roam"), { recursive: true });
  await mkdir(join(dir, "dist"), { recursive: true });
  await symlink(resolve("node_modules"), join(dir, "node_modules"), "dir");
  const manifestPath = join(dir, "roam", "plugin.json");
  await writeFile(manifestPath, JSON.stringify({ name: "fake" }));
  const load = createRequire(manifestPath);
  const file = join(dir, "dist", "durable.js");
  await writeFile(file, "module.exports = { hasAdapterSpecificServerConfig: () => false };");
  const adapter: unknown = load(file);
  if (typeof adapter !== "object" || adapter === null) {
    throw new Error("Expected a CommonJS adapter");
  }
  Object.assign(adapter, { createDurableMcpAdapter: factory });
  return {
    manifestPath,
    dispose: () => {
      delete load.cache[load.resolve(file)];
    },
  };
}

export async function withStatusWorker(
  options: {
    readonly tempRoot: string;
    readonly sessionId: string;
    readonly onReport: (value: {
      readonly status: AdapterStatus;
      readonly signInLinks: Record<string, string>;
    }) => Promise<null>;
  },
  run: (subject: {
    readonly session: SessionId;
    readonly workerHost: ReturnType<typeof makeWorkerHost>;
    readonly statusWorker: StatusWorker;
  }) => Promise<void>,
): Promise<void> {
  const session = ids.session(options.sessionId);
  const workerHost = makeWorkerHost(session);
  const dir = await mkdtemp(join(options.tempRoot, `status-${options.sessionId}-`));
  const serverHost = await linkServerHost(
    workerHost,
    session,
    defineFacet((host) => {
      serveMcpAdapterReport(host, options.onReport);
    }),
  );
  let statusWorker: StatusWorker | undefined;
  const facet = defineFacet((host) => {
    serveWorkerRuntime(host, { session, dir, workerHost });
    statusWorker = new StatusWorker(host);
  });
  const loaded = await workerHost.load([{ name: "test", facet }], context);
  expect(loaded.failed).toEqual([]);
  try {
    assert(statusWorker !== undefined);
    await run({ session, workerHost, statusWorker });
  } finally {
    await workerHost.close(context);
    await serverHost.close(context);
  }
}
