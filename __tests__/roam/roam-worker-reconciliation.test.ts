import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  contribute,
  defineFacet,
  type Writable,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { FileError } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  HarnessPlugins,
  HeldThings,
  type Holding,
  SessionHarness,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DurableMcpAdapterOptions, DurableMcpSettingsOverlay } from "../../durable-types.ts";
import { messages } from "../../roam/messages.ts";
import {
  McpAdapterServerSecrets,
  McpAdapterSettingsKind,
  type McpAdapterSettingsId,
} from "../../roam/settings-contract.ts";
import { type AdapterStatus, McpAdapterActions } from "../../roam/status-contract.ts";
import workerFacet from "../../roam/worker.ts";
import {
  asOpenHarness,
  createFakeDurableManifest,
  createRoamCoreTempRoot,
  delay,
  EMPTY_SETTINGS_VALUES,
  emptySessionObjects,
  type FakeServerRow,
  linkServerHost,
  makeFakeAdapter,
  makeFakeExecutionEnv,
  makeFilesHolding,
  makeHolding,
  makeSettingsHeldThing,
  makeWorkerHost,
  serveBaseWorkerRegistries,
  serveMcpAdapterReport,
  serveMcpServerKind,
  serveNoopMachines,
  serveThingHarnessParts,
  serveWorkerRuntime,
} from "./roam-core-harness.ts";

vi.mock("@earendil-works/chord/plugins", { spy: true });

const tempRoot = await createRoamCoreTempRoot();

afterEach(() => {
  vi.mocked(pluginFile).mockReset();
});

