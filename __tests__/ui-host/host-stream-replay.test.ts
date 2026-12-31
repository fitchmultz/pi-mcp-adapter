import {
  LATEST_PROTOCOL_VERSION,
  McpUiInitializeResultSchema,
} from "@modelcontextprotocol/ext-apps";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readToolResult } from "../../host-browser-contracts.ts";
import { hostConfiguration } from "../fixtures/host-document.ts";
import { closeHosts, openHost } from "../fixtures/host-runtime.ts";

afterEach(closeHosts);

type TestHost = Awaited<ReturnType<typeof openHost>>;

function streamHostContext(mode: "eager" | "stream-first", streamId: string) {
  return {
    "pi-mcp-adapter/stream": {
      mode,
      streamId,
      intermediateResultPatches: true,
      partialInput: false,
    },
  };
}

async function initializeApp(host: TestHost): Promise<void> {
  host.dispatchWindow({
    jsonrpc: "2.0",
    id: "initialize",
    method: "ui/initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      appInfo: { name: "native-test-peer", version: "1" },
      appCapabilities: {},
    },
  });
  await vi.waitFor(() =>
    expect(
      host.appMessages.some(
        (message) =>
          z
            .object({
              id: z.literal("initialize"),
              result: McpUiInitializeResultSchema,
            })
            .safeParse(message).success,
      ),
    ).toBe(true),
  );
  host.dispatchWindow({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
}

function protocolNotifications(host: TestHost): unknown[] {
  return host.appMessages.filter(
    (message) => z.object({ method: z.string() }).safeParse(message).success,
  );
}

describe("host browser streaming and replay boundaries", () => {
  it("honors the native tool-result content default without dropping opaque fields", () => {
    expect(
      readToolResult({
        structuredContent: ["opaque", { nested: true }],
        vendor: { extension: "retained" },
      }),
    ).toEqual({
      content: [],
      structuredContent: ["opaque", { nested: true }],
      vendor: { extension: "retained" },
    });
    expect(
      readToolResult({
        content: [{ type: "text", text: "known", vendor: { opaque: "nested" } }],
      }),
    ).toEqual({
      content: [{ type: "text", text: "known", vendor: { opaque: "nested" } }],
    });
    expect(() => readToolResult({ content: "not native content" })).toThrow("Invalid tool result");
  });

  it.each(["eager", "stream-first"] as const)(
    "reopens %s mode with current input once before the latest result",
    async (mode) => {
      const result = {
        content: [],
        structuredContent: {
          "pi-mcp-adapter/stream": {
            streamId: "second",
            sequence: 1,
            frameType: "final",
            phase: "settled",
            status: "ok",
          },
        },
      };
      const host = await openHost({
        toolArgs: { call: 1 },
        hostContext: streamHostContext(mode, "first"),
        beforeHostLoad: (handle) => {
          handle.sendToolInput({ call: 2 });
          handle.sendToolResult(result);
        },
      });
      await initializeApp(host);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result,
        }),
      );
      expect(protocolNotifications(host)).toEqual([
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { call: 2 } },
        },
        { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result },
      ]);
      // Identical arguments in a new call are a new input, not a replay.
      host.handle.sendToolInput({ call: 2 });
      await vi.waitFor(() => expect(protocolNotifications(host)).toHaveLength(3));
      expect(protocolNotifications(host).at(-1)).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { call: 2 } },
      });
    },
  );

  it.each(["eager", "stream-first", "plain"] as const)(
    "does not replay the prior call result while a reused %s call is pending",
    async (mode) => {
      const previous = {
        content: [{ type: "text" as const, text: "previous result" }],
        ...(mode === "plain"
          ? {}
          : {
              structuredContent: {
                "pi-mcp-adapter/stream": {
                  streamId: "first",
                  sequence: 1,
                  frameType: "final",
                  phase: "settled",
                  status: "ok",
                },
              },
            }),
      };
      const patch = { content: [{ type: "text" as const, text: "current progress" }] };
      const host = await openHost({
        toolArgs: { call: 1 },
        hostContext: mode === "plain" ? {} : streamHostContext(mode, "first"),
        beforeHostLoad: (handle) => {
          handle.sendToolResult(previous);
          handle.sendToolInput({ call: 2 });
          handle.sendResultPatch(patch);
        },
      });
      await initializeApp(host);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "notifications/pi-mcp-adapter/ui-result-patch",
          params: patch,
        }),
      );
      expect(protocolNotifications(host)).toEqual([
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { call: 2 } },
        },
        { jsonrpc: "2.0", method: "notifications/pi-mcp-adapter/ui-result-patch", params: patch },
      ]);
    },
  );

  it("does not replay older inputs after the current snapshot in a plain reused session", async () => {
    const previous = { content: [{ type: "text" as const, text: "previous result" }] };
    const current = { content: [{ type: "text" as const, text: "current result" }] };
    const host = await openHost({
      toolArgs: { call: 1 },
      beforeHostLoad: (handle) => {
        handle.sendToolInput({ call: 2 });
        handle.sendToolResult(previous);
        handle.sendToolInput({ call: 3 });
        handle.sendToolResult(current);
      },
    });
    await initializeApp(host);
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: current,
      }),
    );
    const inputs = () =>
      host.appMessages.filter(
        (message) =>
          z.object({ method: z.literal("ui/notifications/tool-input") }).safeParse(message).success,
      );
    expect(inputs()).toEqual([
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { call: 3 } },
      },
    ]);
    expect(host.appMessages).not.toContainEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: previous,
    });
    host.handle.sendToolInput({ call: 3 });
    await vi.waitFor(() => expect(inputs()).toHaveLength(2));
    expect(inputs().at(-1)).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { call: 3 } },
    });
  });

  it("preserves own __proto__ keys when forwarding stream result patches", async () => {
    const host = await openHost();
    await initializeApp(host);
    const patch = {
      ["__proto__"]: { own: "result key" },
      content: [],
      structuredContent: { extension: { values: [1, "unknown"] } },
    };
    host.handle.sendResultPatch(patch);
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        method: "notifications/pi-mcp-adapter/ui-result-patch",
        params: patch,
      }),
    );
    const delivered = host.appMessages
      .map(
        (message) =>
          z
            .object({
              method: z.literal("notifications/pi-mcp-adapter/ui-result-patch"),
              params: z.unknown(),
            })
            .safeParse(message).data?.params,
      )
      .filter((params) => params !== undefined);
    expect(JSON.stringify(delivered)).toBe(JSON.stringify([patch]));
  });

  it("clears Streaming status when a tool call is cancelled", async () => {
    const host = await openHost({ toolArgs: { call: 1 } });
    await initializeApp(host);
    await vi.waitFor(() => expect(host.element("status").textContent).toBe("Connected"));

    host.handle.sendToolInput({ call: 2 });
    await vi.waitFor(() => expect(host.element("status").textContent).toBe("Streaming…"));

    host.handle.sendToolCancelled("Tool call cancelled by user");
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-cancelled",
        params: { reason: "Tool call cancelled by user" },
      }),
    );
    await vi.waitFor(() => expect(host.element("status").textContent).toBe("Connected"));
  });

  it("streams reused stream-first patches without redundant status writes", async () => {
    const host = await openHost({
      toolArgs: { call: 1 },
      hostContext: streamHostContext("stream-first", "first"),
    });
    await initializeApp(host);
    await vi.waitFor(() => expect(host.element("status").textContent).toBe("Streaming…"));

    host.handle.sendToolResult({ content: [{ type: "text", text: "first" }] });
    await vi.waitFor(() => expect(host.element("status").textContent).toBe("Connected"));

    const status = host.element("status");
    const statusWrites: string[] = [];
    const observer = new host.window.MutationObserver((records) => {
      statusWrites.push(...records.map(() => status.textContent));
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    try {
      const firstPatch = { content: [{ type: "text" as const, text: "progress 1" }] };
      const secondPatch = { content: [{ type: "text" as const, text: "progress 2" }] };
      const finalResult = { content: [{ type: "text" as const, text: "final" }] };
      host.handle.sendResultPatch(firstPatch);
      host.handle.sendResultPatch(secondPatch);
      host.handle.sendToolResult(finalResult);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: finalResult,
        }),
      );
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        method: "notifications/pi-mcp-adapter/ui-result-patch",
        params: secondPatch,
      });
      await vi.waitFor(() => expect(statusWrites).toEqual(["Streaming…", "Connected"]));
    } finally {
      observer.disconnect();
    }
  });

  it.each(["stream-first", "eager"] as const)(
    "buffers early frames until initialization and sends initial tool input only in eager mode (%s)",
    async (mode) => {
      const toolArgs = { marker: "initial tool input" };
      const host = await openHost({
        toolArgs,
        hostContext: streamHostContext(mode, "stream-1"),
      });
      const patch = { content: [], structuredContent: { progress: "early" } };
      const result: Parameters<typeof host.handle.sendToolResult>[0] = {
        content: [{ type: "text", text: "complete" }],
      };
      host.handle.sendResultPatch(patch);
      host.handle.sendToolResult(result);
      await vi.waitFor(() =>
        expect(host.eventSource.receivedEvents).toEqual(["result-patch", "tool-result"]),
      );
      expect(host.appMessages).toEqual([]);

      await initializeApp(host);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result,
        }),
      );
      const methods = host.appMessages.flatMap((message) => {
        const parsed = z.object({ method: z.string() }).safeParse(message);
        return parsed.success ? [parsed.data.method] : [];
      });
      expect(methods).toEqual([
        ...(mode === "eager" ? ["ui/notifications/tool-input"] : []),
        "notifications/pi-mcp-adapter/ui-result-patch",
        "ui/notifications/tool-result",
      ]);
      await vi.waitFor(() => expect(host.element("status").textContent).toBe("Connected"));
      const inputs = host.appMessages.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "method" in message &&
          message.method === "ui/notifications/tool-input",
      );
      expect(inputs).toEqual(
        mode === "eager"
          ? [
              {
                jsonrpc: "2.0",
                method: "ui/notifications/tool-input",
                params: { arguments: toolArgs },
              },
            ]
          : [],
      );

      host.handle.sendToolInput({ marker: "subsequent input" });
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { marker: "subsequent input" } },
        }),
      );
      host.handle.sendToolResult({ content: [{ type: "text", text: "last before close" }] });
      host.handle.close("done");
      await host.teardownStarted;
      expect(host.appMessages.slice(-2)).toEqual([
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: { content: [{ type: "text", text: "last before close" }] },
        },
        expect.objectContaining({ method: "ui/resource-teardown" }),
      ]);
      host.respondToTeardowns();
    },
  );

  it("clears obsolete stream context on a connected app when a reused call is ordinary", async () => {
    const host = await openHost({
      hostContext: streamHostContext("stream-first", "stream-1"),
    });
    await initializeApp(host);
    host.handle.beginReplayBoundary?.({
      toolArgs: { call: 2 },
      streamHostContext: undefined,
    });
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { "pi-mcp-adapter/stream": null },
      }),
    );
    const page = hostConfiguration(await (await fetch(host.handle.url)).text());
    expect(page.hostContext).not.toHaveProperty("pi-mcp-adapter/stream");
  });
});
