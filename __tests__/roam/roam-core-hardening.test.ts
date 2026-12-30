import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  contribute,
  createHost,
  defineFacet,
  type KindName,
  memoryLinkPair,
  method,
  NO_KIND,
  type NativeWatchable,
  obj,
  type PluginName,
  type RefState,
  Server,
  Session,
  SessionId,
  str,
  ThingKindsView,
  until,
  withAbortSignal,
  type Writable,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { FileError, PublicAddresses, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import {
  type OAuthReturnHandler,
  OAuthReturnReceiver,
} from "@earendil-works/pi-roam/v1/server/auth";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  type ExecutionEnv,
  type Extension,
  WorkerBusy,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  type MachineFetcher,
  MachineFetches,
  type MachineProcess,
  type MachineProcessStarter,
  MachineProcesses,
} from "@earendil-works/pi-roam/v1/worker/environments";
import {
  HarnessPlugins,
  HeldThings,
  type HeldThing,
  type Holding,
  type OpenHarness,
  SessionHarness,
  type SessionObjects,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type {
  DurableContext,
  DurableExtension,
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableMcpSettingsOverlay,
  DurableServerInfo,
  DurableStdioTransportInput,
  DurableToolExecutionResult,
} from "../../durable-types.ts";
import { hasAdapterSpecificServerConfig } from "../../durable.ts";
import { sanitizeRowContent } from "../../mcp-panel-text.ts";
import { Coexistence, followOwnership, type Ownership } from "../../roam/coexistence.ts";
import { messages } from "../../roam/messages.ts";
import { nativeTimeoutProtocol } from "../../roam/native-config.ts";
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import serverFacet from "../../roam/server.ts";
import {
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  type McpAdapterSettingsId,
} from "../../roam/settings-contract.ts";
import {
  type AdapterStatus,
  McpAdapterActions,
  McpAdapterReport,
  McpAdapterStatus,
  reportFields,
  statusFields,
} from "../../roam/status-contract.ts";
import { StatusWorker } from "../../roam/status-worker.ts";
import {
  stripTerminalEscapeSequences,
  TERMINAL_ESCAPE_SEQUENCE,
} from "../../roam/terminal-text.ts";
import { createMachineFetch, createMachineStdioTransport } from "../../roam/transport-bridge.ts";
import workerFacet, { nativeLocationFiles } from "../../roam/worker.ts";

const FACTORY_SYMBOL = Symbol.for("fitch-mcp-adapter.roam-core-hardening.durable-factory");
let activePluginManifestPath = resolve("roam", "plugin.json");

vi.mock("@earendil-works/chord/plugins", async (importOriginal) => {
  const actual: Record<string, unknown> = await importOriginal();
  return {
    ...actual,
    pluginFile: (relative: string) =>
      relative === "plugin.json" ? activePluginManifestPath : resolve("roam", relative),
  };
});

const tempRoot = await mkdtemp(join(tmpdir(), "roam-core-hardening-"));

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterEach(() => {
  activePluginManifestPath = resolve("roam", "plugin.json");
  Reflect.deleteProperty(globalThis, FACTORY_SYMBOL);
  vi.unstubAllEnvs();
});

const activeOwnership: Ownership = {
  active: true,
  servers: [],
  machineFile: true,
  projectFile: true,
};

const EMPTY_SETTINGS_VALUES = {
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

function delay(ms: number): Promise<void> {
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

function asServerRuntime(stub: object): ServerRuntime {
  assert(isServerRuntime(stub));
  return stub;
}

function asOpenHarness(stub: object): OpenHarness {
  assert(isOpenHarness(stub));
  return stub;
}

function asMachineProcess(stub: object): MachineProcess {
  assert(isMachineProcess(stub));
  return stub;
}

function asHeldRef(stub: object): HeldThing["ref"] {
  assert(isHeldRef(stub));
  return stub;
}

function asHoldingHere(stub: object): Holding["here"] {
  assert(isHoldingHere(stub));
  return stub;
}

function asHoldingAgent(stub: object): Holding["agent"] {
  assert(isHoldingAgent(stub));
  return stub;
}

function emptySessionObjects(): SessionObjects {
  const stub = {};
  assert(isSessionObjects(stub));
  return stub;
}

function makeEndedRefState(): RefState {
  const stub = { kind: "ended", error: { code: "released", message: "ended" } };
  assert(isRefState(stub));
  return stub;
}

function makeConstantWatchable<T>(value: T): NativeWatchable<T> {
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

function makeWorkerHost(session: SessionId): RoamHost {
  const host = createHost({
    address: Session({ session }),
    principal: { kind: "worker", session },
    onError: () => undefined,
  });
  assert(isRoamHost(host));
  return host;
}

function makeServerHost(): RoamHost {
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

function makeStdioInput(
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

function makeManualWatchable<T>(initial: T): {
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

interface FakeServerRow {
  readonly name: string;
  readonly status: "connected" | "failed" | "not-connected" | "cached" | "needs-auth";
  readonly disabled?: boolean;
  readonly toolCount: number;
  readonly resourceCount?: number;
}

function makeFakeAdapter(overrides?: {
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

function makeFakeExecutionEnv(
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

async function setupFakeDurableManifest(
  factory: (options: DurableMcpAdapterOptions) => DurableMcpAdapter,
): Promise<string> {
  const dir = await mkdtemp(join(tempRoot, "fake-plugin-"));
  await mkdir(join(dir, "roam"), { recursive: true });
  await mkdir(join(dir, "dist"), { recursive: true });
  await symlink(resolve("node_modules"), join(dir, "node_modules"), "dir");
  await writeFile(join(dir, "roam", "plugin.json"), JSON.stringify({ name: "fake" }));
  await writeFile(
    join(dir, "dist", "durable.js"),
    `const sym = Symbol.for(${JSON.stringify(FACTORY_SYMBOL.description)});
module.exports = {
  createDurableMcpAdapter(options) {
    const fn = globalThis[sym];
    if (typeof fn !== "function") throw new Error("Missing test factory");
    return fn(options);
  },
  hasAdapterSpecificServerConfig() {
    return false;
  },
};
`,
  );
  Reflect.set(globalThis, FACTORY_SYMBOL, factory);
  activePluginManifestPath = join(dir, "roam", "plugin.json");
  return dir;
}

async function linkServerHost(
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

describe("roam-core hardening (R08-01 .. R08-20)", () => {
  it("R08-01: orders #listed* vs #observed* by monotonic #fileVersion, prunes unlisted #observed*, and clears #observed* on setMachineId", () => {
    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.cwd = "/repo";
    coexistence.isLocalMachine = false;
    coexistence.setMachineId("machine-a");

    const entry = { url: "https://svc.example/mcp" };
    const machinePath = "/home/user/.config/pi/mcp.json";
    const projectPath = "/repo/.pi/mcp.json";

    // v1 listed -> yields both machine & project servers.
    coexistence.setNativeFiles([
      {
        source: "machine",
        machine: "machine-a",
        text: JSON.stringify({ mcpServers: { m: entry } }),
      },
      {
        source: "project",
        machine: "machine-a",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { p: entry } }),
      },
    ]);
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(false);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(false);

    // v2 observed removes servers -> newer observed beats older listed!
    coexistence.observeMachineFile("machine-a", machinePath, JSON.stringify({ mcpServers: {} }));
    coexistence.observeMachineFile("machine-a", projectPath, JSON.stringify({ mcpServers: {} }));
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(true);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(true);

    // v3 listed restores servers -> newer listed beats older observed!
    coexistence.setNativeFiles([
      {
        source: "machine",
        machine: "machine-a",
        text: JSON.stringify({ mcpServers: { m: entry } }),
      },
      {
        source: "project",
        machine: "machine-a",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { p: entry } }),
      },
    ]);
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(false);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(false);

    // v4 observed caches servers, then setNativeFiles([]) removes keys from #listed* -> prunes #observed*!
    coexistence.observeMachineFile(
      "machine-a",
      machinePath,
      JSON.stringify({ mcpServers: { m: entry } }),
    );
    coexistence.observeMachineFile(
      "machine-a",
      projectPath,
      JSON.stringify({ mcpServers: { p: entry } }),
    );
    coexistence.setNativeFiles([]);
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(true);
    expect(coexistence.shouldManageServer("p", entry, projectPath, { p: entry })).toBe(true);

    // setMachineId clears #observed* even for keys never listed.
    coexistence.observeMachineFile(
      "machine-a",
      machinePath,
      JSON.stringify({ mcpServers: { m: entry } }),
    );
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(false);
    coexistence.setMachineId("machine-b");
    coexistence.setMachineId("machine-a");
    expect(coexistence.shouldManageServer("m", entry, machinePath, { m: entry })).toBe(true);
  });

  it("R08-02: localProjectFile treats non-ENOENT read errors as accepted: false", async () => {
    const projectDir = await mkdtemp(join(tempRoot, "r08-02-"));
    const unreadableProjectFile = join(projectDir, ".pi", "mcp.json");
    // Creating a directory at the mcp.json path causes readFileSync to throw EISDIR (non-ENOENT).
    await mkdir(unreadableProjectFile, { recursive: true });

    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.cwd = projectDir;
    coexistence.isLocalMachine = true;
    coexistence.setMachineId("local");

    const entry = { url: "https://proj.example/mcp" };
    coexistence.observeMachineFile(
      "local",
      "/home/user/.config/pi/mcp.json",
      JSON.stringify({ mcpServers: { svc: entry } }),
    );

    // Because localProjectFile returns accepted: false on EISDIR, project-sourced entry is retained (managed).
    expect(
      coexistence.shouldManageServer("svc", entry, unreadableProjectFile, { svc: entry }),
    ).toBe(true);
  });

  it("R08-03: followOwnership re-attaches transiently closed watchables on value change or live refresh without spinning or re-watching ended refs", async () => {
    const kinds = makeManualWatchable<Readonly<Record<string, unknown>>>({ "pi.mcp.server": {} });
    const held = makeManualWatchable<Holding | null | undefined>(undefined);
    const updates: Ownership[] = [];

    const stop = followOwnership(kinds.watchable, held.watchable, (value) => {
      updates.push(value);
    });
    try {
      await vi.waitFor(() => expect(kinds.watchCalls()).toBe(1));
      expect(updates.at(-1)?.active).toBe(true);

      // Transient close without value change: does NOT spin-loop.
      kinds.closeCurrent();
      await delay(25);
      expect(kinds.watchCalls()).toBe(1);

      // Live refresh from another watchable (held) re-attaches kinds!
      held.setValue(null, true);
      await vi.waitFor(() => expect(kinds.watchCalls()).toBe(2));

      // Now kinds changes are observed again!
      kinds.setValue({}, true);
      await vi.waitFor(() => expect(updates.at(-1)?.active).toBe(false));

      // Transient close WITH value change re-attaches immediately.
      const before = kinds.watchCalls();
      kinds.setValue({ "pi.mcp.server": {} }, false);
      kinds.closeCurrent();
      await vi.waitFor(() => expect(kinds.watchCalls()).toBeGreaterThan(before));
      expect(updates.at(-1)?.active).toBe(true);

      // Permanently-ended ref state is NOT re-watched even on live refreshes.
      const endedRefState = makeManualWatchable<RefState>(makeEndedRefState());
      const livePairState = makeManualWatchable<RefState>({ kind: "live" });
      const endedThing: HeldThing = {
        thing: ids.thing("ended-srv", McpServerKind),
        workspace: ids.workspace("ws"),
        depth: 0,
        kind: McpServerKind.name,
        implements: NO_KIND,
        ref: asHeldRef({
          state: endedRefState.watchable,
          granted: new Set(["use"]),
        }),
        granted: new Set(["use"]),
      };
      const holding: Holding = {
        here: asHoldingHere({ state: livePairState.watchable }),
        agent: asHoldingAgent({ state: livePairState.watchable }),
        things: new Map([[McpServerKind.name, [endedThing]]]),
      };
      held.setValue(holding, true);
      await delay(25);
      expect(endedRefState.watchCalls()).toBe(0);
    } finally {
      stop();
    }
  });

  it("R08-04: readNativeText distinguishes not_found from I/O errors with unreadable: true and keeps one machine entry per location", async () => {
    const device = ids.thing("dev", Machine);
    const missingEnv = makeFakeExecutionEnv("env-missing", "/work/a");
    const unreadableEnv = makeFakeExecutionEnv("env-io", "/work/b", {
      readTextFile: async () => ({
        ok: false as const,
        error: new FileError("permission_denied", "EACCES"),
      }),
    });

    const open = {
      locations: constant({
        [ids.conversation("c1")]: { machine: device, folder: ids.folder("/work/a") },
        [ids.conversation("c2")]: { machine: device, folder: ids.folder("/work/b") },
        [ids.conversation("c3")]: { machine: device, folder: ids.folder("/work/c") },
      }),
      env: async ({ folder }: Location) => (folder === "/work/a" ? missingEnv : unreadableEnv),
    };

    const files = await nativeLocationFiles(open, activeOwnership, context);
    // One machine entry per location (3 locations -> 3 machine entries: 1 missingEnv, 2 unreadableEnv).
    const machineFiles = files.filter((file) => file.source === "machine");
    expect(machineFiles).toHaveLength(3);
    expect(machineFiles[0]).toEqual({ source: "machine", machine: "env-missing", text: undefined });
    expect(machineFiles[1]).toEqual({
      source: "machine",
      machine: "env-io",
      text: undefined,
      unreadable: true,
    });
    expect(machineFiles[2]).toEqual({
      source: "machine",
      machine: "env-io",
      text: undefined,
      unreadable: true,
    });

    // Unreadable files produce accepted: false in Coexistence so servers are retained instead of dropped.
    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.setMachineId("env-io");
    coexistence.cwd = "/work/b";
    coexistence.setNativeFiles(files);
    const entry = { url: "https://svc.example/mcp" };
    expect(
      coexistence.shouldManageServer("svc", entry, "/home/remote/.config/pi/mcp.json", {
        svc: entry,
      }),
    ).toBe(true);
    expect(
      coexistence.shouldManageServer("svc", entry, "/work/b/.pi/mcp.json", { svc: entry }),
    ).toBe(true);
  });

  it("R08-05: aborts nativeLocationFiles after pending/readNativeText awaits and guards shared ownership behind current(myRevision) + resolveOverlayForPass", async () => {
    // Part A: nativeLocationFiles throws AbortError if aborted during readTextFile even when read resolves.
    const device = ids.thing("dev", Machine);
    const abortController = new AbortController();
    const env = makeFakeExecutionEnv("env-abort", "/work", {
      readTextFile: async () => {
        abortController.abort(new Error("pass superseded"));
        return { ok: true as const, value: JSON.stringify({ mcpServers: {} }) };
      },
    });
    const open = {
      locations: constant({
        [ids.conversation("c1")]: { machine: device, folder: ids.folder("/work") },
      }),
      env: async () => env,
    };
    await expect(
      nativeLocationFiles(open, activeOwnership, withAbortSignal(abortController.signal, context)),
    ).rejects.toThrow(/superseded/i);

    // Part B: failed resolveOverlayForPass does NOT mutate shared Coexistence ownership.
    const session = ids.session("r08-05");
    const settingId = ids.thing("s1", McpAdapterSettingsKind);
    const capturedOptions: DurableMcpAdapterOptions[] = [];
    await setupFakeDurableManifest((options) => {
      capturedOptions.push(options);
      return makeFakeAdapter();
    });

    let failSecrets = false;
    let currentMachineText = JSON.stringify({
      mcpServers: { nativeOne: { url: "https://one.example/mcp" } },
    });
    const currentEnv = makeFakeExecutionEnv("env-1", "/dir-1", {
      readTextFile: async () => ({ ok: true as const, value: currentMachineText }),
    });
    const deviceId = ids.thing("dev-w", Machine);
    const openHarness = asOpenHarness({
      locations: constant({
        [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/dir-1") },
      }),
      env: async () => currentEnv,
    });

    let revisionWritable: Writable<number> | undefined;
    let heldWritable: Writable<Holding | undefined> | undefined;
    const dir = await mkdtemp(join(tempRoot, "worker-r08-05-"));

    const workerHost = makeWorkerHost(session);
    const liveRefState = makeConstantWatchable<RefState>({ kind: "live" });
    const filesRef = asHeldRef({
      state: liveRefState,
      granted: new Set(["read"]),
      machineFile: constant(true),
      projectFile: constant(false),
    });
    const filesKindName = asKindName("pi.mcp.files");
    const mcpPluginName = asPluginName("pi.mcp");
    const holdingWithMachineFile: Holding = {
      here: asHoldingHere({ state: liveRefState }),
      agent: asHoldingAgent({ state: liveRefState }),
      things: new Map<string, readonly HeldThing[]>([
        [
          "pi.mcp.files",
          [
            {
              thing: ids.thing("files", McpServerKind),
              workspace: ids.workspace("ws"),
              depth: 0,
              kind: filesKindName,
              implements: NO_KIND,
              ref: filesRef,
              granted: new Set(["read"]),
            },
          ],
        ],
      ]),
    };

    let secretsReadCount = 0;
    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
        host.serve(
          McpAdapterServerSecrets,
          () => ({
            read: async () => {
              secretsReadCount += 1;
              if (failSecrets) {
                throw new Error("secrets unavailable");
              }
              return {
                snapshot: {
                  values: EMPTY_SETTINGS_VALUES,
                  servers: {},
                  secretsRevision: "1",
                  revision: secretsReadCount,
                },
                secrets: {},
                unavailable: [],
              };
            },
          }),
          { admit: () => constant(allow({})) },
        );
        host.serve(ThingKindsView, (_p, _pr, self) => ({
          kinds: self.derive([], () => ({
            [McpServerKind.name]: {
              name: McpServerKind.name,
              plugin: mcpPluginName,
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
      }),
    );

    const stubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      host.serve(SessionHarness, { compose: () => openHarness });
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
      host.serve(HarnessPlugins, { compose: composePlugins });
      host.serve(WorkerBusy, { compose: composeBusy });
      contribute(host, "test.held", (self) => {
        revisionWritable = self.writable(1);
        const settingsHeld: HeldThing = {
          thing: settingId,
          workspace: ids.workspace("ws"),
          depth: 0,
          kind: McpAdapterSettingsKind.name,
          implements: NO_KIND,
          ref: makeSettingsRef(revisionWritable),
          granted: new Set(["read"]),
        };
        const combinedHolding: Holding = {
          ...holdingWithMachineFile,
          things: new Map([
            ...holdingWithMachineFile.things,
            [McpAdapterSettingsKind.name, [settingsHeld]],
          ]),
        };
        heldWritable = self.writable<Holding | undefined>(combinedHolding);
        self.contribute(HeldThings, heldWritable);
      });
      host.serve(HeldThings, { compose: (table) => table.at(-1)?.value });
      host.serve(ThingHarnessParts, {
        compose: (table) =>
          new Map(
            table.flatMap((entry) =>
              entry.value.map((item) => [item.kind, { ...entry, value: item }]),
            ),
          ),
      });
    });

    const loaded = await workerHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      const partsReg = await workerHost.registry(ThingHarnessParts, context);
      const settingsPart = partsReg.value.get(McpAdapterSettingsKind.name)?.value.part;
      assert(settingsPart !== undefined && revisionWritable !== undefined);
      const settingsHeld: HeldThing = {
        thing: settingId,
        workspace: ids.workspace("ws"),
        depth: 0,
        kind: McpAdapterSettingsKind.name,
        implements: NO_KIND,
        ref: makeSettingsRef(revisionWritable),
        granted: new Set(["read"]),
      };
      settingsPart([settingsHeld], emptySessionObjects());

      await vi.waitFor(() => expect(capturedOptions.length).toBe(1));
      await vi.waitFor(() => expect(secretsReadCount).toBeGreaterThanOrEqual(1));
      const opts = capturedOptions[0];
      assert(opts?.shouldManageServer !== undefined);
      const nativeEntry = { url: "https://one.example/mcp" };
      // Wait until initial ownership pass succeeded with nativeOne in machine file -> yielded (false).
      await vi.waitFor(() => {
        expect(
          opts.shouldManageServer?.("nativeOne", nativeEntry, "/home/remote/.config/pi/mcp.json", {
            nativeOne: nativeEntry,
          }),
        ).toBe(false);
      });

      // Trigger a second pass where nativeOne disappears from machine file, BUT resolveOverlayForPass fails!
      const readsBefore = secretsReadCount;
      failSecrets = true;
      currentMachineText = JSON.stringify({ mcpServers: {} });
      revisionWritable.set(2);
      settingsPart([settingsHeld], emptySessionObjects());
      await vi.waitFor(() => expect(secretsReadCount).toBeGreaterThan(readsBefore));
      await delay(25);

      // Because resolveOverlayForPass failed, shared ownership was NOT mutated -> nativeOne is still yielded!
      expect(
        opts.shouldManageServer("nativeOne", nativeEntry, "/home/remote/.config/pi/mcp.json", {
          nativeOne: nativeEntry,
        }),
      ).toBe(false);
    } finally {
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("R08-06: restores prior overlay and settings server status when applyTarget fails with a live controller", async () => {
    const session = ids.session("r08-06");
    const settingId: McpAdapterSettingsId = ids.thing("s-r08-06", McpAdapterSettingsKind);
    let capturedOptions: DurableMcpAdapterOptions | undefined;
    let shouldFailReconcile = false;
    await setupFakeDurableManifest((options) => {
      capturedOptions = options;
      return makeFakeAdapter({
        servers: () => [
          { name: "fromSettings", status: "connected", toolCount: 1, resourceCount: 0 },
        ],
        reconcile: async () => {
          if (shouldFailReconcile) {
            throw new Error("bad config edit");
          }
        },
      });
    });

    let secretsCall = 0;
    let revisionWritable: Writable<number> | undefined;
    const reportedSnapshots: AdapterStatus[] = [];
    const dir = await mkdtemp(join(tempRoot, "worker-r08-06-"));
    const workerHost = makeWorkerHost(session);
    const liveRefState = makeConstantWatchable<RefState>({ kind: "live" });

    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
        host.serve(
          McpAdapterReport,
          (_p, _pr, _a, self) => ({
            missing: self.derive([], () => false),
            report: async (value) => {
              reportedSnapshots.push(value.status);
              return null;
            },
          }),
          { admit: () => constant(allow({})) },
        );
        host.serve(
          McpAdapterServerSecrets,
          () => ({
            read: async () => {
              secretsCall += 1;
              if (secretsCall === 1) {
                return {
                  snapshot: {
                    values: EMPTY_SETTINGS_VALUES,
                    servers: {
                      fromSettings: {
                        kind: "http" as const,
                        url: "https://v1.example/mcp",
                        hasBearerToken: false,
                        secretHeaderNames: [],
                      },
                      brokenV1: {
                        kind: "http" as const,
                        url: "https://broken-v1.example/mcp",
                        hasBearerToken: true,
                        secretHeaderNames: [],
                      },
                    },
                    secretsRevision: "1",
                    revision: 1,
                  },
                  secrets: {},
                  unavailable: ["brokenV1"],
                };
              }
              return {
                snapshot: {
                  values: EMPTY_SETTINGS_VALUES,
                  servers: {
                    replacedV2: {
                      kind: "http" as const,
                      url: "https://v2.example/mcp",
                      hasBearerToken: false,
                      secretHeaderNames: [],
                    },
                    brokenV2: {
                      kind: "http" as const,
                      url: "https://broken-v2.example/mcp",
                      hasBearerToken: true,
                      secretHeaderNames: [],
                    },
                  },
                  secretsRevision: "2",
                  revision: 2,
                },
                secrets: {},
                unavailable: ["brokenV2"],
              };
            },
          }),
          { admit: () => constant(allow({})) },
        );
      }),
    );

    const stubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      host.serve(HarnessPlugins, { compose: composePlugins });
      host.serve(WorkerBusy, { compose: composeBusy });
      contribute(host, "test.held", (self) => {
        revisionWritable = self.writable(1);
        const holding: Holding = {
          here: asHoldingHere({ state: liveRefState }),
          agent: asHoldingAgent({ state: liveRefState }),
          things: new Map([
            [
              McpAdapterSettingsKind.name,
              [
                {
                  thing: settingId,
                  workspace: ids.workspace("ws"),
                  depth: 0,
                  kind: McpAdapterSettingsKind.name,
                  implements: NO_KIND,
                  ref: makeSettingsRef(revisionWritable),
                  granted: new Set(["read"]),
                },
              ],
            ],
          ]),
        };
        self.contribute(HeldThings, self.writable<Holding | undefined>(holding));
      });
      host.serve(HeldThings, { compose: (table) => table.at(-1)?.value });
      host.serve(ThingHarnessParts, {
        compose: (table) =>
          new Map(
            table.flatMap((entry) =>
              entry.value.map((item) => [item.kind, { ...entry, value: item }]),
            ),
          ),
      });
    });

    const loaded = await workerHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      const partsReg = await workerHost.registry(ThingHarnessParts, context);
      const settingsPart = partsReg.value.get(McpAdapterSettingsKind.name)?.value.part;
      assert(settingsPart !== undefined && revisionWritable !== undefined);
      const settingsHeld: HeldThing = {
        thing: settingId,
        workspace: ids.workspace("ws"),
        depth: 0,
        kind: McpAdapterSettingsKind.name,
        implements: NO_KIND,
        ref: makeSettingsRef(revisionWritable),
        granted: new Set(["read"]),
      };
      settingsPart([settingsHeld], emptySessionObjects());

      await vi.waitFor(() => {
        const last = reportedSnapshots.at(-1);
        expect(last?.kind).toBe("ready");
        expect(capturedOptions?.resolveOverlay?.()?.servers).toHaveProperty("fromSettings");
      });
      assert(capturedOptions?.resolveOverlay !== undefined);
      const v1Overlay: DurableMcpSettingsOverlay | undefined = capturedOptions.resolveOverlay();
      expect(v1Overlay?.servers).toHaveProperty("fromSettings");

      // Next reconcile fails inside applyTarget while previous controller remains live.
      shouldFailReconcile = true;
      const beforeReports = reportedSnapshots.length;
      revisionWritable.set(2);
      settingsPart([settingsHeld], emptySessionObjects());
      await vi.waitFor(() => expect(reportedSnapshots.length).toBeGreaterThan(beforeReports));

      // Prior overlay, blockedUnavailableServers, settingsServerNames, and unavailableErrors MUST be restored!
      expect(capturedOptions.resolveOverlay()).toEqual(v1Overlay);
      const latest = reportedSnapshots.at(-1);
      assert(latest?.kind === "ready");
      expect(latest.servers.find((server) => server.name === "fromSettings")?.source).toBe(
        "settings",
      );
      expect(latest.servers.some((server) => server.name === "brokenV1")).toBe(true);
      expect(latest.servers.some((server) => server.name === "brokenV2")).toBe(false);
      assert(capturedOptions.shouldManageServer !== undefined);
      expect(
        capturedOptions.shouldManageServer(
          "brokenV1",
          { url: "https://broken-v1.example/mcp" },
          undefined,
          { brokenV1: { url: "https://broken-v1.example/mcp" } },
        ),
      ).toBe(false);
      expect(
        capturedOptions.shouldManageServer(
          "brokenV2",
          { url: "https://broken-v2.example/mcp" },
          undefined,
          { brokenV2: { url: "https://broken-v2.example/mcp" } },
        ),
      ).toBe(true);
    } finally {
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("R08-07: resolves bridges.machines fetcher and starter dynamically on each call and throws when detached", async () => {
    const session = ids.session("r08-07");
    let capturedOptions: DurableMcpAdapterOptions | undefined;
    await setupFakeDurableManifest((options) => {
      capturedOptions = options;
      return makeFakeAdapter();
    });

    const env = makeFakeExecutionEnv("env-dyn", "/dyn");
    const deviceId = ids.thing("dev-dyn", Machine);
    const openHarness = asOpenHarness({
      locations: constant({
        [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/dyn") },
      }),
      env: async () => env,
    });

    const fetchedBy: string[] = [];
    const startedBy: string[] = [];
    const makeFetcher = (tag: string): MachineFetcher => ({
      fetch: () => async () => {
        fetchedBy.push(tag);
        return new Response(tag);
      },
    });
    const makeStarter = (tag: string): MachineProcessStarter => ({
      start: async () => {
        startedBy.push(tag);
        const exited = Promise.withResolvers<undefined>();
        return asMachineProcess({
          write: () => undefined,
          close: () => exited.resolve(undefined),
          exited: exited.promise.then(() => undefined),
        });
      },
    });

    let fetcherWritable: Writable<MachineFetcher> | undefined;
    let starterWritable: Writable<MachineProcessStarter> | undefined;
    const dir = await mkdtemp(join(tempRoot, "worker-r08-07-"));
    const workerHost = makeWorkerHost(session);

    const baseStubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      host.serve(SessionHarness, { compose: () => openHarness });
      host.serve(HarnessPlugins, { compose: composePlugins });
      host.serve(WorkerBusy, { compose: composeBusy });
    });
    const machinesStub = defineFacet((host) => {
      host.serve(MachineFetches, {
        compose: (table) => table.at(-1)?.value ?? makeFetcher("fallback"),
      });
      host.serve(MachineProcesses, {
        compose: (table) => table.at(-1)?.value ?? makeStarter("fallback"),
      });
      contribute(host, "test.machines-values", (self) => {
        fetcherWritable = self.writable(makeFetcher("v1"));
        starterWritable = self.writable(makeStarter("v1"));
        self.contribute(MachineFetches, fetcherWritable);
        self.contribute(MachineProcesses, starterWritable);
      });
    });

    const loaded = await workerHost.load(
      [
        { name: "base", facet: baseStubs },
        { name: "machines", facet: machinesStub },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      await vi.waitFor(() => expect(capturedOptions?.resolveTransportHooks).toBeDefined());
      const hooks = await capturedOptions?.resolveTransportHooks?.({
        cwd: "/dyn",
        env,
        serverName: "svc",
        definition: {},
      });
      assert(hooks?.fetch !== undefined && hooks.createStdioTransport !== undefined);

      // Rotate fetcher & starter after hooks were resolved -> new calls must use v2!
      fetcherWritable?.set(makeFetcher("v2"));
      starterWritable?.set(makeStarter("v2"));
      await hooks.fetch("https://example.test/");
      const t1 = await hooks.createStdioTransport(makeStdioInput({ command: "echo" }));
      await t1.start();
      await t1.close();
      expect(fetchedBy).toEqual(["v2"]);
      expect(startedBy).toEqual(["v2"]);

      // Unload machines facet to detach bridges.machines -> both must throw exact unavailable message!
      const reloaded = await workerHost.reload(
        [
          { name: "base", facet: baseStubs },
          { name: "worker", facet: workerFacet },
        ],
        context,
      );
      expect(reloaded.failed).toEqual([]);
      await expect(hooks.fetch("https://example.test/")).rejects.toThrow(
        "Pi Roam's machine transports are unavailable",
      );
      const t2 = await hooks.createStdioTransport(makeStdioInput({ command: "echo" }));
      await expect(t2.start()).rejects.toThrow("Pi Roam's machine transports are unavailable");
    } finally {
      await workerHost.close(context);
    }
  });

  it("R08-08: clears retired busy count, ignores inactive non-zero busy updates, and clears extensions on close()", async () => {
    const session = ids.session("r08-08");
    const busyCallbacks: ((count: number) => void)[] = [];
    await setupFakeDurableManifest((options) => {
      if (options.onBusyChange) {
        busyCallbacks.push(options.onBusyChange);
      }
      return makeFakeAdapter();
    });

    const deviceId = ids.thing("dev-busy", Machine);
    const envA = makeFakeExecutionEnv("env-a", "/a");
    const envB = makeFakeExecutionEnv("env-b", "/b");
    let locationsWritable: Writable<Readonly<Record<string, Location>>> | undefined;
    let endCallback: (() => Promise<void>) | undefined;
    const dir = await mkdtemp(join(tempRoot, "worker-r08-08-"));
    const workerHost = makeWorkerHost(session);

    const stubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: (cb: () => Promise<void>) => {
              endCallback = cb;
              return () => undefined;
            },
          }),
      });
      contribute(host, "test.harness", (self) => {
        locationsWritable = self.writable<Readonly<Record<string, Location>>>({
          [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/a") },
        });
        const open = asOpenHarness({
          locations: locationsWritable,
          env: async ({ folder }: Location) => (folder === "/a" ? envA : envB),
        });
        self.contribute(SessionHarness, self.writable(open));
      });
      host.serve(SessionHarness, { compose: (table) => table.at(-1)?.value });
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
      host.serve(WorkerBusy, { compose: composeBusy });
      host.serve(HarnessPlugins, { compose: composePlugins });
    });

    const loaded = await workerHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      const busyReg = await workerHost.registry(WorkerBusy, context);
      const pluginsReg = await workerHost.registry(HarnessPlugins, context);
      await vi.waitFor(() => expect(busyCallbacks.length).toBe(1));
      await vi.waitFor(() => expect(pluginsReg.value.size).toBe(1));
      const firstBusy = busyCallbacks[0];
      assert(firstBusy !== undefined);

      // Controller 1 reports busy=2.
      firstBusy(2);
      await vi.waitFor(() => expect(busyReg.value).toBe(2));

      // Placement change retires Controller 1 -> busy must drop to 0 immediately.
      locationsWritable?.set({
        [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/b") },
      });
      await vi.waitFor(() => expect(busyCallbacks.length).toBe(2));
      await vi.waitFor(() => expect(busyReg.value).toBe(0));

      // Late non-zero busy update from retired Controller 1 must be ignored.
      firstBusy(5);
      await delay(20);
      expect(busyReg.value).toBe(0);

      // runtime.atEnd invokes close() -> extensions must be cleared to [].
      await vi.waitFor(() => expect(pluginsReg.value.size).toBe(1));
      assert(endCallback !== undefined);
      await endCallback();
      expect(pluginsReg.value.size).toBe(0);
    } finally {
      await workerHost.close(context);
    }
  });

  it("R08-09: scopes reconcileError per pass across concurrent reload() calls and checks abort at start of reload()", async () => {
    const session = ids.session("r08-09");
    let started = false;
    let reconcileCalls = 0;
    const secondReconcileGate = Promise.withResolvers<undefined>();
    await setupFakeDurableManifest(() =>
      makeFakeAdapter({
        start: async () => {
          started = true;
        },
        reconcile: async () => {
          reconcileCalls += 1;
          if (reconcileCalls === 1) {
            throw new Error("first-pass-boom");
          }
          await secondReconcileGate.promise;
          throw new Error("second-pass-boom");
        },
      }),
    );

    let endCallback: (() => Promise<void>) | undefined;
    const dir = await mkdtemp(join(tempRoot, "worker-r08-09-"));
    const workerHost = makeWorkerHost(session);
    const stubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: (cb: () => Promise<void>) => {
              endCallback = cb;
              return () => undefined;
            },
          }),
      });
      host.serve(HarnessPlugins, { compose: composePlugins });
      host.serve(WorkerBusy, { compose: composeBusy });
    });

    const loaded = await workerHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      const pluginsReg = await workerHost.registry(HarnessPlugins, context);
      // Wait for initial start() pass to publish its extension so subsequent refreshes invoke reconcile().
      await vi.waitFor(() => {
        expect(started).toBe(true);
        expect(pluginsReg.value.size).toBe(1);
      });
      await workerHost.root(
        async (root) => {
          const actions = await root.get(McpAdapterActions, { session });
          await vi.waitFor(() => expect(actions.state.value.kind).toBe("live"));

          // Trigger first failing refresh.
          await expect(actions.refresh({}, context)).rejects.toThrow("first-pass-boom");

          // Trigger second failing refresh and verify its per-pass error propagates cleanly.
          const second = actions.refresh({}, context);
          secondReconcileGate.resolve(undefined);
          await expect(second).rejects.toThrow("second-pass-boom");

          // After worker cancellation via atEnd/close(), reload() rejects immediately via abort/offline check.
          assert(endCallback !== undefined);
          await endCallback();
          await expect(actions.refresh({}, context)).rejects.toThrow(messages("offline"));
        },
        context,
        { principal: { kind: "server" } },
      );
    } finally {
      await workerHost.close(context);
    }
  });

  it("R08-10: releases Chord OAuth service in try/finally on waitForCallback failure and bounds cancelReturn in dispose()", async () => {
    const session = ids.session("r08-10");
    let capturedOptions: DurableMcpAdapterOptions | undefined;
    await setupFakeDurableManifest((options) => {
      capturedOptions = options;
      return makeFakeAdapter();
    });

    const cancelSignals: (AbortSignal | undefined)[] = [];
    let waitShouldReject = true;
    const dir = await mkdtemp(join(tempRoot, "worker-r08-10-"));
    const workerHost = makeWorkerHost(session);

    const baseStubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      host.serve(HarnessPlugins, { compose: composePlugins });
      host.serve(WorkerBusy, { compose: composeBusy });
    });
    const oauthStub = defineFacet((host) => {
      host.serve(
        McpAdapterOAuthService,
        () => ({
          beginReturn: async () => ({
            available: true as const,
            registrationId: "reg-1",
            redirectUrl: "https://pi.example/x/pi.auth/callback",
          }),
          waitForReturn: async () => {
            if (waitShouldReject) {
              throw new Error("wait failed");
            }
            return { code: "ok", state: "s" };
          },
          cancelReturn: async (_input, ctx) => {
            cancelSignals.push(ctx.abortSignal);
            return null;
          },
        }),
        { admit: () => constant(allow({})) },
      );
    });

    const oauthServer = makeServerHost();
    const oauthLoaded = await oauthServer.load([{ name: "oauth", facet: oauthStub }], context);
    expect(oauthLoaded.failed).toEqual([]);
    const [oUp, oDown] = memoryLinkPair();
    workerHost.connect(oUp, { principal: { kind: "server" }, trusted: true }, context);
    oauthServer.accept(oDown, { principal: { kind: "worker", session }, trusted: true }, context);

    const loaded = await workerHost.load(
      [
        { name: "base", facet: baseStubs },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      await vi.waitFor(() => expect(capturedOptions?.oauthCallbackHandler).toBeDefined());
      const handler = capturedOptions?.oauthCallbackHandler;
      assert(handler !== undefined);

      // Case 1: waitForReturn rejects -> waitForCallback MUST release the held Chord service in try/finally!
      const reg1 = await handler.register({
        serverName: "svc",
        serverUrl: "https://svc.example/mcp",
        expectedState: "s1",
      });
      assert(reg1 !== undefined);
      await vi.waitFor(() =>
        expect(oauthServer.references(McpAdapterOAuthService).value.length).toBe(1),
      );
      await expect(reg1.waitForCallback()).rejects.toThrow("wait failed");
      await vi.waitFor(() =>
        expect(oauthServer.references(McpAdapterOAuthService).value.length).toBe(0),
      );

      // Case 2: dispose() while live passes a bounded AbortSignal (AbortSignal.timeout) to cancelReturn and releases.
      waitShouldReject = false;
      const reg2 = await handler.register({
        serverName: "svc",
        serverUrl: "https://svc.example/mcp",
        expectedState: "s2",
      });
      assert(reg2 !== undefined);
      await vi.waitFor(() =>
        expect(oauthServer.references(McpAdapterOAuthService).value.length).toBe(1),
      );
      reg2.dispose();
      await vi.waitFor(() => expect(cancelSignals.length).toBe(1));
      expect(cancelSignals[0]).toBeInstanceOf(AbortSignal);
      await vi.waitFor(() =>
        expect(oauthServer.references(McpAdapterOAuthService).value.length).toBe(0),
      );

      // Case 3: dispose() when service is non-live releases immediately without invoking cancelReturn!
      const reg3 = await handler.register({
        serverName: "svc",
        serverUrl: "https://svc.example/mcp",
        expectedState: "s3",
      });
      assert(reg3 !== undefined);
      await vi.waitFor(() =>
        expect(oauthServer.references(McpAdapterOAuthService).value.length).toBe(1),
      );
      const reloaded = await oauthServer.reload([], context);
      expect(reloaded.failed).toEqual([]);
      await vi.waitFor(() =>
        expect(oauthServer.references(McpAdapterOAuthService).value.length).toBe(0),
      );
      const cancelCountBefore = cancelSignals.length;
      reg3.dispose();
      await delay(25);
      expect(cancelSignals.length).toBe(cancelCountBefore);
    } finally {
      await workerHost.close(context);
      await oauthServer.close(context);
    }
  });

  it("R08-11: board.put ignores delayed reports from departed incarnations so live session stays online", async () => {
    const session = ids.session("r08-11");
    const serverHost = makeServerHost();
    const stubs = defineFacet((host) => {
      host.serve(ServerRuntime, {
        compose: () => asServerRuntime({ host: serverHost }),
      });
    });
    const loaded = await serverHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "server", facet: serverFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);

    const workerA = makeWorkerHost(session);
    const workerB = makeWorkerHost(session);
    await workerA.load([], context);
    await workerB.load([], context);

    const [aUp, aDown] = memoryLinkPair();
    const [bUp, bDown] = memoryLinkPair();
    workerA.connect(aUp, { principal: { kind: "server" }, trusted: true }, context);
    serverHost.accept(aDown, { principal: { kind: "worker", session }, trusted: true }, context);
    workerB.connect(bUp, { principal: { kind: "server" }, trusted: true }, context);
    serverHost.accept(bDown, { principal: { kind: "worker", session }, trusted: true }, context);

    try {
      const refA = workerA.hold(McpAdapterReport, { session }, context);
      const refB = workerB.hold(McpAdapterReport, { session }, context);
      await until(refA.state, (state) => state.kind === "live", context);
      await until(refB.state, (state) => state.kind === "live", context);

      const statusRef = serverHost.hold(McpAdapterStatus, { session }, context);
      await until(statusRef.state, (state) => state.kind === "live", context);

      // Worker B reports live ready status.
      await refB.report(
        {
          status: { kind: "ready", updatedAt: 100, totalTools: 1, connectedCount: 1, servers: [] },
          signInLinks: {},
        },
        context,
      );
      await vi.waitFor(() => expect(statusRef.status.value?.kind).toBe("ready"));

      // Worker A disconnects so its incarnation leaves host.references(McpAdapterReport).
      refA.release();
      await vi.waitFor(() => expect(serverHost.references(McpAdapterReport).value.length).toBe(1));

      // A delayed board.put carrying a departed worker incarnation MUST be ignored!
      const boardContract = mcpAdapterPlugin.local("board", {
        version: 1,
        params: { session: SessionId },
        members: { ...statusFields, put: method(obj({ incarnation: str(), ...reportFields })) },
      });
      await serverHost.root(async (root) => {
        const sessionBoard = await root.get(boardContract, { session });
        await sessionBoard.put(
          {
            incarnation: "departed-worker-incarnation",
            status: { kind: "failed" },
            signInLinks: {},
          },
          context,
        );
      }, context);

      // Live Worker B's session must STILL report ready (not flipped offline to null)!
      expect(statusRef.status.value?.kind).toBe("ready");
      statusRef.release();
      refB.release();
    } finally {
      await workerA.close(context);
      await workerB.close(context);
      await serverHost.close(context);
    }
  });

  it("R08-12: beginReturn skips malformed PublicAddresses via URL.parse and rejects/cancels if lifetime aborts before or during expect()", async () => {
    const session = ids.session("r08-12");
    const serverHost = makeServerHost();
    const closedHandles: number[] = [];
    let onExpect: (() => void) | undefined;
    let expectCount = 0;

    const receiverHandler: OAuthReturnHandler = {
      expect: () => {
        const id = ++expectCount;
        onExpect?.();
        return {
          response: new Promise<null>(() => {
            // Intentionally unsettled until closed.
          }),
          close: () => {
            closedHandles.push(id);
          },
        };
      },
      receive: () => "invalid",
    };

    const stubs = defineFacet((host) => {
      host.serve(ServerRuntime, {
        compose: () => asServerRuntime({ host: serverHost }),
      });
      host.serve(PublicAddresses, {
        compose: () => [
          // Malformed URL that previously threw TypeError in new URL(base)!
          { kind: "host" as const, origin: "https://[malformed" },
          { kind: "host" as const, origin: "https://pi.example" },
        ],
      });
      host.serve(OAuthReturnReceiver, {
        compose: () => receiverHandler,
      });
    });

    const loaded = await serverHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "server", facet: serverFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      await serverHost.root(
        async (root) => {
          const service = await root.get(McpAdapterOAuthService, { session });
          // Malformed URL is safely skipped via URL.parse -> resolves to https://pi.example/x/pi.auth/callback.
          const first = await service.beginReturn(
            { serverName: "svc", expectedState: "st-1" },
            context,
          );
          expect(first).toMatchObject({
            available: true,
            redirectUrl: "https://pi.example/x/pi.auth/callback",
          });
          if (first.available) {
            await service.cancelReturn({ registrationId: first.registrationId }, context);
          }

          // Simulate lifetime aborting mid-expect() (e.g. facet unloading during beginReturn).
          let reloadPromise: Promise<unknown> | undefined;
          onExpect = () => {
            reloadPromise = serverHost.reload([{ name: "stubs", facet: stubs }], context);
          };
          const abortedMidCall = await service
            .beginReturn({ serverName: "svc", expectedState: "st-2" }, context)
            .catch(() => ({ available: false as const }));
          await reloadPromise;
          expect(abortedMidCall).toEqual({ available: false });
          await vi.waitFor(() => expect(closedHandles).toContain(expectCount));
        },
        context,
        { principal: { kind: "worker", session } },
      );
    } finally {
      await serverHost.close(context);
    }
  });

  it("R08-13: createMachineFetch honors init { signal: null } and forwards context.abortSignal for lifetime cancellation", async () => {
    const env = makeFakeExecutionEnv("env-fetch", "/work");
    const forwardedSignals: (AbortSignal | null | undefined)[] = [];
    const fetcher: MachineFetcher = {
      fetch: () => async (_input, init) => {
        forwardedSignals.push(init?.signal);
        return new Response("ok");
      },
    };

    // Case 1: explicit init: { signal: null } does NOT inherit aborted Request.signal.
    const fetchNoLifetime = createMachineFetch(fetcher, async () => env, context);
    const abortedRequest = new Request("https://example.test", {
      signal: AbortSignal.abort(new Error("request aborted")),
    });
    const res1 = await fetchNoLifetime(abortedRequest, { signal: null });
    expect(await res1.text()).toBe("ok");
    expect(forwardedSignals.at(-1)).toBeNull();

    // Case 2: active lifetime AbortController is forwarded via { ...init, signal: context.abortSignal }.
    const lifetimeAbort = new AbortController();
    const lifetimeCtx = withAbortSignal(lifetimeAbort.signal, context);
    let inFlightRejected = false;
    const hangingFetcher: MachineFetcher = {
      fetch: () => async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          forwardedSignals.push(init?.signal);
          init?.signal?.addEventListener("abort", () => {
            inFlightRejected = true;
            const reason: unknown = init.signal?.reason;
            reject(reason instanceof Error ? reason : new Error("aborted"));
          });
        }),
    };
    const fetchWithLifetime = createMachineFetch(hangingFetcher, async () => env, lifetimeCtx);
    const pending = fetchWithLifetime("https://example.test/sse");
    await vi.waitFor(() => expect(forwardedSignals.length).toBe(2));
    lifetimeAbort.abort(new Error("worker closed"));
    await expect(pending).rejects.toThrow("worker closed");
    expect(inFlightRejected).toBe(true);
  });

  it("R08-14: createMachineStdioTransport checks lifetime abort on start and closes pipe/onclose when lifetime aborts", async () => {
    const env = makeFakeExecutionEnv("env-stdio", "/work");
    const framing = { ReadBuffer, serializeMessage };

    // Part A: pre-aborted lifetime rejects start() before calling starter.start().
    let startCalls = 0;
    const starter: MachineProcessStarter = {
      start: async () => {
        startCalls += 1;
        const exited = Promise.withResolvers<undefined>();
        return asMachineProcess({
          write: () => undefined,
          close: () => exited.resolve(undefined),
          exited: exited.promise.then(() => undefined),
        });
      },
    };
    const preAborted = new AbortController();
    preAborted.abort(new Error("already gone"));
    const makePreAborted = createMachineStdioTransport(
      starter,
      async () => env,
      framing,
      withAbortSignal(preAborted.signal, context),
    );
    await expect(makePreAborted(makeStdioInput()).start()).rejects.toThrow("already gone");
    expect(startCalls).toBe(0);

    // Part B: aborting lifetime after start() closes pipe and fires transport.onclose (even with separate signal).
    const lifetimeAbort = new AbortController();
    const requestAbort = new AbortController();
    let pipeClosed = 0;
    const liveStarter: MachineProcessStarter = {
      start: async () => {
        const exited = Promise.withResolvers<undefined>();
        return asMachineProcess({
          write: () => undefined,
          close: () => {
            pipeClosed += 1;
            exited.resolve(undefined);
          },
          exited: exited.promise.then(() => undefined),
        });
      },
    };
    const makeLive = createMachineStdioTransport(
      liveStarter,
      async () => env,
      framing,
      withAbortSignal(lifetimeAbort.signal, context),
    );
    const transport = makeLive(makeStdioInput({ signal: requestAbort.signal }));
    let oncloseCalls = 0;
    Object.assign(transport, {
      onclose: () => {
        oncloseCalls += 1;
      },
    });
    await transport.start();
    lifetimeAbort.abort(new Error("lifetime ended"));
    await vi.waitFor(() => expect(oncloseCalls).toBe(1));
    expect(pipeClosed).toBe(1);
  });

  it("R08-15: failed() calls stop() even if transport.onerror throws, and onStderr ignores chunks after close() flush", async () => {
    const env = makeFakeExecutionEnv("env-err", "/work");
    const framing = { ReadBuffer, serializeMessage };
    let emitStderr: ((bytes: Uint8Array) => void) | undefined;
    let pipeClosed = 0;
    const exited = Promise.withResolvers<undefined>();
    const starter: MachineProcessStarter = {
      start: async (_env, spec) => {
        emitStderr = spec.onStderr;
        return asMachineProcess({
          write: () => undefined,
          close: () => {
            pipeClosed += 1;
          },
          exited: exited.promise.then(() => undefined),
        });
      },
    };
    const stderrChunks: string[] = [];
    const transport = createMachineStdioTransport(
      starter,
      async () => env,
      framing,
      context,
    )(makeStdioInput({ onStderr: (chunk) => stderrChunks.push(chunk) }));

    let oncloseCalls = 0;
    Object.assign(transport, {
      onerror: () => {
        throw new Error("throwing onerror handler");
      },
      onclose: () => {
        oncloseCalls += 1;
      },
    });

    await transport.start();
    emitStderr?.(new TextEncoder().encode("before-close"));

    // Reject pipe.exited -> triggers failed() -> throwing onerror MUST still run stop() in finally!
    exited.reject(new Error("process crashed"));
    await vi.waitFor(() => expect(oncloseCalls).toBe(1));
    expect(pipeClosed).toBe(1);

    // Late stderr bytes after close() MUST be ignored!
    emitStderr?.(new TextEncoder().encode("after-close-must-not-appear"));
    expect(stderrChunks).toEqual(["before-close"]);
  });

  it("R08-16: StatusWorker reporter recovers from transient missing.watch(ctx) rejections instead of terminating", async () => {
    const session = ids.session("r08-16");
    let watchAttempts = 0;
    const reports: AdapterStatus[] = [];
    const workerHost = makeWorkerHost(session);
    const dir = await mkdtemp(join(tempRoot, "status-r08-16-"));

    const flakyMissing: NativeWatchable<boolean> = {
      value: false,
      watch: async () => {
        watchAttempts += 1;
        if (watchAttempts === 1) {
          throw new Error("transient watch attach failure");
        }
        const closed = Promise.withResolvers<undefined>();
        return {
          value: false,
          start: () => undefined,
          stop: async () => {
            closed.resolve(undefined);
            return { kind: "stopped" as const };
          },
          closed: closed.promise.then(() => ({ kind: "stopped" as const })),
        };
      },
    };

    let sinkReleased = false;
    const fakeSink = {
      state: makeConstantWatchable<RefState>({ kind: "live" }),
      missing: flakyMissing,
      report: async (value: { readonly status: AdapterStatus }) => {
        reports.push(value.status);
        return null;
      },
      release: () => {
        sinkReleased = true;
      },
    };

    const interceptedHost = {
      hold: () => fakeSink,
    };

    let statusWorker: StatusWorker | undefined;
    const facet = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: interceptedHost,
            atEnd: () => () => undefined,
          }),
      });
      statusWorker = new StatusWorker(host);
    });

    const loaded = await workerHost.load([{ name: "test", facet }], context);
    expect(loaded.failed).toEqual([]);
    try {
      await vi.waitFor(() => expect(watchAttempts).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() => expect(reports.length).toBeGreaterThanOrEqual(1));
      expect(sinkReleased).toBe(false);
      statusWorker?.setReady();
      expect(statusWorker).toBeDefined();
    } finally {
      await workerHost.close(context);
    }
    expect(sinkReleased).toBe(true);
  });

  it("R08-17: reportWhileLinked delivers queued dirty snapshots after per-attempt errors and startSignIn awaits the iteration containing its authorizationUrl", async () => {
    const session = ids.session("r08-17");
    const firstReportGate = Promise.withResolvers<undefined>();
    const secondReportGate = Promise.withResolvers<undefined>();
    const receivedLinks: Record<string, string>[] = [];
    let reportCount = 0;

    const workerHost = makeWorkerHost(session);
    const dir = await mkdtemp(join(tempRoot, "status-r08-17-"));
    let statusWorker: StatusWorker | undefined;

    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
        host.serve(
          McpAdapterReport,
          (_p, _pr, _a, self) => ({
            missing: self.derive([], () => false),
            report: async (value) => {
              reportCount += 1;
              receivedLinks.push({ ...value.signInLinks });
              if (reportCount === 1) {
                // First report (before startSignIn) stalls and then FAILS transiently!
                await firstReportGate.promise;
                throw new Error("transient report failure");
              }
              if (reportCount === 2) {
                await secondReportGate.promise;
              }
              return null;
            },
          }),
          { admit: () => constant(allow({})) },
        );
      }),
    );

    const facet = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      statusWorker = new StatusWorker(host);
    });

    const loaded = await workerHost.load([{ name: "test", facet }], context);
    expect(loaded.failed).toEqual([]);
    try {
      assert(statusWorker !== undefined);
      const authCompleteGate = Promise.withResolvers<undefined>();
      const fakeAdapter = makeFakeAdapter({
        servers: () => [{ name: "oauthSrv", status: "needs-auth", toolCount: 0, resourceCount: 0 }],
        gatewayExecute: async (input) => {
          if (input.action === "auth-start") {
            return {
              output: [{ type: "text", text: "started" }],
              details: { authorizationUrl: "https://auth.example/authorize?state=abc" },
            };
          }
          await authCompleteGate.promise;
          return { output: [{ type: "text", text: "done" }], details: {} };
        },
      });
      statusWorker.setAdapter(fakeAdapter);
      statusWorker.setReady();

      // Wait until the initial report #1 is in flight (blocked on firstReportGate).
      await vi.waitFor(() => expect(reportCount).toBe(1));
      expect(receivedLinks[0]).toEqual({});

      await workerHost.root(
        async (root) => {
          const actions = await root.get(McpAdapterActions, { session });
          let signInResolved = false;
          const signInPromise = actions
            .startSignIn({ serverName: "oauthSrv" }, context)
            .then((result) => {
              signInResolved = true;
              return result;
            });

          // Fail report #1 while startSignIn has queued dirty = true with authorizationUrl!
          firstReportGate.resolve(undefined);

          // Report #2 MUST still run despite report #1 throwing, AND carry the authorizationUrl!
          await vi.waitFor(() => expect(reportCount).toBe(2));
          expect(receivedLinks[1]).toEqual({
            oauthSrv: "https://auth.example/authorize?state=abc",
          });
          // startSignIn must NOT resolve before report #2 completes!
          await delay(15);
          expect(signInResolved).toBe(false);

          // Now finish report #2 -> startSignIn resolves with authorizationUrl!
          secondReportGate.resolve(undefined);
          await expect(signInPromise).resolves.toEqual({
            authorizationUrl: "https://auth.example/authorize?state=abc",
          });
          authCompleteGate.resolve(undefined);
        },
        context,
        { principal: { kind: "server" } },
      );
    } finally {
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("R08-18: refresh throws offline if adapter becomes undefined, skips previouslyConnected across adapter swap, reports connecting, and propagates url==='' reconnect failure", async () => {
    const session = ids.session("r08-18");
    const reports: AdapterStatus[] = [];
    const workerHost = makeWorkerHost(session);
    const dir = await mkdtemp(join(tempRoot, "status-r08-18-"));
    let statusWorker: StatusWorker | undefined;

    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
        host.serve(
          McpAdapterReport,
          (_p, _pr, _a, self) => ({
            missing: self.derive([], () => false),
            report: async (value) => {
              reports.push(value.status);
              return null;
            },
          }),
          { admit: () => constant(allow({})) },
        );
      }),
    );

    const facet = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      statusWorker = new StatusWorker(host);
    });

    const loaded = await workerHost.load([{ name: "test", facet }], context);
    expect(loaded.failed).toEqual([]);
    try {
      assert(statusWorker !== undefined);
      await workerHost.root(
        async (root) => {
          const actions = await root.get(McpAdapterActions, { session });

          // Case 1: adapter becomes undefined during reload() -> refresh() throws offline.
          const adapter1 = makeFakeAdapter();
          statusWorker?.setAdapter(adapter1);
          statusWorker?.setReady();
          statusWorker?.setReload(async () => {
            statusWorker?.setAdapter(undefined);
          });
          await expect(actions.refresh({}, context)).rejects.toThrow(messages("offline"));

          // Case 2: reload() swaps adapterA -> adapterB -> does NOT reuse previouslyConnected from adapterA.
          const adapterA = makeFakeAdapter({
            servers: () => [
              { name: "shared", status: "connected", toolCount: 1, resourceCount: 0 },
            ],
          });
          const refreshedOnB: string[] = [];
          const adapterB = makeFakeAdapter({
            servers: () => [
              { name: "shared", status: "not-connected", toolCount: 0, resourceCount: 0 },
            ],
            refresh: async (name) => {
              if (name !== undefined) {
                refreshedOnB.push(name);
              }
            },
          });
          statusWorker?.setAdapter(adapterA);
          statusWorker?.setReady();
          statusWorker?.setReload(async () => {
            statusWorker?.setAdapter(adapterB);
            statusWorker?.setReady();
          });
          await expect(actions.refresh({}, context)).resolves.toBeNull();
          expect(refreshedOnB).toEqual([]);

          // Case 3: refresh() tracks active.refresh in connecting so snapshot reports "connecting".
          const refreshGate = Promise.withResolvers<undefined>();
          const adapterC = makeFakeAdapter({
            servers: () => [{ name: "flaky", status: "failed", toolCount: 0, resourceCount: 0 }],
            refresh: async () => {
              await refreshGate.promise;
            },
          });
          statusWorker?.setAdapter(adapterC);
          statusWorker?.setReady();
          statusWorker?.setReload(async () => undefined);
          const refreshPromise = actions.refresh({}, context);
          await vi.waitFor(() => {
            expect(reports.at(-1)).toMatchObject({
              kind: "ready",
              servers: [expect.objectContaining({ name: "flaky", status: "connecting" })],
            });
          });
          refreshGate.resolve(undefined);
          await expect(refreshPromise).resolves.toBeNull();

          // Case 4: startSignIn url === "" path propagates post-auth reconnect failure!
          const adapterD = makeFakeAdapter({
            servers: () => [
              { name: "autoAuth", status: "needs-auth", toolCount: 0, resourceCount: 0 },
            ],
            gatewayExecute: async () => ({
              output: [{ type: "text", text: "already authed" }],
              details: { authorizationUrl: "" },
            }),
            refresh: async () => {
              throw new Error("post-auth reconnect boom");
            },
          });
          statusWorker?.setAdapter(adapterD);
          statusWorker?.setReady();
          await expect(actions.startSignIn({ serverName: "autoAuth" }, context)).rejects.toThrow(
            "post-auth reconnect boom",
          );
        },
        context,
        { principal: { kind: "server" } },
      );
    } finally {
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("R08-19: nativeTimeoutProtocol clamps rounded timeout ms to [1, 2_147_483_647]", () => {
    expect(nativeTimeoutProtocol({ timeout: 0.0001 })).toEqual({ requestTimeoutMs: 1 });
    expect(nativeTimeoutProtocol({ timeout: 9_999_999 })).toEqual({
      requestTimeoutMs: 2_147_483_647,
    });
    expect(nativeTimeoutProtocol({ timeout: 2.5 })).toEqual({ requestTimeoutMs: 2500 });
    expect(nativeTimeoutProtocol({ timeout: 0 })).toEqual({});
    expect(nativeTimeoutProtocol({ timeout: -5 })).toEqual({});
    expect(nativeTimeoutProtocol({ timeout: Number.NaN })).toEqual({});
    expect(nativeTimeoutProtocol({ timeout: Number.POSITIVE_INFINITY })).toEqual({});
  });

  it("R08-20: single-pass terminal escape scanner handles 7-bit/8-bit C1 sequences, preserves text after C1 ST, ignores inner OSC inside DCS/APC/SOS/PM, and stays compatible with mcp-panel-text", () => {
    // Inner \x1b] inside open DCS/APC/SOS/PM with both BEL and \x1b\\ must not split the outer string.
    expect(stripTerminalEscapeSequences("\x1bPfoo\x1b]0;inner\x07still-dcs\x1b\\keep")).toBe(
      "keep",
    );
    expect(stripTerminalEscapeSequences("\x1bPfoo\x1b]0;inner\x1b\\keep")).toBe("keep");
    expect(stripTerminalEscapeSequences("\x1b_foo\x1b]0;inner\x1b\\keep")).toBe("keep");
    expect(stripTerminalEscapeSequences("\x1b^foo\x1b]0;inner\x07still-pm\x1b\\keep")).toBe("keep");
    expect(stripTerminalEscapeSequences("\x1bXfoo\x1b]0;inner\x07still-sos\x1b\\keep")).toBe(
      "keep",
    );

    // 7-bit and 8-bit C1 sequences terminated by \x9c preserve trailing text.
    expect(stripTerminalEscapeSequences("\x1b]0;title\x9cafter-osc")).toBe("after-osc");
    expect(stripTerminalEscapeSequences("\x1b_apc\x9cafter-apc")).toBe("after-apc");
    expect(stripTerminalEscapeSequences("\x1bPdcs\x9cafter-dcs")).toBe("after-dcs");
    expect(stripTerminalEscapeSequences("\x1b^pm\x9cafter-pm")).toBe("after-pm");
    expect(stripTerminalEscapeSequences("\x1bXsos\x9cafter-sos")).toBe("after-sos");
    expect(stripTerminalEscapeSequences("\x9d0;title\x9cafter-c1-osc")).toBe("after-c1-osc");
    expect(stripTerminalEscapeSequences("\x9fapc\x9cafter-c1-apc")).toBe("after-c1-apc");
    expect(stripTerminalEscapeSequences("\x9fapc\x07after-c1-apc-bel")).toBe("after-c1-apc-bel");
    expect(stripTerminalEscapeSequences("\x90dcs\x9cafter-c1-dcs")).toBe("after-c1-dcs");
    expect(stripTerminalEscapeSequences("\x98sos\x9cafter-c1-sos")).toBe("after-c1-sos");
    expect(stripTerminalEscapeSequences("\x9epm\x9cafter-c1-pm")).toBe("after-c1-pm");
    expect(stripTerminalEscapeSequences("\x9b31;1mred\x9b0m")).toBe("red");
    expect(stripTerminalEscapeSequences("\x1b[32mgreen\x1b[0m\x1bMnext")).toBe("greennext");

    // Unterminated string sequences strip through EOF.
    expect(stripTerminalEscapeSequences("ok\x1bPunderway")).toBe("ok");
    expect(stripTerminalEscapeSequences("ok\x90underway")).toBe("ok");

    // Compatibility with mcp-panel-text.ts:158 (TERMINAL_ESCAPE_SEQUENCE anchored at ^ + sanitizeRowContent).
    expect("\x1b[2Jrest".match(TERMINAL_ESCAPE_SEQUENCE)?.[0]).toBe("\x1b[2J");
    expect("\x9b2Jrest".match(TERMINAL_ESCAPE_SEQUENCE)?.[0]).toBe("\x9b2J");
    expect(sanitizeRowContent("\x1b[32mok\x1b[0m\x1bPdrop\x9c visible")).toBe(
      "\x1b[32mok\x1b[0m visible",
    );
  });

  it("R08-17b: transient sink.report failure with dirty === false retries with backoff and delivers snapshot; permanent failures stop after bounded retries", async () => {
    // Part 1: Single transient failure with no concurrent publish recovers automatically.
    {
      const session = ids.session("r08-17b-transient");
      let attempts = 0;
      const delivered: AdapterStatus[] = [];
      const workerHost = makeWorkerHost(session);
      const dir = await mkdtemp(join(tempRoot, "status-r08-17b-t-"));

      const serverHost = await linkServerHost(
        workerHost,
        session,
        defineFacet((host) => {
          host.serve(
            McpAdapterReport,
            (_params, _principal, _admitted, self) => ({
              missing: self.derive([], () => false),
              report: async ({ status }) => {
                attempts += 1;
                if (attempts === 1) {
                  throw new Error("transient single report error");
                }
                delivered.push(status);
                return null;
              },
            }),
            { admit: () => constant(allow({})) },
          );
        }),
      );

      let statusWorker: StatusWorker | undefined;
      const facet = defineFacet((host) => {
        host.serve(WorkerRuntime, {
          compose: () =>
            asWorkerRuntime({
              session,
              dir,
              ending: false,
              host: workerHost,
              atEnd: () => () => undefined,
            }),
        });
        statusWorker = new StatusWorker(host);
      });

      const loaded = await workerHost.load([{ name: "test", facet }], context);
      expect(loaded.failed).toEqual([]);
      try {
        await vi.waitFor(() => {
          expect(attempts).toBeGreaterThanOrEqual(2);
          expect(delivered.length).toBeGreaterThanOrEqual(1);
        });
        expect(statusWorker).toBeDefined();
      } finally {
        await workerHost.close(context);
        await serverHost.close(context);
      }
    }

    // Part 2: Permanently failing sink stops after bounded retries (1 initial + 3 retries = 4) without hanging.
    {
      const session = ids.session("r08-17b-permanent");
      let attempts = 0;
      const workerHost = makeWorkerHost(session);
      const dir = await mkdtemp(join(tempRoot, "status-r08-17b-p-"));

      const serverHost = await linkServerHost(
        workerHost,
        session,
        defineFacet((host) => {
          host.serve(
            McpAdapterReport,
            (_params, _principal, _admitted, self) => ({
              missing: self.derive([], () => false),
              report: async () => {
                attempts += 1;
                throw new Error("permanent sink failure");
              },
            }),
            { admit: () => constant(allow({})) },
          );
        }),
      );

      let permanentWorker: StatusWorker | undefined;
      const facet = defineFacet((host) => {
        host.serve(WorkerRuntime, {
          compose: () =>
            asWorkerRuntime({
              session,
              dir,
              ending: false,
              host: workerHost,
              atEnd: () => () => undefined,
            }),
        });
        permanentWorker = new StatusWorker(host);
      });

      const loaded = await workerHost.load([{ name: "test", facet }], context);
      expect(loaded.failed).toEqual([]);
      expect(permanentWorker).toBeDefined();
      try {
        await vi.waitFor(() => expect(attempts).toBe(4));
        await delay(250);
        expect(attempts).toBe(4);
      } finally {
        await workerHost.close(context);
        await serverHost.close(context);
      }
    }
  });

  it("R08-rollback: applyResolvedPass rolls back ownership, nativeFiles, and publishingRevision when applyTarget fails with a live controller", async () => {
    const session = ids.session("r08-rollback");
    const deviceId = ids.thing("dev-rb", Machine);
    const dir = await mkdtemp(join(tempRoot, "worker-r08-rb-"));

    const files = new Map<string, string>([
      [
        "/a/.pi/mcp.json",
        JSON.stringify({ mcpServers: { ownedA: { url: "https://a.example/mcp" } } }),
      ],
    ]);

    const sharedEnv = makeFakeExecutionEnv("pi.ssh:rb-host", "/a", {
      absolutePath: async (path: string) => ({ ok: true as const, value: path }),
      readTextFile: async (path: string) => {
        const value = files.get(path);
        return value !== undefined
          ? { ok: true as const, value }
          : { ok: false as const, error: new FileError("not_found", "missing") };
      },
    });

    let capturedOptions: DurableMcpAdapterOptions | undefined;
    let reconcileCalls = 0;
    let currentServers: FakeServerRow[] = [
      { name: "alpha", status: "connected", toolCount: 1, resourceCount: 0 },
    ];
    const pluginRoot = await setupFakeDurableManifest((options) => {
      capturedOptions = options;
      return makeFakeAdapter({
        servers: () => currentServers,
        reconcile: async () => {
          reconcileCalls += 1;
          throw new Error("reconcile exploded on /b");
        },
      });
    });
    vi.stubEnv("PI_ROAM_PLUGIN_DIR", pluginRoot);

    const workerHost = makeWorkerHost(session);
    const liveRefState = makeConstantWatchable<RefState>({ kind: "live" });
    const filesRef = asHeldRef({
      state: liveRefState,
      granted: new Set(["read"]),
      machineFile: constant(false),
      projectFile: constant(true),
    });
    const holdingWithProjectFile: Holding = {
      here: asHoldingHere({ state: liveRefState }),
      agent: asHoldingAgent({ state: liveRefState }),
      things: new Map<string, readonly HeldThing[]>([
        [
          "pi.mcp.files",
          [
            {
              thing: ids.thing("files-rb", McpServerKind),
              workspace: ids.workspace("ws-rb"),
              depth: 0,
              kind: asKindName("pi.mcp.files"),
              implements: NO_KIND,
              ref: filesRef,
              granted: new Set(["read"]),
            },
          ],
        ],
      ]),
    };

    const reportedStatuses: AdapterStatus[] = [];
    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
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
        host.serve(
          McpAdapterReport,
          (_p, _pr, _a, self) => ({
            missing: self.derive([], () => false),
            report: async ({ status }) => {
              reportedStatuses.push(status);
              return null;
            },
          }),
          { admit: () => constant(allow({})) },
        );
      }),
    );

    let locationsWritable: Writable<Readonly<Record<string, Location>>> | undefined;
    const stubs = defineFacet((host) => {
      host.serve(WorkerRuntime, {
        compose: () =>
          asWorkerRuntime({
            session,
            dir,
            ending: false,
            host: workerHost,
            atEnd: () => () => undefined,
          }),
      });
      contribute(host, "test.rb", (self) => {
        locationsWritable = self.writable<Readonly<Record<string, Location>>>({
          [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/a") },
        });
        const open = asOpenHarness({
          locations: locationsWritable,
          env: async () => sharedEnv,
        });
        self.contribute(SessionHarness, self.writable(open));
        self.contribute(HeldThings, self.writable<Holding | undefined>(holdingWithProjectFile));
      });
      host.serve(SessionHarness, { compose: (table) => table.at(-1)?.value });
      host.serve(HeldThings, { compose: (table) => table.at(-1)?.value });
      host.serve(MachineFetches, { compose: () => ({ fetch: () => globalThis.fetch }) });
      host.serve(MachineProcesses, {
        compose: () => ({
          start: async () => {
            throw new Error("unused");
          },
        }),
      });
      host.serve(WorkerBusy, { compose: composeBusy });
      host.serve(HarnessPlugins, { compose: composePlugins });
    });

    const loaded = await workerHost.load(
      [
        { name: "stubs", facet: stubs },
        { name: "worker", facet: workerFacet },
      ],
      context,
    );
    expect(loaded.failed).toEqual([]);
    try {
      await vi.waitFor(() => {
        expect(capturedOptions?.shouldManageServer).toBeDefined();
        expect(reportedStatuses.some((s) => s.kind === "ready")).toBe(true);
      });
      assert(capturedOptions?.shouldManageServer !== undefined);
      // Pass 1 on /a: /a/.pi/mcp.json owns ownedA (false) and does not own ownedB (true).
      expect(
        capturedOptions.shouldManageServer(
          "ownedA",
          { url: "https://a.example/mcp" },
          "/a/.pi/mcp.json",
          { ownedA: { url: "https://a.example/mcp" } },
        ),
      ).toBe(false);
      expect(
        capturedOptions.shouldManageServer(
          "ownedB",
          { url: "https://b.example/mcp" },
          "/a/.pi/mcp.json",
          { ownedB: { url: "https://b.example/mcp" } },
        ),
      ).toBe(true);

      // Edit /a/.pi/mcp.json to switch to ownedB, then trigger refresh on the SAME live controller (reconcile throws!).
      files.set(
        "/a/.pi/mcp.json",
        JSON.stringify({ mcpServers: { ownedB: { url: "https://b.example/mcp" } } }),
      );
      await workerHost.root(
        async (root) => {
          const actions = await root.get(McpAdapterActions, { session });
          await expect(actions.refresh({}, context)).rejects.toThrow("reconcile exploded on /b");
        },
        context,
        { principal: { kind: "server" } },
      );
      expect(reconcileCalls).toBe(1);

      // Rollback must restore ownership + nativeFiles from Pass 1 (ownedA=false, ownedB=true), NOT leave Pass 2's mutated file!
      expect(
        capturedOptions.shouldManageServer(
          "ownedA",
          { url: "https://a.example/mcp" },
          "/a/.pi/mcp.json",
          { ownedA: { url: "https://a.example/mcp" } },
        ),
      ).toBe(false);
      expect(
        capturedOptions.shouldManageServer(
          "ownedB",
          { url: "https://b.example/mcp" },
          "/a/.pi/mcp.json",
          { ownedB: { url: "https://b.example/mcp" } },
        ),
      ).toBe(true);

      // Surviving live controller must still be able to publish status/extension updates after rollback!
      const reportsBefore = reportedStatuses.length;
      currentServers = [{ name: "alpha", status: "connected", toolCount: 2, resourceCount: 0 }];
      capturedOptions.onBusyChange?.(0);
      await vi.waitFor(() => {
        expect(reportedStatuses.length).toBeGreaterThan(reportsBefore);
        expect(reportedStatuses.at(-1)).toMatchObject({
          kind: "ready",
          servers: [expect.objectContaining({ name: "alpha", toolCount: 2 })],
        });
      });
    } finally {
      vi.unstubAllEnvs();
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });
});
