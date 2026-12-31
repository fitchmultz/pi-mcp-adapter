import assert from "node:assert/strict";
import http from "node:http";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { startUiServer } from "../../ui-server.ts";
import { UiEventStream } from "../../ui-event-stream.ts";
import { UI_STREAM_STRUCTURED_CONTENT_KEY } from "../../ui-stream-types.ts";
import { createUiModelContextUpdate } from "../../ui-message-types.ts";
import { connectSSE } from "../fixtures/strict-ui-boundaries-http.ts";
import {
  createMockConsentManager,
  createMockManager,
} from "../fixtures/strict-ui-boundaries-manager.ts";

const MAX_BODY_SIZE = 2 * 1024 * 1024;
const replayHeaders: Array<Record<string, string>> = [{}, { "Last-Event-ID": "1" }];

const streamEnvelopeSchema = z.object({
  structuredContent: z.object({
    [UI_STREAM_STRUCTURED_CONTENT_KEY]: z.object({
      frameType: z.string(),
      sequence: z.number(),
    }),
  }),
});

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

function createPrunedStream(withInitialCheckpoint: boolean): UiEventStream {
  const stream = new UiEventStream({});
  if (withInitialCheckpoint) {
    stream.push("result-patch", streamPatch(0, "checkpoint"));
  }
  const start = withInitialCheckpoint ? 1 : 0;
  for (let sequence = start; sequence <= 130; sequence += 1) {
    stream.push("result-patch", streamPatch(sequence));
  }
  return stream;
}

async function serveEvents(stream: UiEventStream): Promise<string> {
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
  return `http://127.0.0.1:${String(address.port)}/events`;
}

async function openEventReader(url: string, headers: Record<string, string> = {}) {
  const events: Array<{ name: string; data: unknown; id?: string | undefined }> = [];
  const connection = await connectSSE(
    url,
    (name, data, id) => events.push({ name, data, id }),
    headers,
  );
  onTestFinished(connection.close);
  return { events, names: () => events.map(({ name }) => name) };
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

describe("UI event stream replay recovery and HTTP boundaries", () => {
  it.each([
    {
      label: "broken Last-Event-ID replay",
      withInitialCheckpoint: true,
      headers: { "Last-Event-ID": "1" },
    },
    {
      label: "fresh viewer after evicted patch suffix",
      withInitialCheckpoint: false,
      headers: {},
    },
  ])(
    "holds $label until the next checkpoint restores state",
    async ({ withInitialCheckpoint, headers }) => {
      const stream = createPrunedStream(withInitialCheckpoint);
      const url = await serveEvents(stream);
      const { events } = await openEventReader(url, headers);
      stream.push("result-patch", streamPatch(200));
      stream.push("result-patch", streamPatch(201, "checkpoint"));
      stream.push("result-patch", streamPatch(202));
      await vi.waitFor(() => expect(events).toHaveLength(2));
      const sequences = events.map(
        ({ data }) =>
          streamEnvelopeSchema.parse(data).structuredContent[UI_STREAM_STRUCTURED_CONTENT_KEY]
            .sequence,
      );
      expect(sequences).toEqual([201, 202]);
    },
  );

  it("delivers terminal lifecycle events across pruned gaps for live, fresh, and resuming viewers", async () => {
    const stream = createPrunedStream(true);
    const url = await serveEvents(stream);
    const resuming = await openEventReader(url, { "Last-Event-ID": "1" });
    stream.push("result-patch", streamPatch(190));
    stream.push("session-complete", { reason: "done" });
    await vi.waitFor(() => expect(resuming.names()).toEqual(["session-complete"]));

    const cancelledStream = createPrunedStream(false);
    const cancelledUrl = await serveEvents(cancelledStream);
    const live = await openEventReader(cancelledUrl);
    cancelledStream.push("tool-cancelled", { reason: "cancelled" });
    cancelledStream.push("session-complete", { reason: "done" });
    await vi.waitFor(() => expect(live.names()).toEqual(["tool-cancelled", "session-complete"]));
    for (const headers of replayHeaders) {
      const replay = await openEventReader(cancelledUrl, headers);
      await vi.waitFor(() =>
        expect(replay.names()).toEqual(["tool-cancelled", "session-complete"]),
      );
    }

    const completedWithoutSnapshot = createPrunedStream(false);
    completedWithoutSnapshot.push("session-complete", { reason: "done" });
    const completedUrl = await serveEvents(completedWithoutSnapshot);
    for (const headers of replayHeaders) {
      const replay = await openEventReader(completedUrl, headers);
      await vi.waitFor(() => expect(replay.names()).toEqual(["session-complete"]));
    }
  });

  it("delivers a new tool-input after a replay gap and resumes subsequent patches", async () => {
    const stream = createPrunedStream(false);
    const url = await serveEvents(stream);
    const { events, names } = await openEventReader(url);
    stream.setToolInput({ graph: "next-call" });
    stream.push("result-patch", streamPatch(300));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(names()).toEqual(["tool-input", "result-patch"]);
    expect(
      streamEnvelopeSchema.parse(events[1]?.data).structuredContent[
        UI_STREAM_STRUCTURED_CONTENT_KEY
      ].sequence,
    ).toBe(300);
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

  it("enforces the exact 2 MiB authenticated POST body boundary and keeps the server healthy", async () => {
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

    expect(await postJsonBody(url, bodyWithPadding(MAX_BODY_SIZE - overhead))).toEqual({
      status: 200,
      body: { ok: true, result: {} },
    });
    expect(await postJsonBody(url, bodyWithPadding(MAX_BODY_SIZE - overhead + 1))).toEqual({
      status: 413,
      body: { ok: false, error: "Request body too large" },
    });
    expect(
      (await postJsonBody(url, JSON.stringify({ token: handle.sessionToken, params: {} }))).status,
    ).toBe(200);
  });
});
