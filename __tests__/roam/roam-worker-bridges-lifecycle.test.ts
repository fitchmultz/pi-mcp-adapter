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
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { WorkerBusy } from "@earendil-works/pi-roam/v1/worker";
import {
  type MachineFetcher,
  MachineFetches,
  type MachineProcessStarter,
  MachineProcesses,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DurableMcpAdapterOptions } from "../../durable-types.ts";
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import workerFacet from "../../roam/worker.ts";
import {
  asMachineProcess,
  asOpenHarness,
  createFakeDurableManifest,
  createRoamCoreTempRoot,
  delay,
  linkServerHost,
  makeFakeAdapter,
  makeFakeExecutionEnv,
  makeStdioInput,
  makeWorkerHost,
  serveBaseWorkerRegistries,
  serveNoopMachines,
  serveWorkerRuntime,
} from "./roam-core-harness.ts";

vi.mock("@earendil-works/chord/plugins", { spy: true });

const tempRoot = await createRoamCoreTempRoot();

afterEach(() => {
  vi.mocked(pluginFile).mockReset();
});

describe("roam worker bridges, busy accounting, and OAuth disposal", () => {
  it("resolves machine fetcher and starter dynamically on each call and throws when detached", async () => {
    const session = ids.session("dynamic-machines");
    let capturedOptions: DurableMcpAdapterOptions | undefined;
    const manifest = await createFakeDurableManifest(tempRoot, (options) => {
      capturedOptions = options;
      return makeFakeAdapter();
    });
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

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
    const dir = await mkdtemp(join(tempRoot, "worker-machines-"));
    const workerHost = makeWorkerHost(session);

    const baseStubs = defineFacet((host) => {
      serveWorkerRuntime(host, { session, dir, workerHost });
      host.serve(SessionHarness, { compose: () => openHarness });
      serveBaseWorkerRegistries(host);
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

      fetcherWritable?.set(makeFetcher("v2"));
      starterWritable?.set(makeStarter("v2"));
      await hooks.fetch("https://example.test/");
      const t1 = await hooks.createStdioTransport(makeStdioInput({ command: "echo" }));
      await t1.start();
      await t1.close();
      expect(fetchedBy).toEqual(["v2"]);
      expect(startedBy).toEqual(["v2"]);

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
      manifest.dispose();
      await workerHost.close(context);
    }
  });

  it("clears retired busy count, ignores inactive busy updates, and clears extensions on close", async () => {
    const session = ids.session("busy-retirement");
    const busyCallbacks: ((count: number) => void)[] = [];
    const manifest = await createFakeDurableManifest(tempRoot, (options) => {
      if (options.onBusyChange !== undefined) {
        busyCallbacks.push(options.onBusyChange);
      }
      return makeFakeAdapter();
    });
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

    const deviceId = ids.thing("dev-busy", Machine);
    const envA = makeFakeExecutionEnv("env-a", "/a");
    const envB = makeFakeExecutionEnv("env-b", "/b");
    let locationsWritable: Writable<Readonly<Record<string, Location>>> | undefined;
    let endCallback: (() => Promise<void>) | undefined;
    const dir = await mkdtemp(join(tempRoot, "worker-busy-"));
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
      const busyReg = await workerHost.registry(WorkerBusy, context);
      const pluginsReg = await workerHost.registry(HarnessPlugins, context);
      await vi.waitFor(() => expect(busyCallbacks.length).toBe(1));
      await vi.waitFor(() => expect(pluginsReg.value.size).toBe(1));
      const firstBusy = busyCallbacks[0];
      assert(firstBusy !== undefined);

      firstBusy(2);
      await vi.waitFor(() => expect(busyReg.value).toBe(2));

      locationsWritable?.set({
        [ids.conversation("main")]: { machine: deviceId, folder: ids.folder("/b") },
      });
      await vi.waitFor(() => expect(busyCallbacks.length).toBe(2));
      await vi.waitFor(() => expect(busyReg.value).toBe(0));

      firstBusy(5);
      await delay(20);
      expect(busyReg.value).toBe(0);

      await vi.waitFor(() => expect(pluginsReg.value.size).toBe(1));
      assert(endCallback !== undefined);
      await endCallback();
      expect(pluginsReg.value.size).toBe(0);
    } finally {
      manifest.dispose();
      await workerHost.close(context);
    }
  });

  it("releases Chord OAuth service on wait failure, bounds cancelReturn on live dispose, and skips cancelReturn when non-live", async () => {
    const session = ids.session("oauth-disposal");
    let capturedOptions: DurableMcpAdapterOptions | undefined;
    const manifest = await createFakeDurableManifest(tempRoot, (options) => {
      capturedOptions = options;
      return makeFakeAdapter();
    });
    vi.mocked(pluginFile).mockReturnValue(manifest.manifestPath);

    const cancelSignals: (AbortSignal | undefined)[] = [];
    let waitShouldReject = true;
    const dir = await mkdtemp(join(tempRoot, "worker-oauth-"));
    const workerHost = makeWorkerHost(session);

    const baseStubs = defineFacet((host) => {
      serveWorkerRuntime(host, { session, dir, workerHost });
      serveBaseWorkerRegistries(host);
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

    const oauthServer = await linkServerHost(workerHost, session, oauthStub);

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

      // waitForReturn rejects -> held service is released in finally.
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

      // Live dispose passes bounded AbortSignal to cancelReturn and releases.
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

      // Non-live dispose releases immediately without invoking cancelReturn.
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
      manifest.dispose();
      await workerHost.close(context);
      await oauthServer.close(context);
    }
  });
});
