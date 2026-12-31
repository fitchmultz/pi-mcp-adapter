import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { reconnectServers } from "../../commands.ts";
import { lazyConnect } from "../../init-status.ts";
import { McpLifecycleManager } from "../../lifecycle.ts";
import { logger } from "../../logger.ts";
import { shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { executeCall } from "../../proxy-modes.ts";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import type { ServerDefinition } from "../../types.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

const serverFixture = fileURLToPath(new URL("../fixtures/tools-only-server.mjs", import.meta.url));

function makeDefinition(lifecycle: NonNullable<ServerDefinition["lifecycle"]>): ServerDefinition {
  return { command: process.execPath, args: [serverFixture], lifecycle };
}

function createLifecycleFixture() {
  const manager = new McpServerManager();
  const lifecycle = new McpLifecycleManager(manager, () => false);
  onTestFinished(async () => {
    await lifecycle.gracefulShutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  return { manager, lifecycle };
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

async function churnUnrelatedServer(
  manager: McpServerManager,
  otherDef: ServerDefinition,
  durationMs: number,
): Promise<void> {
  const churnUntil = Date.now() + durationMs;
  while (Date.now() < churnUntil) {
    await manager.connect("other", otherDef);
    await manager.close("other");
    await delay(60);
  }
}

describe("lazy-keep-alive stdio lifecycle", () => {
  beforeAll(() => {
    initTheme();
  });

  it("stays disconnected before first spawn and reconnects after the process dies", async () => {
    const { manager, lifecycle } = createLifecycleFixture();
    const definition = makeDefinition("lazy-keep-alive");
    const connect = vi.spyOn(manager, "connect");
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    lifecycle.startHealthChecks(25);
    await delay(75);
    expect(connect).not.toHaveBeenCalled();

    await manager.connect("srv", definition);
    lifecycle.markKeepAlive("srv", definition);
    await reconnectAfterClose(manager, lifecycle);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("records sanitized reconnect failures and clears them after a later success", async () => {
    const { manager, lifecycle } = createLifecycleFixture();
    const definition = makeDefinition("keep-alive");
    lifecycle.markKeepAlive("srv", definition);
    const onFailure = vi.fn<(name: string, error: unknown) => void>();
    const onSuccess = vi.fn<(name: string) => void>();
    lifecycle.setReconnectFailureCallback(onFailure);
    lifecycle.setReconnectCallback(onSuccess);
    const debugLog = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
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

  it("never idle-shuts a server registered with idleTimeout 0", async () => {
    const { manager, lifecycle } = createLifecycleFixture();
    const definition = makeDefinition("lazy-keep-alive");
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    const connection = await manager.connect("srv", definition);
    connection.lastUsedAt = Date.now() - 120_000;
    lifecycle.startHealthChecks(25);
    await delay(75);
    expect(manager.getConnection("srv")).toBe(connection);
  });

  it("arms an idle timer only after a lazy server connects and closes at its timeout", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const { manager, lifecycle } = createLifecycleFixture();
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

  it("reconnects a crashed keep-alive stdio server on schedule despite unrelated server churn", async () => {
    const { manager, lifecycle } = createLifecycleFixture();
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
    await churnUnrelatedServer(manager, otherDef, 1200);

    expect(onReconnect).toHaveBeenCalledWith("srv");
    const current = manager.getConnection("srv");
    expect(current?.status).toBe("connected");
    expect(current).not.toBe(first);
  });

  it("idle-closes a lazy stdio server on schedule despite unrelated server churn", async () => {
    const { manager, lifecycle } = createLifecycleFixture();
    const lazyDef = makeDefinition("lazy");
    const otherDef = makeDefinition("lazy");
    lifecycle.registerServer("srv", lazyDef, { idleTimeout: 0.005 });
    lifecycle.registerServer("other", otherDef, { idleTimeout: 0 });

    await manager.connect("srv", lazyDef);
    const onIdleShutdown = vi.fn<(name: string) => void>();
    lifecycle.setIdleShutdownCallback(onIdleShutdown);
    lifecycle.startHealthChecks(260);
    await churnUnrelatedServer(manager, otherDef, 1200);

    expect(onIdleShutdown).toHaveBeenCalledWith("srv");
    expect(manager.getConnection("srv")).toBeUndefined();
  });

  it.each([
    {
      entrypoint: "lazyConnect",
      activate: async (
        manager: McpServerManager,
        lifecycle: McpLifecycleManager,
        definition: ServerDefinition,
        host: Awaited<ReturnType<typeof createTestExtensionContext>>,
      ) => {
        const setStatus = vi.spyOn(host.context.ui, "setStatus");
        const state = createTestState({
          config: { settings: { showStatusIcon: false }, mcpServers: { srv: definition } },
          manager,
          lifecycle,
          ui: host.context.ui,
        });
        onTestFinished(() => shutdownOAuth(state.oauthRuntime));
        const ok = await lazyConnect(state, "srv");
        return {
          ok,
          detail: setStatus.mock.calls.some(
            ([key, msg]) => key === "mcp" && msg === "MCP: connecting to srv...",
          ),
        };
      },
    },
    {
      entrypoint: "cached proxy call",
      activate: async (
        manager: McpServerManager,
        lifecycle: McpLifecycleManager,
        definition: ServerDefinition,
      ) => {
        const state = createTestState({
          config: { settings: { toolPrefix: "server" }, mcpServers: { srv: definition } },
          manager,
          lifecycle,
          toolMetadata: new Map([
            ["srv", [{ name: "srv_noop", originalName: "noop", description: "No-op" }]],
          ]),
        });
        onTestFinished(() => shutdownOAuth(state.oauthRuntime));
        const result = await executeCall(state, {
          toolName: "srv_noop",
          args: {},
          serverOverride: "srv",
        });
        return {
          ok: result.isError !== true,
          detail:
            result.content.length === 1 &&
            result.content[0]?.type === "text" &&
            result.content[0].text === "ok",
        };
      },
    },
    {
      entrypoint: "manual reconnect",
      activate: async (
        manager: McpServerManager,
        lifecycle: McpLifecycleManager,
        definition: ServerDefinition,
        host: Awaited<ReturnType<typeof createTestExtensionContext>>,
      ) => {
        const state = createTestState({
          config: { settings: {}, mcpServers: { srv: definition } },
          manager,
          lifecycle,
        });
        onTestFinished(() => shutdownOAuth(state.oauthRuntime));
        await reconnectServers(state, host.context, "srv");
        return {
          ok: manager.getConnection("srv")?.status === "connected",
          detail: true,
        };
      },
    },
  ])("marks $entrypoint first spawns for health-check reconnects", async ({ activate }) => {
    const { manager, lifecycle } = createLifecycleFixture();
    const host = await createTestExtensionContext();
    onTestFinished(host.dispose);
    const definition = makeDefinition("lazy-keep-alive");

    const outcome = await activate(manager, lifecycle, definition, host);
    expect(outcome).toEqual({ ok: true, detail: true });
    await reconnectAfterClose(manager, lifecycle);
    expect(manager.getConnection("srv")?.status).toBe("connected");
  });

  it("arms zero timers while a keep-alive server stays connected and reconnects on transport close", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const { manager, lifecycle } = createLifecycleFixture();
    const definition = makeDefinition("keep-alive");
    lifecycle.registerServer("srv", definition, { idleTimeout: 0 });
    lifecycle.markKeepAlive("srv", definition);
    const first = await manager.connect("srv", definition);
    lifecycle.startHealthChecks(30_000);

    expect(vi.getTimerCount()).toBe(0);

    assert.ok(first.transport instanceof StdioClientTransport, "expected a stdio server");
    const pid = first.transport.pid;
    assert.ok(pid !== null, "expected a spawned server process");
    process.kill(pid, "SIGTERM");
    await vi.waitFor(() => expect(first.status).toBe("closed"), { timeout: 5000 });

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

  it("terminates active stdio child transports on abrupt process exit", async () => {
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
