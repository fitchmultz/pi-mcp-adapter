import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { SdkErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ServerEntry } from "../types.ts";
import {
  createHttpFixture,
  defaultTool,
  invokeEcho,
  requireValue,
  sendResult,
  sendRpcError,
  sseMessageFrame,
  startSse,
} from "./sdk-v2-http-harness.ts";

const discoveryFallbacks: ReadonlyArray<number | "malformed" | "http400"> = [
  -32601,
  -32700,
  -32000,
  -32020,
  -32021,
  "malformed",
  "http400",
];
const discoveryNonFallbackErrors: ReadonlyArray<401 | 403 | 500 | "network"> = [
  401,
  403,
  500,
  "network",
];
const legacyCancelAuthCases: ReadonlyArray<{
  readonly auth: "oauth" | false;
  readonly label: string;
}> = [
  { auth: "oauth", label: "OAuth" },
  { auth: false, label: "configured" },
];
const entries: ReadonlyArray<"direct" | "proxy"> = ["direct", "proxy"];
const paginationCases: ReadonlyArray<{
  readonly label: string;
  readonly pages: number;
  readonly reusedCursor: boolean;
}> = [
  { label: "reused cursor across changing pages", pages: 3, reusedCursor: true },
  { label: "catalogs longer than the native default 64-page cap", pages: 66, reusedCursor: false },
];

