import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lazyConnect } from "../../init-status.ts";
import { McpLifecycleManager } from "../../lifecycle.ts";
import { logger } from "../../logger.ts";
import { executeCall } from "../../proxy-modes.ts";
import { reconnectServers } from "../../commands.ts";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import type { ServerDefinition } from "../../types.ts";

const serverFixture = fileURLToPath(new URL("../fixtures/tools-only-server.mjs", import.meta.url));

function makeDefinition(lifecycle: NonNullable<ServerDefinition["lifecycle"]>): ServerDefinition {
  return { command: process.execPath, args: [serverFixture], lifecycle };
}

async function waitForConnection(manager: McpServerManager): Promise<ServerConnection> {
  await vi.waitFor(() => expect(manager.getConnection("srv")?.status).toBe("connected"), {
    timeout: 5000,
  });
  const connection = manager.getConnection("srv");
  assert.ok(connection, "expected connected server");
  return connection;
}

async function reconnectAfterClose(
  manager: McpServerManager,
  lifecycle: McpLifecycleManager,
): Promise<void> {
  const first = manager.getConnection("srv");
  assert.ok(first, "expected initial connection");
  assert.ok(first.transport instanceof StdioClientTransport, "expected a stdio server");
  const pid = first.transport.pid;
  assert.ok(pid !== null, "expected a spawned server process");
  process.kill(pid, "SIGTERM");
  await vi.waitFor(() => expect(first.status).toBe("closed"), { timeout: 5000 });
  lifecycle.startHealthChecks(25);
  expect(await waitForConnection(manager)).not.toBe(first);
}

