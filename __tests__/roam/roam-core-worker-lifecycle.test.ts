import {
  createRoamCoreTempRoot,
  activeOwnership,
  EMPTY_SETTINGS_VALUES,
  delay,
  asKindName,
  asPluginName,
  asWorkerRuntime,
  asOpenHarness,
  asMachineProcess,
  asHeldRef,
  asHoldingHere,
  asHoldingAgent,
  emptySessionObjects,
  makeConstantWatchable,
  makeWorkerHost,
  makeServerHost,
  composePlugins,
  composeBusy,
  makeSettingsRef,
  makeStdioInput,
  type FakeServerRow,
  makeFakeAdapter,
  makeFakeExecutionEnv,
  linkServerHost,
} from "./roam-core-harness.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  contribute,
  defineFacet,
  memoryLinkPair,
  NO_KIND,
  type RefState,
  ThingKindsView,
  withAbortSignal,
  type Writable,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { FileError } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
  type MachineFetcher,
  MachineFetches,
  type MachineProcessStarter,
  MachineProcesses,
} from "@earendil-works/pi-roam/v1/worker/environments";
import {
  HarnessPlugins,
  HeldThings,
  type HeldThing,
  type Holding,
  SessionHarness,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableMcpSettingsOverlay,
} from "../../durable-types.ts";
import { messages } from "../../roam/messages.ts";
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import {
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  type McpAdapterSettingsId,
} from "../../roam/settings-contract.ts";
import {
  type AdapterStatus,
  McpAdapterActions,
  McpAdapterReport,
} from "../../roam/status-contract.ts";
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

const tempRoot = await createRoamCoreTempRoot();

afterEach(() => {
  activePluginManifestPath = resolve("roam", "plugin.json");
  Reflect.deleteProperty(globalThis, FACTORY_SYMBOL);
  vi.unstubAllEnvs();
});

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

describe("roam-core worker lifecycle and reconciliation", () => {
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
