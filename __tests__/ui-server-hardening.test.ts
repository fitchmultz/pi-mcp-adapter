import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import { startUiServer, type UiServerHandle, type UiServerOptions } from "../ui-server.ts";
import { tokensEqual } from "../ui-http.ts";
import { createUiMessageHistory, materializeUiMessages } from "../ui-message-history.ts";
import { extractUiPromptText } from "../ui-message-types.ts";
import { UiResourceHandler } from "../ui-resource-handler.ts";
import { maybeStartUiSession, type UiSessionRequest } from "../ui-session.ts";
import {
  extractUiToolVisibility,
  isUiToolCallableByApp,
  isUiToolVisibleToModel,
} from "../ui-tool-visibility.ts";
import {
  SERVER_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
} from "../ui-stream-types.ts";
import type { McpServerManager } from "../server-manager.ts";
import type { McpConfig, UiResourceContent } from "../types.ts";
import { connectSSE, request } from "./fixtures/strict-ui-boundaries-http.ts";
import {
  createClient,
  createConnection,
  createMockConsentManager,
  createMockManager,
} from "./fixtures/strict-ui-boundaries-manager.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

function createResource(overrides: Partial<UiResourceContent> = {}): UiResourceContent {
  return {
    uri: "ui://test/widget",
    html: "<h1>Test</h1>",
    mimeType: "text/html",
    meta: { permissions: {} },
    ...overrides,
  };
}

function createServerOptions(overrides: Partial<UiServerOptions> = {}): UiServerOptions {
  return {
    serverName: "test-server",
    toolName: "test_tool",
    toolArgs: {},
    resource: createResource(),
    manager: createMockManager(),
    consentManager: createMockConsentManager(),
    ...overrides,
  };
}

function decodeChunkedBody(rawBody: string): string {
  let cursor = 0;
  let decoded = "";
  while (cursor < rawBody.length) {
    const lineEnd = rawBody.indexOf("\r\n", cursor);
    if (lineEnd < 0) {
      break;
    }
    const sizeHex = rawBody.slice(cursor, lineEnd).split(";")[0]?.trim() ?? "";
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size === 0) {
      break;
    }
    const start = lineEnd + 2;
    decoded += rawBody.slice(start, start + size);
    cursor = start + size + 2;
  }
  return decoded;
}

function parseRawResponses(raw: string): Array<{ status: number; headers: string; body: string }> {
  const responses: Array<{ status: number; headers: string; body: string }> = [];
  let offset = 0;
  while (offset < raw.length) {
    const splitIndex = raw.indexOf("\r\n\r\n", offset);
    if (splitIndex < 0) {
      break;
    }
    const head = raw.slice(offset, splitIndex);
    const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(head);
    const status = statusMatch ? Number(statusMatch[1]) : 0;
    const bodyStart = splitIndex + 4;
    if (/transfer-encoding:\s*chunked/i.test(head)) {
      const endMarker = raw.indexOf("0\r\n\r\n", bodyStart);
      const rawBody = endMarker >= 0 ? raw.slice(bodyStart, endMarker + 5) : raw.slice(bodyStart);
      responses.push({ status, headers: head, body: decodeChunkedBody(rawBody) });
      offset = endMarker >= 0 ? endMarker + 5 : raw.length;
    } else {
      const clMatch = /content-length:\s*(\d+)/i.exec(head);
      const length = clMatch ? Number(clMatch[1]) : raw.length - bodyStart;
      responses.push({ status, headers: head, body: raw.slice(bodyStart, bodyStart + length) });
      offset = bodyStart + length;
    }
  }
  return responses;
}

async function sendRawHttp(
  port: number,
  rawRequest: string,
): Promise<{ status: number; headers: string; body: string }> {
  const responses = await sendRawHttpBatch(port, rawRequest);
  return responses[0] ?? { status: 0, headers: "", body: "" };
}

async function sendRawHttpBatch(
  port: number,
  rawRequests: string,
): Promise<Array<{ status: number; headers: string; body: string }>> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequests);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => {
      chunks.push(chunk);
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const response = Buffer.concat(chunks).toString("utf8");
      resolve(parseRawResponses(response));
    });
  });
}

