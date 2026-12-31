import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { maybeStartUiSession, type UiSessionRequest } from "../ui-session.ts";
import { SERVER_STREAM_RESULT_PATCH_METHOD } from "../ui-stream-types.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { createTestState } from "./test-state.ts";
import { closeUiServer, connectUiPeer, openUiEvents, sessionUrl } from "./ui-server.fixtures.ts";

describe("UI server viewer ownership", () => {
  beforeEach(() => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ignores superseded streams without closing the reused viewer", async () => {
    const { wire, manager } = await connectUiPeer();
    const state = createTestState({
      manager,
      config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
    });
    onTestFinished(() => closeUiServer(state.uiServer));

    const sessionRequest: UiSessionRequest = {
      serverName: "test-server",
      toolName: "some_tool",
      toolArgs: { call: 1 },
      uiResourceUri: "ui://test/widget",
      streamMode: "stream-first",
    };

    const stream1 = await maybeStartUiSession(state, sessionRequest);
    assert(stream1);
    assert(stream1.streamToken !== undefined);
    const handle = state.uiServer;
    assert(handle);

    const { events } = await openUiEvents(handle);

    const stream2 = await maybeStartUiSession(state, { ...sessionRequest, toolArgs: { call: 2 } });
    assert(stream2);
    assert(stream2.streamToken !== undefined);
    expect(stream2.reused).toBe(true);
    expect(stream1.isActive()).toBe(false);
    expect(stream2.isActive()).toBe(true);

    await wire.notify({
      method: SERVER_STREAM_RESULT_PATCH_METHOD,
      params: { streamToken: stream1.streamToken, result: { structuredContent: { stale: true } } },
    });
    stream1.sendResultPatch({ content: [{ type: "text", text: "stale-patch" }] });
    stream1.sendToolResult({ content: [{ type: "text", text: "stale-result" }] });
    stream1.sendToolCancelled("stale-cancel");

    stream1.close("caller-1-finished");

    await wire.notify({
      method: SERVER_STREAM_RESULT_PATCH_METHOD,
      params: { streamToken: stream2.streamToken, result: { structuredContent: { fresh: true } } },
    });
    await expect.poll(() => events.some((e) => e.name === "result-patch")).toBe(true);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("stale");
    expect(serialized).toContain('"fresh":true');
    const health = await request(sessionUrl(handle, "/health"));
    expect(health.status).toBe(200);
  });

  it("aborting caller A's request signal does not abort the shared viewer open for caller B", async () => {
    const { wire, manager } = await connectUiPeer();
    const browserStarted = Promise.withResolvers<null>();
    const finishBrowser = Promise.withResolvers<null>();
    const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => {
      browserStarted.resolve(null);
      await finishBrowser.promise;
    });
    const state = createTestState({
      manager,
      config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
      openBrowser,
    });
    onTestFinished(async () => {
      finishBrowser.resolve(null);
      await closeUiServer(state.uiServer);
    });

    const controllerA = new AbortController();
    const baseRequest: UiSessionRequest = {
      serverName: "test-server",
      toolName: "some_tool",
      toolArgs: {},
      uiResourceUri: "ui://test/widget",
    };

    const callA = maybeStartUiSession(state, { ...baseRequest, signal: controllerA.signal });
    await browserStarted.promise;
    const sharedHandle = state.uiServer;
    assert(sharedHandle);

    const callB = maybeStartUiSession(state, { ...baseRequest, toolArgs: { caller: "B" } });
    // Let callB attach to binding.pending before aborting callA.
    await delay(15);

    controllerA.abort(new Error("caller A aborted"));
    await expect(callA).rejects.toThrow("caller A aborted");

    // Shared handle and single viewer launch must remain intact for caller B.
    expect(state.uiServer).toBe(sharedHandle);
    expect(openBrowser).toHaveBeenCalledTimes(1);

    finishBrowser.resolve(null);
    const runtimeB = await callB;
    assert(runtimeB);
    expect(runtimeB.reused).toBe(true);
    expect(runtimeB.viewer).toBe("browser");
    expect(runtimeB.isActive()).toBe(true);
    const health = await request(sessionUrl(sharedHandle, "/health"));
    expect(health.status).toBe(200);
  });

  it("unblocks a pending browser launch when its session is replaced or closed", async () => {
    const { wire, manager } = await connectUiPeer();
    const firstBrowserStarted = Promise.withResolvers<null>();
    const neverResolves = Promise.withResolvers<null>();
    const openBrowser = vi
      .fn<(url: string) => Promise<void>>()
      .mockImplementationOnce(async () => {
        firstBrowserStarted.resolve(null);
        await neverResolves.promise;
      })
      .mockResolvedValueOnce(undefined);
    const state = createTestState({
      manager,
      config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
      openBrowser,
    });
    onTestFinished(async () => {
      neverResolves.resolve(null);
      await closeUiServer(state.uiServer);
    });

    const baseRequest: UiSessionRequest = {
      serverName: "test-server",
      toolName: "first_tool",
      toolArgs: {},
      uiResourceUri: "ui://test/widget",
    };

    const firstOpening = maybeStartUiSession(state, baseRequest);
    await firstBrowserStarted.promise;
    const firstHandle = state.uiServer;
    assert(firstHandle);

    // Replace the session with a different tool while the first openBrowser never settles.
    const replacement = await maybeStartUiSession(state, {
      ...baseRequest,
      toolName: "second_tool",
    });
    assert(replacement);
    expect(state.uiServer).not.toBe(firstHandle);

    // First session must settle promptly to null without hanging on neverResolves.
    const settled = await Promise.race([
      firstOpening.then((result) => ({ kind: "settled" as const, result })),
      delay(500).then(() => ({ kind: "timed-out" as const })),
    ]);
    expect(settled).toEqual({ kind: "settled", result: null });

    // Also verify handle.close() unblocks a pending viewer launch directly.
    const secondBrowserStarted = Promise.withResolvers<null>();
    const secondNeverResolves = Promise.withResolvers<null>();
    openBrowser.mockImplementationOnce(async () => {
      secondBrowserStarted.resolve(null);
      await secondNeverResolves.promise;
    });
    onTestFinished(() => secondNeverResolves.resolve(null));

    const thirdOpening = maybeStartUiSession(state, {
      ...baseRequest,
      toolName: "third_tool",
    });
    await secondBrowserStarted.promise;
    const thirdHandle = state.uiServer;
    assert(thirdHandle);
    thirdHandle.close("manual-close");

    const thirdSettled = await Promise.race([
      thirdOpening.then((result) => ({ kind: "settled" as const, result })),
      delay(500).then(() => ({ kind: "timed-out" as const })),
    ]);
    expect(thirdSettled).toEqual({ kind: "settled", result: null });
  });
});
