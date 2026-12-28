import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { text as readStreamText } from "node:stream/consumers";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SdkErrorCode } from "@modelcontextprotocol/client";
import {
  CallToolRequestParamsSchema,
  JSONObjectSchema,
  JSONRPCRequestSchema,
} from "@modelcontextprotocol/core";
import { z } from "zod";
import { McpServerManager } from "../server-manager.ts";
import { executeCall } from "../proxy-modes.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import type { McpExtensionState } from "../state.ts";
import type { McpToolCallEvent, ServerEntry } from "../types.ts";
import { SERVER_STREAM_RESULT_PATCH_METHOD } from "../ui-stream-types.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

const cleanups: Array<() => Promise<void>> = [];

function requireValue<T>(value: T | undefined | null): T {
  assert.ok(value !== undefined && value !== null, "Expected the fixture to produce this value");
  return value;
}

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups.length = 0;
});

const wireRequestSchema = JSONRPCRequestSchema.partial().extend({
  params: CallToolRequestParamsSchema.partial()
    .extend({
      arguments: JSONObjectSchema.default({}),
      requestState: z.string().optional(),
      cursor: z.string().optional(),
    })
    .default({ arguments: {} }),
});
type WireRequest = z.infer<typeof wireRequestSchema>;
type Exchange = { req: IncomingMessage; res: ServerResponse; body: WireRequest };
type HttpExchange = { req: IncomingMessage; res: ServerResponse; body: unknown };
const tool = {
  name: "echo",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {} },
};
const modern = {
  resultType: "complete",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: {} },
  instructions: "Local fixture instructions",
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "local-wire", version: "1" } },
};
function result({ res, body }: Exchange, payload: unknown, headers: OutgoingHttpHeaders = {}) {
  const response =
    body.method?.endsWith("/list") === true
      ? {
          ttlMs: 60_000,
          cacheScope: "private",
          ...z.record(z.string(), z.unknown()).parse(payload),
        }
      : payload;
  res
    .writeHead(200, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: response }));
}
function rpcError(
  { res, body }: Exchange,
  code: number,
  status = 200,
  id: WireRequest["id"] | null = body.id,
) {
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "fixture rejection" } }));
}
async function fixture(
  handler: (exchange: Exchange) => boolean | undefined | Promise<boolean | undefined> = () => false,
  routes: Record<string, (exchange: HttpExchange) => void> = {},
) {
  const requests: Exchange[] = [];
  const failures: unknown[] = [];
  let sessions = 0;
  const receive = async (req: IncomingMessage, res: ServerResponse) => {
    const data = await readStreamText(req);
    const body: unknown = data === "" ? {} : JSON.parse(data);
    const route = routes[req.url ?? ""];
    if (route !== undefined) {
      route({ req, res, body });
      return;
    }
    const exchange = { req, res, body: wireRequestSchema.parse(body) };
    requests.push(exchange);
    if ((await handler(exchange)) === true) {
      return;
    }
    serveDefault(exchange);
  };
  const serveDefault = (exchange: Exchange) => {
    const { req, res, body } = exchange;
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (body.method === "server/discover") {
      result(exchange, modern);
      return;
    }
    if (body.method === "initialize") {
      result(
        exchange,
        {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "legacy", version: "1" },
        },
        { "mcp-session-id": `session-${++sessions}` },
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (body.method === "tools/list") {
      result(exchange, { resultType: "complete", tools: [tool] });
      return;
    }
    if (body.method === "tools/call") {
      result(exchange, {
        resultType: "complete",
        content: [{ type: "text", text: "ok" }],
        structuredContent: body.params.arguments,
      });
      return;
    }
    rpcError(exchange, -32601);
  };
  const server = createServer((req, res) => {
    receive(req, res).catch((error: unknown) => {
      failures.push(error);
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fixture did not bind");
  }
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
    });
    expect(failures).toEqual([]);
  });
  const manager = new McpServerManager();
  cleanups.push(() => manager.closeAll());
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const calls = () => requests.filter((r) => r.body.method === "tools/call");
  const connect = async (options: ServerEntry = {}) => {
    const definition = { url, auth: false as const, requestTimeoutMs: 500, ...options };
    const connection = await manager.connect("local", definition);
    const state = createTestState({
      manager,
      config: { mcpServers: { local: definition }, settings: {} },
      toolMetadata: new Map([
        [
          "local",
          buildToolMetadata({
            tools: connection.tools,
            resources: [],
            definition,
            serverName: "local",
            prefix: "server",
          }).metadata,
        ],
      ]),
      failureTracker: new Map(),
      serverInstructions: new Map(),
      completedUiSessions: [],
    });
    return { connection, state };
  };
  return { manager, url, requests, calls, connect };
}

