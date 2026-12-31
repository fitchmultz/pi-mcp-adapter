import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import { startUiServer, type UiServerOptions } from "../ui-server.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { createTestState } from "./test-state.ts";
import { connectUiPeer, openUiServer, postUi, uiServerOptions } from "./ui-server.fixtures.ts";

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

describe("UI server HTTP request validation", () => {
  it.each([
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
  ])("rejects untrusted Host %j before serving tokenless discovery", async (host) => {
    const handle = await openUiServer();
    const res = await sendRawHttp(
      handle.port,
      `GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
    );
    expect(res.status).toBe(403);
    expect(res.body).toBe("Invalid host");
  });

  it.each([
    ["http://evil.example/health", 403, "Invalid host"],
    ["//evil.example/health", 403, "Invalid host"],
    ["http://127.0.0.1:99999/health", 400, "Bad request"],
  ])("rejects request target %s", async (target, status, body) => {
    const handle = await openUiServer();
    const res = await sendRawHttp(
      handle.port,
      `GET ${target}?session=${handle.sessionToken} HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(res.status).toBe(status);
    expect(res.body).toBe(body);
  });

  it.each(["wrong-token", undefined, { bogus: true }])(
    "rejects invalid POST credentials: %j",
    async (token) => {
      const handle = await openUiServer();
      const res = await request(new URL("/proxy/ui/heartbeat", handle.url).href, {
        method: "POST",
        body: { token, params: {} },
      });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ ok: false, error: "Invalid session" });
    },
  );

  it("treats the session token as case sensitive", async () => {
    const handle = await openUiServer({ sessionToken: "secret-token" });
    const res = await request(new URL("/?session=secret-tokeN", handle.url).href);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: "Invalid session" });
  });

  it.each(["", "not json", "[]"])("rejects malformed request bodies: %j", async (body) => {
    const handle = await openUiServer();
    const res = await fetch(new URL("/proxy/ui/heartbeat", handle.url), { method: "POST", body });
    expect(res.status).toBe(400);
  });

  it("does not accept valid JSON from an incomplete HTTP upload", async () => {
    const onMessage = vi.fn<() => void>();
    const handle = await openUiServer({ onMessage });
    const socket = net.connect({ host: "127.0.0.1", port: handle.port });
    onTestFinished(() => {
      socket.destroy();
    });
    await once(socket, "connect");
    const body = JSON.stringify({ token: handle.sessionToken, params: { prompt: "incomplete" } });
    const closed = once(socket, "close");
    socket.resume();
    socket.end(
      `POST /proxy/ui/message HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Length: ${Buffer.byteLength(body) + 1}\r\n\r\n${body}`,
    );
    await closed;
    expect(onMessage).not.toHaveBeenCalled();
    expect(handle.getSessionMessages().prompts).toEqual([]);
  });

  it("rejects oversized Content-Length and streaming chunked bodies immediately with 413 and Connection: close without draining", async () => {
    const handle = await openUiServer({});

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

  it("continues serving requests after a disconnected browser's message handler fails", async () => {
    const started = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    const handle = await openUiServer({
      onMessage: async () => {
        started.resolve(null);
        await release.promise;
        throw new Error("late handler failure after disconnect");
      },
    });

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
    const closed = new Promise<void>((resolve) => {
      req.once("close", resolve);
    });
    req.destroy();
    await closed;
    release.resolve(null);
    const health = await request(
      `http://127.0.0.1:${handle.port}/health?session=${handle.sessionToken}`,
    );
    expect(health.status).toBe(200);
  });
});

