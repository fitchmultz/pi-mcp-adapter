import assert from "node:assert/strict";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { maybeStartUiSession, summarizeUiSessionResult } from "../../ui-session.ts";
import type { UiServerHandle } from "../../ui-server.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";
import { connectSSE } from "../fixtures/strict-ui-boundaries-http.ts";

async function makeUiState() {
  const { state } = await proxyRuntimeState({
    name: "app",
    uiResourceUri: "ui://app",
    readResource: () => ({
      contents: [{ uri: "ui://app", mimeType: "text/html", text: "<main>App</main>" }],
    }),
  });
  const openBrowser = vi.fn<NonNullable<typeof state.openBrowser>>(async () => {});
  state.openBrowser = openBrowser;
  onTestFinished(() => {
    state.uiServer?.close("test-cleanup");
  });
  return { state, openBrowser };
}

async function openViewerEvents(handle: UiServerHandle) {
  const events: Array<{ name: string; data: unknown }> = [];
  const connection = await connectSSE(
    `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
    (name, data) => events.push({ name, data }),
  );
  onTestFinished(connection.close);
  return { events, close: connection.close };
}

function appRequest(call?: number) {
  return {
    serverName: "demo",
    toolName: "app",
    toolArgs: call === undefined ? {} : { call },
    uiResourceUri: "ui://app",
  };
}

describe("UI viewer reuse lifecycle", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("shares a pending launch and waits for SSE without opening a duplicate tab", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    const launched = Promise.withResolvers<null>();
    openBrowser.mockImplementationOnce(async () => {
      await launched.promise;
    });
    const request = appRequest();
    const first = maybeStartUiSession(state, request);
    await expect.poll(() => openBrowser.mock.calls.length).toBe(1);
    const concurrent = maybeStartUiSession(state, request);
    launched.resolve(null);
    await Promise.all([first, concurrent]);
    expect(openBrowser).toHaveBeenCalledTimes(1);

    const next = await maybeStartUiSession(state, request);
    assert.ok(next);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(next.getViewerError?.()).toBeUndefined();
  });

  it("reopens the viewer on reuse after the real SSE viewer disconnects", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    const first = await maybeStartUiSession(state, appRequest(1));
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    expect(openBrowser).toHaveBeenCalledTimes(1);

    const { events, close } = await openViewerEvents(handle);
    try {
      await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");
      const connected = await maybeStartUiSession(state, appRequest(2));
      assert.ok(connected);
      expect(openBrowser).toHaveBeenCalledTimes(1);
      expect(connected.reused).toBe(true);
      expect(state.uiServer).toBe(handle);
      expect(summarizeUiSessionResult(connected)).toMatchObject({
        uiOpen: true,
        message: "Updated the open UI.",
      });
      await expect.poll(() => events.some((event) => event.name === "tool-input")).toBe(true);
      expect(events.find((event) => event.name === "tool-input")?.data).toEqual({
        arguments: { call: 2 },
      });
      connected.close("call-complete");
    } finally {
      close();
    }

    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("disconnected");
    const reopened = await maybeStartUiSession(state, appRequest(3));
    assert.ok(reopened);
    expect(openBrowser).toHaveBeenCalledTimes(2);
    expect(reopened.reused).toBe(true);
    expect(state.uiServer).toBe(handle);
    expect(summarizeUiSessionResult(reopened)).toMatchObject({
      uiOpen: true,
      message: "Updated the open UI.",
    });

    const { events: replayed, close: closeReplayed } = await openViewerEvents(handle);
    try {
      await expect.poll(() => replayed.some((event) => event.name === "tool-input")).toBe(true);
      expect(replayed.find((event) => event.name === "tool-input")?.data).toEqual({
        arguments: { call: 3 },
      });
      expect(handle.getViewerConnectionState?.()).toBe("connected");
    } finally {
      closeReplayed();
    }
    reopened.close("call-complete");
  });

  it("retries a failed browser launch on reuse without claiming an open viewer while it fails", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    openBrowser.mockRejectedValue(new Error("xdg-open unavailable"));

    const first = await maybeStartUiSession(state, appRequest(1));
    assert.ok(first);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    const originalHandle = state.uiServer;
    assert.ok(originalHandle);
    const firstSummary = summarizeUiSessionResult(first);
    expect(firstSummary.uiOpen).toBe(false);
    expect(firstSummary.uiUrl).toBe(first.url);
    expect(firstSummary.message).toContain("xdg-open unavailable");

    const second = await maybeStartUiSession(state, appRequest(2));
    assert.ok(second);
    expect(openBrowser).toHaveBeenCalledTimes(2);
    expect(state.uiServer).toBe(originalHandle);
    const secondSummary = summarizeUiSessionResult(second);
    expect(secondSummary.uiOpen).toBe(false);
    expect(secondSummary.message).not.toBe("Updated the open UI.");

    openBrowser.mockResolvedValueOnce(undefined);
    const third = await maybeStartUiSession(state, appRequest(3));
    assert.ok(third);
    expect(openBrowser).toHaveBeenCalledTimes(3);
    expect(third.reused).toBe(true);
    expect(summarizeUiSessionResult(third)).toMatchObject({
      uiOpen: true,
      message: "Updated the open UI.",
    });
    third.close("call-complete");
  });

  it("keeps a viewer attach and close during relaunch for the next reuse", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    const first = await maybeStartUiSession(state, appRequest(1));
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    const initialSse = await openViewerEvents(handle);
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");
    initialSse.close();
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("disconnected");

    const relaunch = Promise.withResolvers<null>();
    openBrowser.mockImplementationOnce(async () => {
      await relaunch.promise;
    });
    const reopening = maybeStartUiSession(state, appRequest(2));
    await expect.poll(() => openBrowser.mock.calls.length).toBe(2);
    const duringSse = await openViewerEvents(handle);
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");
    duringSse.close();
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("disconnected");
    relaunch.resolve(null);

    const reopened = await reopening;
    assert.ok(reopened);
    expect(handle.getViewerConnectionState?.()).toBe("disconnected");
    const disconnectedSummary = summarizeUiSessionResult(reopened);
    expect(disconnectedSummary.uiOpen).toBe(false);
    expect(disconnectedSummary.message).toContain("disconnected");
    expect(disconnectedSummary.message).toContain(handle.url);
    expect(disconnectedSummary.message).not.toBe("Updated the open UI.");

    const next = await maybeStartUiSession(state, appRequest(3));
    assert.ok(next);
    expect(openBrowser).toHaveBeenCalledTimes(3);
    next.close("call-complete");
  });

  it("prefers a live SSE attachment over a stale launcher failure", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    openBrowser.mockRejectedValue(new Error("xdg-open unavailable"));

    const first = await maybeStartUiSession(state, appRequest(1));
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    const failedSummary = summarizeUiSessionResult(first);
    expect(failedSummary.uiOpen).toBe(false);
    expect(failedSummary.message).toContain("xdg-open unavailable");

    const sse = await openViewerEvents(handle);
    try {
      await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");
      expect(first.getViewerError?.()).toBeUndefined();
      expect(summarizeUiSessionResult(first)).toMatchObject({
        uiOpen: true,
        uiViewer: "browser",
        uiUrl: first.url,
        message:
          "Interactive UI is open. The app can send chat requests; other activity stays in UI history.",
      });
    } finally {
      sse.close();
    }
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("disconnected");
    expect(summarizeUiSessionResult(first).message).toContain("disconnected");
  });
});
