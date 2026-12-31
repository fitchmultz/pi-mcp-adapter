import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import { executeUiMessages } from "../proxy-ui-messages.ts";
import { McpServerManager } from "../server-manager.ts";
import type { UiResourceContent } from "../ui-resource-meta.ts";
import { startUiServer, type UiServerHandle, type UiServerOptions } from "../ui-server.ts";
import {
  maybeStartUiSession,
  summarizeUiSessionResult,
  type UiSessionRequest,
} from "../ui-session.ts";
import {
  SERVER_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
  getUiStreamHostContext,
  getVisualizationStreamEnvelope,
  serverStreamResultPatchNotificationSchema,
} from "../ui-stream-types.ts";
import { hostConfiguration } from "./fixtures/host-document.ts";
import { connectSSE } from "./fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";
import { createTestState } from "./test-state.ts";

function createMockResource(): UiResourceContent {
  return {
    uri: "ui://test/widget",
    html: "<h1>Test</h1>",
    mimeType: "text/html",
    meta: { permissions: {} },
  };
}

async function startTrackedUiServer(
  overrides: Partial<UiServerOptions> = {},
): Promise<UiServerHandle> {
  const handle = await startUiServer({
    serverName: "test-server",
    toolName: "test_tool",
    toolArgs: { key: "value" },
    resource: createMockResource(),
    manager: new McpServerManager(),
    consentManager: new ConsentManager(),
    ...overrides,
  });
  onTestFinished(() => {
    handle.close("test-cleanup");
  });
  return handle;
}

async function attachWireManager(serverName = "test-server") {
  const wire = new UiBoundaryWire();
  const manager = await connectUiBoundaryWire(wire, serverName);
  onTestFinished(async () => {
    await manager.closeAll();
    await wire.close();
  });
  return { wire, manager };
}

