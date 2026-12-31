import assert from "node:assert/strict";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { maybeStartUiSession } from "../../ui-session.ts";
import type { UiServerHandle } from "../../ui-server.ts";
import {
  SERVER_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
} from "../../ui-stream-types.ts";
import { createTestState } from "../test-state.ts";
import { connectSSE } from "../fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "../fixtures/strict-ui-boundaries-wire.ts";
import { hostConfiguration } from "../fixtures/host-document.ts";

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

async function openViewerEvents(handle: UiServerHandle) {
  const events: Array<{ name: string; data: unknown }> = [];
  const connection = await connectSSE(
    `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
    (name, data) => events.push({ name, data }),
  );
  onTestFinished(connection.close);
  return { events, names: () => events.map(({ name }) => name) };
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

describe("UI streaming session reuse", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("replays only the reused stream-first call without eager input while keeping viewers ordered", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { wire, state, openBrowser } = await makeWireUiState();
    const first = await maybeStartUiSession(state, streamFirstRequest);
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);
    first.sendToolResult({ content: [{ type: "text", text: "first result" }] });

    const connected = await openViewerEvents(handle);
    await expect.poll(() => connected.names()).toEqual(["tool-result"]);

    const reused = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      toolArgs: { graph: "second" },
    });
    assert.ok(reused);
    assert(reused.streamToken !== undefined && reused.streamToken !== "");
    expect(reused.reused).toBe(true);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(state.uiServer).toBe(handle);
    await expect.poll(() => connected.names()).toEqual(["tool-result", "host-context"]);
    expect(connected.events[1]?.data).toMatchObject({
      [UI_STREAM_HOST_CONTEXT_KEY]: { mode: "stream-first", streamId: reused.streamId },
    });

    const fresh = await openViewerEvents(handle);
    await expect.poll(() => fresh.names()).toEqual(["host-context"]);
    await notifyStreamPatch(wire, reused.streamToken, reused.streamId, "node");
    await expect.poll(() => fresh.names()).toEqual(["host-context", "result-patch"]);
    await expect
      .poll(() => connected.names())
      .toEqual(["tool-result", "host-context", "result-patch"]);
    expect(connected.events[1]).toEqual(fresh.events[0]);
    expect(connected.events[2]).toEqual(fresh.events[1]);

    reused.sendToolResult({ content: [{ type: "text", text: "second result" }] });
    await expect.poll(() => fresh.names()).toEqual(["host-context", "result-patch", "tool-result"]);
    await expect
      .poll(() => connected.names())
      .toEqual(["tool-result", "host-context", "result-patch", "tool-result"]);
    expect(connected.events.slice(1)).toEqual(fresh.events);
    expect(fresh.events.find(({ name }) => name === "tool-result")?.data).toMatchObject({
      content: [{ type: "text", text: "second result" }],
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
      .poll(() => connected.names())
      .toEqual(["tool-result", "host-context", "tool-input"]);
    eager.sendToolResult({ content: [{ type: "text", text: "eager result" }] });
    await expect
      .poll(() => connected.names())
      .toEqual(["tool-result", "host-context", "tool-input", "tool-result"]);
    eager.close("call-complete");

    const reused = await maybeStartUiSession(state, {
      ...streamFirstRequest,
      toolArgs: { graph: "stream-first" },
    });
    assert.ok(reused);
    assert(reused.streamToken !== undefined && reused.streamToken !== "");
    const fresh = await openViewerEvents(handle);
    await expect.poll(() => fresh.names()).toEqual(["host-context"]);
    await notifyStreamPatch(wire, reused.streamToken, reused.streamId, "next");
    await expect.poll(() => fresh.names()).toEqual(["host-context", "result-patch"]);
    await expect.poll(() => connected.events.length).toBe(6);
    expect(connected.events.at(-1)).toEqual(fresh.events[1]);

    reused.sendToolResult({ content: [{ type: "text", text: "reused result" }] });
    await expect.poll(() => fresh.names()).toEqual(["host-context", "result-patch", "tool-result"]);
    await expect.poll(() => connected.events.length).toBe(7);
    expect(connected.events.at(-1)).toEqual(fresh.events[2]);
    expect(connected.names().filter((name) => name === "tool-input")).toHaveLength(1);
    reused.close("call-complete");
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
    expect(connected.names()).not.toContain("tool-input");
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
    await expect.poll(() => fresh.names()).toEqual(["host-context"]);
    expect(fresh.events[0]?.data).toMatchObject({
      [UI_STREAM_HOST_CONTEXT_KEY]: expectedContext,
    });
    await notifyStreamPatch(wire, reused.streamToken, reused.streamId, "node");
    await expect.poll(() => fresh.names()).toEqual(["host-context", "result-patch"]);
    reused.close("call-complete");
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
    await expect.poll(() => connected.names()).toEqual(["host-context", "tool-input"]);
    expect(connected.events[0]?.data).toMatchObject({ [UI_STREAM_HOST_CONTEXT_KEY]: null });
    const page = hostConfiguration(await (await fetch(handle.url)).text());
    expect(page.hostContext).not.toHaveProperty(UI_STREAM_HOST_CONTEXT_KEY);
    ordinary.close("call-complete");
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
  });
});
