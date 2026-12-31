import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  defineFacet,
  type NativeWatchable,
  type RefState,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import { type AdapterStatus, McpAdapterActions } from "../../roam/status-contract.ts";
import { StatusWorker } from "../../roam/status-worker.ts";
import {
  createRoamCoreTempRoot,
  delay,
  makeConstantWatchable,
  makeFakeAdapter,
  makeWorkerHost,
  serveWorkerRuntime,
  withStatusWorker,
} from "./roam-core-harness.ts";

const tempRoot = await createRoamCoreTempRoot();

describe("roam status worker", () => {
  it("recovers from transient missing.watch rejections without releasing its sink", async () => {
    const session = ids.session("watch-recovery");
    let watchAttempts = 0;
    const reports: AdapterStatus[] = [];
    const workerHost = makeWorkerHost(session);
    const dir = await mkdtemp(join(tempRoot, "status-watch-"));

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

    const facet = defineFacet((host) => {
      serveWorkerRuntime(host, {
        session,
        dir,
        workerHost: { hold: () => fakeSink },
      });
      new StatusWorker(host);
    });

    const loaded = await workerHost.load([{ name: "test", facet }], context);
    expect(loaded.failed).toEqual([]);
    try {
      await vi.waitFor(() => expect(watchAttempts).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() => expect(reports.length).toBeGreaterThanOrEqual(1));
      expect(sinkReleased).toBe(false);
    } finally {
      await workerHost.close(context);
    }
    expect(sinkReleased).toBe(true);
  });

  it("delivers queued snapshots after transient report errors and blocks startSignIn until its link is reported", async () => {
    const firstReportGate = Promise.withResolvers<undefined>();
    const secondReportGate = Promise.withResolvers<undefined>();
    const receivedLinks: Record<string, string>[] = [];
    let reportCount = 0;

    await withStatusWorker(
      {
        tempRoot,
        sessionId: "sign-in-delivery",
        onReport: async (value) => {
          reportCount += 1;
          receivedLinks.push({ ...value.signInLinks });
          if (reportCount === 1) {
            await firstReportGate.promise;
            throw new Error("transient report failure");
          }
          if (reportCount === 2) {
            await secondReportGate.promise;
          }
          return null;
        },
      },
      async ({ session, workerHost, statusWorker }) => {
        const authCompleteGate = Promise.withResolvers<undefined>();
        statusWorker.setAdapter(
          makeFakeAdapter({
            servers: () => [
              { name: "oauthSrv", status: "needs-auth", toolCount: 0, resourceCount: 0 },
            ],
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
          }),
        );
        statusWorker.setReady();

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

            firstReportGate.resolve(undefined);

            await vi.waitFor(() => expect(reportCount).toBe(2));
            expect(receivedLinks[1]).toEqual({
              oauthSrv: "https://auth.example/authorize?state=abc",
            });
            await delay(15);
            expect(signInResolved).toBe(false);

            secondReportGate.resolve(undefined);
            await expect(signInPromise).resolves.toEqual({
              authorizationUrl: "https://auth.example/authorize?state=abc",
            });
            authCompleteGate.resolve(undefined);
          },
          context,
          { principal: { kind: "server" } },
        );
      },
    );
  });

  it("handles offline reloads, adapter swaps, connecting snapshots, and immediate sign-in reconnect errors", async () => {
    const reports: AdapterStatus[] = [];

    await withStatusWorker(
      {
        tempRoot,
        sessionId: "refresh-and-signin",
        onReport: async (value) => {
          reports.push(value.status);
          return null;
        },
      },
      async ({ session, workerHost, statusWorker }) => {
        await workerHost.root(
          async (root) => {
            const actions = await root.get(McpAdapterActions, { session });

            // Adapter cleared during reload rejects refresh as offline.
            statusWorker.setAdapter(makeFakeAdapter());
            statusWorker.setReady();
            statusWorker.setReload(async () => {
              statusWorker.setAdapter(undefined);
            });
            await expect(actions.refresh({}, context)).rejects.toThrow(messages("offline"));

            // Reload swapping adapters does not reconnect servers from the prior adapter's connected set.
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
            statusWorker.setAdapter(
              makeFakeAdapter({
                servers: () => [
                  { name: "shared", status: "connected", toolCount: 1, resourceCount: 0 },
                ],
              }),
            );
            statusWorker.setReady();
            statusWorker.setReload(async () => {
              statusWorker.setAdapter(adapterB);
              statusWorker.setReady();
            });
            await expect(actions.refresh({}, context)).resolves.toBeNull();
            expect(refreshedOnB).toEqual([]);

            // Active refresh reports connecting status while in flight.
            const refreshGate = Promise.withResolvers<undefined>();
            statusWorker.setAdapter(
              makeFakeAdapter({
                servers: () => [
                  { name: "flaky", status: "failed", toolCount: 0, resourceCount: 0 },
                ],
                refresh: async () => {
                  await refreshGate.promise;
                },
              }),
            );
            statusWorker.setReady();
            statusWorker.setReload(async () => undefined);
            const refreshPromise = actions.refresh({}, context);
            await vi.waitFor(() => {
              expect(reports.at(-1)).toMatchObject({
                kind: "ready",
                servers: [expect.objectContaining({ name: "flaky", status: "connecting" })],
              });
            });
            refreshGate.resolve(undefined);
            await expect(refreshPromise).resolves.toBeNull();

            // Immediate sign-in completion (empty authorizationUrl) propagates reconnect failure.
            statusWorker.setAdapter(
              makeFakeAdapter({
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
              }),
            );
            statusWorker.setReady();
            await expect(actions.startSignIn({ serverName: "autoAuth" }, context)).rejects.toThrow(
              "post-auth reconnect boom",
            );
          },
          context,
          { principal: { kind: "server" } },
        );
      },
    );
  });

  it("retries a transient report failure with backoff and delivers the snapshot", async () => {
    let attempts = 0;
    const delivered: AdapterStatus[] = [];

    await withStatusWorker(
      {
        tempRoot,
        sessionId: "report-transient-retry",
        onReport: async ({ status }) => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("transient single report error");
          }
          delivered.push(status);
          return null;
        },
      },
      async () => {
        await vi.waitFor(() => {
          expect(attempts).toBeGreaterThanOrEqual(2);
          expect(delivered.length).toBeGreaterThanOrEqual(1);
        });
      },
    );
  });

  it("stops retrying permanent report failures after bounded attempts", async () => {
    let attempts = 0;

    await withStatusWorker(
      {
        tempRoot,
        sessionId: "report-permanent-retry",
        onReport: async () => {
          attempts += 1;
          throw new Error("permanent sink failure");
        },
      },
      async () => {
        await vi.waitFor(() => expect(attempts).toBe(4));
        await delay(250);
        expect(attempts).toBe(4);
      },
    );
  });
});
