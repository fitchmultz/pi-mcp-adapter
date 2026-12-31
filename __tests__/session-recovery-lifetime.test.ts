import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { executeCall } from "../proxy-modes.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  content,
  fixture,
  holdAccepted,
  observeAcceptedHeaders,
  result,
  settle,
  tools,
  type Exchange,
} from "./session-recovery-fixture.ts";

beforeAll(() => {
  initTheme();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP session replacement", () => {
  it("preserves an accepted response without replaying its effect", async () => {
    const headers = observeAcceptedHeaders();
    let release: (() => void) | undefined;
    let expired = false;
    const f = await fixture((e) => {
      if (
        e.body.method === "tools/call" &&
        e.body.params?.name === "effect" &&
        f.calls("effect").length === 1
      ) {
        f.executions.push("effect");
        release = holdAccepted(e);
        return true;
      }
      if (expired && e.req.headers["mcp-session-id"] === "session-1") {
        e.res.writeHead(404).end("Session not found");
        return true;
      }
      if (e.body.method === "initialize" && expired) {
        requireValue(release)();
      }
      return;
    });
    const old = await f.manager.connect("local", f.definition);
    const close = vi.spyOn(old.client, "close");
    const effect = settle(f.call("effect"));
    await headers;
    expired = true;
    const trigger = settle(f.call("trigger"));
    expect(await effect).toMatchObject({ status: "fulfilled", value: content("effect") });
    expect(await trigger).toMatchObject({ status: "fulfilled", value: content("trigger") });
    expect(f.calls("effect")).toHaveLength(1);
    expect(f.calls("trigger")).toHaveLength(2);
    expect(f.executions).toEqual(["effect", "trigger"]);
    expect(f.sessions()).toBe(2);
    await expect.poll(() => close.mock.calls.length).toBe(1);
  });

  it("recovers three independently rejected requests through one fresh session", async () => {
    const held: Exchange[] = [];
    let expired = false;
    const f = await fixture((e) => {
      if (
        expired &&
        e.req.headers["mcp-session-id"] === "session-1" &&
        e.body.method === "tools/call"
      ) {
        if (e.body.params?.name === "C") {
          e.res.writeHead(404).end("Session not found");
        } else {
          held.push(e);
        }
        return true;
      }
      if (e.body.method === "initialize" && expired) {
        for (const pending of held) {
          pending.res.writeHead(404).end("Session not found");
        }
      }
      return;
    });
    await f.manager.connect("local", f.definition);
    expired = true;
    const a = settle(f.call("A"));
    const b = settle(f.call("B"));
    await expect.poll(() => held.length).toBe(2);
    const c = settle(f.call("C"));
    for (const pending of [a, b, c]) {
      expect(await pending).toMatchObject({ status: "fulfilled" });
    }
    for (const name of ["A", "B", "C"]) {
      expect(f.calls(name)).toHaveLength(2);
      expect(f.executions.filter((n) => n === name)).toHaveLength(1);
    }
    expect(f.sessions()).toBe(2);
  });

  it("waits for replacement initialization before dispatch", async () => {
    let initialization: Exchange | undefined;
    const f = await fixture((e) => {
      if (e.body.method === "initialize" && f.sessions() === 1) {
        initialization = e;
        return true;
      }
      return;
    });
    const old = await f.manager.connect("local", f.definition);
    const replacing = settle(f.manager.reconnect("local", f.definition, old));
    await expect.poll(() => initialization).toBeDefined();
    const pending = settle(f.call("effect"));
    expect(f.calls("effect")).toHaveLength(0);
    assert(initialization !== undefined);
    result(
      initialization,
      {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fresh", version: "1" },
      },
      { "mcp-session-id": "session-2" },
    );
    expect(await replacing).toMatchObject({ status: "fulfilled" });
    expect(await pending).toMatchObject({ status: "fulfilled" });
    expect(f.calls("effect")).toHaveLength(1);
    expect(f.calls("effect")[0]?.req.headers["mcp-session-id"]).toBe("session-2");
  });

  it.each(["tool", "resource"])(
    "drains a complete %s operation started before its first native request",
    async (kind) => {
      const f = await fixture();
      const old = await f.manager.connect("local", f.definition);
      const operation = settle<unknown>(
        kind === "tool"
          ? old.client.callTool({ name: "effect" })
          : old.client.readResource({ uri: "test://document" }),
      );
      const replacing = settle(f.manager.reconnect("local", f.definition, old));
      expect(await operation).toMatchObject({ status: "fulfilled" });
      expect(await replacing).toMatchObject({ status: "fulfilled" });
      const sent = f.requests.find(
        (e) => e.body.method === (kind === "tool" ? "tools/call" : "resources/read"),
      );
      expect(sent?.req.headers["mcp-session-id"]).toBe("session-1");
    },
  );

  it("owns manager prompt and resource operations and transfers the current idle count", async () => {
    const held: Exchange[] = [];
    let discovery: Exchange | undefined;
    const f = await fixture((e) => {
      if (["prompts/get", "resources/read"].includes(e.body.method ?? "")) {
        held.push(e);
        return true;
      }
      if (e.body.method === "tools/list" && e.req.headers["mcp-session-id"] === "session-2") {
        discovery = e;
        return true;
      }
      return;
    });
    const old = await f.manager.connect("local", f.definition);
    const prompt = settle(f.manager.getPrompt("local", "prompt"));
    const resource = settle(f.manager.readResource("local", "test://document"));
    await expect.poll(() => held.length).toBe(2);
    expect(f.manager.inFlightCount(old)).toBe(2);
    const replacing = settle(f.manager.reconnect("local", f.definition, old));
    await expect.poll(() => discovery).toBeDefined();
    for (const e of held) {
      result(
        e,
        e.body.method === "prompts/get"
          ? { messages: [{ role: "user", content: { type: "text", text: "prompt" } }] }
          : { contents: [{ uri: "test://document", text: "document" }] },
      );
    }
    expect(await prompt).toMatchObject({ status: "fulfilled" });
    expect(await resource).toMatchObject({ status: "fulfilled" });
    expect(f.manager.inFlightCount(old)).toBe(0);
    result(requireValue(discovery), { tools });
    expect(await replacing).toMatchObject({ status: "fulfilled" });
    expect(f.manager.inFlightCount(requireValue(f.manager.getConnection("local")))).toBe(0);
  });

  it.each<"tools" | "resources" | "prompts">(["tools", "resources", "prompts"])(
    "drains native paginated %s/list_changed without publishing stale metadata",
    async (catalog) => {
      let stream: ServerResponse | undefined;
      let refresh: Exchange | undefined;
      let page: Exchange | undefined;
      let refreshing = false;
      const f = await fixture((e) => {
        if (e.req.method === "GET" && e.req.headers["mcp-session-id"] === "session-1") {
          stream = e.res;
          e.res.writeHead(200, { "content-type": "text/event-stream" });
          e.res.write(": ready\n\n");
          return true;
        }
        if (
          refreshing &&
          e.body.method === `${catalog}/list` &&
          e.req.headers["mcp-session-id"] === "session-1"
        ) {
          if (e.body.params?.cursor !== undefined) {
            page = e;
          } else {
            refresh = e;
          }
          return true;
        }
        return;
      });
      const old = await f.manager.connect("local", f.definition);
      const close = vi.spyOn(old.client, "close");
      const metadata = vi.fn<(server: string, reason: string) => void>();
      f.manager.setMetadataListChangedListener(metadata);
      await expect.poll(() => stream).toBeDefined();
      refreshing = true;
      requireValue(stream).write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: `notifications/${catalog}/list_changed` })}\n\n`,
      );
      await expect.poll(() => refresh).toBeDefined();
      const fresh = await f.manager.reconnect("local", f.definition, old);
      expect(close).not.toHaveBeenCalled();
      result(requireValue(refresh), { [catalog]: [], nextCursor: "page-2" });
      await expect.poll(() => page).toBeDefined();
      expect(close).not.toHaveBeenCalled();
      result(requireValue(page), { [catalog]: [] });
      await expect.poll(() => close.mock.calls.length).toBe(1);
      expect(f.manager.getConnection("local")).toBe(fresh);
      expect(fresh[catalog].length).toBeGreaterThan(0);
      expect(metadata).not.toHaveBeenCalled();
    },
  );

  it.each(["abort", "deadline"])(
    "keeps shared replacement alive after one caller's %s",
    async (cancellation) => {
      let discovery: Exchange | undefined;
      const f = await fixture((e) => {
        if (e.body.method === "tools/call" && e.req.headers["mcp-session-id"] === "session-1") {
          e.res.writeHead(404).end("Session not found");
          return true;
        }
        if (e.body.method === "tools/list" && e.req.headers["mcp-session-id"] === "session-2") {
          discovery = e;
          return true;
        }
        return;
      });
      await f.manager.connect("local", f.definition);
      const controller = new AbortController();
      const callerSignal =
        cancellation === "deadline" ? AbortSignal.timeout(300) : controller.signal;
      const first = executeCall(f.state, {
        toolName: "mcp__local__trigger",
        args: {},
        serverOverride: "local",
        signal: callerSignal,
      });
      await expect.poll(() => discovery).toBeDefined();
      const connect = vi.spyOn(f.manager, "connect");
      const second = executeCall(f.state, {
        toolName: "mcp__local__effect",
        args: {},
        serverOverride: "local",
      });
      // Wait for the second call to finish lazy module loading and join the
      // shared replacement before the first caller cancels or times out.
      await expect.poll(() => connect.mock.calls.length).toBeGreaterThanOrEqual(1);
      if (cancellation === "abort") {
        controller.abort(new Error("caller stopped waiting"));
      }
      expect((await first).details["error"]).toBe("aborted");
      result(requireValue(discovery), { tools });
      expect((await second).details["error"]).toBeUndefined();
      expect(f.calls("trigger")).toHaveLength(1);
      expect(f.calls("effect")).toHaveLength(1);
      expect(f.sessions()).toBe(2);
      expect(f.manager.inFlightCount(requireValue(f.manager.getConnection("local")))).toBe(0);
    },
  );
});
