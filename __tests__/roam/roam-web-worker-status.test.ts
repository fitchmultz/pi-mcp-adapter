import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  defineFacet,
  until,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { ids, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import {
  McpAdapterReport,
  McpAdapterStatus,
  type StatusSnapshot,
} from "../../roam/status-contract.ts";
import {
  oauthServer,
  readyStatus,
  session,
  withInstalledWebPlugin,
  withStatus,
} from "./roam-web-worker-harness.ts";

describe("live status refresh", () => {
  it("reports the other rows even when enabled and disabled URLs cannot resolve", async () => {
    const invalid = { url: "https://${MCP_ROAM_UNSET_HOST}/mcp" };
    await withStatus(
      (wire) => ({
        work: oauthServer(wire),
        broken: invalid,
        disabled: { ...invalid, disabled: true },
      }),
      async (board) => {
        expect(readyStatus(board.status.value).servers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "work", supportsAuth: true }),
            expect.objectContaining({ name: "broken", supportsAuth: false }),
            expect.objectContaining({ name: "disabled", status: "disabled", supportsAuth: false }),
          ]),
        );
        await expect(board.startSignIn({ serverName: "broken" }, context)).rejects.toThrow(
          messages("signInFailed"),
        );
        expect(readyStatus(board.status.value).servers).toHaveLength(3);
      },
    );
  });

  it("recovers an unavailable machine on Refresh before an adapter exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "roam-recovered-"));
    try {
      await writeFile(
        join(cwd, ".mcp.json"),
        JSON.stringify({ mcpServers: { work: { command: "node" } } }),
      );
      const env = new NodeExecutionEnv({ cwd });
      let online = false;
      await withStatus(
        () => ({}),
        async (board) => {
          expect(board.status.value).toEqual({ kind: "unavailable" });
          await expect(board.refresh({}, context)).resolves.toBeNull();
          expect(board.status.value).toEqual({ kind: "unavailable" });

          online = true;
          await board.refresh({}, context);
          await vi.waitFor(() => {
            expect(readyStatus(board.status.value).servers[0]?.name).toBe("work");
          });
        },
        { machineEnv: async () => (online ? env : undefined) },
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps ready servers visible on malformed Refresh, reports refresh failure, then recovers", async () => {
    await withStatus(
      (wire) => ({ work: oauthServer(wire) }),
      async (board, { configFile }) => {
        const original = await readFile(configFile, "utf8");
        await vi.waitFor(() => expect(readyStatus(board.status.value).servers).toHaveLength(1));
        const working = readyStatus(board.status.value).servers[0];
        assert(working);
        await writeFile(configFile, "{");
        await expect(board.refresh({}, context)).rejects.toThrow(configFile);
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).servers).toEqual([working]);
        });
        await writeFile(configFile, original);
        await expect(board.refresh({}, context)).resolves.toBeNull();
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).servers).toEqual([working]);
        });
      },
    );
  });

  it("retries failed servers on Refresh without restarting healthy connections", async () => {
    const directory = await mkdtemp(join(tmpdir(), "roam-refresh-"));
    try {
      const healthyLog = join(directory, "healthy-start.log");
      const brokenLog = join(directory, "broken-start.log");
      await withStatus(
        (wire) => ({
          work: oauthServer(wire),
          healthy: {
            command: process.execPath,
            args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
            env: { MCP_START_LOG_FILE: healthyLog },
            lifecycle: "lazy-keep-alive",
          },
          broken: {
            command: process.execPath,
            args: [
              "-e",
              `require("node:fs").appendFileSync(${JSON.stringify(brokenLog)}, "try\\n");process.exit(1)`,
            ],
            lifecycle: "lazy-keep-alive",
          },
        }),
        async (board) => {
          await board.reconnect({ serverName: "healthy" }, context);
          await board.reconnect({ serverName: "broken" }, context);
          await vi.waitFor(() => {
            const byName = new Map(
              readyStatus(board.status.value).servers.map((server) => [server.name, server.status]),
            );
            expect(byName.get("healthy")).toBe("connected");
            expect(byName.get("broken")).toBe("failed");
          });
          const healthyPid = Number((await readFile(healthyLog, "utf8")).trim());
          expect(Number.isSafeInteger(healthyPid)).toBe(true);
          expect((await readFile(brokenLog, "utf8")).trim().split("\n")).toHaveLength(1);
          await board.refresh({}, context);
          await vi.waitFor(async () => {
            expect((await readFile(brokenLog, "utf8")).trim().split("\n")).toHaveLength(2);
          });
          expect(
            readyStatus(board.status.value).servers.find((server) => server.name === "healthy")
              ?.status,
          ).toBe("connected");
          expect(Number((await readFile(healthyLog, "utf8")).trim())).toBe(healthyPid);
          expect(process.kill(healthyPid, 0)).toBe(true);
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("admits session readers, follows the reporting worker, and forgets its status on release", () =>
  withInstalledWebPlugin(async ({ pluginDir }) => {
    const viewer = { kind: "person", person: ids.person("viewer"), name: "Viewer" } as const;
    const signInLinks = { Work: "https://login.example/authorize" };
    const server = await testPlugin(
      pluginDir,
      {
        kind: "server",
        stubs: [
          {
            name: "access",
            facet: defineFacet((host) =>
              host.serve(SessionAccess, (params) => ({
                answer: constant(
                  params.session === session
                    ? {
                        agentThing: ids.thing("agent"),
                        ticks: params.callerKey === callerKey(viewer) ? ["read"] : ["read", "send"],
                      }
                    : null,
                ),
              })),
            ),
          },
        ],
      },
      context,
    );
    const status: StatusSnapshot = {
      kind: "ready",
      servers: [
        {
          name: "Work",
          status: "needs-auth",
          signingIn: true,
          toolCount: 5,
          resourceCount: 0,
          supportsAuth: true,
          managedBy: "adapter",
        },
      ],
      connectedCount: 0,
      totalTools: 5,
      updatedAt: Date.now(),
    };
    const person = { kind: "person", person: ids.person("owner"), name: "Owner" } as const;
    try {
      await server.root(
        async (page) => {
          const board = await page.get(McpAdapterStatus, { session });
          expect(board.status.value).toBeNull();
          await server.root(
            async (worker) => {
              const sink = await worker.get(McpAdapterReport, { session });
              await sink.report({ status, signInLinks }, worker);
              expect(board.status.value).toEqual(status);
              expect(board.signInLinks?.value).toEqual(signInLinks);
              await server.root(
                async (reader) => {
                  const view = await reader.get(McpAdapterStatus, { session });
                  expect(view.status.value).toEqual(status);
                  expect(view.signInLinks).toBeUndefined();
                  expect(view.startSignIn).toBeUndefined();
                },
                worker,
                { principal: viewer },
              );
            },
            page,
            { principal: { kind: "worker", session } },
          );
          await until(board.status, (now) => now === null, page);
          expect(board.status.value).toBeNull();
          expect(board.signInLinks?.value).toEqual({});
        },
        context,
        { principal: person },
      );
      await expect(
        server.root(
          async (page) => page.get(McpAdapterStatus, { session: ids.session("other") }),
          context,
          { principal: person },
        ),
      ).rejects.toThrow(/access|denied|forbidden/i);
    } finally {
      await server.close(context);
    }
  }));
