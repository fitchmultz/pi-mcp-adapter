import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import type { UiProxyResult } from "./types.ts";
import { isUiJsonObject } from "./ui-json.ts";

const MAX_BODY_SIZE = 2 * 1024 * 1024;
const OVERSIZED_DRAIN_GRACE_MS = 100;
const OVERSIZED_DRAIN_MAX_MS = 1_000;

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

export function sendJson<T>(res: ServerResponse, status: number, payload: UiProxyResult<T>): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

export function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(text);
}

export function tokensEqual(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== "string") {
    return false;
  }
  const actualDigest = createHash("sha256").update(candidate).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

export function validateTokenQuery(
  url: URL,
  expected: string,
  res: ServerResponse,
  parameter = "session",
): boolean {
  if (!tokensEqual(url.searchParams.get(parameter), expected)) {
    sendJson(res, 403, { ok: false, error: "Invalid session" });
    return false;
  }
  return true;
}

export function isAllowedHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function parseHostHeader(host: string): URL | null {
  if (host === "" || /[\s/\\@?#]/.test(host)) {
    return null;
  }
  return URL.parse(`http://${host}`);
}

export function requestUrl(req: IncomingMessage, parsedHost?: URL | null): URL | null {
  const pathname = req.url === undefined || req.url === "" ? "/" : req.url;
  const base =
    parsedHost !== undefined && parsedHost !== null ? parsedHost.origin : "http://127.0.0.1";
  return URL.parse(pathname, base);
}

export interface UiHttpBody {
  token: unknown;
  params: unknown;
}

export async function parseBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<UiHttpBody | null> {
  try {
    const body = await readBody(req);
    if (!isUiJsonObject(body)) {
      sendJson(res, 400, { ok: false, error: "Invalid request body" });
      return null;
    }
    return { token: body.token, params: body.params ?? {} };
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      sendOversizedBodyResponse(req, res, error.message);
      return null;
    }
    sendJson(res, 400, {
      ok: false,
      error: error instanceof Error ? error.message : "Invalid body",
    });
    return null;
  }
}

function sendOversizedBodyResponse(
  req: IncomingMessage,
  res: ServerResponse,
  message: string,
): void {
  const payload = JSON.stringify({ ok: false, error: message });
  res.writeHead(413, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "close",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.write(payload);
  if (req.complete || req.destroyed) {
    res.end();
    return;
  }
  const finish = (): void => {
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    req.off("data", onData);
    req.off("end", finish);
    req.off("close", finish);
    req.off("error", finish);
    res.off("close", finish);
    if (!res.writableEnded) {
      res.end();
    }
    if (!req.complete && !req.destroyed) {
      req.destroy();
    }
  };
  let idleTimer = setTimeout(finish, OVERSIZED_DRAIN_GRACE_MS);
  idleTimer.unref();
  const maxTimer = setTimeout(finish, OVERSIZED_DRAIN_MAX_MS);
  maxTimer.unref();
  const onData = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(finish, OVERSIZED_DRAIN_GRACE_MS);
    idleTimer.unref();
  };
  req.on("data", onData);
  req.once("end", finish);
  req.once("close", finish);
  req.once("error", finish);
  res.once("close", finish);
}

function exceedsMaxContentLength(header: string | undefined): boolean {
  if (header === undefined) {
    return false;
  }
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) {
    return false;
  }
  return Number(trimmed) > MAX_BODY_SIZE;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (exceedsMaxContentLength(req.headers["content-length"])) {
    throw new RequestBodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const overflow = new AbortController();
  let streamError: Error | undefined;
  const onData = (chunk: unknown): void => {
    if (streamError !== undefined) {
      return;
    }
    if (!Buffer.isBuffer(chunk)) {
      streamError = new Error("Invalid request body chunk");
      req.off("data", onData);
      req.destroy(streamError);
      return;
    }
    size += chunk.length;
    if (size > MAX_BODY_SIZE) {
      chunks.length = 0;
      streamError = new RequestBodyTooLargeError();
      req.off("data", onData);
      overflow.abort();
      return;
    }
    chunks.push(chunk);
  };
  req.on("data", onData);
  try {
    await finished(req, { cleanup: true, signal: overflow.signal });
  } catch (error) {
    if (streamError !== undefined) {
      throw streamError;
    }
    throw error;
  } finally {
    req.off("data", onData);
  }
  if (streamError !== undefined) {
    throw streamError;
  }
  if (!req.complete) {
    throw new Error("Incomplete request body");
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  return parsed;
}