describe("roam worker reconciliation and rollback", () => {
  it("does not mutate shared Coexistence ownership when overlay secrets resolution fails", async () => {
    const session = ids.session("overlay-fail-isolation");
    const settingId = ids.thing("s1", McpAdapterSettingsKind);
    const capturedOptions: DurableMcpAdapterOptions[] = [];
    const manifest = await createFakeDurableManifest(tempRoot, (options) => {
      capturedOptions.push(options);
      return makeFakeAdapter();
    });
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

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
    const dir = await mkdtemp(join(tempRoot, "worker-overlay-fail-"));
    const workerHost = makeWorkerHost(session);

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
        serveMcpServerKind(host);
      }),
    );

    const stubs = defineFacet((host) => {
      serveWorkerRuntime(host, { session, dir, workerHost });
      host.serve(SessionHarness, { compose: () => openHarness });
      serveNoopMachines(host);
      serveBaseWorkerRegistries(host);
      contribute(host, "test.held", (self) => {
        revisionWritable = self.writable(1);
        const settingsHeld = makeSettingsHeldThing(settingId, revisionWritable);
        const combinedHolding = makeFilesHolding({
          machineFile: true,
          projectFile: false,
          extraThings: [[McpAdapterSettingsKind.name, [settingsHeld]]],
        });
        self.contribute(HeldThings, self.writable<Holding | undefined>(combinedHolding));
      });
      host.serve(HeldThings, { compose: (table) => table.at(-1)?.value });
      serveThingHarnessParts(host);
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
      const settingsHeld = makeSettingsHeldThing(settingId, revisionWritable);
      settingsPart([settingsHeld], emptySessionObjects());

      await vi.waitFor(() => expect(capturedOptions.length).toBe(1));
      await vi.waitFor(() => expect(secretsReadCount).toBeGreaterThanOrEqual(1));
      const opts = capturedOptions[0];
      assert(opts?.shouldManageServer !== undefined);
      const nativeEntry = { url: "https://one.example/mcp" };
      await vi.waitFor(() => {
        expect(
          opts.shouldManageServer?.("nativeOne", nativeEntry, "/home/remote/.config/pi/mcp.json", {
            nativeOne: nativeEntry,
          }),
        ).toBe(false);
      });

      const readsBefore = secretsReadCount;
      failSecrets = true;
      currentMachineText = JSON.stringify({ mcpServers: {} });
      revisionWritable.set(2);
      settingsPart([settingsHeld], emptySessionObjects());
      await vi.waitFor(() => expect(secretsReadCount).toBeGreaterThan(readsBefore));
      await delay(25);

      expect(
        opts.shouldManageServer("nativeOne", nativeEntry, "/home/remote/.config/pi/mcp.json", {
          nativeOne: nativeEntry,
        }),
      ).toBe(false);
    } finally {
      manifest.dispose();
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("restores prior overlay and settings server status when reconcile fails with a live controller", async () => {
    const session = ids.session("overlay-rollback");
    const settingId: McpAdapterSettingsId = ids.thing("s-rollback", McpAdapterSettingsKind);
    let capturedOptions: DurableMcpAdapterOptions | undefined;
    let shouldFailReconcile = false;
    const manifest = await createFakeDurableManifest(tempRoot, (options) => {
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
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

    let secretsCall = 0;
    let revisionWritable: Writable<number> | undefined;
    const reportedSnapshots: AdapterStatus[] = [];
    const dir = await mkdtemp(join(tempRoot, "worker-overlay-rb-"));
    const workerHost = makeWorkerHost(session);

    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
        serveMcpAdapterReport(host, async ({ status }) => {
          reportedSnapshots.push(status);
          return null;
        });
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
      serveWorkerRuntime(host, { session, dir, workerHost });
      serveBaseWorkerRegistries(host);
      contribute(host, "test.held", (self) => {
        revisionWritable = self.writable(1);
        const holding = makeHolding([
          [McpAdapterSettingsKind.name, [makeSettingsHeldThing(settingId, revisionWritable)]],
        ]);
        self.contribute(HeldThings, self.writable<Holding | undefined>(holding));
      });
      host.serve(HeldThings, { compose: (table) => table.at(-1)?.value });
      serveThingHarnessParts(host);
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
      const settingsHeld = makeSettingsHeldThing(settingId, revisionWritable);
      settingsPart([settingsHeld], emptySessionObjects());

      await vi.waitFor(() => {
        const last = reportedSnapshots.at(-1);
        expect(last?.kind).toBe("ready");
        expect(capturedOptions?.resolveOverlay?.()?.servers).toHaveProperty("fromSettings");
      });
      assert(capturedOptions?.resolveOverlay !== undefined);
      const v1Overlay: DurableMcpSettingsOverlay | undefined = capturedOptions.resolveOverlay();
      expect(v1Overlay?.servers).toHaveProperty("fromSettings");

      shouldFailReconcile = true;
      const beforeReports = reportedSnapshots.length;
      revisionWritable.set(2);
      settingsPart([settingsHeld], emptySessionObjects());
      await vi.waitFor(() => expect(reportedSnapshots.length).toBeGreaterThan(beforeReports));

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
      manifest.dispose();
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("rolls back ownership, native files, and publishing revision when reconcile fails with a live controller", async () => {
    const session = ids.session("ownership-rollback");
    const deviceId = ids.thing("dev-rb", Machine);
    const dir = await mkdtemp(join(tempRoot, "worker-ownership-rb-"));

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
    const manifest = await createFakeDurableManifest(tempRoot, (options) => {
      capturedOptions = options;
      return makeFakeAdapter({
        servers: () => currentServers,
        reconcile: async () => {
          reconcileCalls += 1;
          throw new Error("reconcile exploded on /b");
        },
      });
    });
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

    const workerHost = makeWorkerHost(session);
    const reportedStatuses: AdapterStatus[] = [];
    const serverHost = await linkServerHost(
      workerHost,
      session,
      defineFacet((host) => {
        serveMcpServerKind(host);
        serveMcpAdapterReport(host, async ({ status }) => {
          reportedStatuses.push(status);
          return null;
        });
      }),
    );

    const stubs = defineFacet((host) => {
      serveWorkerRuntime(host, { session, dir, workerHost });
      contribute(host, "test.rb", (self) => {
        const locations = self.writable<Readonly<Record<string, Location>>>({
          [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/a") },
        });
        const open = asOpenHarness({ locations, env: async () => sharedEnv });
        self.contribute(SessionHarness, self.writable(open));
        self.contribute(
          HeldThings,
          self.writable<Holding | undefined>(
            makeFilesHolding({ machineFile: false, projectFile: true }),
          ),
        );
      });
      host.serve(SessionHarness, { compose: (table) => table.at(-1)?.value });
      host.serve(HeldThings, { compose: (table) => table.at(-1)?.value });
      serveNoopMachines(host);
      serveBaseWorkerRegistries(host);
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

      // Surviving live controller continues publishing status updates after rollback.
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
      manifest.dispose();
      await workerHost.close(context);
      await serverHost.close(context);
    }
  });

  it("scopes reconcile errors per pass across reloads and rejects as offline after worker shutdown", async () => {
    const session = ids.session("reload-error-scoping");
    let started = false;
    let reconcileCalls = 0;
    const manifest = await createFakeDurableManifest(tempRoot, () =>
      makeFakeAdapter({
        start: async () => {
          started = true;
        },
        reconcile: async () => {
          reconcileCalls += 1;
          if (reconcileCalls === 1) {
            throw new Error("first-pass-boom");
          }
          if (reconcileCalls === 2) {
            throw new Error("second-pass-boom");
          }
        },
      }),
    );
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

    let endCallback: (() => Promise<void>) | undefined;
    const dir = await mkdtemp(join(tempRoot, "worker-reload-err-"));
    const workerHost = makeWorkerHost(session);
    const stubs = defineFacet((host) => {
      serveWorkerRuntime(host, {
        session,
        dir,
        workerHost,
        atEnd: (cb) => {
          endCallback = cb;
          return () => undefined;
        },
      });
      serveBaseWorkerRegistries(host);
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
      await vi.waitFor(() => {
        expect(started).toBe(true);
        expect(pluginsReg.value.size).toBe(1);
      });
      await workerHost.root(
        async (root) => {
          const actions = await root.get(McpAdapterActions, { session });
          await vi.waitFor(() => expect(actions.state.value.kind).toBe("live"));

          await expect(actions.refresh({}, context)).rejects.toThrow("first-pass-boom");
          await expect(actions.refresh({}, context)).rejects.toThrow("second-pass-boom");
          await expect(actions.refresh({}, context)).resolves.toBeNull();

          assert(endCallback !== undefined);
          await endCallback();
          await expect(actions.refresh({}, context)).rejects.toThrow(messages("offline"));
        },
        context,
        { principal: { kind: "server" } },
      );
    } finally {
      manifest.dispose();
      await workerHost.close(context);
    }
  });
});
