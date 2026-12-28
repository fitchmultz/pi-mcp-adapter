import assert from "node:assert/strict";
import http from "node:http";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { formatMcpLogMessage, McpServerLog } from "../../mcp-log.ts";
import { createMcpTraceEvent, McpTraceWriter, wrapTransportWithMcpTrace } from "../../mcp-trace.ts";
import {
  DEFAULT_MCP_DETAILS_MAX_BYTES,
  guardMcpOutput,
  retainMcpResult,
} from "../../mcp-output-guard.ts";
import { executeDescribe } from "../../proxy-describe.ts";
import { createTestState } from "../test-state.ts";
import { logger } from "../../logger.ts";
import { UiEventStream } from "../../ui-event-stream.ts";
import { UI_STREAM_STRUCTURED_CONTENT_KEY } from "../../ui-stream-types.ts";
import { createUiModelContextUpdate } from "../../ui-message-types.ts";
import { connectSSE } from "../fixtures/strict-ui-boundaries-http.ts";

const streamEnvelopeSchema = z.object({
  structuredContent: z.object({
    [UI_STREAM_STRUCTURED_CONTENT_KEY]: z.object({
      frameType: z.string(),
      sequence: z.number(),
    }),
  }),
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function streamPatch(sequence: number, frameType: "patch" | "checkpoint" = "patch") {
  return {
    content: [],
    structuredContent: {
      [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
        streamId: "audit-stream",
        sequence,
        frameType,
        phase: "detail",
        status: "ok",
      },
    },
  };
}

describe("proxy, output, and UI host behavior", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps image-only output free of default placeholders but restores explicit error fallback", async () => {
    const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
    expect((await guardMcpOutput([image])).content).toEqual([image]);
    expect(
      (
        await guardMcpOutput([image], {
          prefix: "Error: ",
          emptyTextFallback: "Tool execution failed",
        })
      ).content,
    ).toEqual([{ type: "text", text: "Error: Tool execution failed" }, image]);
  });

  it("renders empty and non-vision direct images as placeholders and SVG as text while retaining raw data", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>';
    const raw = {
      content: [
        {
          type: "image",
          mimeType: "image/svg+xml",
          data: Buffer.from(svg, "utf8").toString("base64"),
        },
        { type: "image", mimeType: "image/png", data: "" },
        {
          type: "image",
          mimeType: "image/tiff",
          data: Buffer.from([1, 2, 3]).toString("base64"),
        },
      ],
    };
    const outputDirectory = await tempDir("ws5-media-");
    const guarded = await guardMcpOutput(
      [
        {
          type: "image",
          mimeType: "image/svg+xml",
          data: Buffer.from(svg, "utf8").toString("base64"),
        },
        { type: "image", mimeType: "image/png", data: "" },
        { type: "image", mimeType: "image/tiff", data: Buffer.from([1, 2, 3]).toString("base64") },
      ],
      { outputDirectory, rawMcpResult: raw },
    );
    expect(guarded.content.every((block) => block.type === "text")).toBe(true);
    const text = guarded.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    expect(text).toContain(svg);
    expect(text).toContain("empty image data (image/png)");
    expect(text).toContain("image/tiff");
    expect(text).not.toContain("raw image data is preserved");
    expect(guarded.mcpResult).toEqual(raw);
    assert.ok(typeof guarded.resultRef === "string" && guarded.resultRef !== "");
    expect(text).toContain(guarded.resultRef);
  });

  it("keeps data URIs and long MIME types out of inline resource summaries", async () => {
    const outputDirectory = await tempDir("resource-summary-");
    const longValue = "x".repeat(DEFAULT_MCP_DETAILS_MAX_BYTES);
    const resource = {
      uri: `data:,${longValue}`,
      mimeType: `application/${longValue}`,
      blob: "AQI=",
    };
    const retained = await retainMcpResult({ contents: [resource] }, { outputDirectory });
    expect(retained.mcpResult).toMatchObject({
      contentSummary: [{ type: "resource", uriOmitted: true, mimeTypeOmitted: true, blobBytes: 4 }],
    });
    expect(retained.payloadFiles).toMatchObject([{ uriOmitted: true, mimeTypeOmitted: true }]);
    expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThan(DEFAULT_MCP_DETAILS_MAX_BYTES);
  });

  it("scopes description misses to the enabled server despite a disabled prefix collision", () => {
    const state = createTestState({
      config: {
        mcpServers: {
          "work-docs": { command: "docs" },
          work_docs: { command: "old-docs", disabled: true },
          unrelated: { command: "other" },
        },
      },
    });
    expect(executeDescribe(state, "mcp__work_docs__find").details).toMatchObject({
      error: "tool_not_found",
      undiscoveredServers: ["work-docs"],
    });
  });

  it("serializes Error values in structured logger metadata", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logger.warn("failed", {
      error: new Error("disk full"),
      nested: { error: new TypeError("bad shape") },
    });
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain('error={"name":"Error","message":"disk full"}');
    expect(message).toContain('nested={"error":{"name":"TypeError","message":"bad shape"}}');
    expect(message).not.toContain("error={}");
  });

  it("sanitizes mcp.log text and enforces private file modes without changing existing directories", async () => {
    const formatted = formatMcpLogMessage("srv", {
      level: "info",
      logger: "db",
      data: "first\tcolumn\r\nsecond\rthird\u001b[31mred\u001b[0m\u001b]0;title\u0007",
    });
    expect(formatted).toContain("first\tcolumn\n    second\n    thirdred");
    expect(formatted).not.toContain("title");
    expect(formatted).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\r]/);

    const root = await tempDir("ws5-log-");
    const directory = join(root, "logs");
    const logPath = join(directory, "mcp.log");
    await mkdir(directory, { mode: 0o755 });
    await chmod(directory, 0o755);
    await writeFile(logPath, "existing\n", { mode: 0o644 });
    await chmod(logPath, 0o644);

    const writer = new McpServerLog(logPath);
    writer.enqueue("srv", { level: "info", data: "entry" });
    await writer.close();

    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(logPath)).mode & 0o777).toBe(0o600);
  });

  it("sets private trace file modes and emits one sanitized persistence diagnostic", async () => {
    const root = await tempDir("ws5-trace-");
    const directory = join(root, "traces");
    const tracePath = join(directory, "trace.jsonl");
    await mkdir(directory, { mode: 0o755 });
    await chmod(directory, 0o755);
    await writeFile(tracePath, "previous\n", { mode: 0o644 });
    await chmod(tracePath, 0o644);

    const writer = new McpTraceWriter({ filePath: tracePath });
    writer.write(
      createMcpTraceEvent({
        direction: "inbound",
        server: "srv",
        transport: "stdio",
        message: { jsonrpc: "2.0", method: "notifications/ping", params: {} },
        status: "received",
      }),
    );
    await writer.flush(true);
    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect((await stat(tracePath)).mode & 0o777).toBe(0o600);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing = new McpTraceWriter({
      filePath: join(root, "unused", "trace.jsonl"),
      writeFile: async () => {
        throw new Error("disk \u001b[31mfull\u001b[0m\r\nfailed");
      },
    });
    await failing.flush();
    await failing.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    const diagnostic = String(warn.mock.calls[0]?.[0]);
    expect(diagnostic).toContain("MCP trace persistence failed");
    expect(diagnostic).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it("records one error and no success for a rejected transport send", async () => {
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    const events: unknown[] = [];
    const observer = { record: (event: unknown) => events.push(event) };
    wrapTransportWithMcpTrace(transport, "srv", "unknown", observer);
    await peer.close();
    await expect(transport.send({ jsonrpc: "2.0", id: "srv-1", method: "ping" })).rejects.toThrow(
      "Not connected",
    );
    expect(events).toMatchObject([{ direction: "outbound", id: "srv-1", status: "error" }]);
  });

  it("holds a broken Last-Event-ID replay until the next checkpoint restores state", async () => {
    const stream = new UiEventStream({});
    stream.push("result-patch", streamPatch(0, "checkpoint"));
    for (let sequence = 1; sequence <= 130; sequence += 1) {
      stream.push("result-patch", streamPatch(sequence));
    }
    const server = http.createServer((req, res) => {
      const lastEventId = req.headers["last-event-id"];
      stream.connect(res, typeof lastEventId === "string" ? lastEventId : undefined);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      stream.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });
    const address = server.address();
    assert(address !== null && typeof address !== "string");
    const url = `http://127.0.0.1:${String(address.port)}/events`;

    const recovered: Array<{ data: unknown; id?: string | undefined }> = [];
    const connection = await connectSSE(url, (_name, data, id) => recovered.push({ data, id }), {
      "Last-Event-ID": "1",
    });
    try {
      stream.push("result-patch", streamPatch(200));
      stream.push("result-patch", streamPatch(201, "checkpoint"));
      stream.push("result-patch", streamPatch(202));
      await vi.waitFor(() => expect(recovered).toHaveLength(2));
      const sequences = recovered.map(
        ({ data }) =>
          streamEnvelopeSchema.parse(data).structuredContent[UI_STREAM_STRUCTURED_CONTENT_KEY]
            .sequence,
      );
      expect(sequences).toEqual([201, 202]);
    } finally {
      connection.close();
    }
  });

  it("does not replay an evicted patch suffix to a fresh viewer without a snapshot", async () => {
    const stream = new UiEventStream({});
    for (let sequence = 0; sequence <= 130; sequence += 1) {
      stream.push("result-patch", streamPatch(sequence));
    }
    const server = http.createServer((_req, res) => {
      stream.connect(res, undefined);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      stream.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });
    const address = server.address();
    assert(address !== null && typeof address !== "string");
    const recovered: Array<{ data: unknown; name: string }> = [];
    const connection = await connectSSE(
      `http://127.0.0.1:${String(address.port)}/events`,
      (name, data) => recovered.push({ data, name }),
    );
    try {
      stream.push("result-patch", streamPatch(190));
      stream.push("result-patch", streamPatch(200, "checkpoint"));
      stream.push("result-patch", streamPatch(201));
      await vi.waitFor(() => expect(recovered).toHaveLength(2));
      const sequences = recovered.map(
        ({ data }) =>
          streamEnvelopeSchema.parse(data).structuredContent[UI_STREAM_STRUCTURED_CONTENT_KEY]
            .sequence,
      );
      expect(sequences).toEqual([200, 201]);
    } finally {
      connection.close();
    }
  });

  it("still delivers terminal session-complete while skipping a broken replay gap", async () => {
    const stream = new UiEventStream({});
    stream.push("result-patch", streamPatch(0, "checkpoint"));
    for (let sequence = 1; sequence <= 130; sequence += 1) {
      stream.push("result-patch", streamPatch(sequence));
    }
    const server = http.createServer((req, res) => {
      const lastEventId = req.headers["last-event-id"];
      stream.connect(res, typeof lastEventId === "string" ? lastEventId : undefined);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      stream.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });
    const address = server.address();
    assert(address !== null && typeof address !== "string");
    const received: string[] = [];
    const connection = await connectSSE(
      `http://127.0.0.1:${String(address.port)}/events`,
      (name) => received.push(name),
      { "Last-Event-ID": "1" },
    );
    try {
      stream.push("result-patch", streamPatch(190));
      stream.push("session-complete", { reason: "done" });
      await vi.waitFor(() => expect(received).toContain("session-complete"));
      expect(received).toEqual(["session-complete"]);
    } finally {
      connection.close();
    }
  });

  it("delivers a new tool-input after a replay gap and resumes subsequent patches", async () => {
    const stream = new UiEventStream({});
    for (let sequence = 0; sequence <= 130; sequence += 1) {
      stream.push("result-patch", streamPatch(sequence));
    }
    const server = http.createServer((_req, res) => {
      stream.connect(res, undefined);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      stream.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });
    const address = server.address();
    assert(address !== null && typeof address !== "string");
    const received: Array<{ name: string; data: unknown }> = [];
    const connection = await connectSSE(
      `http://127.0.0.1:${String(address.port)}/events`,
      (name, data) => received.push({ name, data }),
    );
    try {
      stream.setToolInput({ graph: "next-call" });
      stream.push("result-patch", streamPatch(300));
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received.map(({ name }) => name)).toEqual(["tool-input", "result-patch"]);
      expect(
        streamEnvelopeSchema.parse(received[1]?.data).structuredContent[
          UI_STREAM_STRUCTURED_CONTENT_KEY
        ].sequence,
      ).toBe(300);
    } finally {
      connection.close();
    }
  });

  it("truncates UI model context without leaving a lone surrogate", () => {
    const payload = { content: [{ type: "text" as const, text: "😀" }] };
    const serialized = JSON.stringify(payload);
    const emoji = serialized.indexOf("😀");
    assert(emoji >= 0);
    const update = createUiModelContextUpdate(payload, emoji + 2);
    assert(update !== undefined);
    expect(update.truncated).toBe(true);
    expect(update.summary).toBe(`${serialized.slice(0, emoji)}…`);
    expect(update.summary).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
  });
});
