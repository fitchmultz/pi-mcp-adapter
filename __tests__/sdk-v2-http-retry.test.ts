import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { makeTempDir } from "./fixtures/temp-dir.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeCall } from "../proxy-modes.ts";
import type { McpToolCallEvent, ServerEntry } from "../types.ts";
import {
  createHttpFixture,
  defaultTool,
  invokeEcho,
  requireValue,
  sendResult,
  sendRpcError,
  sseMessageFrame,
  startSse,
  type Exchange,
} from "./sdk-v2-http-harness.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

type RetryFailure = "network" | "sse" | "http503-plain" | "http503-json";
type MutationFailure = "sse" | "json" | "timeout" | "http500-timeout" | "legacy-timeout";

const retryCases: ReadonlyArray<{
  readonly entry: "direct" | "proxy";
  readonly failure: RetryFailure;
}> = [
  { entry: "direct", failure: "network" },
  { entry: "proxy", failure: "network" },
  { entry: "proxy", failure: "sse" },
  { entry: "proxy", failure: "http503-plain" },
  { entry: "proxy", failure: "http503-json" },
];

const mutationCases: ReadonlyArray<{
  readonly entry: "direct" | "proxy";
  readonly failure: MutationFailure;
}> = [
  { entry: "direct", failure: "sse" },
  { entry: "proxy", failure: "sse" },
  { entry: "proxy", failure: "json" },
  { entry: "proxy", failure: "timeout" },
  { entry: "proxy", failure: "http500-timeout" },
  { entry: "proxy", failure: "legacy-timeout" },
];

const optOutCases: ReadonlyArray<{
  readonly failure: "network" | "sse";
  readonly retryOnTransportFailure: false | undefined;
}> = [
  { failure: "network", retryOnTransportFailure: undefined },
  { failure: "network", retryOnTransportFailure: false },
  { failure: "sse", retryOnTransportFailure: undefined },
  { failure: "sse", retryOnTransportFailure: false },
];

const repeatFailureCases: ReadonlyArray<"network" | "http503-plain" | "sse"> = [
  "network",
  "http503-plain",
  "sse",
];

function applyTransientFailure(exchange: Exchange, failure: RetryFailure): void {
  if (failure === "network") {
    exchange.req.socket.destroy();
  } else if (failure === "sse") {
    startSse(exchange.res, ": started\n\n");
    setTimeout(() => exchange.res.destroy(), 20);
  } else {
    exchange.res
      .writeHead(503)
      .end(
        failure === "http503-plain"
          ? "service unavailable"
          : JSON.stringify({ error: "unavailable" }),
      );
  }
}

function applyMutationFailure(exchange: Exchange, failure: MutationFailure): void {
  if (failure === "http500-timeout") {
    exchange.res.writeHead(500, { "content-type": "text/plain" });
    exchange.res.write("Internal error after committing");
    return;
  }
  if (failure === "timeout" || failure === "legacy-timeout") {
    setTimeout(() => sendResult(exchange, { resultType: "complete", content: [] }), 160);
    return;
  }
  exchange.res.writeHead(200, {
    "content-type": failure === "json" ? "application/json" : "text/event-stream",
  });
  exchange.res.write(
    failure === "json"
      ? `{"jsonrpc":"2.0","id":${requireValue(exchange.body.id)},"result":`
      : ": committed\n\n",
  );
  setTimeout(() => exchange.res.destroy(), 20);
}

