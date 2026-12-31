import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import { McpLifecycleManager } from "../lifecycle.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  fixture,
  gate,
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

describe("MCP session replacement shutdown", () => {
  it.each([
    ["close", "discovery"],
    ["closeAll", "discovery"],
    ["owner", "discovery"],
    ["close", "ready"],
    ["closeAll", "ready"],
    ["owner", "ready"],
  ])(
    "%s interrupts accepted old work and a %s replacement exactly once",
    async (cleanup, phase) => {
      const headers = observeAcceptedHeaders();
      let discovery: Exchange | undefined;
      const f = await fixture((e) => {
        if (e.body.method === "tools/call") {
          holdAccepted(e);
          return true;
        }
        if (e.body.method === "tools/list" && e.req.headers["mcp-session-id"] === "session-2") {
          discovery = e;
          return true;
        }
        return;
      });
      const owner = createMcpRuntimeOwner();
      f.manager.setRuntimeSignal(owner.signal);
      const lifecycle = new McpLifecycleManager(f.manager, () => false);
      owner.addCleanup(() => lifecycle.gracefulShutdown());
      const old = await f.manager.connect("local", f.definition);
      const closes = vi.spyOn(Client.prototype, "close");
      const effect = settle(old.client.callTool({ name: "effect" }, { timeout: 2000 }));
      await headers;
      const replacing = settle(f.manager.reconnect("local", f.definition, old));
      await expect.poll(() => discovery).toBeDefined();
      if (phase === "ready") {
        result(requireValue(discovery), { tools });
        await replacing;
      }
      const waiting = phase === "discovery" ? settle(f.call("trigger")) : undefined;
      const started = performance.now();
      if (cleanup === "owner") {
        await owner.stop("reload");
      } else if (cleanup === "close") {
        await f.manager.close("local");
      } else {
        await f.manager.closeAll();
      }
      expect(await effect).toMatchObject({ status: "rejected" });
      expect(performance.now() - started).toBeLessThan(750);
      expect(await replacing).toMatchObject({
        status: phase === "ready" ? "fulfilled" : "rejected",
      });
      expect((await waiting)?.status).toBe(phase === "discovery" ? "rejected" : undefined);
      if (phase === "discovery") {
        result(requireValue(discovery), { tools });
      }
      expect(f.manager.getConnection("local")).toBeUndefined();
      expect(closes).toHaveBeenCalledTimes(2);
      expect(new Set(closes.mock.contexts).size).toBe(2);
      expect(closes.mock.contexts).toContain(old.client);
      expect(f.calls("trigger")).toHaveLength(0);
      await expect(f.manager.reconnect("local", f.definition, old)).rejects.toThrow(
        /not connected|closed|reload/,
      );
      expect(f.manager.getConnection("local")).toBeUndefined();
      expect(f.sessions()).toBe(2);
    },
  );

  it("does not connect after closeAll while waiting for an earlier close", async () => {
    const f = await fixture();
    const old = await f.manager.connect("local", f.definition);
    const release = gate();
    const nativeClose = old.client.close.bind(old.client);
    vi.spyOn(old.client, "close").mockImplementation(async () => {
      await release.promise;
      await nativeClose();
    });
    const closing = f.manager.close("local");
    const connecting = settle(f.manager.connect("local", f.definition));
    const stopping = f.manager.closeAll();
    release.resolve();
    await closing;
    await stopping;
    expect(await connecting).toMatchObject({ status: "rejected" });
    expect(f.sessions()).toBe(1);
    expect(f.manager.getConnection("local")).toBeUndefined();
  });

  it("waits for disposal when close wins after native discovery but before publication", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "initialize") {
        return;
      }
      result(
        e,
        {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "setup", version: "1" },
        },
        { "mcp-session-id": "session-1" },
      );
      return true;
    });
    const release = gate();
    const disposing = gate();
    const listTools = vi.spyOn(Client.prototype, "listTools");
    let closing: Promise<void> | undefined;
    let closed = false;
    listTools.mockImplementationOnce(function (this: Client, ...args) {
      return Client.prototype.listTools.call(this, ...args).then((value) => {
        closing = (async () => {
          await f.manager.close("local");
          closed = true;
        })();
        return value;
      });
    });
    vi.spyOn(Client.prototype, "close").mockImplementationOnce(async function (this: Client) {
      disposing.resolve();
      await release.promise;
      await Client.prototype.close.call(this);
    });
    const connecting = settle(f.manager.connect("local", f.definition));
    try {
      await disposing.promise;
      await setImmediate();
      expect(closed).toBe(false);
    } finally {
      release.resolve();
      await closing;
    }
    expect(await connecting).toMatchObject({ status: "rejected" });
    expect(closed).toBe(true);
    expect(f.manager.getConnection("local")).toBeUndefined();
  });

  it("reports failed retirement on explicit cleanup without replacing a successful result or disposing twice", async () => {
    const f = await fixture(undefined, false);
    const old = await f.manager.connect("local", f.definition);
    const nativeClose = old.client.close.bind(old.client);
    const close = vi.spyOn(old.client, "close").mockImplementation(async () => {
      await nativeClose();
      throw new Error("fixture cleanup failure");
    });
    try {
      const effect = settle(f.call("effect"));
      await f.manager.reconnect("local", f.definition, old);
      expect(await effect).toMatchObject({ status: "fulfilled" });
      await expect.poll(() => close.mock.calls.length).toBe(1);
      await expect(f.manager.close("local")).rejects.toThrow("MCP connection cleanup failed");
      expect(f.manager.getConnection("local")).toBeUndefined();
      await expect(f.manager.closeAll()).rejects.toThrow("MCP manager cleanup failed");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await f.manager.closeAll().catch(() => {
        // The expected cleanup failure is already asserted above.
      });
    }
  });
});