describe("UI server & apps hardening (R06-01..R06-20)", () => {
  const handles: UiServerHandle[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const handle of handles.splice(0)) {
      const ref = handle.getSessionMessages().historyRef;
      handle.close("test-cleanup");
      if (ref !== undefined && ref !== "") {
        await rm(dirname(ref), { recursive: true, force: true });
      }
    }
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    vi.unstubAllEnvs();
  });

  it("R06-01 & R06-02: rejects empty, injected, and malformed Host headers with 403 and malformed request targets with 400", async () => {
    const handle = await startUiServer(createServerOptions({ port: 0 }));
    handles.push(handle);

    const invalidHosts = [
      "",
      "evil.example",
      "evil.example@localhost",
      "localhost/injected",
      "localhost\\injected",
      "localhost?q=1",
      "localhost#frag",
      "local host",
      "localhost:notaport",
      "[::1",
    ];
    for (const hostHeader of invalidHosts) {
      const res = await sendRawHttp(
        handle.port,
        `GET /health?session=${handle.sessionToken} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
      );
      expect(res.status, `Host "${hostHeader}"`).toBe(403);
      expect(res.body).toBe("Invalid host");
    }

    const crossOriginTarget = await sendRawHttp(
      handle.port,
      `GET http://evil.example/health?session=${handle.sessionToken} HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(crossOriginTarget.status).toBe(403);
    expect(crossOriginTarget.body).toBe("Invalid host");

    const protocolRelativeTarget = await sendRawHttp(
      handle.port,
      `GET //evil.example/health?session=${handle.sessionToken} HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(protocolRelativeTarget.status).toBe(403);
    expect(protocolRelativeTarget.body).toBe("Invalid host");

    const malformedTarget = await sendRawHttp(
      handle.port,
      `GET http://127.0.0.1:99999/health HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(malformedTarget.status).toBe(400);
    expect(malformedTarget.body).toBe("Bad request");

    const validRes = await sendRawHttp(
      handle.port,
      `GET /health?session=${handle.sessionToken} HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(validRes.status).toBe(200);
  });

  it("R06-03: compares session and resource tokens via constant-time SHA-256 timingSafeEqual", async () => {
    expect(tokensEqual("secret-token", "secret-token")).toBe(true);
    expect(tokensEqual("secret-token-longer", "secret-token")).toBe(false);
    expect(tokensEqual("secret-tokeN", "secret-token")).toBe(false);
    expect(tokensEqual(null, "secret-token")).toBe(false);
    expect(tokensEqual(undefined, "secret-token")).toBe(false);
    expect(tokensEqual(12345, "secret-token")).toBe(false);
    expect(tokensEqual({ token: "secret-token" }, "secret-token")).toBe(false);

    const handle = await startUiServer(createServerOptions({ port: 0 }));
    handles.push(handle);

    const badQuery = await request(`http://127.0.0.1:${handle.port}/health?session=short`);
    expect(badQuery.status).toBe(403);
    expect(badQuery.body).toEqual({ ok: false, error: "Invalid session" });

    const badPost = await request(`http://127.0.0.1:${handle.port}/proxy/ui/heartbeat`, {
      method: "POST",
      body: { token: { bogus: true }, params: {} },
    });
    expect(badPost.status).toBe(403);
    expect(badPost.body).toEqual({ ok: false, error: "Invalid session" });

    const goodPost = await request(`http://127.0.0.1:${handle.port}/proxy/ui/heartbeat`, {
      method: "POST",
      body: { token: handle.sessionToken, params: {} },
    });
    expect(goodPost.status).toBe(200);
  });

  it("R06-04: rejects oversized Content-Length and streaming chunked bodies immediately with 413 and Connection: close without draining", async () => {
    const handle = await startUiServer(createServerOptions({ port: 0 }));
    handles.push(handle);

    // 1) Active fetch() upload > 2 MiB must reliably receive HTTP 413 JSON (not EPIPE).
    const oversizedPayload = JSON.stringify({
      token: handle.sessionToken,
      params: {},
      pad: "x".repeat(3 * 1024 * 1024),
    });
    const fetchRes = await fetch(`http://127.0.0.1:${handle.port}/proxy/ui/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedPayload,
    });
    expect(fetchRes.status).toBe(413);
    expect(await fetchRes.json()).toEqual({
      ok: false,
      error: "Request body too large",
    });

    // 2) Declared Content-Length > 2 MiB with zero body bytes sent must immediately receive 413.
    const declaredRes = await sendRawHttp(
      handle.port,
      `POST /proxy/ui/heartbeat HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: 50000000\r\n\r\n`,
    );
    expect(declaredRes.status).toBe(413);
    expect(declaredRes.headers.toLowerCase()).toContain("connection: close");
    expect(JSON.parse(declaredRes.body)).toEqual({
      ok: false,
      error: "Request body too large",
    });

    // 3) Chunked upload exceeding 2 MiB without sending terminating 0-chunk must immediately receive 413.
    const chunkedResult = await new Promise<{ status: number; headers: string; body: string }>(
      (resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port: handle.port }, () => {
          socket.write(
            `POST /proxy/ui/heartbeat HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`,
          );
          const chunkPayload = "x".repeat(512 * 1024);
          const chunkFrame = `${chunkPayload.length.toString(16)}\r\n${chunkPayload}\r\n`;
          for (let i = 0; i < 4; i += 1) {
            socket.write(chunkFrame);
          }
          const overflow = "x".repeat(1024);
          socket.write(`${overflow.length.toString(16)}\r\n${overflow}\r\n`);
          // Intentionally never send terminating chunk ("0\r\n\r\n").
        });
        const chunks: Buffer[] = [];
        let lastError: Error | undefined;
        socket.on("data", (chunk) => chunks.push(chunk));
        socket.on("error", (err) => {
          lastError = err;
        });
        socket.on("close", () => {
          if (chunks.length > 0) {
            const parsed = parseRawResponses(Buffer.concat(chunks).toString("utf8"))[0];
            resolve(parsed ?? { status: 0, headers: "", body: "" });
            return;
          }
          reject(lastError ?? new Error("Socket closed without response"));
        });
      },
    );
    expect(chunkedResult.status).toBe(413);
    expect(chunkedResult.headers.toLowerCase()).toContain("connection: close");
    expect(JSON.parse(chunkedResult.body)).toEqual({
      ok: false,
      error: "Request body too large",
    });
  });

  it("R06-05: handleError does not call sendJson when response is already destroyed or headers sent", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaught);
    cleanups.push(async () => {
      process.off("uncaughtException", onUncaught);
    });

    const started = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    const handle = await startUiServer(
      createServerOptions({
        port: 0,
        onMessage: async () => {
          started.resolve(null);
          await release.promise;
          throw new Error("late handler failure after disconnect");
        },
      }),
    );
    handles.push(handle);

    const req = http.request({
      hostname: "127.0.0.1",
      port: handle.port,
      path: "/proxy/ui/message",
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    req.on("error", () => undefined);
    req.end(
      JSON.stringify({
        token: handle.sessionToken,
        params: { type: "notify", message: "hello" },
      }),
    );

    await started.promise;
    req.destroy();
    await delay(25);
    release.reject(new Error("late handler failure after disconnect"));
    await delay(25);

    expect(uncaught).toEqual([]);
    const health = await request(
      `http://127.0.0.1:${handle.port}/health?session=${handle.sessionToken}`,
    );
    expect(health.status).toBe(200);
  });

  it("R06-06: /proxy/ui/complete still aborts session and closes transport if onComplete throws", async () => {
    const toolStarted = Promise.withResolvers<null>();
    const toolSignalAborted = Promise.withResolvers<boolean>();
    const client = createClient({
      callTool: vi
        .fn<Client["callTool"]>()
        .mockImplementation(async (_params, options?: { signal?: AbortSignal }) => {
          toolStarted.resolve(null);
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted === true) {
              toolSignalAborted.resolve(true);
              resolve();
              return;
            }
            options?.signal?.addEventListener(
              "abort",
              () => {
                toolSignalAborted.resolve(true);
                resolve();
              },
              { once: true },
            );
          });
          return { content: [] };
        }),
    });
    const connection = createConnection({
      client,
      tools: [{ name: "slow_tool", inputSchema: { type: "object" } }],
    });
    const manager = createMockManager({
      getConnection: vi.fn<McpServerManager["getConnection"]>().mockReturnValue(connection),
      getRequestOptions: vi
        .fn<McpServerManager["getRequestOptions"]>()
        .mockImplementation((_serverName, signal) => (signal ? { signal } : {})),
    });
    const consentManager = new ConsentManager();
    consentManager.registerDecision("test-server", true);

    const handle = await startUiServer(
      createServerOptions({
        port: 0,
        manager,
        consentManager,
        onComplete: () => {
          throw new Error("onComplete exploded");
        },
      }),
    );
    handles.push(handle);

    const sseClosed = Promise.withResolvers<null>();
    const sseEvents: string[] = [];
    const sseReq = http.get(
      `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => sseEvents.push(chunk));
        res.on("end", () => sseClosed.resolve(null));
      },
    );
    await once(sseReq, "response");

    const inflightCall = request(`http://127.0.0.1:${handle.port}/proxy/tools/call`, {
      method: "POST",
      body: { token: handle.sessionToken, params: { name: "slow_tool", arguments: {} } },
    });
    await toolStarted.promise;

    const completeRes = await request(`http://127.0.0.1:${handle.port}/proxy/ui/complete`, {
      method: "POST",
      body: { token: handle.sessionToken, params: { reason: "user_done" } },
    });
    expect(completeRes.status).toBe(500);
    expect(completeRes.body).toEqual({ ok: false, error: "onComplete exploded" });

    expect(await toolSignalAborted.promise).toBe(true);
    await sseClosed.promise;
    expect(sseEvents.join("")).toContain("event: session-complete");
    await inflightCall.catch(() => undefined);
    sseReq.destroy();
  });

  it("R06-07 & R06-08: closed session rejects /events with 410 and consent/open-link/display-mode with 409 while keeping /complete idempotent", async () => {
    const consentManager = new ConsentManager();
    const registerSpy = vi.spyOn(consentManager, "registerDecision");
    const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => undefined);
    const state = createTestState({ openBrowser });
    const handle = await startUiServer(
      createServerOptions({
        port: 0,
        consentManager,
        state,
      }),
    );
    handles.push(handle);

    const formatPost = (pathname: string, payload: unknown, close = false): string => {
      const json = JSON.stringify(payload);
      return (
        `POST ${pathname} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${handle.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(json)}\r\n` +
        `${close ? "Connection: close" : "Connection: keep-alive"}\r\n\r\n` +
        json
      );
    };

    const completeReq = formatPost("/proxy/ui/complete", {
      token: handle.sessionToken,
      params: { reason: "done" },
    });
    const followUpBatch =
      `GET /events?session=${handle.sessionToken} HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: keep-alive\r\n\r\n` +
      formatPost("/proxy/ui/consent", {
        token: handle.sessionToken,
        params: { approved: true },
      }) +
      formatPost("/proxy/ui/open-link", {
        token: handle.sessionToken,
        params: { url: "https://example.com", openOnHost: true },
      }) +
      formatPost("/proxy/ui/request-display-mode", {
        token: handle.sessionToken,
        params: { mode: "inline" },
      }) +
      formatPost(
        "/proxy/ui/complete",
        {
          token: handle.sessionToken,
          params: { reason: "done-again" },
        },
        true,
      );

    const allResponses = await new Promise<
      Array<{ status: number; headers: string; body: string }>
    >((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: handle.port }, () => {
        socket.write(completeReq);
      });
      let received = "";
      let sentFollowUps = false;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        received += chunk;
        if (!sentFollowUps && parseRawResponses(received).length >= 1) {
          sentFollowUps = true;
          socket.write(followUpBatch);
        }
      });
      socket.on("error", reject);
      socket.on("end", () => {
        resolve(parseRawResponses(received));
      });
    });

    const [
      firstComplete,
      eventsAfterClose,
      consentRes,
      openLinkRes,
      displayModeRes,
      secondComplete,
    ] = allResponses;

    expect(firstComplete?.status).toBe(200);

    // R06-07: GET /events returns 410 without mutating viewer state.
    expect(eventsAfterClose?.status).toBe(410);
    expect(JSON.parse(eventsAfterClose?.body ?? "")).toEqual({
      ok: false,
      error: "UI session is closed",
    });
    expect(handle.getViewerAttachmentCount?.()).toBe(0);
    expect(handle.getViewerConnectionState?.()).toBe("waiting");

    // R06-08: closed session rejects consent, open-link, request-display-mode with 409.
    expect(consentRes?.status).toBe(409);
    expect(registerSpy).not.toHaveBeenCalled();

    expect(openLinkRes?.status).toBe(409);
    expect(openBrowser).not.toHaveBeenCalled();

    expect(displayModeRes?.status).toBe(409);

    // /proxy/ui/complete remains idempotent.
    expect(secondComplete?.status).toBe(200);
    expect(JSON.parse(secondComplete?.body ?? "")).toEqual({ ok: true, result: {} });
  });

  it("R06-09: strictly parses Last-Event-ID and falls back to freshReplayPlan for malformed or future IDs", async () => {
    const handle = await startUiServer(createServerOptions({ port: 0 }));
    handles.push(handle);
    handle.sendToolInput({ step: 1 }); // id 1

    const invalidIds = ["   ", "-1", "1.5", "1e2", "0x1", "99999999999999999999999", "2", "999"];
    for (const lastEventId of invalidIds) {
      const received: Array<{ name: string; id: string | undefined }> = [];
      const sse = await connectSSE(
        `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
        (name, _data, id) => {
          received.push({ name, id });
        },
        { "Last-Event-ID": lastEventId },
      );
      try {
        await expect.poll(() => received.length).toBeGreaterThanOrEqual(1);
        expect(received[0], `Last-Event-ID "${lastEventId}"`).toEqual({
          name: "tool-input",
          id: "1",
        });
      } finally {
        sse.close();
      }
    }
  });

  it("R06-10: recoveryPlan never replays pre-boundary snapshots from Call #1 into Call #2", async () => {
    const handle = await startUiServer(createServerOptions({ port: 0 }));
    handles.push(handle);
    const makeEnvelope = (
      streamId: string,
      sequence: number,
      frameType: "checkpoint" | "patch",
    ) => ({
      content: [],
      structuredContent: {
        [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
          streamId,
          sequence,
          frameType,
          phase: "detail",
          status: "ok",
        },
      },
    });

    // Call #1: id 1 (patch), id 2 (Call #1 checkpoint), then 130 patches so id 1 is pruned while id 2 stays in eventLog.
    handle.sendResultPatch(makeEnvelope("call-1", 1, "patch"));
    handle.sendResultPatch(makeEnvelope("call-1", 2, "checkpoint"));
    for (let i = 3; i <= 132; i += 1) {
      handle.sendResultPatch(makeEnvelope("call-1", i, "patch"));
    }

    // Call #2 starts a new replay boundary after id 132 and emits patches before its first checkpoint.
    handle.beginReplayBoundary?.({ toolArgs: {}, streamHostContext: undefined });
    handle.sendResultPatch(makeEnvelope("call-2", 1, "patch"));
    handle.sendResultPatch(makeEnvelope("call-2", 2, "patch"));

    const received: Array<{ name: string; data: unknown }> = [];
    const sse = await connectSSE(
      `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
      (name, data) => {
        received.push({ name, data });
      },
      { "Last-Event-ID": "1" },
    );
    cleanups.push(async () => {
      sse.close();
    });

    // Last-Event-ID "1" is behind eventLog[0] (id 2), forcing recoveryPlan.
    await delay(25);
    expect(JSON.stringify(received)).not.toContain("call-1");

    // Once Call #2 emits a checkpoint, the client resumes cleanly with Call #2's checkpoint only.
    handle.sendResultPatch(makeEnvelope("call-2", 3, "checkpoint"));
    await expect.poll(() => received.length).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(received);
    expect(serialized).not.toContain("call-1");
    expect(serialized).toContain('"streamId":"call-2"');
    expect(serialized).toContain('"frameType":"checkpoint"');
  });

  it("R06-11: reuse() supersedes stream1, detaching its listener, dropping late emissions, and preventing stream1.close() from tearing down the shared handle", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const wire = new UiBoundaryWire();
    const manager = await connectUiBoundaryWire(wire);
    const state = createTestState({
      manager,
      config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
    });
    cleanups.push(async () => {
      state.uiServer?.close("test-cleanup");
      await manager.closeAll();
      await wire.close();
    });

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

    const events: Array<{ name: string; data: unknown }> = [];
    const sse = await connectSSE(
      `http://127.0.0.1:${handle.port}/events?session=${handle.sessionToken}`,
      (name, data) => events.push({ name, data }),
    );
    cleanups.push(async () => {
      sse.close();
    });

    const stream2 = await maybeStartUiSession(state, { ...sessionRequest, toolArgs: { call: 2 } });
    assert(stream2);
    assert(stream2.streamToken !== undefined);
    expect(stream2.reused).toBe(true);
    expect(stream1.isActive()).toBe(false);
    expect(stream2.isActive()).toBe(true);

    // Late notification on stream1's token must be ignored (listener detached).
    await wire.notify({
      method: SERVER_STREAM_RESULT_PATCH_METHOD,
      params: { streamToken: stream1.streamToken, result: { structuredContent: { stale: true } } },
    });
    // Late direct emissions from stream1 must be dropped.
    stream1.sendResultPatch({ content: [{ type: "text", text: "stale-patch" }] });
    stream1.sendToolResult({ content: [{ type: "text", text: "stale-result" }] });
    stream1.sendToolCancelled("stale-cancel");

    // stream1.close() must NOT tear down the shared handle.
    stream1.close("caller-1-finished");
    expect(state.uiServer).toBe(handle);
    expect(stream2.isActive()).toBe(true);

    // stream2 still works on the shared handle.
    await wire.notify({
      method: SERVER_STREAM_RESULT_PATCH_METHOD,
      params: { streamToken: stream2.streamToken, result: { structuredContent: { fresh: true } } },
    });
    await expect.poll(() => events.some((e) => e.name === "result-patch")).toBe(true);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("stale");
    expect(serialized).toContain('"fresh":true');
    const health = await request(
      `http://127.0.0.1:${handle.port}/health?session=${handle.sessionToken}`,
    );
    expect(health.status).toBe(200);
  });

  it("R06-12: aborting caller A's request signal does not abort the shared viewer open for caller B", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const wire = new UiBoundaryWire();
    const manager = await connectUiBoundaryWire(wire);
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
    cleanups.push(async () => {
      finishBrowser.resolve(null);
      state.uiServer?.close("test-cleanup");
      await manager.closeAll();
      await wire.close();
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
    const health = await request(
      `http://127.0.0.1:${sharedHandle.port}/health?session=${sharedHandle.sessionToken}`,
    );
    expect(health.status).toBe(200);
  });

  it("R06-12: replacing or closing the handle immediately unblocks a pending openBrowser viewer launch", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const wire = new UiBoundaryWire();
    const manager = await connectUiBoundaryWire(wire);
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
    cleanups.push(async () => {
      neverResolves.resolve(null);
      state.uiServer?.close("test-cleanup");
      await manager.closeAll();
      await wire.close();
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
    cleanups.push(async () => {
      secondNeverResolves.resolve(null);
    });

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

  it("R06-13: escapes U+2028 and U+2029 in JSONL message history before writing and byte-counting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ui-history-r06-13-"));
    cleanups.push(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const history = createUiMessageHistory(dir);
    const trickyPrompt = "line1\u2028line2\u2029end";
    const trickyNote = "note\u2028sep\u2029done";
    expect(history.append("prompts", trickyPrompt)).toBeUndefined();
    expect(history.append("notifications", trickyNote)).toBeUndefined();

    const ref = history.messages.historyRef;
    assert(ref !== undefined && ref !== "");
    const raw = await readFile(ref, "utf8");
    expect(raw).not.toContain("\u2028");
    expect(raw).not.toContain("\u2029");
    expect(raw).toContain("\\u2028");
    expect(raw).toContain("\\u2029");
    expect(history.messages.historyBytes).toBe(Buffer.byteLength(raw));

    const materialized = await materializeUiMessages(history.messages);
    expect(materialized.prompts).toEqual([trickyPrompt]);
    expect(materialized.notifications).toEqual([trickyNote]);
  });

  it("R06-14: /proxy/ui/consent requires boolean params.approved and returns 400 otherwise", async () => {
    const consentManager = new ConsentManager();
    const registerSpy = vi.spyOn(consentManager, "registerDecision");
    const handle = await startUiServer(createServerOptions({ port: 0, consentManager }));
    handles.push(handle);

    const invalidPayloads: unknown[] = [
      {},
      { approved: "false" },
      { approved: "true" },
      { approved: 1 },
      { approved: 0 },
      { approved: null },
      "not-an-object",
      ["true"],
    ];
    for (const params of invalidPayloads) {
      const res = await request(`http://127.0.0.1:${handle.port}/proxy/ui/consent`, {
        method: "POST",
        body: { token: handle.sessionToken, params },
      });
      expect(res.status, `params=${JSON.stringify(params)}`).toBe(400);
      expect(res.body).toEqual({ ok: false, error: "Invalid consent params" });
    }
    expect(registerSpy).not.toHaveBeenCalled();
  });

  it("R06-15: sanitizes untrusted UI notifications before state.ui.notify and preserves UTF-16 surrogate pairs when truncating host errors", async () => {
    const extCtx = await createTestExtensionContext();
    cleanups.push(extCtx.dispose);
    const notify = vi.spyOn(extCtx.context.ui, "notify");
    const state = createTestState({ ui: extCtx.context.ui });
    const handle = await startUiServer(createServerOptions({ port: 0, state }));
    handles.push(handle);

    // Host error with ANSI CSI + OSC + control chars.
    const ansiRes = await request(`http://127.0.0.1:${handle.port}/proxy/ui/error`, {
      method: "POST",
      body: {
        token: handle.sessionToken,
        params: { message: "\x1b[31mboom\x1b[0m\x1b]0;title\x07\r\nnext" },
      },
    });
    expect(ansiRes.status).toBe(200);
    expect(notify).toHaveBeenLastCalledWith(
      "MCP UI error for test_tool (test-server): boom next",
      "warning",
    );

    // Surrogate pair straddling MAX_HOST_ERROR_CHARS (500): 499 'a' + '🚀' (2 UTF-16 code units).
    const surrogateRes = await request(`http://127.0.0.1:${handle.port}/proxy/ui/error`, {
      method: "POST",
      body: {
        token: handle.sessionToken,
        params: { message: `${"a".repeat(499)}🚀tail` },
      },
    });
    expect(surrogateRes.status).toBe(200);
    const recorded = handle.getHostError?.();
    expect(recorded).toBe("a".repeat(499));
    expect(recorded?.isWellFormed()).toBe(true);

    // UiSessionEvents notification sanitization via maybeStartUiSession.
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const wire = new UiBoundaryWire();
    const manager = await connectUiBoundaryWire(wire);
    notify.mockClear();
    const sessionState = createTestState({
      manager,
      config: { mcpServers: { "test-server": wire.definition() }, settings: {} },
      ui: extCtx.context.ui,
    });
    cleanups.push(async () => {
      sessionState.uiServer?.close("test-cleanup");
      await manager.closeAll();
      await wire.close();
    });
    const session = await maybeStartUiSession(sessionState, {
      serverName: "test-server",
      toolName: "some_tool",
      toolArgs: {},
      uiResourceUri: "ui://test/widget",
    });
    assert(session);
    const sessionHandle = sessionState.uiServer;
    assert(sessionHandle);

    const msgRes = await request(`http://127.0.0.1:${sessionHandle.port}/proxy/ui/message`, {
      method: "POST",
      body: {
        token: sessionHandle.sessionToken,
        params: { type: "notify", message: "\x1b[32mhi\x1b[0m\x1b]52;c;abc\x07\tthere" },
      },
    });
    expect(msgRes.status).toBe(200);
    expect(notify).toHaveBeenCalledWith("[test-server] hi there", "info");
  });

  it("R06-16: re-verifies consent, connection/disabled status, and tool visibility after approval resolves", async () => {
    const extCtx = await createTestExtensionContext();
    cleanups.push(extCtx.dispose);
    const runPostApprovalCase = async (
      mutateDuringApproval: (ctx: {
        config: McpConfig;
        connection: ReturnType<typeof createConnection>;
        consentManager: ConsentManager;
      }) => void,
      expectedStatus: number,
    ): Promise<void> => {
      const approvalOpened = Promise.withResolvers<null>();
      const resolveApproval = Promise.withResolvers<string>();
      const selectSpy = vi.spyOn(extCtx.context.ui, "select").mockImplementationOnce(async () => {
        approvalOpened.resolve(null);
        return await resolveApproval.promise;
      });
      const callTool = vi
        .fn<Client["callTool"]>()
        .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      const client = createClient({ callTool });
      const connection = createConnection({
        client,
        tools: [{ name: "gated_tool", inputSchema: { type: "object" } }],
      });
      const manager = createMockManager({
        getConnection: vi.fn<McpServerManager["getConnection"]>().mockReturnValue(connection),
      });
      const config: McpConfig = {
        mcpServers: {
          "test-server": {
            command: "demo",
            approveTools: true,
            uiToolConsent: "once-per-server",
          },
        },
      };
      const consentManager = new ConsentManager();
      consentManager.registerDecision("test-server", true);
      const state = createTestState({
        manager,
        config,
        consentManager,
        ui: extCtx.context.ui,
      });
      const handle = await startUiServer(
        createServerOptions({
          port: 0,
          manager,
          config,
          state,
          consentManager,
        }),
      );
      handles.push(handle);

      const pending = request(`http://127.0.0.1:${handle.port}/proxy/tools/call`, {
        method: "POST",
        body: { token: handle.sessionToken, params: { name: "gated_tool", arguments: {} } },
      });
      await approvalOpened.promise;
      mutateDuringApproval({ config, connection, consentManager });
      resolveApproval.resolve("Allow once");

      const res = await pending;
      expect(selectSpy).toHaveBeenCalled();
      expect(res.status).toBe(expectedStatus);
      expect(callTool).not.toHaveBeenCalled();
    };

    // 1) Consent policy changed to "never" during approval.
    await runPostApprovalCase(({ config }) => {
      const entry = config.mcpServers["test-server"];
      assert(entry);
      entry.uiToolConsent = "never";
    }, 403);

    // 2) Server disabled during approval.
    await runPostApprovalCase(({ config }) => {
      const entry = config.mcpServers["test-server"];
      assert(entry);
      entry.disabled = true;
    }, 503);

    // 3) Connection status dropped during approval.
    await runPostApprovalCase(({ connection }) => {
      connection.status = "closed";
    }, 503);

    // 4) Tool visibility changed to model-only during approval.
    await runPostApprovalCase(({ connection }) => {
      connection.tools = [
        {
          name: "gated_tool",
          inputSchema: { type: "object" },
          _meta: { ui: { visibility: ["model"] } },
        },
      ];
    }, 403);
  });

  it("R06-17: parseToolCall defaults omitted arguments to {} and rejects non-object arguments with 400", async () => {
    const callTool = vi
      .fn<Client["callTool"]>()
      .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const client = createClient({ callTool });
    const connection = createConnection({
      client,
      tools: [{ name: "echo", inputSchema: { type: "object" } }],
    });
    const manager = createMockManager({
      getConnection: vi.fn<McpServerManager["getConnection"]>().mockReturnValue(connection),
    });
    const consentManager = new ConsentManager();
    consentManager.registerDecision("test-server", true);
    const handle = await startUiServer(createServerOptions({ port: 0, manager, consentManager }));
    handles.push(handle);

    const omittedRes = await request(`http://127.0.0.1:${handle.port}/proxy/tools/call`, {
      method: "POST",
      body: { token: handle.sessionToken, params: { name: "echo" } },
    });
    expect(omittedRes.status).toBe(200);
    expect(callTool).toHaveBeenCalledWith({ name: "echo", arguments: {} }, expect.anything());
    callTool.mockClear();

    for (const badArgs of [null, [], "str", 42, true]) {
      const res = await request(`http://127.0.0.1:${handle.port}/proxy/tools/call`, {
        method: "POST",
        body: { token: handle.sessionToken, params: { name: "echo", arguments: badArgs } },
      });
      expect(res.status, `arguments=${JSON.stringify(badArgs)}`).toBe(400);
      expect(res.body).toEqual({ ok: false, error: "Invalid tools/call params" });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it("R06-18: extractUiToolVisibility fails closed when own meta.ui is present with a non-object value", () => {
    expect(extractUiToolVisibility(undefined)).toBeUndefined();
    expect(extractUiToolVisibility({})).toBeUndefined();
    expect(extractUiToolVisibility({ ui: undefined })).toBeUndefined();

    const inheritedMeta: Record<string, unknown> = {};
    Object.setPrototypeOf(inheritedMeta, { ui: "inherited" });
    expect(extractUiToolVisibility(inheritedMeta)).toBeUndefined();

    for (const malformedUi of [null, "app", ["app"], 123, true]) {
      const visibility = extractUiToolVisibility({ ui: malformedUi });
      expect(visibility, `ui=${JSON.stringify(malformedUi)}`).toEqual([]);
      expect(isUiToolVisibleToModel(visibility)).toBe(false);
      expect(isUiToolCallableByApp(visibility)).toBe(false);
    }
  });

  it("R06-19: toHtml validates canonical base64 and strict UTF-8 decoding on UI resource blobs", async () => {
    const readWithBlob = async (blob: string) => {
      const manager = createMockManager({
        readResource: vi.fn<McpServerManager["readResource"]>().mockResolvedValue({
          contents: [{ uri: "ui://test/widget", mimeType: "text/html", blob }],
        }),
      });
      const handler = new UiResourceHandler(manager);
      return handler.readUiResource("server", "ui://test/widget");
    };

    // Valid base64 with ASCII whitespace (CRLF / spaces / tabs) decodes cleanly.
    const validBase64 = Buffer.from("<h1>🚀 Hello</h1>", "utf8").toString("base64");
    const wrapped = `${validBase64.slice(0, 8)}\r\n \t${validBase64.slice(8)}`;
    const valid = await readWithBlob(wrapped);
    expect(valid.html).toBe("<h1>🚀 Hello</h1>");

    // Large valid base64 HTML payload (6 MiB HTML -> ~8 MiB base64) decodes cleanly without regex stack overflow.
    const largeHtml = `<div>${"a".repeat(6 * 1024 * 1024)}</div>`;
    const largeResult = await readWithBlob(Buffer.from(largeHtml, "utf8").toString("base64"));
    expect(largeResult.html).toBe(largeHtml);

    // Corrupt base64 cases: invalid chars, bad length, misplaced padding, non-canonical padding bits.
    for (const corrupt of ["not!valid!base64", "abc", "AA=A", "AB=="]) {
      await expect(readWithBlob(corrupt), `blob="${corrupt}"`).rejects.toThrow(
        /Invalid UI resource "ui:\/\/test\/widget":/,
      );
    }

    // Valid canonical base64 whose bytes are invalid UTF-8.
    const invalidUtf8Base64 = Buffer.from([0xff, 0xfe, 0x80]).toString("base64");
    await expect(readWithBlob(invalidUtf8Base64)).rejects.toThrow(
      /Invalid UI resource "ui:\/\/test\/widget":/,
    );
  });

  it("R06-20: textFromUiValue ignores non-string block values without String() coercion", () => {
    expect(
      extractUiPromptText({
        role: "user",
        content: [{ type: "text", text: { evil: true } }],
      }),
    ).toBeUndefined();

    const nullProto: Record<string, unknown> = {};
    Object.setPrototypeOf(nullProto, null);
    expect(
      extractUiPromptText({
        role: "user",
        content: [{ type: "text", text: nullProto }],
      }),
    ).toBeUndefined();

    expect(
      extractUiPromptText({
        role: "user",
        content: [
          { type: "text", text: 123 },
          { type: "text", text: ["nested"] },
          { type: "text", text: "kept text" },
        ],
      }),
    ).toBe("kept text");
  });
});
