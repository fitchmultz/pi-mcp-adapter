import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { maybeStartUiSession, summarizeUiSessionResult } from "../../ui-session.ts";
import { startUiServer, type UiServerHandle } from "../../ui-server.ts";
import {
  SERVER_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
} from "../../ui-stream-types.ts";
import { createTestState } from "../test-state.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";
import { connectSSE } from "../fixtures/strict-ui-boundaries-http.ts";
import {
  createMockConsentManager,
  createMockManager,
} from "../fixtures/strict-ui-boundaries-manager.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "../fixtures/strict-ui-boundaries-wire.ts";
import { hostConfiguration } from "../fixtures/host-document.ts";

const MAX_BODY_SIZE = 2 * 1024 * 1024;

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

const streamFirstRequest = {
  serverName: "test-server",
  toolName: "some_tool",
  toolArgs: { graph: "first" },
  uiResourceUri: "ui://test/widget",
  streamMode: "stream-first" as const,
};

async function makeWireUiState() {
  const wire = new UiBoundaryWire();
  const manager = await connectUiBoundaryWire(wire);
  const openBrowser = vi.fn<() => Promise<void>>(async () => {});
  const state = createTestState({
    manager,
    config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
    openBrowser,
  });
  onTestFinished(async () => {
    state.uiServer?.close("test-cleanup");
    await manager.closeAll();
    await wire.close();
  });
  return { wire, state, openBrowser };
}

