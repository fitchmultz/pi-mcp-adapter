import { setTimeout as delay } from "node:timers/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { McpLifecycleManager } from "../../lifecycle.ts";
import { logger } from "../../logger.ts";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import type { ServerDefinition, ServerEntry } from "../../types.ts";

function makeDefinition(lifecycle: NonNullable<ServerDefinition["lifecycle"]>): ServerDefinition {
  return { url: "https://example.invalid/mcp", lifecycle };
}

function makeStubConnection(
  definition: ServerDefinition,
  overrides: Partial<Pick<ServerConnection, "status" | "lastUsedAt">> = {},
): ServerConnection {
  return {
    client: new Client({ name: "lifecycle-stub", version: "1" }),
    transport: InMemoryTransport.createLinkedPair()[0],
    definition,
    tools: [],
    resources: [],
    prompts: [],
    lastUsedAt: overrides.lastUsedAt ?? Date.now(),
    status: overrides.status ?? "connected",
  };
}

function createSchedulerFixture(isAuthPending: () => boolean = () => false) {
  const manager = new McpServerManager();
  const lifecycle = new McpLifecycleManager(manager, isAuthPending);
  onTestFinished(async () => {
    await lifecycle.gracefulShutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  return { manager, lifecycle };
}

describe("McpLifecycleManager health-check scheduler", () => {
  it("does not install a health timer for an already-aborted signal", async () => {
    vi.useFakeTimers();
    const { manager, lifecycle } = createSchedulerFixture();
    const connect = vi.spyOn(manager, "connect");
    lifecycle.markKeepAlive("srv", makeDefinition("keep-alive"));
    const controller = new AbortController();
    controller.abort(new Error("stopped"));

    lifecycle.startHealthChecks(controller.signal, 1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("consumes health-check rejections with OSC 52 sanitization and no unhandled rejection", async () => {
    vi.useFakeTimers();
    const { manager, lifecycle } = createSchedulerFixture();
    const lazyDef = makeDefinition("lazy");
    const lazyConnection = makeStubConnection(lazyDef, { lastUsedAt: Date.now() - 60_000 });
    lifecycle.registerServer("srv", lazyDef, { idleTimeout: 1 });
    vi.spyOn(manager, "getConnection").mockImplementation((name) =>
      name === "srv" ? lazyConnection : undefined,
    );
    vi.spyOn(manager, "isIdle").mockReturnValue(true);
    vi.spyOn(manager, "close").mockRejectedValueOnce(
      new Error("idle close failed \u001b]52;c;secret\u0007"),
    );
    const debugLog = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn<(reason: unknown, promise: Promise<unknown>) => void>();
    process.on("unhandledRejection", unhandled);
    onTestFinished(() => {
      process.removeListener("unhandledRejection", unhandled);
    });

    lifecycle.startHealthChecks(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(unhandled).not.toHaveBeenCalled();
    expect(debugLog).toHaveBeenCalledWith("MCP: Health check failed: idle close failed");
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("contains throwing reconnect-failure callbacks without an unhandled rejection", async () => {
    vi.useFakeTimers();
    const { manager, lifecycle } = createSchedulerFixture();
    lifecycle.markKeepAlive("srv", makeDefinition("keep-alive"));
    vi.spyOn(manager, "connect").mockRejectedValue(new Error("connect failed"));
    lifecycle.setReconnectFailureCallback(() => {
      throw new Error("callback exploded");
    });
    const debugLog = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const unhandled = vi.fn<(reason: unknown, promise: Promise<unknown>) => void>();
    process.on("unhandledRejection", unhandled);
    onTestFinished(() => {
      process.removeListener("unhandledRejection", unhandled);
    });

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
  });

  it("skips needs-auth keep-alive servers and never fires onReconnect for them", async () => {
    vi.useFakeTimers();
    const { manager, lifecycle } = createSchedulerFixture();
    const definition = makeDefinition("keep-alive");
    const needsAuthConnection = makeStubConnection(definition, { status: "needs-auth" });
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
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it("runs keep-alive reconnects concurrently without stalling sibling reconnects or idle shutdowns", async () => {
    vi.useFakeTimers();
    const { manager, lifecycle } = createSchedulerFixture();
    const hungDef = makeDefinition("keep-alive");
    const fastDef = makeDefinition("keep-alive");
    const lazyDef = makeDefinition("lazy");
    const hungGate = Promise.withResolvers<ServerConnection>();
    const fastConnection = makeStubConnection(fastDef);
    const lazyConnection = makeStubConnection(lazyDef, { lastUsedAt: Date.now() - 60_000 });
    let fastConnected = false;
    let lazyIdle = true;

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

    expect(connect).toHaveBeenCalledWith("hung", hungDef, expect.any(AbortSignal));
    expect(connect).toHaveBeenCalledWith("fast", fastDef, expect.any(AbortSignal));
    expect(onReconnect).toHaveBeenCalledWith("fast");
    expect(close).toHaveBeenCalledWith("lazy", "idle");
    expect(onIdleShutdown).toHaveBeenCalledWith("lazy");

    lazyIdle = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect.mock.calls.filter(([name]) => name === "hung")).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(2);

    hungGate.reject(new Error("aborted"));
  });

  it("applies bounded exponential backoff to failing keep-alive reconnects and resets on demand", async () => {
    vi.useFakeTimers();
    const { manager, lifecycle } = createSchedulerFixture();
    const definition = makeDefinition("keep-alive");
    const connect = vi.spyOn(manager, "connect").mockRejectedValue(new Error("server down"));
    lifecycle.registerServer("flaky", definition, { idleTimeout: 0 });
    lifecycle.markKeepAlive("flaky", definition);

    lifecycle.startHealthChecks(30_000);
    const steps: ReadonlyArray<readonly [number, number]> = [
      [30_000, 1],
      [30_000, 2],
      [30_000, 2],
      [30_000, 3],
      [90_000, 3],
      [30_000, 4],
      [240_000, 5],
      [270_000, 5],
      [30_000, 6],
    ];
    for (const [advanceMs, expectedCalls] of steps) {
      await vi.advanceTimersByTimeAsync(advanceMs);
      expect(connect).toHaveBeenCalledTimes(expectedCalls);
    }

    lifecycle.resetReconnectBackoff("flaky");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(7);
  });

  it("keeps reconnect checks at normal cadence after backoff expires during pending OAuth", async () => {
    vi.useFakeTimers();
    const pendingAuth = vi.fn<() => boolean>().mockReturnValue(false);
    const { manager, lifecycle } = createSchedulerFixture(pendingAuth);
    const definition = makeDefinition("keep-alive");
    const connect = vi.spyOn(manager, "connect").mockRejectedValue(new Error("server down"));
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

  it("preserves already-due keep-alive and idle deadlines across unrelated connection changes", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const { manager, lifecycle } = createSchedulerFixture();
    const kaDef = makeDefinition("keep-alive");
    const lazyDef = makeDefinition("lazy");
    const otherDef = makeDefinition("lazy");
    const start = Date.now();
    const kaConnection = makeStubConnection(kaDef, { lastUsedAt: start });
    const lazyConnection = makeStubConnection(lazyDef, { lastUsedAt: start });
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

    await vi.advanceTimersByTimeAsync(25_000);
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledWith("ka", kaDef, expect.any(AbortSignal));

    lazyIdle = false;
    await vi.advanceTimersByTimeAsync(20_000);
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(close).not.toHaveBeenCalled();

    lazyIdle = true;
    await vi.advanceTimersByTimeAsync(15_000);
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(close).toHaveBeenCalledWith("lazy", "idle");

    close.mockClear();
    lazyConnection.lastUsedAt = Date.now() - 120_000;
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledWith("lazy", "idle");
  });

  it("fences stale reconnect and idle-close completions across server generations", async () => {
    const { manager, lifecycle } = createSchedulerFixture();
    const connectGate1 = Promise.withResolvers<ServerConnection>();
    const connectGate2 = Promise.withResolvers<ServerConnection>();
    const closeGate1 = Promise.withResolvers<undefined>();
    const closeGate2 = Promise.withResolvers<undefined>();
    let connectCalls = 0;
    let closeCalls = 0;

    vi.spyOn(manager, "getConnection").mockReturnValue(undefined);
    vi.spyOn(manager, "connect").mockImplementation(() => {
      connectCalls += 1;
      return connectCalls === 1 ? connectGate1.promise : connectGate2.promise;
    });
    vi.spyOn(manager, "isIdle").mockReturnValue(true);
    const closeSpy = vi.spyOn(manager, "close").mockImplementation(async () => {
      closeCalls += 1;
      await (closeCalls === 1 ? closeGate1.promise : closeGate2.promise);
    });
    vi.spyOn(manager, "closeAll").mockResolvedValue(undefined);

    const onReconnect = vi.fn<(name: string) => void>();
    const onReconnectFailure = vi.fn<(name: string, error: unknown) => void>();
    const onIdleShutdown = vi.fn<(name: string) => void>();
    lifecycle.setReconnectCallback(onReconnect);
    lifecycle.setReconnectFailureCallback(onReconnectFailure);
    lifecycle.setIdleShutdownCallback(onIdleShutdown);

    const defA: ServerEntry = { url: "https://a.example.test/mcp", lifecycle: "keep-alive" };
    const defIdle: ServerEntry = { url: "https://idle.example.test/mcp", lifecycle: "lazy" };
    lifecycle.registerServer("a", defA);
    lifecycle.markKeepAlive("a", defA);
    lifecycle.registerServer("idle", defIdle, { idleTimeout: 1 });

    lifecycle.startHealthChecks(10);
    await vi.waitFor(() => {
      expect(connectCalls).toBe(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    lifecycle.unregisterServer("a");
    lifecycle.registerServer("a", defA);
    lifecycle.markKeepAlive("a", defA);
    lifecycle.unregisterServer("idle");
    lifecycle.registerServer("idle", defIdle, { idleTimeout: 1 });

    connectGate1.resolve(makeStubConnection(defA));
    closeGate1.resolve(undefined);
    await delay(25);

    expect(onReconnect).not.toHaveBeenCalled();
    expect(onReconnectFailure).not.toHaveBeenCalled();
    expect(onIdleShutdown).not.toHaveBeenCalled();

    connectGate2.resolve(makeStubConnection(defA));
    closeGate2.resolve(undefined);
  });
});