describe("published SDK v2 transport retry and cancellation over local HTTP", () => {
  it.each(retryCases)(
    "uses one same-client fresh transport retry for $failure through $entry",
    async ({ entry, failure }) => {
      const f = await createHttpFixture((e) => {
        if (e.body.method === "tools/call" && f.calls().length === 1) {
          applyTransientFailure(e, failure);
          return true;
        }
        return;
      });
      const { state, connection } = await f.connect({ retryOnTransportFailure: true });
      const started = performance.now();
      const output = await invokeEcho(state, entry);
      expect(
        output.ok,
        JSON.stringify({
          output,
          calls: f.calls().map((c) => c.body.id),
          elapsedMs: performance.now() - started,
        }),
      ).toBe(true);
      expect(f.manager.getConnection("local")?.client).toBe(connection.client);
      expect(f.calls()).toHaveLength(2);
      expect(requireValue(f.calls()[0]).body.id).not.toBe(requireValue(f.calls()[1]).body.id);
      expect(f.requests.filter((r) => r.body.method === "server/discover")).toHaveLength(1);
      expect(f.manager.inFlightCount(connection)).toBe(0);
    },
  );

  it.each(mutationCases)(
    "reconciles a committed mutation after $failure response loss through $entry without replay",
    async ({ entry, failure }) => {
      const receipts = new Map<string, unknown>();
      let mutations = 0;
      const f = await createHttpFixture((e) => {
        if (e.body.method === "tools/list") {
          sendResult(e, {
            resultType: "complete",
            tools: [
              {
                name: "echo",
                inputSchema: defaultTool.inputSchema,
                annotations: { readOnlyHint: false, idempotentHint: false },
              },
              { ...defaultTool, name: "readback" },
            ],
          });
          return true;
        }
        if (e.body.method !== "tools/call") {
          return;
        }
        const value = z.string().parse(e.body.params.arguments["value"]);
        if (e.body.params.name === "readback") {
          sendResult(e, {
            resultType: "complete",
            content: [],
            structuredContent: receipts.get(value),
          });
        } else {
          mutations++;
          receipts.set(value, { id: "original-resource", version: mutations });
          applyMutationFailure(e, failure);
        }
        return true;
      });
      const connectOptions: ServerEntry = {
        retryOnTransportFailure: true,
        requestTimeoutMs: 80,
      };
      if (failure === "legacy-timeout") {
        connectOptions.protocolVersion = "legacy";
      }
      const { state } = await f.connect(connectOptions);
      const captured: McpToolCallEvent[] = [];
      if (!failure.endsWith("timeout")) {
        state.onToolCall = async (event) => {
          captured.push(event);
        };
      }
      const output = await invokeEcho(state, entry);
      expect(mutations).toBe(1);
      expect(output.details["error"]).toBe("ambiguous_outcome");
      expect(output.details["message"]).toContain("Read back the original operation");
      expect(output.details["recovery"]).toMatchObject({ action: "readback" });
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
      expect(readback.details["mcpResult"]).toMatchObject({
        structuredContent: { id: "original-resource", version: 1 },
      });
      expect(mutations).toBe(1);
    },
  );

  it("does not replay a lost JSON body even for a replay-safe tool", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(200, { "content-type": "application/json" });
      e.res.write(`{"jsonrpc":"2.0","id":${requireValue(e.body.id)},"result":`);
      setTimeout(() => e.res.destroy(), 20);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    const output = await invokeEcho(state, "proxy");
    expect(output.details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { action: "readback" },
    });
    expect(f.calls()).toHaveLength(1);
  });

  it("does not report an unknown outcome when a rejected call times out refreshing its catalog", async () => {
    let lists = 0;
    const arrived = Promise.withResolvers<undefined>();
    const f = await createHttpFixture((e) => {
      if (e.body.method === "tools/list" && ++lists > 1) {
        arrived.resolve(undefined);
        return true;
      }
      if (e.body.method !== "tools/call") {
        return;
      }
      sendRpcError(e, -32020, 400);
      return true;
    });
    const { state, connection } = await f.connect({
      requestTimeoutMs: 10_000,
      retryOnTransportFailure: true,
    });
    connection.definition.requestTimeoutMs = 2_000;
    const pending = invokeEcho(state, "proxy");
    expect(await Promise.race([arrived.promise.then(() => true), pending.then(() => false)])).toBe(
      true,
    );
    const output = await pending;
    expect(output.details["error"]).toBe("call_failed");
    expect(output.details["message"]).toContain("fixture rejection");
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
    const f = await createHttpFixture((e) => {
      if (e.body.method === "tools/list") {
        sendResult(e, {
          resultType: "complete",
          tools: [{ name: "echo", inputSchema: defaultTool.inputSchema, annotations }],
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
    onTestFinished(() => context.dispose());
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
    expect(output.details["error"]).toBe(safe ? undefined : "ambiguous_outcome");
    const recovery: unknown = expect.objectContaining({
      server: "local",
      tool: "echo",
      toolCallId: "outer-id",
      action: "readback",
    });
    expect(output.details["recovery"]).toEqual(safe ? undefined : recovery);
    expect(safe || !JSON.stringify(output).includes("not-in-error-text")).toBe(true);
  });

  it.each(optOutCases)(
    "does not retry $failure without opt-in ($retryOnTransportFailure)",
    async ({ failure, retryOnTransportFailure }) => {
      const f = await createHttpFixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        applyTransientFailure(e, failure);
        return true;
      });
      const { state } = await f.connect(
        retryOnTransportFailure !== undefined ? { retryOnTransportFailure } : {},
      );
      const output = await invokeEcho(state, "proxy");
      expect(output.ok).toBe(false);
      expect(output.details["message"]).not.toMatch(/timeout|timed out/i);
      expect(f.calls()).toHaveLength(1);
    },
  );

  it.each(repeatFailureCases)("stops after the second %s failure", async (failure) => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      applyTransientFailure(e, failure);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    const output = await invokeEcho(state, "proxy");
    expect(output.ok).toBe(false);
    expect(output.details["message"]).not.toMatch(/timeout|timed out/i);
    expect(f.calls()).toHaveLength(2);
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
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      if (failure.startsWith("sse-")) {
        e.res.writeHead(200, { "content-type": "text/event-stream" }).end(
          sseMessageFrame({
            jsonrpc: "2.0",
            id: e.body.id,
            ...(failure === "sse-tool"
              ? { result: { resultType: "complete", isError: true, content: [] } }
              : { error: { code: -32602, message: "fixture rejection" } }),
          }),
        );
      } else if (failure === "http401" || failure === "http403") {
        e.res.writeHead(Number(failure.slice(4))).end("denied");
      } else if (failure === "tool") {
        sendResult(e, { resultType: "complete", isError: true, content: [] });
      } else if (failure === "invalid-json") {
        e.res.writeHead(200, { "content-type": "application/json" }).end("not json");
      } else {
        sendRpcError(
          e,
          -32602,
          failure === "protocol" ? 200 : 503,
          failure === "http503-null-id" ? null : e.body.id,
        );
      }
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    expect((await invokeEcho(state, "proxy")).ok).toBe(false);
    expect(f.calls()).toHaveLength(1);
  });

  it("preserves streaming cancellation and trace identity without a cancellation POST", async () => {
    const directory = await makeTempDir("mcp-v2-trace-");
    let closed = false;
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      startSse(e.res, ": waiting\n\n");
      e.res.on("close", () => {
        closed = true;
      });
      return true;
    });
    f.manager.setTraceConfig({ enabled: true, file: join(directory, "trace.jsonl") });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    expect(connection.transport.hasPerRequestStream).toBe(true);
    const controller = new AbortController();
    const pending = invokeEcho(state, "proxy", controller.signal);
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
    const directory = await makeTempDir("mcp-v2-close-trace-");
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      startSse(e.res, ": started\n\n");
      return true;
    });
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
    const pending = invokeEcho(state, "proxy");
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
      const f = await createHttpFixture(async (e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        if (f.calls().length === 1) {
          if (failure === "sse") {
            startSse(e.res, ": started\n\n");
          }
          await delay(100);
          e.req.socket.destroy();
        }
        return true;
      });
      const { state } = await f.connect({ requestTimeoutMs: 160, retryOnTransportFailure: true });
      const started = performance.now();
      const output = await invokeEcho(state, "proxy");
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
      const f = await createHttpFixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        startSse(e.res, ": waiting\n\n");
        if (ending === "closed") {
          setTimeout(() => e.res.end(), 10);
        }
        return true;
      });
      const { state } = await f.connect({ requestTimeoutMs: 40, retryOnTransportFailure: true });
      expect((await invokeEcho(state, "proxy")).ok).toBe(false);
      expect(f.calls()).toHaveLength(1);
    },
  );

  it("does not stack modern retries after legacy session recovery", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      e.res.writeHead(f.calls().length === 1 ? 404 : 503).end("session unavailable");
      return true;
    });
    const { state } = await f.connect({ protocolVersion: "legacy", retryOnTransportFailure: true });
    expect((await invokeEcho(state, "proxy")).ok).toBe(false);
    expect(f.calls()).toHaveLength(2);
    expect(f.requests.filter((r) => r.body.method === "initialize")).toHaveLength(2);
  });
});