describe("UI Streaming", () => {
  describe("stream context, envelope, and notification schemas", () => {
    it.each([
      { label: "undefined", input: undefined },
      { label: "empty object", input: {} },
      { label: "non-object stream value", input: { [UI_STREAM_HOST_CONTEXT_KEY]: "invalid" } },
      { label: "unknown mode", input: { [UI_STREAM_HOST_CONTEXT_KEY]: { mode: "invalid" } } },
    ])("rejects invalid host stream context ($label)", ({ input }) => {
      expect(getUiStreamHostContext(input)).toBeUndefined();
    });

    it.each([
      {
        mode: "eager" as const,
        streamId: "abc-123",
        intermediateResultPatches: false,
        partialInput: false,
      },
      {
        mode: "stream-first" as const,
        streamId: "xyz-789",
        intermediateResultPatches: true,
        partialInput: false,
      },
    ])("parses valid $mode host stream context", (expected) => {
      expect(getUiStreamHostContext({ [UI_STREAM_HOST_CONTEXT_KEY]: expected })).toEqual(expected);
    });

    it.each([
      { label: "undefined", input: undefined },
      { label: "null", input: null },
      { label: "string", input: "string" },
      { label: "array", input: [] },
      { label: "empty object", input: {} },
      { label: "unrelated object", input: { other: "data" } },
      {
        label: "missing required fields",
        input: { [UI_STREAM_STRUCTURED_CONTENT_KEY]: { streamId: "abc" } },
      },
    ])("rejects invalid visualization envelope ($label)", ({ input }) => {
      expect(getVisualizationStreamEnvelope(input)).toBeUndefined();
    });

    it.each([
      {
        label: "minimal patch envelope",
        envelope: {
          streamId: "stream-1",
          sequence: 0,
          frameType: "patch" as const,
          phase: "shell" as const,
          status: "ok" as const,
        },
      },
      {
        label: "checkpoint envelope with optional fields",
        envelope: {
          streamId: "stream-2",
          sequence: 5,
          frameType: "checkpoint" as const,
          phase: "detail" as const,
          status: "ok" as const,
          message: "Checkpoint ready",
          spec: { kind: "mermaid" },
          checkpoint: { kind: "mermaid", code: "graph LR" },
        },
      },
    ])("parses valid $label", ({ envelope }) => {
      expect(
        getVisualizationStreamEnvelope({ [UI_STREAM_STRUCTURED_CONTENT_KEY]: envelope }),
      ).toEqual(envelope);
    });

    it.each([
      {
        label: "valid notification",
        input: {
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: {
            streamToken: "token-123",
            result: {
              content: [{ type: "text", text: "test" }],
              structuredContent: { data: "value" },
            },
          },
        },
        valid: true,
      },
      {
        label: "wrong method",
        input: {
          method: "wrong/method",
          params: { streamToken: "token-123", result: { content: [] } },
        },
        valid: false,
      },
      {
        label: "missing streamToken",
        input: {
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: { result: { content: [] } },
        },
        valid: false,
      },
    ])("validates server stream patch notification ($label)", ({ input, valid }) => {
      expect(serverStreamResultPatchNotificationSchema.safeParse(input).success).toBe(valid);
    });
  });

  describe("McpServerManager stream listeners", () => {
    it("routes notifications by stream token and stops delivering to removed listeners", async () => {
      const { wire, manager } = await attachWireManager("server-b");
      const listener1 = vi.fn<Parameters<McpServerManager["registerUiStreamListener"]>[1]>();
      const listener2 = vi.fn<Parameters<McpServerManager["registerUiStreamListener"]>[1]>();
      const removed = vi.fn<Parameters<McpServerManager["registerUiStreamListener"]>[1]>();

      manager.registerUiStreamListener("token-1", listener1);
      manager.registerUiStreamListener("token-2", listener2);
      manager.registerUiStreamListener("token-removed", removed);
      manager.removeUiStreamListener("token-removed");

      await wire.notify({
        method: SERVER_STREAM_RESULT_PATCH_METHOD,
        params: {
          streamToken: "token-removed",
          result: { content: [{ type: "text", text: "dropped" }] },
        },
      });
      await wire.notify({
        method: SERVER_STREAM_RESULT_PATCH_METHOD,
        params: {
          streamToken: "token-2",
          result: { content: [{ type: "text", text: "patch-2" }] },
        },
      });

      await vi.waitFor(() => expect(listener2).toHaveBeenCalledOnce());
      expect(removed).not.toHaveBeenCalled();
      expect(listener1).not.toHaveBeenCalled();
      expect(listener2).toHaveBeenCalledWith("server-b", {
        streamToken: "token-2",
        result: { content: [{ type: "text", text: "patch-2" }] },
      });
    });
  });

  describe("UiServer SSE checkpoints, reuse, and summaries", () => {
    it("assigns sequential SSE IDs and replays from the latest checkpoint for fresh connections", async () => {
      const handle = await startTrackedUiServer();
      const url = `http://localhost:${handle.port}/events?session=${handle.sessionToken}`;
      const seenIds: number[] = [];
      const sse1 = await connectSSE(url, (_name, _data, id) => {
        if (id !== undefined && id !== "") {
          seenIds.push(Number(id));
        }
      });
      try {
        for (const frame of [
          { sequence: 0, frameType: "patch", phase: "shell" },
          { sequence: 1, frameType: "checkpoint", phase: "detail" },
          { sequence: 2, frameType: "patch", phase: "detail" },
        ]) {
          handle.sendResultPatch({
            content: [],
            structuredContent: {
              [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
                streamId: "s1",
                status: "ok",
                ...frame,
              },
            },
          });
        }
        await expect.poll(() => seenIds.length).toBe(3);
      } finally {
        sse1.close();
      }

      expect(seenIds.every((id) => !Number.isNaN(id))).toBe(true);
      expect(seenIds[1]).toBeGreaterThan(seenIds[0] ?? Number.NaN);
      expect(seenIds[2]).toBeGreaterThan(seenIds[1] ?? Number.NaN);

      const freshEvents: Array<{ data: unknown }> = [];
      const sse2 = await connectSSE(url, (_name, data) => freshEvents.push({ data }));
      try {
        await expect.poll(() => freshEvents.length).toBe(2);
      } finally {
        sse2.close();
      }

      const envelopes = freshEvents
        .map(({ data }) => {
          assert(data !== null && typeof data === "object" && "structuredContent" in data);
          return getVisualizationStreamEnvelope(data.structuredContent);
        })
        .filter((envelope) => envelope !== undefined);
      expect(envelopes.map((envelope) => envelope.frameType)).toEqual(["checkpoint", "patch"]);
    });

    it("reopens a reused streaming UI with current input before its latest checkpoint", async () => {
      const handle = await startTrackedUiServer({
        toolArgs: { call: 1 },
        hostContext: {
          [UI_STREAM_HOST_CONTEXT_KEY]: {
            mode: "eager",
            streamId: "first",
            intermediateResultPatches: false,
            partialInput: false,
          },
        },
      });
      handle.sendToolInput({ call: 2 });
      handle.sendToolResult({
        content: [],
        structuredContent: {
          [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
            streamId: "second",
            sequence: 1,
            frameType: "final",
            phase: "settled",
            status: "ok",
          },
        },
      });

      const page = hostConfiguration(await (await fetch(handle.url)).text());
      expect(page.toolArgs).toEqual({ call: 2 });
      const events: Array<{ name: string; data: unknown; id: string | undefined }> = [];
      const url = `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`;
      const fresh = await connectSSE(url, (name, data, id) => events.push({ name, data, id }));
      try {
        await expect.poll(() => events.at(-1)?.name).toBe("tool-result");
        expect(events.map((event) => event.name)).toEqual(["tool-input", "tool-result"]);
        expect(events[0]?.data).toEqual({ arguments: { call: 2 } });
        const inputId = events[0]?.id;
        assert(inputId !== undefined && inputId !== "");
        expect(String(page.toolInputEventId)).toBe(inputId);

        const resumedEvents: string[] = [];
        const resumed = await connectSSE(url, (name) => resumedEvents.push(name), {
          "Last-Event-ID": inputId,
        });
        try {
          await expect.poll(() => resumedEvents.at(-1)).toBe("tool-result");
          expect(resumedEvents).toEqual(["tool-result"]);
        } finally {
          resumed.close();
        }
      } finally {
        fresh.close();
      }
    });

    it("tracks stream summary and renders it in executeUiMessages", async () => {
      const handle = await startTrackedUiServer({
        hostContext: {
          [UI_STREAM_HOST_CONTEXT_KEY]: {
            mode: "stream-first",
            streamId: "summary-test",
            intermediateResultPatches: true,
            partialInput: false,
          },
        },
      });

      handle.sendResultPatch({
        content: [],
        structuredContent: {
          [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
            streamId: "summary-test",
            sequence: 0,
            frameType: "patch",
            phase: "shell",
            status: "ok",
          },
        },
      });
      handle.sendResultPatch({
        content: [],
        structuredContent: {
          [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
            streamId: "summary-test",
            sequence: 1,
            frameType: "patch",
            phase: "structure",
            status: "ok",
          },
        },
      });
      handle.sendToolResult({
        content: [],
        structuredContent: {
          [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
            streamId: "summary-test",
            sequence: 2,
            frameType: "final",
            phase: "settled",
            status: "ok",
            message: "Complete",
          },
        },
      });

      expect(handle.getStreamSummary()).toMatchObject({
        streamId: "summary-test",
        mode: "stream-first",
        frames: 3,
        phases: ["shell", "structure", "settled"],
        finalStatus: "ok",
        lastMessage: "Complete",
      });
      const messages = await executeUiMessages(createTestState({ uiServer: handle }));
      expect(messages.details).toMatchObject({ activeSession: true, cleared: false });
      const first = messages.content[0];
      assert(first?.type === "text");
      expect(first.text).toContain("summary-test: mode: stream-first; frames: 3");
    });
  });

  describe("session stream lifecycle and concurrency", () => {
    it("delivers opaque native notifications through fresh and reused session streams in order", async () => {
      vi.stubEnv("MCP_UI_VIEWER", "browser");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const { wire, manager } = await attachWireManager();
      const state = createTestState({
        manager,
        config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
      });
      onTestFinished(() => {
        state.uiServer?.close("test-cleanup");
      });

      const request = {
        serverName: "test-server",
        toolName: "some_tool",
        toolArgs: { graph: "fresh" },
        uiResourceUri: "ui://test/widget",
        streamMode: "stream-first",
      } satisfies UiSessionRequest;
      const fresh = await maybeStartUiSession(state, request);
      assert(fresh);
      assert(fresh.streamId !== undefined && fresh.streamId !== "");
      assert(fresh.streamToken !== undefined && fresh.streamToken !== "");
      const handle = state.uiServer;
      assert(handle);

      const events: Array<{ name: string; data: unknown }> = [];
      const sse = await connectSSE(
        `http://localhost:${handle.port}/events?session=${handle.sessionToken}`,
        (name, data) => {
          events.push({ name, data });
        },
      );
      try {
        const opaque = { content: [{ type: "vendor-block", data: { accepted: true } }] };
        await wire.notify({
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: { streamToken: fresh.streamToken, result: opaque },
        });
        await expect.poll(() => events.length).toBe(1);
        expect(events[0]).toEqual({
          name: "result-patch",
          data: {
            ...opaque,
            structuredContent: {
              [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
                frameType: "final",
                phase: "settled",
                status: "ok",
                streamId: fresh.streamId,
                sequence: 1,
              },
            },
          },
        });

        const reused = await maybeStartUiSession(state, {
          ...request,
          toolArgs: { graph: "reused" },
        });
        assert(reused);
        assert(reused.streamId !== undefined && reused.streamId !== "");
        assert(reused.streamToken !== undefined && reused.streamToken !== "");
        expect(reused.reused).toBe(true);
        expect(state.uiServer).toBe(handle);
        await wire.notify({
          method: SERVER_STREAM_RESULT_PATCH_METHOD,
          params: {
            streamToken: reused.streamToken,
            result: { structuredContent: { selected: "node" } },
          },
        });
        await expect.poll(() => events.length).toBe(3);
        expect(events[1]).toMatchObject({
          name: "host-context",
          data: {
            [UI_STREAM_HOST_CONTEXT_KEY]: {
              mode: "stream-first",
              streamId: reused.streamId,
              intermediateResultPatches: true,
              partialInput: false,
            },
          },
        });
        expect(events[2]).toEqual({
          name: "result-patch",
          data: {
            structuredContent: {
              selected: "node",
              [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
                frameType: "final",
                phase: "settled",
                status: "ok",
                streamId: reused.streamId,
                sequence: 1,
              },
            },
          },
        });

        expect(fresh.isActive()).toBe(false);
        fresh.close("superseded-call");
        expect(reused.isActive()).toBe(true);
        expect(
          (await fetch(`http://localhost:${handle.port}/health?session=${handle.sessionToken}`))
            .status,
        ).toBe(200);

        reused.sendToolResult({ content: [{ type: "text", text: "settled" }] });
        await expect.poll(() => events.length).toBe(4);
        expect(events.map((entry) => entry.name)).toEqual([
          "result-patch",
          "host-context",
          "result-patch",
          "tool-result",
        ]);

        // A server that labels its result frame "patch" must not leave the stream unterminated.
        reused.sendResultPatch({
          content: [],
          structuredContent: {
            [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
              streamId: reused.streamId,
              sequence: 3,
              frameType: "patch",
              phase: "detail",
              status: "ok",
            },
          },
        });
        reused.sendToolResult({
          content: [{ type: "text", text: "settled" }],
          structuredContent: {
            [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
              streamId: reused.streamId,
              sequence: 4,
              frameType: "patch",
              phase: "detail",
              status: "ok",
            },
          },
        });
        await expect.poll(() => events.length).toBe(6);
        const terminal = events[5];
        assert(terminal !== undefined);
        assert(
          terminal.data !== null &&
            typeof terminal.data === "object" &&
            "structuredContent" in terminal.data,
        );
        expect(getVisualizationStreamEnvelope(terminal.data.structuredContent)).toMatchObject({
          frameType: "final",
          phase: "detail",
          sequence: 4,
        });

        reused.close("call-complete");
        expect(reused.isActive()).toBe(false);
        expect(
          (await fetch(`http://localhost:${handle.port}/health?session=${handle.sessionToken}`))
            .status,
        ).toBe(200);
        handle.close("stream-finished");
        expect(state.completedUiSessions[0]?.stream).toMatchObject({
          streamId: reused.streamId,
          mode: "stream-first",
          frames: 4,
        });
      } finally {
        sse.close();
      }
    });

    it("replaces the currently published listener when concurrent UI resource reads finish together", async () => {
      vi.stubEnv("MCP_UI_VIEWER", "browser");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const { wire, manager } = await attachWireManager();
      const state = createTestState({
        manager,
        config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
      });
      onTestFinished(() => {
        state.uiServer?.close("test-cleanup");
      });

      const read = state.uiResourceHandler.readUiResource.bind(state.uiResourceHandler);
      const resourcesReady = Promise.withResolvers<null>();
      let reads = 0;
      vi.spyOn(state.uiResourceHandler, "readUiResource").mockImplementation(async (...args) => {
        const resource = await read(...args);
        reads += 1;
        if (reads === 2) {
          resourcesReady.resolve(null);
        }
        await resourcesReady.promise;
        return resource;
      });

      const request = {
        serverName: "test-server",
        toolName: "some_tool",
        toolArgs: {},
        uiResourceUri: "ui://test/widget",
      } satisfies UiSessionRequest;
      const opened = await Promise.all([
        maybeStartUiSession(state, request),
        maybeStartUiSession(state, request),
      ]);
      const runtimes = opened.filter((runtime) => runtime !== null);
      onTestFinished(() => {
        for (const runtime of runtimes) {
          runtime.close("test-cleanup");
        }
      });

      expect(opened.filter((runtime) => runtime === null)).toHaveLength(1);
      expect(
        opened.map(summarizeUiSessionResult).filter((summary) => summary.uiUrl === undefined),
      ).toHaveLength(1);
      const reachable = await Promise.allSettled(
        runtimes.map(async (runtime) => {
          const url = new URL(runtime.url);
          url.pathname = "/health";
          url.hostname = "127.0.0.1";
          return (await fetch(url)).status;
        }),
      );
      expect(reachable.filter((result) => result.status === "fulfilled")).toEqual([
        { status: "fulfilled", value: 200 },
      ]);
      expect(runtimes.filter((runtime) => runtime.isActive())).toHaveLength(1);
      expect(runtimes.find((runtime) => runtime.isActive())?.url).toBe(state.uiServer?.url);
    });
  });
});