async function openViewerEvents(handle: UiServerHandle, headers?: Record<string, string>) {
  const events: Array<{ name: string; data: unknown }> = [];
  const connection = await connectSSE(
    `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
    (name, data) => events.push({ name, data }),
    headers ?? {},
  );
  onTestFinished(connection.close);
  return { events, close: connection.close };
}

async function notifyStreamPatch(
  wire: UiBoundaryWire,
  streamToken: string,
  streamId: string | undefined,
  selected: string,
): Promise<void> {
  await wire.notify({
    method: SERVER_STREAM_RESULT_PATCH_METHOD,
    params: {
      streamToken,
      result: {
        structuredContent: {
          selected,
          [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
            streamId,
            sequence: 1,
            frameType: "patch",
            phase: "detail",
            status: "ok",
          },
        },
      },
    },
  });
}

function postJsonBody(url: string, body: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: unknown) => {
          assert(Buffer.isBuffer(chunk));
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let responseBody: unknown;
          try {
            responseBody = JSON.parse(text);
          } catch {
            responseBody = text;
          }
          resolve({ status: res.statusCode ?? 0, body: responseBody });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("UI viewer reuse and HTTP body handling", () => {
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
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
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
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: { call: 1 },
      uiResourceUri: "ui://app",
    };
    const first = await maybeStartUiSession(state, request);
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    expect(openBrowser).toHaveBeenCalledTimes(1);

    const { events, close } = await openViewerEvents(handle);
    try {
      await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");
      const connected = await maybeStartUiSession(state, {
        ...request,
        toolArgs: { call: 2 },
      });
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
    const reopened = await maybeStartUiSession(state, {
      ...request,
      toolArgs: { call: 3 },
    });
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
    handle.close("test-cleanup");
  });

  it("retries a failed browser launch on reuse without claiming an open viewer while it fails", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    openBrowser.mockRejectedValue(new Error("xdg-open unavailable"));
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: { call: 1 },
      uiResourceUri: "ui://app",
    };
    const first = await maybeStartUiSession(state, request);
    assert.ok(first);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    const originalHandle = state.uiServer;
    assert.ok(originalHandle);
    const firstSummary = summarizeUiSessionResult(first);
    expect(firstSummary.uiOpen).toBe(false);
    expect(firstSummary.uiUrl).toBe(first.url);
    expect(firstSummary.message).toContain("xdg-open unavailable");

    const second = await maybeStartUiSession(state, { ...request, toolArgs: { call: 2 } });
    assert.ok(second);
    expect(openBrowser).toHaveBeenCalledTimes(2);
    expect(state.uiServer).toBe(originalHandle);
    const secondSummary = summarizeUiSessionResult(second);
    expect(secondSummary.uiOpen).toBe(false);
    expect(secondSummary.message).not.toBe("Updated the open UI.");

    openBrowser.mockResolvedValueOnce(undefined);
    const third = await maybeStartUiSession(state, { ...request, toolArgs: { call: 3 } });
    assert.ok(third);
    expect(openBrowser).toHaveBeenCalledTimes(3);
    expect(third.reused).toBe(true);
    expect(summarizeUiSessionResult(third)).toMatchObject({
      uiOpen: true,
      message: "Updated the open UI.",
    });
    third.close("call-complete");
    state.uiServer?.close("test-cleanup");
  });

  it("keeps a viewer attach and close during relaunch for the next reuse", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: { call: 1 },
      uiResourceUri: "ui://app",
    };
    const first = await maybeStartUiSession(state, request);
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
    const reopening = maybeStartUiSession(state, { ...request, toolArgs: { call: 2 } });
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
    const next = await maybeStartUiSession(state, { ...request, toolArgs: { call: 3 } });
    assert.ok(next);
    expect(openBrowser).toHaveBeenCalledTimes(3);
    next.close("call-complete");
    handle.close("test-cleanup");
  });

  it("reuses a stream-first UI without eager input and delivers the final result over HTTP", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { wire, state, openBrowser } = await makeWireUiState();
    const fresh = await maybeStartUiSession(state, streamFirstRequest);
    assert.ok(fresh);
    const handle = state.uiServer;
    assert.ok(handle);
    const { events } = await openViewerEvents(handle);
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");

    const reused = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      toolArgs: { graph: "second" },
    });
    assert.ok(reused);
    assert(reused.streamToken !== undefined && reused.streamToken !== "");
    expect(reused.reused).toBe(true);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(state.uiServer).toBe(handle);
    await wire.notify({
      method: SERVER_STREAM_RESULT_PATCH_METHOD,
      params: {
        streamToken: reused.streamToken,
        result: { structuredContent: { selected: "node" } },
      },
    });
    await expect.poll(() => events.some((event) => event.name === "result-patch")).toBe(true);
    expect(events.map((event) => event.name)).not.toContain("tool-input");

    reused.sendToolResult({ content: [{ type: "text", text: "final result" }] });
    await expect.poll(() => events.some((event) => event.name === "tool-result")).toBe(true);
    expect(events.map((event) => event.name)).toEqual([
      "host-context",
      "result-patch",
      "tool-result",
    ]);
    expect(events.find((event) => event.name === "tool-result")?.data).toMatchObject({
      content: [{ type: "text", text: "final result" }],
      structuredContent: {
        [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
          frameType: "final",
          phase: "settled",
          status: "ok",
          streamId: reused.streamId,
        },
      },
    });
    reused.close("call-complete");
    fresh.close("test-cleanup");
  });

  it("replays only the new stream-first call after reuse while keeping connected viewers ordered", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { wire, state, openBrowser } = await makeWireUiState();
    const first = await maybeStartUiSession(state, streamFirstRequest);
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    first.sendToolResult({ content: [{ type: "text", text: "first result" }] });
    const connected = await openViewerEvents(handle);
    await expect.poll(() => connected.events.length).toBe(1);
    expect(connected.events[0]?.name).toBe("tool-result");

    const reused = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      toolArgs: { graph: "second" },
    });
    assert.ok(reused);
    assert(reused.streamToken !== undefined && reused.streamToken !== "");
    expect(reused.reused).toBe(true);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(state.uiServer).toBe(handle);
    await expect
      .poll(() => connected.events.map(({ name }) => name))
      .toEqual(["tool-result", "host-context"]);
    expect(connected.events[1]?.data).toMatchObject({
      [UI_STREAM_HOST_CONTEXT_KEY]: { mode: "stream-first", streamId: reused.streamId },
    });

    const fresh = await openViewerEvents(handle);
    await expect.poll(() => fresh.events.length).toBe(1);
    expect(fresh.events.map(({ name }) => name)).toEqual(["host-context"]);
    await notifyStreamPatch(wire, reused.streamToken, reused.streamId, "node");
    await expect.poll(() => fresh.events.length).toBe(2);
    expect(fresh.events.map(({ name }) => name)).toEqual(["host-context", "result-patch"]);
    await expect.poll(() => connected.events.length).toBe(3);
    expect(connected.events.map(({ name }) => name)).toEqual([
      "tool-result",
      "host-context",
      "result-patch",
    ]);
    expect(connected.events[1]).toEqual(fresh.events[0]);
    expect(connected.events[2]).toEqual(fresh.events[1]);

    reused.sendToolResult({ content: [{ type: "text", text: "second result" }] });
    await expect.poll(() => fresh.events.length).toBe(3);
    await expect.poll(() => connected.events.length).toBe(4);
    expect(fresh.events.map(({ name }) => name)).toEqual([
      "host-context",
      "result-patch",
      "tool-result",
    ]);
    expect(connected.events.slice(1)).toEqual(fresh.events);
    reused.close("call-complete");
    first.close("test-cleanup");
  });

  it("does not inject previous eager input into a reused stream-first call", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { wire, state } = await makeWireUiState();
    const first = await maybeStartUiSession(state, streamFirstRequest);
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    first.sendToolResult({ content: [{ type: "text", text: "first result" }] });
    const connected = await openViewerEvents(handle);
    await expect.poll(() => connected.events.length).toBe(1);

    const eager = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      streamMode: "eager",
      toolArgs: { graph: "eager" },
    });
    assert.ok(eager);
    await expect
      .poll(() => connected.events.map(({ name }) => name))
      .toEqual(["tool-result", "host-context", "tool-input"]);
    eager.sendToolResult({ content: [{ type: "text", text: "eager result" }] });
    await expect
      .poll(() => connected.events.map(({ name }) => name))
      .toEqual(["tool-result", "host-context", "tool-input", "tool-result"]);
    eager.close("call-complete");

    const reused = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      toolArgs: { graph: "stream-first" },
    });
    assert.ok(reused);
    assert(reused.streamToken !== undefined && reused.streamToken !== "");
    const fresh = await openViewerEvents(handle);
    await expect.poll(() => fresh.events.length).toBe(1);
    expect(fresh.events.map(({ name }) => name)).toEqual(["host-context"]);
    await notifyStreamPatch(wire, reused.streamToken, reused.streamId, "next");
    await expect.poll(() => fresh.events.length).toBe(2);
    expect(fresh.events.map(({ name }) => name)).toEqual(["host-context", "result-patch"]);
    await expect.poll(() => connected.events.length).toBe(6);
    expect(connected.events.at(-1)).toEqual(fresh.events[1]);
    reused.sendToolResult({ content: [{ type: "text", text: "reused result" }] });
    await expect.poll(() => fresh.events.length).toBe(3);
    await expect.poll(() => connected.events.length).toBe(7);
    expect(fresh.events.map(({ name }) => name)).toEqual([
      "host-context",
      "result-patch",
      "tool-result",
    ]);
    expect(connected.events.at(-1)).toEqual(fresh.events[2]);
    expect(connected.events.filter(({ name }) => name === "tool-input")).toHaveLength(1);
    reused.close("call-complete");
    first.close("test-cleanup");
  });

  it("refreshes reused stream-first HTML bootstrap and stream context", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { wire, state } = await makeWireUiState();
    const first = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      streamMode: "eager",
      toolArgs: { graph: "eager" },
    });
    assert.ok(first);
    assert(first.streamId !== undefined && first.streamId !== "");
    const handle = state.uiServer;
    assert.ok(handle);
    const connected = await openViewerEvents(handle);

    const reused = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      toolArgs: { graph: "stream-first" },
    });
    assert.ok(reused);
    assert(reused.streamId !== undefined && reused.streamId !== "");
    assert(reused.streamToken !== undefined && reused.streamToken !== "");
    expect(reused.streamId).not.toBe(first.streamId);
    expect(reused.reused).toBe(true);
    expect(connected.events.map(({ name }) => name)).not.toContain("tool-input");
    await expect
      .poll(() => connected.events.find(({ name }) => name === "host-context"))
      .toBeDefined();
    const expectedContext = {
      mode: "stream-first",
      streamId: reused.streamId,
      intermediateResultPatches: true,
      partialInput: false,
    };
    expect(connected.events.find(({ name }) => name === "host-context")?.data).toMatchObject({
      [UI_STREAM_HOST_CONTEXT_KEY]: expectedContext,
    });

    const page = hostConfiguration(await (await fetch(handle.url)).text());
    expect(page.toolArgs).toEqual({});
    expect(page.hostContext).toMatchObject({ [UI_STREAM_HOST_CONTEXT_KEY]: expectedContext });

    const fresh = await openViewerEvents(handle);
    await expect.poll(() => fresh.events.map(({ name }) => name)).toEqual(["host-context"]);
    expect(fresh.events[0]?.data).toMatchObject({
      [UI_STREAM_HOST_CONTEXT_KEY]: expectedContext,
    });
    await notifyStreamPatch(wire, reused.streamToken, reused.streamId, "node");
    await expect
      .poll(() => fresh.events.map(({ name }) => name))
      .toEqual(["host-context", "result-patch"]);
    reused.close("call-complete");
    first.close("test-cleanup");
  });

  it("clears obsolete stream context for connected viewers when a reused call is ordinary", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state } = await makeWireUiState();
    const streaming = await maybeStartUiSession(state, streamFirstRequest);
    assert.ok(streaming);
    const handle = state.uiServer;
    assert.ok(handle);
    const connected = await openViewerEvents(handle);
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("connected");

    const ordinary = await maybeStartUiSession(state, {
      serverName: "test-server",
      toolName: "some_tool",
      toolArgs: { graph: "ordinary" },
      uiResourceUri: "ui://test/widget",
    });
    assert.ok(ordinary);
    expect(ordinary.reused).toBe(true);
    expect(ordinary.streamId).toBeUndefined();
    await expect
      .poll(() => connected.events.map(({ name }) => name))
      .toEqual(["host-context", "tool-input"]);
    expect(connected.events[0]?.data).toMatchObject({ [UI_STREAM_HOST_CONTEXT_KEY]: null });
    const page = hostConfiguration(await (await fetch(handle.url)).text());
    expect(page.hostContext).not.toHaveProperty(UI_STREAM_HOST_CONTEXT_KEY);
    ordinary.close("call-complete");
    streaming.close("test-cleanup");
  });

  it("attributes reused stream summaries to the active call", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state } = await makeWireUiState();
    const first = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      streamMode: "eager",
      toolArgs: { graph: "first" },
    });
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    assert(first.streamId !== undefined && first.streamId !== "");
    first.sendToolResult({ content: [{ type: "text", text: "first success" }] });
    expect(handle.getStreamSummary()).toMatchObject({
      streamId: first.streamId,
      mode: "eager",
      frames: 1,
      finalStatus: "ok",
    });

    const second = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      streamMode: "stream-first",
      toolArgs: { graph: "second" },
    });
    assert.ok(second);
    assert(second.streamId !== undefined && second.streamId !== "");
    expect(second.reused).toBe(true);
    expect(second.streamId).not.toBe(first.streamId);
    second.sendToolResult({
      isError: true,
      content: [{ type: "text", text: "second failed" }],
    });
    expect(handle.getStreamSummary()).toEqual({
      streamId: second.streamId,
      mode: "stream-first",
      frames: 1,
      phases: ["settled"],
      finalStatus: "error",
    });
    second.close("call-complete");
    first.close("test-cleanup");
  });

  it("prefers a live SSE attachment over a stale launcher failure", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, openBrowser } = await makeUiState();
    openBrowser.mockRejectedValue(new Error("xdg-open unavailable"));
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: { call: 1 },
      uiResourceUri: "ui://app",
    };
    const first = await maybeStartUiSession(state, request);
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
    first.close("test-cleanup");
  });

  it("drains oversized authenticated POST bodies and returns a structured size error", async () => {
    const handle = await startUiServer({
      serverName: "test-server",
      toolName: "open_ui",
      toolArgs: {},
      resource: {
        uri: "ui://test/widget",
        html: "<h1>Test</h1>",
        mimeType: "text/html",
        meta: { permissions: {} },
      },
      manager: createMockManager(),
      consentManager: createMockConsentManager(),
    });
    onTestFinished(() => {
      handle.close("test-cleanup");
    });
    const url = `http://127.0.0.1:${handle.port}/proxy/ui/heartbeat`;
    const bodyWithPadding = (length: number) =>
      JSON.stringify({ token: handle.sessionToken, params: {}, pad: "x".repeat(length) });
    const overhead = Buffer.byteLength(bodyWithPadding(0));

    const accepted = await postJsonBody(url, bodyWithPadding(MAX_BODY_SIZE - overhead));
    expect(accepted).toEqual({ status: 200, body: { ok: true, result: {} } });

    const rejected = await postJsonBody(url, bodyWithPadding(MAX_BODY_SIZE - overhead + 1));
    expect(rejected).toEqual({
      status: 413,
      body: { ok: false, error: "Request body too large" },
    });

    const after = await postJsonBody(
      url,
      JSON.stringify({ token: handle.sessionToken, params: {} }),
    );
    expect(after.status).toBe(200);
  });
});
