import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import type { UiProxyResult } from "./types.ts";
import { isUiJsonObject } from "./ui-json.ts";

const MAX_BODY_SIZE = 2 * 1024 * 1024;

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

export function validateTokenQuery(
  url: URL,
  expected: string,
  res: ServerResponse,
  parameter = "session",
): boolean {
  if (url.searchParams.get(parameter) !== expected) {
    sendJson(res, 403, { ok: false, error: "Invalid session" });
    return false;
  }
  return true;
}

export function requestUrl(req: IncomingMessage): URL {
  const host = req.headers.host;
  const pathname = req.url === undefined || req.url === "" ? "/" : req.url;
  const hostname = host === undefined || host === "" ? "127.0.0.1" : host;
  return new URL(pathname, `http://${hostname}`);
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
    const tooLarge = error instanceof RequestBodyTooLargeError;
    sendJson(res, tooLarge ? 413 : 400, {
      ok: false,
      error: error instanceof Error ? error.message : "Invalid body",
    });
    return null;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const body: { size: number; chunks: Buffer[]; tooLarge: boolean } = {
    size: 0,
    chunks: [],
    tooLarge: false,
  };
  function onData(chunk: unknown): void {
    if (body.tooLarge) {
      return;
    }
    if (!Buffer.isBuffer(chunk)) {
      req.destroy(new Error("Invalid request body chunk"));
      return;
    }
    body.size += chunk.length;
    if (body.size > MAX_BODY_SIZE) {
      body.tooLarge = true;
      body.chunks.length = 0;
      return;
    }
    body.chunks.push(chunk);
  }

  req.on("data", onData);
  try {
    await finished(req, { cleanup: true });
  } finally {
    req.off("data", onData);
  }
  if (body.tooLarge) {
    throw new RequestBodyTooLargeError();
  }
  if (!req.complete) {
    throw new Error("Incomplete request body");
  }
  const parsed: unknown = JSON.parse(Buffer.concat(body.chunks).toString("utf-8"));
  return parsed;
}
