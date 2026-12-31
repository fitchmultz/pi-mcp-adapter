import {
  createPi,
  createState,
  mocks,
  useIndexLifecycleFixture,
} from "./index-lifecycle-harness.ts";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { startUiServer } from "../ui-server.ts";
import type { McpExtensionState } from "../state.ts";
import { MCP_STATUS_EVENT } from "../mcp-status.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

describe("MCP session startup and shutdown", () => {
  useIndexLifecycleFixture();

  it("starts a replacement init immediately and shuts down stale init results", async () => {
    const first = Promise.withResolvers<McpExtensionState>();
    const second = Promise.withResolvers<McpExtensionState>();
    mocks.initializeMcp.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = await createPi();
    mcpAdapter(api);

    const sessionStart = handlers.get("session_start");

    await sessionStart({}, {});
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownOAuth).not.toHaveBeenCalled();
    const firstRuntime = requireValue(mocks.initializeMcp.mock.calls[0]?.[3]?.oauthRuntime);

    await sessionStart({}, {});
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(mocks.shutdownOAuth).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownOAuth).toHaveBeenCalledWith(firstRuntime);

    const activeState = createState();
    const activeShutdown = vi.spyOn(activeState.lifecycle, "gracefulShutdown");
    second.resolve(activeState);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.updateStatusBar).toHaveBeenCalledWith(activeState);
    expect(activeShutdown).not.toHaveBeenCalled();

    const staleState = createState();
    staleState.statusEvents = api.events;
    const publishStatus = vi.fn<(payload: unknown) => void>();
    api.events.on(MCP_STATUS_EVENT, publishStatus);
    const staleShutdown = vi.spyOn(staleState.lifecycle, "gracefulShutdown");
    first.resolve(staleState);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(staleState);
    expect(mocks.flushMetadataCache).toHaveBeenCalledWith(staleState);
    expect(staleShutdown).toHaveBeenCalledTimes(1);
    expect(publishStatus).not.toHaveBeenCalled();
  });

  it("bounds the proxy tool wait when session initialization stalls", async () => {
    const never = Promise.withResolvers<McpExtensionState>();
    mocks.initializeMcp.mockReturnValue(never.promise);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, tool: registeredTool } = await createPi();
    mcpAdapter(api);
    await handlers.get("session_start")({}, {});
    vi.useFakeTimers();
    try {
      const proxyTool = registeredTool("mcp");
      const resultPromise = proxyTool.execute("call-1", { action: "search", query: "demo" });
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await resultPromise;

      expect(result.details).toEqual({ error: "init_timeout", timeoutMs: 30_000 });
      const again = proxyTool.execute("call-2", { action: "search", query: "demo" });
      await vi.advanceTimersByTimeAsync(0);
      const immediate = await Promise.race([again, Promise.resolve(null)]);
      expect(immediate?.details).toEqual(result.details);
      expect(mocks.executeSearch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports shutdown persistence failures only after all cleanup has finished", async () => {
    const state = createState();
    const cleanup: PromiseWithResolvers<void> = Promise.withResolvers();
    const cleanupStarted: PromiseWithResolvers<void> = Promise.withResolvers();
    const gracefulShutdown = vi
      .spyOn(state.lifecycle, "gracefulShutdown")
      .mockImplementation(() => {
        cleanupStarted.resolve();
        return cleanup.promise;
      });
    const uiServer = await startUiServer({
      serverName: "demo",
      toolName: "view",
      toolArgs: {},
      resource: { uri: "ui://demo/view", html: "<p>Cleanup</p>", mimeType: "text/html", meta: {} },
      manager: state.manager,
      consentManager: state.consentManager,
      port: 0,
    });
    const close = uiServer.close.bind(uiServer);
    vi.spyOn(uiServer, "close").mockImplementation((reason) => {
      close(reason);
      throw new Error("UI cleanup failed");
    });
    state.uiServer = uiServer;
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, shutdownCallback } = await createPi();
    adapter(api);
    await handlers.get("session_start")({}, {});
    await Promise.resolve();
    mocks.flushMetadataCache.mockImplementation(() => {
      throw new Error("metadata persistence failed");
    });
    mocks.shutdownOAuth.mockRejectedValue(new Error("OAuth cleanup failed"));
    let finished = false;
    const outcome = Promise.allSettled([
      shutdownCallback().finally(() => {
        finished = true;
      }),
    ]);
    await cleanupStarted.promise;
    expect(state.uiServer).toBeNull();
    expect(gracefulShutdown).toHaveBeenCalledOnce();
    expect(mocks.shutdownOAuth).toHaveBeenCalled();
    expect(finished).toBe(false);
    cleanup.resolve();
    const result = requireValue((await outcome)[0]);
    assert.equal(result.status, "rejected");
    const error: unknown = result.reason;
    assert(error instanceof AggregateError);
    expect(error.message).toContain("persistence/cleanup failed");
    const causes: unknown[] = error.errors;
    expect(causes).toHaveLength(2);
    const stateFailure = requireValue(causes[0]);
    assert(stateFailure instanceof AggregateError);
    const stateCauses: unknown[] = stateFailure.errors;
    expect(
      stateCauses.map((cause) => {
        assert(cause instanceof Error);
        return cause.message;
      }),
    ).toEqual(["UI cleanup failed", "metadata persistence failed"]);
  });

  it("flushes metadata before releasing the OAuth session on shutdown", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers } = await createPi();
    adapter(api);
    await handlers.get("session_start")();
    await nextTurn();

    const oauth = requireValue(mocks.initializeMcp.mock.calls[0]?.[3]?.oauthRuntime);
    mocks.flushMetadataCache.mockImplementation(() => {
      expect(oauth.signal.aborted).toBe(false);
    });
    await handlers.get("session_shutdown")();

    expect(mocks.flushMetadataCache).toHaveBeenCalledWith(state);
    expect(mocks.shutdownOAuth).toHaveBeenCalledWith(oauth);
  });

  it.each([true, false])(
    "reports startup failure through the active host output (UI=%s)",
    async (hasUI) => {
      const failure = "MCP initialization failed: init boom";
      mocks.initializeMcp.mockRejectedValue(new Error("init boom"));
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const notify = vi.fn<(message: string, type?: string) => void>();
      const ctx = { hasUI, ui: { notify } };
      try {
        const { default: adapter } = await import("../index.ts");
        const { api, handlers, command } = await createPi();
        adapter(api);
        await handlers.get("session_start")({}, ctx);
        await nextTurn();

        expect(
          requireValue(mocks.initializeMcp.mock.calls[0]?.[3]?.oauthRuntime).signal.aborted,
        ).toBe(true);
        const notifications = hasUI ? [[failure, "error"]] : [];
        expect(notify.mock.calls).toEqual(notifications);
        expect(consoleError.mock.calls).toEqual(hasUI ? [] : [[failure]]);
        notify.mockClear();
        await command("mcp").handler("status", ctx);
        expect(notify.mock.calls).toEqual(notifications);
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it("returns the stored initialization failure from a gateway waiting for initialization", async () => {
    const initialization = Promise.withResolvers<McpExtensionState>();
    mocks.initializeMcp.mockReturnValue(initialization.promise);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      // The assertion below owns the expected initialization diagnostic.
    });
    try {
      const { createMcpAdapter } = await import("../index.ts");
      const { api, handlers, tool: registeredTool } = await createPi();
      createMcpAdapter()(api);
      await handlers.get("session_start")({}, {});
      const call = registeredTool("mcp").execute("init-wait", { action: "status" });
      await nextTurn();
      initialization.reject(new Error("init boom"));
      const result = await call;
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ error: "init_failed", message: "init boom" });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps UI log routing active while shutdown flush runs", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const notify = vi.fn<(message: string, type?: "info" | "warning" | "error") => void>();
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {
      return;
    });
    try {
      const { default: adapter } = await import("../index.ts");
      const { logger } = await import("../logger.ts");
      mocks.flushMetadataCache.mockImplementation(() => {
        logger.warn("MCP: shutdown flush busy");
      });
      const { api, handlers } = await createPi();
      adapter(api);
      await handlers.get("session_start")({}, { hasUI: true, ui: { notify } });
      await nextTurn();

      await handlers.get("session_shutdown")({}, { hasUI: true, ui: { notify } });
      expect(consoleWarn).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith("[MCP-UI:WARN] MCP: shutdown flush busy", "warning");

      logger.warn("MCP: after shutdown cleanup");
      expect(consoleWarn).toHaveBeenCalledWith("[MCP-UI:WARN] MCP: after shutdown cleanup");
    } finally {
      consoleWarn.mockRestore();
    }
  });
});