async function call(state: McpExtensionState, entry: string, signal?: AbortSignal) {
  const context = entry === "direct" ? await createTestExtensionContext() : undefined;
  if (context !== undefined) {
    cleanups.push(context.dispose);
  }
  const output =
    entry === "direct"
      ? await createDirectToolExecutor(
          () => state,
          () => null,
          {
            serverName: "local",
            originalName: "echo",
            prefixedName: "local_echo",
            description: "Echo",
          },
        )(
          "call-id",
          { value: "test" },
          signal,
          undefined,
          requireValue(context).runner.createToolContext("call-id", signal),
        )
      : await executeCall(state, { toolName: "mcp__local__echo", args: { value: "test" }, signal });
  return { ok: output.details.error === undefined, ...output };
}

describe("published SDK v2 over real local HTTP", () => {
  it("uses native discovery, wire metadata and nested dynamic parameter headers without legacy traffic", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      result(e, {
        resultType: "complete",
        tools: [
          {
            ...tool,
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
    const f = await fixture((e) => {
      if (e.body.method === "tools/list") {
        result(e, {
          resultType: "complete",
          tools: [
            {
              ...tool,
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
        rpcError(e, -32020, 400);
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
      const f = await fixture((e) => {
        if (e.req.url !== "/mcp") {
          return;
        }
        e.res.writeHead(status, { location: "/final" }).end();
        return true;
      });
      const { state } = await f.connect({ auth: "bearer", bearerToken: "redirect-fixture-token" });
      expect((await call(state, "proxy")).ok).toBe(true);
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
      const f = await fixture((e) => {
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
    const target = await fixture();
    const f = await fixture((e) => {
      e.res.writeHead(307, { location: target.url }).end();
      return true;
    });
    const credentials = { auth: "bearer" as const, bearerToken: "cross-origin-fixture-token" };
    await expect(f.connect(credentials)).rejects.toThrow(/Redirect.*not followed/i);
    expect(target.requests).toHaveLength(0);
    expect(f.requests.length).toBeGreaterThan(0);
    expect(f.requests.every((e) => e.req.method === "POST" && e.req.url === "/mcp")).toBe(true);
    const { state } = await f.connect({ ...credentials, url: target.url });
    expect((await call(state, "proxy")).ok).toBe(true);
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

  it.each([-32601, -32700, -32000, -32020, -32021])(
    "keeps native matched error %s fallback",
    async (code) => {
      const f = await fixture((e) => {
        if (e.body.method !== "server/discover") {
          return;
        }
        rpcError(e, code);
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

  it.each(["malformed", "http400"])("keeps native %s discovery fallback", async (mode) => {
    const f = await fixture((e) => {
      if (e.body.method !== "server/discover") {
        return;
      }
      if (mode === "malformed") {
        result(e, {});
      } else {
        e.res.writeHead(400).end("legacy endpoint");
      }
      return true;
    });
    expect((await f.connect()).connection.client.getProtocolEra()).toBe("legacy");
  });

  it("does not initialize a legacy session when the stateless revision is pinned", async () => {
    const f = await fixture((e) => {
      if (e.body.method === "server/discover") {
        rpcError(e, -32601);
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
    const f = await fixture((e) => {
      if (e.body.method !== "server/discover") {
        return;
      }
      rpcError(e, -32700, 200, null);
      return true;
    });
    await expect(f.connect()).rejects.toMatchObject({ code: SdkErrorCode.EraNegotiationFailed });
    expect(f.requests.map((r) => r.body.method)).toEqual(["server/discover"]);
    expect((await f.connect({ protocolVersion: "legacy" })).connection.status).toBe("connected");
    expect(f.requests.filter((r) => r.body.method === "initialize")).toHaveLength(1);
  });

  it.each([401, 403, 500, "network"] as const)(
    "never chooses SSE or legacy for discovery %s",
    async (failure) => {
      const f = await fixture((e) => {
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
    let received: () => void;
    const arrived = new Promise<void>((resolve) => {
      received = resolve;
    });
    const f = await fixture((e) => {
      if (e.body.method !== "server/discover") {
        return;
      }
      received();
      return true;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcome = Promise.allSettled([f.connect({ requestTimeoutMs: 35 })]);
      await arrived;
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

  it.each(["direct", "proxy"])(
    "uses one same-client fresh transport retry through %s",
    async (entry) => {
      const f = await fixture((e) => {
        if (e.body.method === "tools/call" && f.calls().length === 1) {
          e.req.socket.destroy();
          return true;
        }
        return;
      });
      const { state, connection } = await f.connect({ retryOnTransportFailure: true });
      const output = await call(state, entry);
      expect(output.ok).toBe(true);
      expect(f.manager.getConnection("local")?.client).toBe(connection.client);
      expect(f.calls()).toHaveLength(2);
      expect(requireValue(f.calls()[0]).body.id).not.toBe(requireValue(f.calls()[1]).body.id);
      expect(f.requests.filter((r) => r.body.method === "server/discover")).toHaveLength(1);
      expect(f.manager.inFlightCount(connection)).toBe(0);
    },
  );

  it.each(["direct", "proxy"])("retries partial SSE body loss once through %s", async (entry) => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call" || f.calls().length > 1) {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(": started\n\n");
      setTimeout(() => e.res.destroy(), 20);
      return true;
    });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    const started = performance.now();
    const output = await call(state, entry);
    expect(
      output.ok,
      JSON.stringify({
        output,
        calls: f.calls().map((c) => c.body.id),
        elapsedMs: performance.now() - started,
      }),
    ).toBe(true);
    expect(f.calls()).toHaveLength(2);
    expect(requireValue(f.calls()[0]).body.id).not.toBe(requireValue(f.calls()[1]).body.id);
    expect(f.manager.getConnection("local")?.client).toBe(connection.client);
    expect(f.requests.filter((r) => r.body.method === "server/discover")).toHaveLength(1);
    expect(f.manager.inFlightCount(connection)).toBe(0);
  });

  it.each(
    ["direct", "proxy"].flatMap((entry) =>
      ["sse", "json", "timeout", "http500-timeout", "legacy-timeout"].map((failure) => ({
        entry,
        failure,
      })),
    ),
  )(
    "reconciles a committed mutation after $failure response loss through $entry without replay",
    async ({ entry, failure }) => {
      const receipts = new Map<string, unknown>();
      let mutations = 0;
      const f = await fixture((e) => {
        if (e.body.method === "tools/list") {
          result(e, {
            resultType: "complete",
            tools: [
              {
                name: "echo",
                inputSchema: tool.inputSchema,
                annotations: { readOnlyHint: false, idempotentHint: false },
              },
              { ...tool, name: "readback" },
            ],
          });
          return true;
        }
        if (e.body.method !== "tools/call") {
          return;
        }
        if (e.body.params.name === "readback") {
          result(e, {
            resultType: "complete",
            content: [],
            structuredContent: receipts.get(z.string().parse(e.body.params.arguments.value)),
          });
        } else {
          mutations++;
          receipts.set(z.string().parse(e.body.params.arguments.value), {
            id: "original-resource",
            version: mutations,
          });
          if (failure.endsWith("timeout")) {
            if (failure === "http500-timeout") {
              e.res.writeHead(500, { "content-type": "text/plain" });
              e.res.write("Internal error after committing");
            } else {
              setTimeout(() => result(e, { resultType: "complete", content: [] }), 160);
            }
          } else {
            e.res.writeHead(200, {
              "content-type": failure === "json" ? "application/json" : "text/event-stream",
            });
            e.res.write(
              failure === "json"
                ? `{"jsonrpc":"2.0","id":${requireValue(e.body.id)},"result":`
                : ": committed\n\n",
            );
            setTimeout(() => e.res.destroy(), 20);
          }
        }
        return true;
      });
      const { state } = await f.connect({
        retryOnTransportFailure: true,
        requestTimeoutMs: 80,
        ...(failure === "legacy-timeout" ? { protocolVersion: "legacy" as const } : {}),
      });
      const captured: McpToolCallEvent[] = [];
      if (!failure.endsWith("timeout")) {
        state.onToolCall = async (event) => {
          captured.push(event);
        };
      }
      const output = await call(state, entry);
      expect(mutations).toBe(1);
      expect(output.details.error).toBe("ambiguous_outcome");
      expect(output.details.message).toContain("Read back the original operation");
      expect(output.details.recovery).toMatchObject({ action: "readback" });
      expect(
        captured.map((event) => ({
          phase: event.phase,
          args: event.args,
          hasError: "error" in event && event.error instanceof Error,
        })),
      ).toEqual(
        failure.endsWith("timeout")
          ? []
          : [
              { phase: "before", args: { value: "test" }, hasError: false },
              { phase: "after", args: { value: "test" }, hasError: true },
            ],
      );
      const readback = await executeCall(state, {
        toolName: "mcp__local__readback",
        args: { value: "test" },
      });
      expect(readback.details.mcpResult).toMatchObject({
        structuredContent: { id: "original-resource", version: 1 },
      });
      expect(mutations).toBe(1);
    },
  );

  it("does not replay a lost JSON body even for a replay-safe tool", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "application/json" });
      e.res.write(`{"jsonrpc":"2.0","id":${requireValue(e.body.id)},"result":`);
      setTimeout(() => e.res.destroy(), 20);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    const output = await call(state, "proxy");
    expect(output.details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { action: "readback" },
    });
    expect(f.calls()).toHaveLength(1);
  });

  it("does not report an unknown outcome when a rejected call times out refreshing its catalog", async () => {
    let lists = 0;
    let received: () => void;
    const arrived = new Promise<void>((resolve) => {
      received = resolve;
    });
    const f = await fixture((e) => {
      if (e.body.method === "tools/list" && ++lists > 1) {
        received();
        return true;
      }
      if (e.body.method !== "tools/call") {
        return;
      }
      rpcError(e, -32020, 400);
      return true;
    });
    const { state, connection } = await f.connect({
      requestTimeoutMs: 10_000,
      retryOnTransportFailure: true,
    });
    connection.definition.requestTimeoutMs = 2_000;
    const pending = call(state, "proxy");
    expect(await Promise.race([arrived.then(() => true), pending.then(() => false)])).toBe(true);
    const output = await pending;
    expect(output.details.error).toBe("call_failed");
    expect(output.details.message).toContain("fixture rejection");
    expect(lists).toBe(2);
    expect(f.calls()).toHaveLength(2);
  }, 15_000);

  it.each([
    undefined,
    {},
    { readOnlyHint: false },
    { idempotentHint: true },
    { readOnlyHint: true },
  ])("uses only explicit replay-safe annotations for transport retry: %j", async (annotations) => {
    const f = await fixture((e) => {
      if (e.body.method === "tools/list") {
        result(e, {
          resultType: "complete",
          tools: [{ name: "echo", inputSchema: tool.inputSchema, annotations }],
        });
        return true;
      }
      if (e.body.method === "tools/call" && f.calls().length === 1) {
        e.req.socket.destroy();
        return true;
      }
      return;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    // A frozen direct tool can still have old read-only hints; live hints win.
    const context = await createTestExtensionContext();
    cleanups.push(context.dispose);
    const output = await createDirectToolExecutor(
      () => state,
      () => null,
      {
        serverName: "local",
        originalName: "echo",
        prefixedName: "local_echo",
        description: "Echo",
        annotations: { readOnlyHint: true },
      },
    )(
      "outer-id",
      { secret: "not-in-error-text" },
      undefined,
      undefined,
      context.runner.createToolContext("outer-id", state.owner.signal),
    );
    const safe = annotations?.readOnlyHint === true || annotations?.idempotentHint === true;
    expect(f.calls()).toHaveLength(safe ? 2 : 1);
    expect(output.details.error).toBe(safe ? undefined : "ambiguous_outcome");
    const recovery: unknown = expect.objectContaining({
      server: "local",
      tool: "echo",
      toolCallId: "outer-id",
      action: "readback",
    });
    expect(output.details.recovery).toEqual(safe ? undefined : recovery);
    expect(safe || !JSON.stringify(output).includes("not-in-error-text")).toBe(true);
  });

  it.each([undefined, false])(
    "does not retry unless opted in (%s)",
    async (retryOnTransportFailure) => {
      const f = await fixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        e.req.socket.destroy();
        return true;
      });
      const { state } = await f.connect(
        retryOnTransportFailure !== undefined ? { retryOnTransportFailure } : {},
      );
      expect((await call(state, "proxy")).ok).toBe(false);
      expect(f.calls()).toHaveLength(1);
    },
  );

  it.each([undefined, false])(
    "settles partial SSE loss without retry when disabled (%s)",
    async (retryOnTransportFailure) => {
      const f = await fixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write(": started\n\n");
        setTimeout(() => e.res.destroy(), 20);
        return true;
      });
      const { state } = await f.connect(
        retryOnTransportFailure !== undefined ? { retryOnTransportFailure } : {},
      );
      const output = await call(state, "proxy");
      expect(output.ok).toBe(false);
      expect(output.details.message).not.toMatch(/timeout|timed out/i);
      expect(f.calls()).toHaveLength(1);
    },
  );

  it.each(["network", "http503", "sse"])("stops after the second %s failure", async (failure) => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      if (failure === "sse") {
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write(": started\n\n");
        setTimeout(() => e.res.destroy(), 20);
      } else if (failure === "network") {
        e.req.socket.destroy();
      } else {
        e.res.writeHead(503).end("service unavailable");
      }
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    const output = await call(state, "proxy");
    expect(output.ok).toBe(false);
    expect(output.details.message).not.toMatch(/timeout|timed out/i);
    expect(f.calls()).toHaveLength(2);
  });

  it.each(["plain", "json"])("retries a tool HTTP503 %s response once", async (body) => {
    const f = await fixture((e) => {
      if (e.body.method === "tools/call" && f.calls().length === 1) {
        e.res
          .writeHead(503)
          .end(body === "plain" ? "service unavailable" : JSON.stringify({ error: "unavailable" }));
        return true;
      }
      return;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    expect((await call(state, "proxy")).ok).toBe(true);
    expect(f.calls()).toHaveLength(2);
    expect(new Set(f.calls().map((c) => c.body.id)).size).toBe(2);
  });

  it.each([
    "protocol",
    "http401",
    "http403",
    "http503-rpc",
    "http503-null-id",
    "tool",
    "invalid-json",
    "sse-protocol",
    "sse-tool",
  ])("does not retry %s errors", async (failure) => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      if (failure.startsWith("sse-")) {
        e.res.writeHead(200, { "content-type": "text/event-stream" }).end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: e.body.id,
            ...(failure === "sse-tool"
              ? { result: { resultType: "complete", isError: true, content: [] } }
              : { error: { code: -32602, message: "fixture rejection" } }),
          })}\n\n`,
        );
      } else if (failure === "http401" || failure === "http403") {
        e.res.writeHead(Number(failure.slice(4))).end("denied");
      } else if (failure === "tool") {
        result(e, { resultType: "complete", isError: true, content: [] });
      } else if (failure === "invalid-json") {
        e.res.writeHead(200, { "content-type": "application/json" }).end("not json");
      } else {
        rpcError(
          e,
          -32602,
          failure === "protocol" ? 200 : 503,
          failure === "http503-null-id" ? null : e.body.id,
        );
      }
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    expect((await call(state, "proxy")).ok).toBe(false);
    expect(f.calls()).toHaveLength(1);
  });

  it("preserves streaming cancellation and trace identity without a cancellation POST", async () => {
    let closed = false;
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(": waiting\n\n");
      e.res.on("close", () => {
        closed = true;
      });
      return true;
    });
    const directory = await mkdtemp(join(tmpdir(), "mcp-v2-trace-"));
    cleanups.unshift(() => rm(directory, { recursive: true, force: true }));
    f.manager.setTraceConfig({ enabled: true, file: join(directory, "trace.jsonl") });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    expect(connection.transport.hasPerRequestStream).toBe(true);
    const controller = new AbortController();
    const pending = call(state, "proxy", controller.signal);
    await expect.poll(() => f.calls().length).toBe(1);
    controller.abort(new Error("caller cancelled"));
    expect((await pending).details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { action: "readback" },
    });
    await expect.poll(() => closed).toBe(true);
    expect(f.calls()).toHaveLength(1);
    expect(
      f.requests.some((r) => r.body.method === "notifications/cancelled" || r.req.method === "GET"),
    ).toBe(false);
    await f.manager.closeAll();
    const trace = await readFile(join(directory, "trace.jsonl"), "utf8");
    expect(trace).toContain('"method":"tools/call"');
    expect(trace).not.toContain('"value":"test"');
  });

  it("settles and traces a pending SSE send on intentional manager shutdown without retry", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(": started\n\n");
      return true;
    });
    const directory = await mkdtemp(join(tmpdir(), "mcp-v2-close-trace-"));
    cleanups.unshift(() => rm(directory, { recursive: true, force: true }));
    const traceFile = join(directory, "trace.jsonl");
    f.manager.setTraceConfig({ enabled: true, file: traceFile });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    const send = connection.transport.send.bind(connection.transport);
    let settled = 0;
    connection.transport.send = (message, options) => {
      const pending = send(message, options);
      return "method" in message && message.method === "tools/call"
        ? pending.finally(() => {
            settled++;
          })
        : pending;
    };
    const pending = call(state, "proxy");
    await expect.poll(() => f.calls().length).toBe(1);
    await f.manager.closeAll();
    expect((await pending).details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { action: "readback" },
    });
    await expect.poll(() => settled).toBe(1);
    expect(f.calls()).toHaveLength(1);
    await expect.poll(() => readFile(traceFile, "utf8")).toContain('"method":"tools/call"');
    const events = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({ direction: z.string(), method: z.string().optional() })
          .loose()
          .parse(JSON.parse(line)),
      );
    expect(
      events.filter((e) => e.direction === "outbound" && e.method === "tools/call"),
    ).toMatchObject([{ id: requireValue(f.calls()[0]).body.id, status: "sent" }]);
  });

  it.each(["network", "sse"])(
    "keeps an absolute deadline across %s retry without reporting caller cancellation",
    async (failure) => {
      const f = await fixture(async (e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        if (f.calls().length === 1) {
          if (failure === "sse") {
            e.res.writeHead(200, { "content-type": "text/event-stream" });
            e.res.write(": started\n\n");
          }
          await delay(100);
          e.req.socket.destroy();
        }
        return true;
      });
      const { state } = await f.connect({ requestTimeoutMs: 160, retryOnTransportFailure: true });
      const started = performance.now();
      const output = await call(state, "proxy");
      expect(output.details).toMatchObject({
        error: "ambiguous_outcome",
        recovery: { action: "readback" },
      });
      expect(performance.now() - started).toBeLessThan(240);
      expect(f.calls()).toHaveLength(2);
    },
  );

  it.each(["open", "closed"])(
    "does not infer transport failure from a clean %s SSE stream",
    async (ending) => {
      const f = await fixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write(": waiting\n\n");
        if (ending === "closed") {
          setTimeout(() => e.res.end(), 10);
        }
        return true;
      });
      const { state } = await f.connect({ requestTimeoutMs: 40, retryOnTransportFailure: true });
      expect((await call(state, "proxy")).ok).toBe(false);
      expect(f.calls()).toHaveLength(1);
    },
  );

  it("does not stack modern retries after legacy session recovery", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(f.calls().length === 1 ? 404 : 503).end("session unavailable");
      return true;
    });
    const { state } = await f.connect({ protocolVersion: "legacy", retryOnTransportFailure: true });
    expect((await call(state, "proxy")).ok).toBe(false);
    expect(f.calls()).toHaveLength(2);
    expect(f.requests.filter((r) => r.body.method === "initialize")).toHaveLength(2);
  });

  it("delivers a chunked modern POST SSE result and adapter stream notifications", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: {
            streamToken: "stream",
            result: { content: [{ type: "text", text: "partial" }] },
          },
        })}\n\n`,
      );
      const frame = `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: e.body.id,
        result: { resultType: "complete", content: [{ type: "text", text: "streamed" }] },
      })}\n\n`;
      e.res.write(frame.slice(0, 30));
      setTimeout(() => e.res.end(frame.slice(30)), 5);
      return true;
    });
    const { state } = await f.connect();
    const patches: unknown[] = [];
    f.manager.registerUiStreamListener("stream", (_name, patch) => patches.push(patch));
    const output = await call(state, "proxy");
    expect(output.ok).toBe(true);
    expect(output.content).toEqual([{ type: "text", text: "streamed" }]);
    expect(patches).toEqual([
      { streamToken: "stream", result: { content: [{ type: "text", text: "partial" }] } },
    ]);
    expect(f.requests.every((r) => r.req.method === "POST")).toBe(true);
  });

  it.each([
    ["json", "end"],
    ["json", "destroy"],
    ["envelope", "end"],
    ["envelope", "destroy"],
  ])("does not retry malformed SSE %s followed by %s", async (invalid, ending) => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(
        `event: message\ndata: ${invalid === "json" ? "not json" : '{"unexpected":true}'}\n\n`,
      );
      setTimeout(() => (ending === "end" ? e.res.end() : e.res.destroy()), 20);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    const output = await call(state, "proxy");
    expect(output.ok).toBe(false);
    expect(output.details.message).not.toMatch(/timeout|timed out|terminated/i);
    expect(f.calls()).toHaveLength(1);
  });

  it("returns a complete result before EOF and keeps late stream notifications without replay", async function observesLateSseError() {
    let stream: ServerResponse | undefined;
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      stream = e.res;
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: e.body.id,
          result: { resultType: "complete", content: [{ type: "text", text: "complete" }] },
        })}\n\n`,
      );
      return true;
    });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    const patches: unknown[] = [];
    const errors: Error[] = [];
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- QX-010: the native MCP Client exposes only this error callback.
    connection.client.onerror = (error) => errors.push(error);
    f.manager.registerUiStreamListener("late", (_name, patch) => patches.push(patch));
    expect((await call(state, "proxy")).content).toEqual([{ type: "text", text: "complete" }]);
    requireValue(stream).write(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        method: SERVER_STREAM_RESULT_PATCH_METHOD,
        params: {
          streamToken: "late",
          result: { content: [{ type: "text", text: "after result" }] },
        },
      })}\n\n`,
    );
    await expect.poll(() => patches.length).toBe(1);
    requireValue(stream).destroy();
    await expect.poll(() => errors.length).toBe(1);
    expect(f.calls()).toHaveLength(1);
    expect(f.manager.inFlightCount(connection)).toBe(0);
  });

  it("does not interrupt or replay an accepted sibling while recovering partial SSE loss", async () => {
    let accepted: Exchange | undefined;
    let attempts = 0;
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      if (e.body.params.arguments.sibling === true) {
        accepted = e;
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write(": accepted\n\n");
        return true;
      }
      if (++attempts > 1) {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(": started\n\n");
      setTimeout(() => e.res.destroy(), 20);
      return true;
    });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    const sibling = executeCall(state, { toolName: "mcp__local__echo", args: { sibling: true } });
    await expect.poll(() => accepted !== undefined).toBe(true);
    expect((await call(state, "proxy")).ok).toBe(true);
    expect(requireValue(accepted).res.destroyed).toBe(false);
    requireValue(accepted).res.end(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: requireValue(accepted).body.id,
        result: { resultType: "complete", content: [{ type: "text", text: "sibling result" }] },
      })}\n\n`,
    );
    expect((await sibling).content).toEqual([{ type: "text", text: "sibling result" }]);
    expect(f.calls().filter((c) => c.body.params.arguments.sibling === true)).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(f.manager.getConnection("local")?.client).toBe(connection.client);
    expect(f.manager.inFlightCount(connection)).toBe(0);
  });

  it("does not attribute a nested catalog's lost response to the tool stream", async () => {
    let lists = 0;
    const f = await fixture((e) => {
      if (e.body.method === "tools/list" && ++lists > 1) {
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write(": catalog\n\n");
        setTimeout(() => e.res.destroy(), 20);
        return true;
      }
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: { streamToken: "catalog", result: { content: [] } },
        })}\n\n`,
      );
      setTimeout(() => e.res.end(), 60);
      return true;
    });
    const { state, connection } = await f.connect({
      retryOnTransportFailure: true,
      requestTimeoutMs: 150,
    });
    let catalog: Promise<unknown> | undefined;
    f.manager.registerUiStreamListener("catalog", () => {
      catalog = connection.client
        .listTools(undefined, { cacheMode: "refresh", timeout: 100 })
        .catch((error: unknown) => error);
    });
    expect((await call(state, "proxy")).ok).toBe(false);
    await catalog;
    expect(lists).toBe(2);
    expect(f.calls()).toHaveLength(1);
  });

  it.each(["end", "destroy"])("leaves native SSE resumption in charge after %s", async (ending) => {
    let id: WireRequest["id"];
    const f = await fixture((e) => {
      if (e.req.method === "GET") {
        e.res.writeHead(200, { "content-type": "text/event-stream" }).end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { resultType: "complete", content: [{ type: "text", text: "resumed" }] },
          })}\n\n`,
        );
        return true;
      }
      if (e.body.method !== "tools/call") {
        return;
      }
      id = e.body.id;
      e.res.writeHead(200, { "content-type": "text/event-stream" });
      e.res.write("id: resume-token\nretry: 1\ndata:\n\n");
      setTimeout(() => (ending === "end" ? e.res.end() : e.res.destroy()), 20);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    expect((await call(state, "proxy")).content).toEqual([{ type: "text", text: "resumed" }]);
    expect(f.calls()).toHaveLength(1);
    expect(f.requests.filter((r) => r.req.method === "GET")).toHaveLength(1);
    expect(
      requireValue(f.requests.find((request) => request.req.method === "GET")).req.headers[
        "last-event-id"
      ],
    ).toBe("resume-token");
  });

  it.each([401, 403])(
    "does not replace native resumption HTTP%s with a fresh tool POST",
    async (status) => {
      const f = await fixture((e) => {
        if (e.req.method === "GET") {
          e.res.writeHead(status).end("denied");
          return true;
        }
        if (e.body.method !== "tools/call") {
          return;
        }
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write("id: resume-token\nretry: 1\ndata:\n\n");
        setTimeout(() => e.res.destroy(), 20);
        return true;
      });
      const { state } = await f.connect({ retryOnTransportFailure: true });
      expect((await call(state, "proxy")).ok).toBe(false);
      expect(f.calls()).toHaveLength(1);
      expect(f.requests.some((r) => r.req.method === "GET")).toBe(true);
    },
  );

  it("refreshes modern catalogs through the native POST subscription and closes it on shutdown", async () => {
    let stream: ServerResponse | undefined;
    let subscriptionId: WireRequest["id"];
    let lists = 0;
    let closed = false;
    const f = await fixture((e) => {
      if (e.body.method === "server/discover") {
        result(e, { ...modern, capabilities: { tools: { listChanged: true } } });
        return true;
      }
      if (e.body.method === "subscriptions/listen") {
        stream = e.res;
        subscriptionId = e.body.id;
        e.res.writeHead(200, { "content-type": "text/event-stream" });
        e.res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/subscriptions/acknowledged",
            params: {
              _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
              notifications: { toolsListChanged: true },
            },
          })}\n\n`,
        );
        e.res.on("close", () => {
          closed = true;
        });
        return true;
      }
      if (e.body.method === "tools/list") {
        result(e, {
          resultType: "complete",
          tools: [{ ...tool, name: ++lists === 1 ? "before" : "after" }],
        });
        return true;
      }
      return;
    });
    const directory = await mkdtemp(join(tmpdir(), "mcp-v2-subscription-"));
    cleanups.unshift(() => rm(directory, { recursive: true, force: true }));
    f.manager.setTraceConfig({ enabled: true, file: join(directory, "trace.jsonl") });
    const { connection } = await f.connect();
    expect(requireValue(connection.tools[0]).name).toBe("before");
    requireValue(stream).write(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId } },
      })}\n\n`,
    );
    await expect.poll(() => requireValue(connection.tools[0]).name).toBe("after");
    expect(f.requests.filter((r) => r.body.method === "subscriptions/listen")).toHaveLength(1);
    expect(f.requests.some((r) => r.req.method === "GET")).toBe(false);
    await f.manager.closeAll();
    await expect.poll(() => closed).toBe(true);
  });

  it.each([false, true])(
    "preserves native multi-round-trip state across pacing without whole-flow timeout and enforces per-leg timeout (stallRetryLeg=%s)",
    async (stallRetryLeg) => {
      const timeline: Array<{ phase: string; elapsedMs: number }> = [];
      let started = 0;
      const mark = (phase: string) => {
        timeline.push({ phase, elapsedMs: performance.now() - started });
      };
      const f = await fixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        mark("tools/call");
        if (f.calls().length > 1) {
          return stallRetryLeg;
        }
        result(e, {
          resultType: "input_required",
          requestState: "opaque-state",
          inputRequests: {},
        });
        mark("input_required sent");
        return true;
      });
      // The SDK paces requestState-only legs by 250ms. requestTimeoutMs governs each wire leg
      // independently rather than aborting the multi-round-trip flow during client-side pacing.
      const { state } = await f.connect({ retryOnTransportFailure: true, requestTimeoutMs: 150 });
      started = performance.now();
      mark("call started");
      const output = await call(state, "proxy");
      mark("call settled");
      expect(
        output.ok,
        JSON.stringify({ output, timeline, calls: f.calls().map(({ body }) => body) }),
      ).toBe(!stallRetryLeg);
      const timeoutMessage: unknown = expect.stringMatching(/timeout|timed out/i);
      expect({ error: output.details.error, message: output.details.message }).toEqual(
        stallRetryLeg
          ? { error: "ambiguous_outcome", message: timeoutMessage }
          : { error: undefined, message: undefined },
      );
      expect(f.calls()).toHaveLength(2);
      expect(new Set(f.calls().map((request) => request.body.id)).size).toBe(2);
      expect(f.calls().map((request) => request.body.params.requestState)).toEqual([
        undefined,
        "opaque-state",
      ]);
    },
  );

  it.each([404, 405, 406, 415])(
    "connects deprecated SSE only after HTTP%s endpoint rejection",
    async (status) => {
      let stream: ServerResponse | undefined;
      let stall = false;
      const f = await fixture((e) => {
        if (e.req.url === "/mcp" && e.req.method === "POST") {
          e.res.writeHead(status).end();
          return true;
        }
        if (e.req.url === "/mcp" && e.req.method === "GET") {
          stream = e.res;
          e.res.writeHead(200, { "content-type": "text/event-stream" });
          e.res.write("event: endpoint\ndata: /messages\n\n");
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
            payload = { tools: [tool] };
          }
          requireValue(stream).write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: e.body.id, result: payload })}\n\n`,
          );
        }
        e.res.writeHead(202).end();
        return true;
      });
      const { state, connection } = await f.connect();
      expect(connection.client.getProtocolEra()).toBe("legacy");
      expect((await call(state, "proxy")).ok).toBe(true);
      expect(f.requests.filter((r) => r.req.method === "GET")).toHaveLength(1);
      expect(
        f.requests.filter((r) => r.req.url === "/messages" && r.body.method === "initialize"),
      ).toHaveLength(1);
      stall = true;
      connection.definition.requestTimeoutMs = 80;
      expect((await call(state, "proxy")).details).toMatchObject({
        error: "ambiguous_outcome",
        recovery: { action: "readback" },
      });
      expect(f.calls()).toHaveLength(2);
    },
  );

  it.each([
    { auth: "oauth" as const, label: "OAuth" },
    { auth: false as const, label: "configured" },
  ])(
    "aborts a legacy $label tool POST on timeout while delivering notifications/cancelled",
    async ({ auth }) => {
      let heldResponse: ServerResponse | undefined;
      let heldClosed = false;
      let cancelledRequests = 0;
      const f = await fixture((e) => {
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
    const f = await fixture((e) => {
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

  it.each(["direct", "proxy"])("preserves null structured content through %s", async (entry) => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      result(e, { resultType: "complete", content: [], structuredContent: null });
      return true;
    });
    const { state } = await f.connect({ requestTimeoutMs: 500.5 });
    const output = await call(state, entry);
    expect(output.ok, JSON.stringify(output)).toBe(true);
    expect(output.content).toEqual([{ type: "text", text: "null" }]);
    expect(z.string().parse(output.details.resultRef).length).toBeGreaterThan(0);
  });

  it("discovers every tool when changing catalog pages reuse the same cursor", async () => {
    let page = 0;
    const f = await fixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      result(e, {
        resultType: "complete",
        tools: [{ ...tool, name: `tool-${page}` }],
        ...(page < 2 ? { nextCursor: "opaque" } : {}),
      });
      page++;
      return true;
    });
    expect((await f.connect()).connection.tools.map((item) => item.name)).toEqual([
      "tool-0",
      "tool-1",
      "tool-2",
    ]);
    expect(page).toBe(3);
  });

  it("preserves catalogs longer than the native default 64-page cap", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      const page = Number(e.body.params.cursor ?? 0);
      result(e, {
        resultType: "complete",
        tools: [{ ...tool, name: `tool-${page}` }],
        ...(page < 65 ? { nextCursor: String(page + 1) } : {}),
      });
      return true;
    });
    expect((await f.connect()).connection.tools).toHaveLength(66);
  });

  it("rejects a never-ending changing catalog instead of publishing a partial list", async () => {
    let pages = 0;
    const f = await fixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      pages++;
      if (pages > 1024) {
        rpcError(e, -32603);
        return true;
      }
      result(e, {
        resultType: "complete",
        tools: [{ ...tool, name: `tool-${pages}` }],
        nextCursor: "opaque",
      });
      return true;
    });
    await expect(f.connect()).rejects.toMatchObject({ code: SdkErrorCode.ListPaginationExceeded });
    expect(pages).toBe(1024);
    expect(f.manager.getConnection("local")).toBeUndefined();
  });
});
