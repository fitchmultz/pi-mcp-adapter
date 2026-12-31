import assert from "node:assert/strict";
import {
  BACKGROUND_CONTEXT as context,
  defineFacet,
  memoryLinkPair,
  method,
  obj,
  SessionId,
  str,
  until,
} from "@earendil-works/pi-roam/v1";
import { PublicAddresses, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import {
  type OAuthReturnHandler,
  OAuthReturnReceiver,
} from "@earendil-works/pi-roam/v1/server/auth";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { describe, expect, it, vi } from "vitest";
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import serverFacet from "../../roam/server.ts";
import {
  McpAdapterReport,
  McpAdapterStatus,
  reportFields,
  statusFields,
} from "../../roam/status-contract.ts";
import { asServerRuntime, makeServerHost, makeWorkerHost } from "./roam-core-harness.ts";

describe("roam server facet", () => {
  it("ignores delayed board reports from departed worker incarnations while a live worker is active", async () => {
    const session = ids.session("departed-incarnation");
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

      await refB.report(
        {
          status: { kind: "ready", updatedAt: 100, totalTools: 1, connectedCount: 1, servers: [] },
          signInLinks: {},
        },
        context,
      );
      await vi.waitFor(() => expect(statusRef.status.value?.kind).toBe("ready"));

      refA.release();
      await vi.waitFor(() => expect(serverHost.references(McpAdapterReport).value.length).toBe(1));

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

      expect(statusRef.status.value?.kind).toBe("ready");
      statusRef.release();
      refB.release();
    } finally {
      await workerA.close(context);
      await workerB.close(context);
      await serverHost.close(context);
    }
  });

  it("skips malformed PublicAddresses and cancels receiver handles if lifetime aborts during expect", async () => {
    const session = ids.session("oauth-public-addresses");
    const serverHost = makeServerHost();
    const closedHandles: number[] = [];
    let onExpect: (() => void) | undefined;
    let expectCount = 0;

    const receiverHandler: OAuthReturnHandler = {
      expect: () => {
        const id = ++expectCount;
        onExpect?.();
        return {
          response: new Promise<null>(() => {}),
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
          const first = await service.beginReturn(
            { serverName: "svc", expectedState: "st-1" },
            context,
          );
          expect(first).toMatchObject({
            available: true,
            redirectUrl: "https://pi.example/x/pi.auth/callback",
          });
          assert(first.available);
          await service.cancelReturn({ registrationId: first.registrationId }, context);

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
});
