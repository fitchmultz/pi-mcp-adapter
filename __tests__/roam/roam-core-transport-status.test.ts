import {
  createRoamCoreTempRoot,
  delay,
  asWorkerRuntime,
  asServerRuntime,
  asMachineProcess,
  makeConstantWatchable,
  makeWorkerHost,
  makeServerHost,
  makeStdioInput,
  makeFakeAdapter,
  makeFakeExecutionEnv,
  linkServerHost,
} from "./roam-core-harness.ts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  defineFacet,
  memoryLinkPair,
  method,
  type NativeWatchable,
  obj,
  type RefState,
  SessionId,
  str,
  until,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { PublicAddresses, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import {
  type OAuthReturnHandler,
  OAuthReturnReceiver,
} from "@earendil-works/pi-roam/v1/server/auth";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import type {
  MachineFetcher,
  MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import serverFacet from "../../roam/server.ts";
import {
  type AdapterStatus,
  McpAdapterActions,
  McpAdapterReport,
  McpAdapterStatus,
  reportFields,
  statusFields,
} from "../../roam/status-contract.ts";
import { StatusWorker } from "../../roam/status-worker.ts";
import { createMachineFetch, createMachineStdioTransport } from "../../roam/transport-bridge.ts";

const tempRoot = await createRoamCoreTempRoot();

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("roam-core transport and status", () => {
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
          if (input["action"] === "auth-start") {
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
});