describe("UI server HTTP routes and completion", () => {
  it("does not complete a rejected occupied-port startup when its watchdog would expire", async () => {
    const occupied = http.createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const address = occupied.address();
    assert(address !== null && typeof address !== "string");
    const onComplete = vi.fn<NonNullable<UiServerOptions["onComplete"]>>();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      await expect(
        startUiServer(uiServerOptions({ port: address.port, onComplete })),
      ).rejects.toThrow(/EADDRINUSE/);
      vi.advanceTimersByTime(65_000);
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await new Promise<void>((resolve, reject) => {
        occupied.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    }
  });

  it.each([
    ["http://example.com/path", true],
    ["https://example.com", true],
    ["mailto:test@example.com", true],
    ["not-a-valid-url", false],
    ["javascript:alert(1)", false],
    ["JAVASCRIPT:alert(1)", false],
    ["file:///etc/passwd", false],
    ["data:text/html,<script>alert(1)</script>", false],
    ["blob:https://example.com/1234", false],
    ["vscode://file/etc/passwd", false],
    ["custom+scheme://launch", false],
  ])("only opens safe host URLs: %s", async (url, allowed) => {
    const openBrowser = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
    const handle = await openUiServer({ state: createTestState({ openBrowser }) });
    const res = await postUi(handle, "/proxy/ui/open-link", { url, openOnHost: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, result: allowed ? {} : { isError: true } });
    expect(openBrowser.mock.calls).toEqual(allowed ? [[url]] : []);
  });

  it("rejects an open-link request without a URL", async () => {
    const handle = await openUiServer();
    expect((await postUi(handle, "/proxy/ui/open-link")).status).toBe(400);
  });

  it("reports that app downloads are unsupported", async () => {
    const handle = await openUiServer();
    const res = await postUi(handle, "/proxy/ui/download-file");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, result: { isError: true } });
  });

  it.each([
    { params: { reason: "user-done" }, reason: "user-done" },
    { params: {}, reason: "done" },
  ])("completes the session with reason $reason", async ({ params, reason }) => {
    const onComplete = vi.fn<(reason: string) => void>();
    const handle = await openUiServer({ onComplete });
    expect((await postUi(handle, "/proxy/ui/complete", params)).status).toBe(200);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(reason);
  });

  it("/proxy/ui/complete still aborts session and closes transport if onComplete throws", async () => {
    const { manager } = await connectUiPeer();
    const connection = manager.getConnection("test-server");
    assert(connection !== undefined);
    const toolStarted = Promise.withResolvers<undefined>();
    vi.spyOn(connection.client, "callTool").mockImplementation(async (_params, options) => {
      const signal = options?.signal;
      assert(signal !== undefined);
      const aborted = once(signal, "abort");
      toolStarted.resolve(undefined);
      await aborted;
      signal.throwIfAborted();
      return { content: [] };
    });
    const consentManager = new ConsentManager();
    consentManager.registerDecision("test-server", true);

    const handle = await openUiServer({
      manager,
      consentManager,
      onComplete: (reason) => {
        if (reason === "user_done") {
          throw new Error("onComplete exploded");
        }
      },
    });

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
    onTestFinished(() => {
      sseReq.destroy();
    });
    await once(sseReq, "response");

    const inflightCall = request(`http://127.0.0.1:${handle.port}/proxy/tools/call`, {
      method: "POST",
      body: { token: handle.sessionToken, params: { name: "some_tool", arguments: {} } },
    });
    await toolStarted.promise;

    const completeRes = await request(`http://127.0.0.1:${handle.port}/proxy/ui/complete`, {
      method: "POST",
      body: { token: handle.sessionToken, params: { reason: "user_done" } },
    });
    expect(completeRes.status).toBe(500);
    expect(completeRes.body).toEqual({ ok: false, error: "onComplete exploded" });

    await sseClosed.promise;
    expect(sseEvents.join("")).toContain("event: session-complete");
    expect((await inflightCall).status).toBe(410);
  });

  it("closed session rejects /events with 410 and consent/open-link/display-mode with 409 while keeping /complete idempotent", async () => {
    const consentManager = new ConsentManager();
    const registerSpy = vi.spyOn(consentManager, "registerDecision");
    const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => undefined);
    const state = createTestState({ openBrowser });
    const handle = await openUiServer({
      consentManager,
      state,
    });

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

    // GET /events returns 410 without mutating viewer state.
    expect(eventsAfterClose?.status).toBe(410);
    expect(JSON.parse(eventsAfterClose?.body ?? "")).toEqual({
      ok: false,
      error: "UI session is closed",
    });

    // closed session rejects consent, open-link, request-display-mode with 409.
    expect(consentRes?.status).toBe(409);
    expect(registerSpy).not.toHaveBeenCalled();

    expect(openLinkRes?.status).toBe(409);
    expect(openBrowser).not.toHaveBeenCalled();

    expect(displayModeRes?.status).toBe(409);

    // /proxy/ui/complete remains idempotent.
    expect(secondComplete?.status).toBe(200);
    expect(JSON.parse(secondComplete?.body ?? "")).toEqual({ ok: true, result: {} });
  });
});
