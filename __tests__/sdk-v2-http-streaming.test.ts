import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "./fixtures/temp-dir.ts";
import { executeCall } from "../proxy-modes.ts";
import { SERVER_STREAM_RESULT_PATCH_METHOD } from "../ui-stream-types.ts";
import {
  createHttpFixture,
  defaultTool,
  invokeEcho,
  modernDiscovery,
  requireValue,
  sendResult,
  sseMessageFrame,
  startSse,
  type Exchange,
  type WireRequest,
} from "./sdk-v2-http-harness.ts";

describe("published SDK v2 SSE streaming, resumption and subscriptions over local HTTP", () => {
  it("delivers a chunked modern POST SSE result and adapter stream notifications", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      startSse(
        e.res,
        sseMessageFrame({
          jsonrpc: "2.0",
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: {
            streamToken: "stream",
            result: { content: [{ type: "text", text: "partial" }] },
          },
        }),
      );
      const frame = sseMessageFrame({
        jsonrpc: "2.0",
        id: e.body.id,
        result: { resultType: "complete", content: [{ type: "text", text: "streamed" }] },
      });
      e.res.write(frame.slice(0, 30));
      setTimeout(() => e.res.end(frame.slice(30)), 5);
      return true;
    });
    const { state } = await f.connect();
    const patches: unknown[] = [];
    f.manager.registerUiStreamListener("stream", (_name, patch) => patches.push(patch));
    const output = await invokeEcho(state, "proxy");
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
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      startSse(
        e.res,
        `event: message\ndata: ${invalid === "json" ? "not json" : '{"unexpected":true}'}\n\n`,
      );
      setTimeout(() => (ending === "end" ? e.res.end() : e.res.destroy()), 20);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    const output = await invokeEcho(state, "proxy");
    expect(output.ok).toBe(false);
    expect(output.details["message"]).not.toMatch(/timeout|timed out|terminated/i);
    expect(f.calls()).toHaveLength(1);
  });

  it("returns a complete result before EOF and keeps late stream notifications without replay", async function observesLateSseError() {
    let stream: ServerResponse | undefined;
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      stream = e.res;
      startSse(
        e.res,
        sseMessageFrame({
          jsonrpc: "2.0",
          id: e.body.id,
          result: { resultType: "complete", content: [{ type: "text", text: "complete" }] },
        }),
      );
      return true;
    });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    const patches: unknown[] = [];
    const errors: Error[] = [];
    connection.client.onerror = (error) => errors.push(error);
    f.manager.registerUiStreamListener("late", (_name, patch) => patches.push(patch));
    expect((await invokeEcho(state, "proxy")).content).toEqual([
      { type: "text", text: "complete" },
    ]);
    requireValue(stream).write(
      sseMessageFrame({
        jsonrpc: "2.0",
        method: SERVER_STREAM_RESULT_PATCH_METHOD,
        params: {
          streamToken: "late",
          result: { content: [{ type: "text", text: "after result" }] },
        },
      }),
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
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/call") {
        return;
      }
      if (e.body.params.arguments["sibling"] === true) {
        accepted = e;
        startSse(e.res, ": accepted\n\n");
        return true;
      }
      if (++attempts > 1) {
        return;
      }
      startSse(e.res, ": started\n\n");
      setTimeout(() => e.res.destroy(), 20);
      return true;
    });
    const { state, connection } = await f.connect({ retryOnTransportFailure: true });
    const sibling = executeCall(state, { toolName: "mcp__local__echo", args: { sibling: true } });
    await expect.poll(() => accepted !== undefined).toBe(true);
    expect((await invokeEcho(state, "proxy")).ok).toBe(true);
    expect(requireValue(accepted).res.destroyed).toBe(false);
    requireValue(accepted).res.end(
      sseMessageFrame({
        jsonrpc: "2.0",
        id: requireValue(accepted).body.id,
        result: { resultType: "complete", content: [{ type: "text", text: "sibling result" }] },
      }),
    );
    expect((await sibling).content).toEqual([{ type: "text", text: "sibling result" }]);
    expect(f.calls().filter((c) => c.body.params.arguments["sibling"] === true)).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(f.manager.getConnection("local")?.client).toBe(connection.client);
    expect(f.manager.inFlightCount(connection)).toBe(0);
  });

  it("does not attribute a nested catalog's lost response to the tool stream", async () => {
    let lists = 0;
    const f = await createHttpFixture((e) => {
      if (e.body.method === "tools/list" && ++lists > 1) {
        startSse(e.res, ": catalog\n\n");
        setTimeout(() => e.res.destroy(), 20);
        return true;
      }
      if (e.body.method !== "tools/call") {
        return;
      }
      startSse(
        e.res,
        sseMessageFrame({
          jsonrpc: "2.0",
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: { streamToken: "catalog", result: { content: [] } },
        }),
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
    expect((await invokeEcho(state, "proxy")).ok).toBe(false);
    await catalog;
    expect(lists).toBe(2);
    expect(f.calls()).toHaveLength(1);
  });

  it.each(["end", "destroy"])("leaves native SSE resumption in charge after %s", async (ending) => {
    let id: WireRequest["id"];
    const f = await createHttpFixture((e) => {
      if (e.req.method === "GET") {
        e.res.writeHead(200, { "content-type": "text/event-stream" }).end(
          sseMessageFrame({
            jsonrpc: "2.0",
            id,
            result: { resultType: "complete", content: [{ type: "text", text: "resumed" }] },
          }),
        );
        return true;
      }
      if (e.body.method !== "tools/call") {
        return;
      }
      id = e.body.id;
      startSse(e.res, "id: resume-token\nretry: 1\ndata:\n\n");
      setTimeout(() => (ending === "end" ? e.res.end() : e.res.destroy()), 20);
      return true;
    });
    const { state } = await f.connect({ retryOnTransportFailure: true });
    expect((await invokeEcho(state, "proxy")).content).toEqual([{ type: "text", text: "resumed" }]);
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
      const f = await createHttpFixture((e) => {
        if (e.req.method === "GET") {
          e.res.writeHead(status).end("denied");
          return true;
        }
        if (e.body.method !== "tools/call") {
          return;
        }
        startSse(e.res, "id: resume-token\nretry: 1\ndata:\n\n");
        setTimeout(() => e.res.destroy(), 20);
        return true;
      });
      const { state } = await f.connect({ retryOnTransportFailure: true });
      expect((await invokeEcho(state, "proxy")).ok).toBe(false);
      expect(f.calls()).toHaveLength(1);
      expect(f.requests.some((r) => r.req.method === "GET")).toBe(true);
    },
  );

  it("refreshes modern catalogs through the native POST subscription and closes it on shutdown", async () => {
    const directory = await makeTempDir("mcp-v2-subscription-");
    let stream: ServerResponse | undefined;
    let subscriptionId: WireRequest["id"];
    let lists = 0;
    let closed = false;
    const f = await createHttpFixture((e) => {
      if (e.body.method === "server/discover") {
        sendResult(e, { ...modernDiscovery, capabilities: { tools: { listChanged: true } } });
        return true;
      }
      if (e.body.method === "subscriptions/listen") {
        stream = e.res;
        subscriptionId = e.body.id;
        startSse(
          e.res,
          sseMessageFrame({
            jsonrpc: "2.0",
            method: "notifications/subscriptions/acknowledged",
            params: {
              _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
              notifications: { toolsListChanged: true },
            },
          }),
        );
        e.res.on("close", () => {
          closed = true;
        });
        return true;
      }
      if (e.body.method === "tools/list") {
        sendResult(e, {
          resultType: "complete",
          tools: [{ ...defaultTool, name: ++lists === 1 ? "before" : "after" }],
        });
        return true;
      }
      return;
    });
    f.manager.setTraceConfig({ enabled: true, file: join(directory, "trace.jsonl") });
    const { connection } = await f.connect();
    expect(requireValue(connection.tools[0]).name).toBe("before");
    requireValue(stream).write(
      sseMessageFrame({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId } },
      }),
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
      const f = await createHttpFixture((e) => {
        if (e.body.method !== "tools/call") {
          return;
        }
        mark("tools/call");
        if (f.calls().length > 1) {
          return stallRetryLeg;
        }
        sendResult(e, {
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
      const output = await invokeEcho(state, "proxy");
      mark("call settled");
      expect(
        output.ok,
        JSON.stringify({ output, timeline, calls: f.calls().map(({ body }) => body) }),
      ).toBe(!stallRetryLeg);
      const timeoutMessage: unknown = expect.stringMatching(/timeout|timed out/i);
      expect({ error: output.details["error"], message: output.details["message"] }).toEqual(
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
});