describe("lazy-keep-alive lifecycle", () => {
  let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
  let manager: McpServerManager;
  let lifecycle: McpLifecycleManager;

  beforeAll(async () => {
    initTheme();
    host = await createTestExtensionContext();
  });

  afterAll(async () => {
    await host.dispose();
  });

  beforeEach(() => {
    manager = new McpServerManager();
    lifecycle = new McpLifecycleManager(manager, () => false);
  });

  afterEach(async () => {
    await lifecycle.gracefulShutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not install a health timer for an already-aborted signal", async () => {
    vi.useFakeTimers();
    const connect = vi.spyOn(manager, "connect");
    lifecycle.markKeepAlive("srv", makeDefinition("keep-alive"));
    const controller = new AbortController();
    controller.abort(new Error("stopped"));
    lifecycle.startHealthChecks(controller.signal, 1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("consumes health-check rejections without an unhandled rejection", async () => {
    vi.useFakeTimers();
    const lazyDef = makeDefinition("lazy");
    const lazyConnection: ServerConnection = {
      client: new Client({ name: "lazy-test", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: lazyDef,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: Date.now() - 60_000,
      status: "connected",
    };
    lifecycle.registerServer("srv", lazyDef, { idleTimeout: 1 });
    vi.spyOn(manager, "getConnection").mockImplementation((name) =>
      name === "srv" ? lazyConnection : undefined,
    );
    vi.spyOn(manager, "isIdle").mockReturnValue(true);
    vi.spyOn(manager, "close").mockRejectedValueOnce(
      new Error("idle close failed \u001b]52;c;secret\u0007"),
    );
    const debugLog = vi.spyOn(logger, "debug").mockImplementation(() => {
      // Keep expected failure diagnostics out of test output.
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      // Verify raw console.error is never used by health checks.
    });
    const unhandled = vi.fn<(reason: unknown, promise: Promise<unknown>) => void>();
    process.on("unhandledRejection", unhandled);

    try {
      lifecycle.startHealthChecks(1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(unhandled).not.toHaveBeenCalled();
      expect(debugLog).toHaveBeenCalledWith("MCP: Health check failed: idle close failed");
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      process.removeListener("unhandledRejection", unhandled);
    }
  });

  it("contains throwing reconnect-failure callbacks without an unhandled rejection", async () => {
    vi.useFakeTimers();
    lifecycle.markKeepAlive("srv", makeDefinition("keep-alive"));
    vi.spyOn(manager, "connect").mockRejectedValue(new Error("connect failed"));
    lifecycle.setReconnectFailureCallback(() => {
      throw new Error("callback exploded");
    });
    const debugLog = vi.spyOn(logger, "debug").mockImplementation(() => {
      // Keep expected failure diagnostics out of test output.
    });
    const unhandled = vi.fn<(reason: unknown, promise: Promise<unknown>) => void>();
    process.on("unhandledRejection", unhandled);

    try {
      lifecycle.startHealthChecks(100);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
      expect(debugLog).toHaveBeenCalledWith(
        "MCP: Reconnect failure callback failed: callback exploded",
      );
      expect(debugLog).toHaveBeenCalledWith(
        expect.stringContaining("MCP: Failed to reconnect to srv: connect failed"),
      );
    } finally {
      process.removeListener("unhandledRejection", unhandled);
    }
  });

  it("reconnects after first spawn when the process dies", async () => {
    const definition = makeDefinition("lazy-keep-alive");
    const connect = vi.spyOn(manager, "connect");
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    lifecycle.startHealthChecks(25);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 75);
    });
    expect(connect).not.toHaveBeenCalled();

    await manager.connect("srv", definition);
    lifecycle.markKeepAlive("srv", definition);
    await reconnectAfterClose(manager, lifecycle);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("records reconnect failures and clears them after a later success", async () => {
    const definition = makeDefinition("keep-alive");
    lifecycle.markKeepAlive("srv", definition);
    const onFailure = vi.fn<(name: string, error: unknown) => void>();
    const onSuccess = vi.fn<(name: string) => void>();
    lifecycle.setReconnectFailureCallback(onFailure);
    lifecycle.setReconnectCallback(onSuccess);
    const debugLog = vi.spyOn(logger, "debug").mockImplementation(() => {
      // Capture sanitized reconnect failure diagnostics without writing to stdout/stderr.
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      // Verify raw console.error is never called.
    });
    const failure = new Error("server exited \u001b]52;c;clipboard-secret\u0007safely");
    vi.spyOn(manager, "connect").mockRejectedValueOnce(failure);

    lifecycle.startHealthChecks(100);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledWith("srv", failure));
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledWith("srv"), { timeout: 5000 });
    expect(debugLog).toHaveBeenCalledWith(
      expect.stringContaining("MCP: Failed to reconnect to srv: server exited safely"),
    );
    expect(consoleError).not.toHaveBeenCalled();
    const failureOrder = onFailure.mock.invocationCallOrder[0];
    const successOrder = onSuccess.mock.invocationCallOrder[0];
    assert.ok(failureOrder !== undefined && successOrder !== undefined);
    expect(failureOrder).toBeLessThan(successOrder);
  });

  it("skips needs-auth keep-alive servers and never fires onReconnect for needs-auth connections", async () => {
    vi.useFakeTimers();
    const definition: ServerDefinition = {
      url: "https://example.invalid/mcp",
      lifecycle: "keep-alive",
    };
    const needsAuthConnection: ServerConnection = {
      client: new Client({ name: "auth-skip-test", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "needs-auth",
    };
    let current: ServerConnection | undefined;
    vi.spyOn(manager, "getConnection").mockImplementation(() => current);
    const connect = vi.spyOn(manager, "connect").mockImplementation(async () => {
      current = needsAuthConnection;
      return needsAuthConnection;
    });
    const onReconnect = vi.fn<(name: string) => void>();
    lifecycle.setReconnectCallback(onReconnect);
    lifecycle.registerServer("oauth-srv", definition, { idleTimeout: 0 });
    lifecycle.markKeepAlive("oauth-srv", definition);

    lifecycle.startHealthChecks(30_000);
    // First tick connects and receives a needs-auth connection.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();

    // Subsequent ticks must not hammer the needs-auth server.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it("runs keep-alive reconnects concurrently without stalling sibling reconnects or idle shutdowns", async () => {
    vi.useFakeTimers();
    const hungDef = makeDefinition("keep-alive");
    const fastDef = makeDefinition("keep-alive");
    const lazyDef = makeDefinition("lazy");
    const hungGate = Promise.withResolvers<ServerConnection>();
    const fastConnection: ServerConnection = {
      client: new Client({ name: "fast-test", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: fastDef,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "connected",
    };
    let fastConnected = false;
    let lazyIdle = true;
    const lazyConnection: ServerConnection = {
      client: new Client({ name: "lazy-test", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: lazyDef,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: Date.now() - 60_000,
      status: "connected",
    };
    vi.spyOn(manager, "getConnection").mockImplementation((name) => {
      if (name === "fast" && fastConnected) {
        return fastConnection;
      }
      if (name === "lazy") {
        return lazyConnection;
      }
      return;
    });
    const connect = vi.spyOn(manager, "connect").mockImplementation(async (name) => {
      if (name === "hung") {
        return hungGate.promise;
      }
      fastConnected = true;
      return fastConnection;
    });
    vi.spyOn(manager, "isIdle").mockImplementation((name) => name === "lazy" && lazyIdle);
    const close = vi.spyOn(manager, "close").mockImplementation(async () => {
      lazyIdle = false;
    });
    const onReconnect = vi.fn<(name: string) => void>();
    const onIdleShutdown = vi.fn<(name: string) => void>();
    lifecycle.setReconnectCallback(onReconnect);
    lifecycle.setIdleShutdownCallback(onIdleShutdown);

    lifecycle.registerServer("hung", hungDef, { idleTimeout: 0 });
    lifecycle.markKeepAlive("hung", hungDef);
    lifecycle.registerServer("fast", fastDef, { idleTimeout: 0 });
    lifecycle.markKeepAlive("fast", fastDef);
    lifecycle.registerServer("lazy", lazyDef, { idleTimeout: 1 });

    lifecycle.startHealthChecks(30_000);
    await vi.advanceTimersByTimeAsync(30_000);

    // While "hung" is still pending, "fast" reconnected and "lazy" shut down.
    expect(connect).toHaveBeenCalledWith("hung", hungDef, expect.any(AbortSignal));
    expect(connect).toHaveBeenCalledWith("fast", fastDef, expect.any(AbortSignal));
    expect(onReconnect).toHaveBeenCalledWith("fast");
    expect(close).toHaveBeenCalledWith("lazy", "idle");
    expect(onIdleShutdown).toHaveBeenCalledWith("lazy");

    // On a later tick while "hung" is STILL pending, "hung" is not duplicated and "lazy" can idle-close again.
    lazyIdle = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect.mock.calls.filter(([name]) => name === "hung")).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(2);

    hungGate.reject(new Error("aborted"));
  });

  it("applies bounded exponential backoff to failing keep-alive reconnects and resets on resetReconnectBackoff", async () => {
    vi.useFakeTimers();
    const definition = makeDefinition("keep-alive");
    const connect = vi.spyOn(manager, "connect").mockRejectedValue(new Error("server down"));
    lifecycle.registerServer("flaky", definition, { idleTimeout: 0 });
    lifecycle.markKeepAlive("flaky", definition);

    lifecycle.startHealthChecks(30_000);
    // t=30s -> attempt #1 fails (backoff 30s -> nextRetryAt=60s)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(1);

    // t=60s -> attempt #2 fails (backoff 60s -> nextRetryAt=120s)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(2);

    // t=90s -> skipped due to 60s backoff
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(2);

    // t=120s -> attempt #3 fails (backoff 120s -> nextRetryAt=240s)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(3);

    // t=150s, 180s, 210s -> skipped
    await vi.advanceTimersByTimeAsync(90_000);
    expect(connect).toHaveBeenCalledTimes(3);

    // t=240s -> attempt #4 fails (backoff 240s -> nextRetryAt=480s)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(4);

    // t=480s -> attempt #5 fails (capped at 300s -> nextRetryAt=780s)
    await vi.advanceTimersByTimeAsync(240_000);
    expect(connect).toHaveBeenCalledTimes(5);

    // t=750s -> still skipped (270s elapsed < 300s cap)
    await vi.advanceTimersByTimeAsync(270_000);
    expect(connect).toHaveBeenCalledTimes(5);

    // t=780s -> attempt #6 runs at 300s cap
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(6);

    // Explicit backoff reset lets the very next 30s tick retry immediately.
    lifecycle.resetReconnectBackoff("flaky");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(7);
  });

  it("keeps reconnect checks at the normal cadence after backoff expires during OAuth", async () => {
    vi.useFakeTimers();
    const definition = makeDefinition("keep-alive");
    const pendingAuth = vi.fn<() => boolean>().mockReturnValue(false);
    const connect = vi.spyOn(manager, "connect").mockRejectedValue(new Error("server down"));
    lifecycle = new McpLifecycleManager(manager, pendingAuth);
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    lifecycle.markKeepAlive("srv", definition);
    lifecycle.startHealthChecks(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(1);

    pendingAuth.mockClear();
    pendingAuth.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(pendingAuth.mock.calls.length).toBeLessThanOrEqual(2);
    expect(vi.getTimerCount()).toBe(1);

    pendingAuth.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("never idle-shuts a server registered with idleTimeout 0", async () => {
    const definition = makeDefinition("lazy-keep-alive");
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    const connection = await manager.connect("srv", definition);
    connection.lastUsedAt = Date.now() - 120_000;
    lifecycle.startHealthChecks(25);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 75);
    });
    expect(manager.getConnection("srv")).toBe(connection);
  });

  it("arms an idle timer only after a lazy server connects", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const definition = makeDefinition("lazy");
    lifecycle.registerServer("srv", definition, { idleTimeout: 1 });
    lifecycle.startHealthChecks(1000);
    expect(vi.getTimerCount()).toBe(0);

    const idle = Promise.withResolvers<string>();
    lifecycle.setIdleShutdownCallback(idle.resolve);
    const connection = await manager.connect("srv", definition);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(manager.getConnection("srv")).toBe(connection);
    await vi.advanceTimersByTimeAsync(1);
    await expect(idle.promise).resolves.toBe("srv");
    expect(manager.getConnection("srv")).toBeUndefined();
  });

  it("idle-shuts a plain lazy server past its timeout", async () => {
    const definition = makeDefinition("lazy");
    lifecycle.registerServer("srv", definition, { idleTimeout: 1 });
    const connection = await manager.connect("srv", definition);
    connection.lastUsedAt = Date.now() - 120_000;
    lifecycle.startHealthChecks(25);
    await vi.waitFor(() => expect(manager.getConnection("srv")).toBeUndefined(), { timeout: 5000 });
  });

  it("reconnects a crashed keep-alive stdio server on schedule despite continuous unrelated server churn", async () => {
    const kaDef = makeDefinition("keep-alive");
    const otherDef = makeDefinition("lazy");
    lifecycle.registerServer("srv", kaDef, { idleTimeout: 0 });
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });

    const first = await manager.connect("srv", kaDef);
    lifecycle.markKeepAlive("srv", kaDef);
    assert.ok(first.transport instanceof StdioClientTransport, "expected a stdio server");
    const pid = first.transport.pid;
    assert.ok(pid !== null, "expected a spawned server process");

    const onReconnect = vi.fn<(name: string) => void>();
    lifecycle.setReconnectCallback(onReconnect);
    lifecycle.startHealthChecks(260);

    process.kill(pid, "SIGTERM");
    await vi.waitFor(() => expect(first.status).toBe("closed"), { timeout: 5000 });

    // Repeatedly open and close an unrelated server faster than the 260ms health interval for >1s.
    const churnUntil = Date.now() + 1200;
    while (Date.now() < churnUntil) {
      await manager.connect("other", otherDef);
      await manager.close("other");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
    }

    expect(onReconnect).toHaveBeenCalledWith("srv");
    const current = manager.getConnection("srv");
    expect(current?.status).toBe("connected");
    expect(current).not.toBe(first);
  });

  it("idle-closes a lazy stdio server on schedule despite continuous unrelated server churn", async () => {
    const lazyDef = makeDefinition("lazy");
    const otherDef = makeDefinition("lazy");
    lifecycle.registerServer("srv", lazyDef, { idleTimeout: 0.005 });
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });

    await manager.connect("srv", lazyDef);
    const onIdleShutdown = vi.fn<(name: string) => void>();
    lifecycle.setIdleShutdownCallback(onIdleShutdown);
    lifecycle.startHealthChecks(260);

    const churnUntil = Date.now() + 1200;
    while (Date.now() < churnUntil) {
      await manager.connect("other", otherDef);
      await manager.close("other");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
    }

    expect(onIdleShutdown).toHaveBeenCalledWith("srv");
    expect(manager.getConnection("srv")).toBeUndefined();
  });

  it("preserves already-due keep-alive and idle deadlines across unrelated connection changes", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const kaDef = makeDefinition("keep-alive");
    const lazyDef = makeDefinition("lazy");
    const otherDef = makeDefinition("lazy");
    const start = Date.now();
    const kaConnection: ServerConnection = {
      client: new Client({ name: "ka-test", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: kaDef,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: start,
      status: "connected",
    };
    const lazyConnection: ServerConnection = {
      client: new Client({ name: "lazy-test", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: lazyDef,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: start,
      status: "connected",
    };
    let kaConnected = false;
    let lazyIdle = true;
    const connect = vi.spyOn(manager, "connect").mockImplementation(async (name) => {
      if (name === "ka") {
        kaConnected = true;
        return kaConnection;
      }
      return lazyConnection;
    });
    vi.spyOn(manager, "getConnection").mockImplementation((name) => {
      if (name === "ka" && kaConnected) {
        return kaConnection;
      }
      if (name === "lazy") {
        return lazyConnection;
      }
      return;
    });
    vi.spyOn(manager, "isIdle").mockImplementation(
      (name, timeoutMs) =>
        name === "lazy" && lazyIdle && Date.now() - lazyConnection.lastUsedAt >= timeoutMs,
    );
    const close = vi.spyOn(manager, "close").mockResolvedValue(undefined);

    lifecycle.registerServer("ka", kaDef, { idleTimeout: 0 });
    lifecycle.markKeepAlive("ka", kaDef);
    lifecycle.registerServer("lazy", lazyDef, { idleTimeout: 1 });
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    lifecycle.startHealthChecks(30_000);

    // Advance 25s (< 30s health interval), churn unrelated server via registerServer (triggers reschedule).
    await vi.advanceTimersByTimeAsync(25_000);
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    // At t=30s (only +5s more), keep-alive must reconnect at its original 30s deadline.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledWith("ka", kaDef, expect.any(AbortSignal));

    // Advance to t=50s (10s left before lazy's 60s idle deadline, < 30s health interval) and churn.
    // Hold lazy busy at t=60s so its idle check defers to t=90s.
    lazyIdle = false;
    await vi.advanceTimersByTimeAsync(20_000);
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(close).not.toHaveBeenCalled();

    // Release busy state and churn at t=75s (15s left before deferred 90s check, < 30s health interval).
    lazyIdle = true;
    await vi.advanceTimersByTimeAsync(15_000);
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    // At t=90s (only +15s more), lazy must close at its anchored 90s deferral without drifting.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(close).toHaveBeenCalledWith("lazy", "idle");

    // Now verify an already-due idle deadline fires immediately even if an unrelated change occurs first.
    close.mockClear();
    lazyConnection.lastUsedAt = Date.now() - 120_000;
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledWith("lazy", "idle");
  });

  it("marks lazyConnect first spawns for health-check reconnects", async () => {
    const definition = makeDefinition("lazy-keep-alive");
    const setStatus = vi.spyOn(host.context.ui, "setStatus");
    const state = createTestState({
      config: { settings: { showStatusIcon: false }, mcpServers: { srv: definition } },
      manager,
      lifecycle,
      ui: host.context.ui,
    });

    expect(await lazyConnect(state, "srv")).toBe(true);
    expect(setStatus).toHaveBeenCalledWith("mcp", "MCP: connecting to srv...");
    await reconnectAfterClose(manager, lifecycle);
  });

  it("marks cached proxy first-use connects for health-check reconnects", async () => {
    const definition = makeDefinition("lazy-keep-alive");
    const state = createTestState({
      config: { settings: { toolPrefix: "server" }, mcpServers: { srv: definition } },
      manager,
      lifecycle,
      toolMetadata: new Map([
        ["srv", [{ name: "srv_noop", originalName: "noop", description: "No-op" }]],
      ]),
    });

    const result = await executeCall(state, {
      toolName: "srv_noop",
      args: {},
      serverOverride: "srv",
    });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    await reconnectAfterClose(manager, lifecycle);
  });

  it("marks manual reconnects for lazy-keep-alive servers", async () => {
    const definition = makeDefinition("lazy-keep-alive");
    const state = createTestState({
      config: { settings: {}, mcpServers: { srv: definition } },
      manager,
      lifecycle,
    });

    await reconnectServers(state, host.context, "srv");
    await reconnectAfterClose(manager, lifecycle);
    expect(manager.getConnection("srv")?.status).toBe("connected");
  });

  it("arms zero timers while a keep-alive server stays connected and reconnects reactively on transport close", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const definition = makeDefinition("keep-alive");
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    lifecycle.markKeepAlive("srv", definition);
    const first = await manager.connect("srv", definition);
    lifecycle.startHealthChecks(30_000);

    // Connected keep-alive server relies on client.onclose rather than 30s polling timers.
    expect(vi.getTimerCount()).toBe(0);

    assert.ok(first.transport instanceof StdioClientTransport, "expected a stdio server");
    const pid = first.transport.pid;
    assert.ok(pid !== null, "expected a spawned server process");
    process.kill(pid, "SIGTERM");
    await vi.waitFor(() => expect(first.status).toBe("closed"), { timeout: 5000 });

    // Transport close notifies onConnectionChange and arms the reconnect timer.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(
      () => {
        const current = manager.getConnection("srv");
        expect(current?.status).toBe("connected");
        expect(current).not.toBe(first);
      },
      { timeout: 5000 },
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("terminates active stdio child transports on abrupt process exit without breaking clean shutdown", async () => {
    const managerModule = fileURLToPath(new URL("../../server-manager.ts", import.meta.url));
    const script = `
      import { McpServerManager } from ${JSON.stringify(managerModule)};
      const manager = new McpServerManager();
      const conn = await manager.connect("srv", { command: process.execPath, args: [${JSON.stringify(serverFixture)}] });
      process.stdout.write(String(conn.transport.pid) + "\\n");
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const childPid = Number(result.stdout.trim());
    assert.ok(
      Number.isInteger(childPid) && childPid > 0,
      `expected valid pid, got ${result.stdout}`,
    );
    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 5000 },
    );
  });
});