describe("published SDK v2 wire protocol, negotiation and pagination over local HTTP", () => {
  it("uses native discovery, wire metadata and nested dynamic parameter headers without legacy traffic", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      sendResult(e, {
        resultType: "complete",
        tools: [
          {
            ...defaultTool,
            inputSchema: {
              type: "object",
              properties: {
                nested: {
                  type: "object",
                  properties: {
                    region: { type: "string", "x-mcp-header": "Region" },
                  },
                },
              },
            },
          },
        ],
      });
      return true;
    });
    const { connection } = await f.connect();
    await connection.client.callTool({
      name: "echo",
      arguments: { nested: { region: "Hello, 世界" } },
    });
    expect(connection.client.getProtocolEra()).toBe("modern");
    expect(connection.instructions).toBe("Local fixture instructions");
    expect(f.requests.map((r) => r.body.method)).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
    ]);
    for (const { req, body } of f.requests) {
      expect(req.method).toBe("POST");
      expect(req.headers["mcp-protocol-version"]).toBe("2026-07-28");
      expect(req.headers["mcp-method"]).toBe(body.method);
      expect(req.headers["mcp-session-id"]).toBeUndefined();
      expect(requireValue(body.params._meta)["io.modelcontextprotocol/protocolVersion"]).toBe(
        "2026-07-28",
      );
    }
    expect(requireValue(f.calls()[0]).req.headers["mcp-name"]).toBe("echo");
    expect(requireValue(f.calls()[0]).req.headers["mcp-param-region"]).toBe(
      "=?base64?SGVsbG8sIOS4lueVjA==?=",
    );
  });

  it("leaves HEADER_MISMATCH refresh and fresh request IDs to the SDK", async () => {
    let lists = 0;
    const f = await createHttpFixture((e) => {
      if (e.body.method === "tools/list") {
        sendResult(e, {
          resultType: "complete",
          tools: [
            {
              ...defaultTool,
              inputSchema: {
                type: "object",
                properties: {
                  region: { type: "string", "x-mcp-header": ++lists === 1 ? "Old" : "Region" },
                },
              },
            },
          ],
        });
        return true;
      }
      if (e.body.method === "tools/call" && e.req.headers["mcp-param-region"] === undefined) {
        sendRpcError(e, -32020, 400);
        return true;
      }
      return;
    });
    const { connection } = await f.connect({ retryOnTransportFailure: true });
    await connection.client.callTool({ name: "echo", arguments: { region: "west" } });
    expect(lists).toBe(2);
    expect(f.calls()).toHaveLength(2);
    expect(requireValue(f.calls()[0]).body.id).not.toBe(requireValue(f.calls()[1]).body.id);
    expect(requireValue(f.calls()[1]).req.headers["mcp-param-region"]).toBe("west");
  });

  it.each([307, 308])(
    "preserves authenticated POST bodies across same-origin HTTP%s redirects",
    async (status) => {
      const f = await createHttpFixture((e) => {
        if (e.req.url !== "/mcp") {
          return;
        }
        e.res.writeHead(status, { location: "/final" }).end();
        return true;
      });
      const { state } = await f.connect({ auth: "bearer", bearerToken: "redirect-fixture-token" });
      expect((await invokeEcho(state, "proxy")).ok).toBe(true);
      const final = f.requests.filter((e) => e.req.url === "/final");
      expect(final.map((e) => e.body.method)).toEqual([
        "server/discover",
        "tools/list",
        "tools/call",
      ]);
      expect(
        final.every(
          (e) =>
            e.req.method === "POST" &&
            e.req.headers.authorization === "Bearer redirect-fixture-token",
        ),
      ).toBe(true);
      expect(requireValue(final.at(-1)).body.params.arguments).toEqual({ value: "test" });
    },
  );

  it.each([301, 302, 303])(
    "refuses HTTP%s redirects that change an MCP POST method",
    async (status) => {
      const f = await createHttpFixture((e) => {
        e.res.writeHead(status, { location: "/final" }).end();
        return true;
      });
      await expect(f.connect()).rejects.toThrow(/Redirect.*not followed/i);
      expect(f.requests.length).toBeGreaterThan(0);
      expect(f.requests.every((e) => e.req.method === "POST" && e.req.url === "/mcp")).toBe(true);
      expect(f.manager.getConnection("local")).toBeUndefined();
    },
  );

  it("does not forward credentials across origins; the explicit final endpoint remains usable", async () => {
    const target = await createHttpFixture();
    const f = await createHttpFixture((e) => {
      e.res.writeHead(307, { location: target.url }).end();
      return true;
    });
    const credentials: ServerEntry = {
      auth: "bearer",
      bearerToken: "cross-origin-fixture-token",
    };
    await expect(f.connect(credentials)).rejects.toThrow(/Redirect.*not followed/i);
    expect(target.requests).toHaveLength(0);
    expect(f.requests.length).toBeGreaterThan(0);
    expect(f.requests.every((e) => e.req.method === "POST" && e.req.url === "/mcp")).toBe(true);
    const { state } = await f.connect({ ...credentials, url: target.url });
    expect((await invokeEcho(state, "proxy")).ok).toBe(true);
    expect(target.requests.map((e) => e.body.method)).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
    ]);
    expect(
      target.requests.every(
        (e) => e.req.headers.authorization === "Bearer cross-origin-fixture-token",
      ),
    ).toBe(true);
  });

  it.each(discoveryFallbacks)(
    "keeps native discovery fallback to legacy for %s",
    async (trigger) => {
      const f = await createHttpFixture((e) => {
        if (e.body.method !== "server/discover") {
          return;
        }
        if (typeof trigger === "number") {
          sendRpcError(e, trigger);
        } else if (trigger === "malformed") {
          sendResult(e, {});
        } else {
          e.res.writeHead(400).end("legacy endpoint");
        }
        return true;
      });
      const { connection } = await f.connect();
      expect(connection.client.getProtocolEra()).toBe("legacy");
      const initializations = f.requests.filter((r) => r.body.method === "initialize");
      expect(initializations).toHaveLength(1);
      expect(requireValue(initializations[0]).req.headers["mcp-method"]).toBeUndefined();
      expect(requireValue(initializations[0]).body.params._meta).toBeUndefined();
    },
  );

  it("does not initialize a legacy session when the stateless revision is pinned", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method === "server/discover") {
        sendRpcError(e, -32601);
        return true;
      }
      return;
    });

    await expect(f.connect({ protocolVersion: "2026-07-28" })).rejects.toMatchObject({
      code: SdkErrorCode.EraNegotiationFailed,
    });
    expect(f.requests.map((r) => r.body.method)).toEqual(["server/discover"]);
  });

  it("reports the native HTTP200 null-ID limitation honestly; explicit legacy works", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "server/discover") {
        return;
      }
      sendRpcError(e, -32700, 200, null);
      return true;
    });
    await expect(f.connect()).rejects.toMatchObject({ code: SdkErrorCode.EraNegotiationFailed });
    expect(f.requests.map((r) => r.body.method)).toEqual(["server/discover"]);
    expect((await f.connect({ protocolVersion: "legacy" })).connection.status).toBe("connected");
    expect(f.requests.filter((r) => r.body.method === "initialize")).toHaveLength(1);
  });

  it.each(discoveryNonFallbackErrors)(
    "never chooses SSE or legacy for discovery %s",
    async (failure) => {
      const f = await createHttpFixture((e) => {
        if (e.body.method !== "server/discover") {
          return;
        }
        if (failure === "network") {
          e.req.socket.destroy();
        } else {
          e.res.writeHead(failure).end("unavailable");
        }
        return true;
      });
      const codes = new Map([
        [401, SdkErrorCode.ClientHttpAuthentication],
        [403, SdkErrorCode.ClientHttpForbidden],
      ]);
      const code = codes.get(Number(failure)) ?? SdkErrorCode.EraNegotiationFailed;
      await expect(f.connect()).rejects.toMatchObject({ code });
      expect(f.manager.getConnection("local")).toBeUndefined();
      expect(f.requests.map((r) => r.body.method)).toEqual(["server/discover"]);
    },
  );

  it("never chooses SSE or legacy for discovery timeout", async () => {
    const arrived = Promise.withResolvers<undefined>();
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "server/discover") {
        return;
      }
      arrived.resolve(undefined);
      return true;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcome = Promise.allSettled([f.connect({ requestTimeoutMs: 35 })]);
      await arrived.promise;
      await vi.advanceTimersByTimeAsync(35);
      expect(await outcome).toMatchObject([
        { status: "rejected", reason: { code: SdkErrorCode.RequestTimeout } },
      ]);
      expect(f.manager.getConnection("local")).toBeUndefined();
      expect(f.requests.map((r) => r.body.method)).toEqual(["server/discover"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([404, 405, 406, 415])(
    "connects deprecated SSE only after HTTP%s endpoint rejection",
    async (status) => {
      let stream: ServerResponse | undefined;
      let stall = false;
      const f = await createHttpFixture((e) => {
        if (e.req.url === "/mcp" && e.req.method === "POST") {
          e.res.writeHead(status).end();
          return true;
        }
        if (e.req.url === "/mcp" && e.req.method === "GET") {
          stream = e.res;
          startSse(e.res, "event: endpoint\ndata: /messages\n\n");
          return true;
        }
        if (e.req.url !== "/messages") {
          return;
        }
        if (e.body.id !== undefined && !(stall && e.body.method === "tools/call")) {
          let payload: unknown = { content: [{ type: "text", text: "ok" }] };
          if (e.body.method === "initialize") {
            payload = {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "sse", version: "1" },
            };
          } else if (e.body.method === "tools/list") {
            payload = { tools: [defaultTool] };
          }
          requireValue(stream).write(
            sseMessageFrame({ jsonrpc: "2.0", id: e.body.id, result: payload }),
          );
        }
        e.res.writeHead(202).end();
        return true;
      });
      const { state, connection } = await f.connect();
      expect(connection.client.getProtocolEra()).toBe("legacy");
      expect((await invokeEcho(state, "proxy")).ok).toBe(true);
      expect(f.requests.filter((r) => r.req.method === "GET")).toHaveLength(1);
      expect(
        f.requests.filter((r) => r.req.url === "/messages" && r.body.method === "initialize"),
      ).toHaveLength(1);
      stall = true;
      connection.definition.requestTimeoutMs = 80;
      expect((await invokeEcho(state, "proxy")).details).toMatchObject({
        error: "ambiguous_outcome",
        recovery: { action: "readback" },
      });
      expect(f.calls()).toHaveLength(2);
    },
  );

  it.each(legacyCancelAuthCases)(
    "aborts a legacy $label tool POST on timeout while delivering notifications/cancelled",
    async ({ auth }) => {
      let heldResponse: ServerResponse | undefined;
      let heldClosed = false;
      let cancelledRequests = 0;
      const f = await createHttpFixture((e) => {
        if (e.body.method === "notifications/cancelled") {
          cancelledRequests++;
          e.res.writeHead(202).end();
          return true;
        }
        if (e.body.method !== "tools/call") {
          return;
        }
        heldResponse = e.res;
        e.res.on("close", () => {
          heldClosed = !e.res.writableEnded;
        });
        return true;
      });
      const { connection } = await f.connect({ auth, protocolVersion: "legacy" });

      await expect(
        connection.client.callTool({ name: "echo", arguments: {} }, { timeout: 80 }),
      ).rejects.toMatchObject({ code: SdkErrorCode.RequestTimeout });
      await expect.poll(() => cancelledRequests).toBe(1);
      await expect.poll(() => heldClosed).toBe(true);
      expect(requireValue(heldResponse).writableEnded).toBe(false);
      expect(f.calls()).toHaveLength(1);
      await expect.poll(() => f.manager.isIdle("local", 0)).toBe(true);
    },
  );

  it("closes an in-flight native discover request when connect is cancelled", async () => {
    let closed = false;
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "server/discover") {
        return;
      }
      e.res.on("close", () => {
        closed = true;
      });
      return true;
    });
    const controller = new AbortController();
    const pending = f.manager.connect("local", { url: f.url, auth: false }, controller.signal);
    const rejection = Promise.allSettled([pending]);
    await expect.poll(() => f.requests.length).toBe(1);
    controller.abort(new Error("cancel discovery"));
    const [settled] = await rejection;
    assert.ok(settled.status === "rejected");
    const reason: unknown = settled.reason;
    assert.ok(reason instanceof Error);
    expect(reason.message).toContain("cancel discovery");
    await expect.poll(() => closed).toBe(true);
    expect(f.requests).toHaveLength(1);
  });

  it.each(entries)("preserves null structured content through %s", async (entry) => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      sendResult(e, { resultType: "complete", content: [], structuredContent: null });
      return true;
    });
    const { state } = await f.connect({ requestTimeoutMs: 500.5 });
    const output = await invokeEcho(state, entry);
    expect(output.ok, JSON.stringify(output)).toBe(true);
    expect(output.content).toEqual([{ type: "text", text: "null" }]);
    expect(z.string().parse(output.details["resultRef"]).length).toBeGreaterThan(0);
  });

  it.each(paginationCases)(
    "discovers complete paginated catalogs for $label",
    async ({ pages, reusedCursor }) => {
      let served = 0;
      const f = await createHttpFixture((e) => {
        if (e.body.method !== "tools/list") {
          return;
        }
        const page = reusedCursor ? served : Number(e.body.params.cursor ?? 0);
        served++;
        sendResult(e, {
          resultType: "complete",
          tools: [{ ...defaultTool, name: `tool-${page}` }],
          ...(page < pages - 1 ? { nextCursor: reusedCursor ? "opaque" : String(page + 1) } : {}),
        });
        return true;
      });
      const { connection } = await f.connect();
      expect(connection.tools).toHaveLength(pages);
      expect(requireValue(connection.tools[0]).name).toBe("tool-0");
      expect(requireValue(connection.tools.at(-1)).name).toBe(`tool-${pages - 1}`);
      expect(served).toBe(pages);
    },
  );

  it("rejects a never-ending changing catalog instead of publishing a partial list", async () => {
    let pages = 0;
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      pages++;
      if (pages > 1024) {
        sendRpcError(e, -32603);
        return true;
      }
      sendResult(e, {
        resultType: "complete",
        tools: [{ ...defaultTool, name: `tool-${pages}` }],
        nextCursor: "opaque",
      });
      return true;
    });
    await expect(f.connect()).rejects.toMatchObject({ code: SdkErrorCode.ListPaginationExceeded });
    expect(pages).toBe(1024);
    expect(f.manager.getConnection("local")).toBeUndefined();
  });
});
