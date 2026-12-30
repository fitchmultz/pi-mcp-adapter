/**
 * Log messages MCP servers send with `notifications/message`, appended to `mcp.log` in the agent
 * directory via a Node `Writable` stream backed by path-based async `appendFile`. Oversized
 * records and excess lines arriving under stream backpressure are dropped best-effort and reported
 * with a count. The file rotates to `mcp.log.1` once it grows past `MAX_MCP_LOG_BYTES`.
 */
import { mkdir, open, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Writable } from "node:stream";
import { callbackify, inspect } from "node:util";
import { getAgentPath } from "./agent-dir.ts";
import { sanitizeTerminalDisplayText } from "./utils.ts";

// Matches Pi's builtin:mcp MAX_LOG_BYTES (5 MiB) for <agentDir>/mcp.log.
export const MAX_MCP_LOG_BYTES = 5 * 1024 * 1024;
// Cap individual log records so a single notification cannot bypass WriteStream backpressure.
export const MAX_MCP_LOG_LINE_BYTES = 256 * 1024;
const DEFAULT_MCP_LOG_HIGH_WATER_MARK = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatData(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (data === undefined || data === null) {
    return String(data);
  }
  if (typeof data === "number" || typeof data === "boolean" || typeof data === "bigint") {
    return String(data);
  }
  try {
    const serialized = JSON.stringify(data);
    return typeof serialized === "string"
      ? serialized
      : inspect(data, { depth: 2, breakLength: Infinity });
  } catch {
    return inspect(data, { depth: 2, breakLength: Infinity });
  }
}

function sanitizeLogText(value: string): string {
  return sanitizeTerminalDisplayText(value.replace(/\r\n?/g, "\n"));
}

function sanitizeLogLabel(value: string): string {
  return sanitizeLogText(value).replace(/\n/g, " ");
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  return Buffer.from(typeof chunk === "string" ? chunk : String(chunk), "utf8");
}

async function restrictFileMode(filePath: string): Promise<void> {
  const handle = await open(filePath, "r+");
  try {
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}

function waitForDrain(stream: Writable): Promise<void> {
  if (!stream.writableNeedDrain || stream.closed || stream.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("drain", done);
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.once("drain", done);
    stream.once("close", done);
    stream.once("error", done);
  });
}

function flushStream(stream: Writable): Promise<void> {
  if (stream.closed || stream.destroyed || stream.writableFinished) {
    return Promise.resolve();
  }
  if (stream.writableEnded) {
    return new Promise<void>((resolve) => {
      const done = () => {
        stream.off("finish", done);
        stream.off("close", done);
        stream.off("error", done);
        resolve();
      };
      stream.once("finish", done);
      stream.once("close", done);
      stream.once("error", done);
    });
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.once("close", done);
    stream.once("error", done);
    stream.write("", done);
  });
}

function closeStream(stream: Writable): Promise<void> {
  if (stream.closed || stream.destroyed || stream.writableFinished) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("finish", done);
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.once("finish", done);
    stream.once("close", done);
    stream.once("error", done);
    stream.end();
  });
}

export function getDefaultMcpLogPath(): string {
  return getAgentPath("mcp.log");
}

/** Format one `notifications/message` from `server` as a log line; continuation lines are indented. */
export function formatMcpLogMessage(server: string, params: unknown, now = new Date()): string {
  const message = isRecord(params) ? params : { data: params };
  const level =
    typeof message["level"] === "string" && message["level"].length > 0 ? message["level"] : "info";
  const loggerName =
    typeof message["logger"] === "string" && message["logger"].length > 0
      ? ` ${message["logger"]}:`
      : "";
  const logger = sanitizeLogLabel(loggerName);
  const text = sanitizeLogText(formatData(message["data"])).replace(/\n/g, "\n    ");
  return `${now.toISOString()} [${sanitizeLogLabel(server)}] ${sanitizeLogLabel(level)}${logger} ${text}\n`;
}

/** Appends server log messages to one file with size-based rotation (`<path>.1`). */
export class McpServerLog {
  private readonly logPath: string;
  private readonly maxBytes: number;
  private readonly highWaterMark: number;
  private readonly maxLineBytes: number;
  private stream: Writable | undefined;
  private pendingClose: Promise<void> | undefined;
  private size: number | undefined;
  private droppedLines = 0;

  constructor(
    logPath: string,
    maxBytes = MAX_MCP_LOG_BYTES,
    highWaterMark = DEFAULT_MCP_LOG_HIGH_WATER_MARK,
    maxLineBytes = MAX_MCP_LOG_LINE_BYTES,
  ) {
    this.logPath = logPath;
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MAX_MCP_LOG_BYTES;
    this.highWaterMark =
      Number.isFinite(highWaterMark) && highWaterMark > 0
        ? highWaterMark
        : DEFAULT_MCP_LOG_HIGH_WATER_MARK;
    this.maxLineBytes =
      Number.isFinite(maxLineBytes) && maxLineBytes > 0 ? maxLineBytes : MAX_MCP_LOG_LINE_BYTES;
  }

  get path(): string {
    return this.logPath;
  }

  enqueue(server: string, params: unknown, now = new Date()): void {
    if (this.stream?.writableNeedDrain === true) {
      this.droppedLines += 1;
      return;
    }
    const line = formatMcpLogMessage(server, params, now);
    if (Buffer.byteLength(line) > this.maxLineBytes) {
      this.droppedLines += 1;
      return;
    }
    const stream = this.ensureStream();
    stream.write(this.takeDroppedPrefix(now) + line);
  }

  async flush(): Promise<void> {
    const stream = this.stream;
    if (!stream || stream.destroyed) {
      if (this.pendingClose !== undefined) {
        await this.pendingClose;
      }
      if (this.droppedLines > 0) {
        const next = this.ensureStream();
        next.write(this.takeDroppedPrefix(new Date()));
        await flushStream(next);
      }
      return;
    }
    if (stream.writableNeedDrain) {
      await waitForDrain(stream);
    }
    if (this.droppedLines > 0 && this.stream === stream) {
      stream.write(this.takeDroppedPrefix(new Date()));
    }
    if (this.stream === stream) {
      await flushStream(stream);
    }
    if (this.pendingClose !== undefined) {
      await this.pendingClose;
    }
  }

  async close(): Promise<void> {
    const stream = this.stream;
    if (!stream || stream.destroyed) {
      this.stream = undefined;
      if (this.pendingClose !== undefined) {
        await this.pendingClose;
      }
      if (this.droppedLines > 0) {
        const next = this.ensureStream();
        next.write(this.takeDroppedPrefix(new Date()));
        this.stream = undefined;
        await this.finishClose(next);
      }
      return;
    }
    if (stream.writableNeedDrain) {
      await waitForDrain(stream);
    }
    if (this.droppedLines > 0 && this.stream === stream) {
      stream.write(this.takeDroppedPrefix(new Date()));
    }
    if (this.stream === stream) {
      this.stream = undefined;
      await this.finishClose(stream);
      return;
    }
    if (this.pendingClose !== undefined) {
      await this.pendingClose;
    }
    await closeStream(stream);
  }

  private async finishClose(stream: Writable): Promise<void> {
    const previous = this.pendingClose;
    const current = closeStream(stream);
    const closing =
      previous === undefined
        ? current
        : (async () => {
            await previous;
            await current;
          })();
    this.pendingClose = closing;
    try {
      await closing;
    } finally {
      if (this.pendingClose === closing) {
        this.pendingClose = undefined;
      }
    }
  }

  private ensureStream(): Writable {
    if (this.stream && !this.stream.destroyed) {
      return this.stream;
    }
    const appendBatch = callbackify((payload: Buffer) => this.appendBatchAsync(payload));
    const stream = new Writable({
      highWaterMark: this.highWaterMark,
      write: (chunk, _encoding, callback) => {
        appendBatch(toBuffer(chunk), callback);
      },
      writev: (chunks, callback) => {
        appendBatch(Buffer.concat(chunks.map(({ chunk }) => toBuffer(chunk))), callback);
      },
    });
    stream.on("drain", () => {
      if (this.stream === stream && this.droppedLines > 0) {
        stream.write(this.takeDroppedPrefix(new Date()));
      }
    });
    stream.on("error", () => {
      if (this.stream === stream) {
        this.stream = undefined;
      }
    });
    this.stream = stream;
    return stream;
  }

  private takeDroppedPrefix(now: Date): string {
    if (this.droppedLines === 0) {
      return "";
    }
    const dropped = this.droppedLines;
    this.droppedLines = 0;
    const noun = dropped === 1 ? "message" : "messages";
    return `${now.toISOString()} [mcp-log] warning dropped ${dropped} log ${noun} (backpressure or line size limit)\n`;
  }

  private async appendBatchAsync(payload: Buffer): Promise<void> {
    if (payload.byteLength === 0) {
      return;
    }
    try {
      if (this.size === undefined) {
        const directory = dirname(this.logPath);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        this.size = await this.currentSizeAsync();
      }
      if (this.size > this.maxBytes) {
        // Check actual disk size before rotating so concurrent processes do not double-rotate.
        if ((await this.currentSizeAsync()) > this.maxBytes) {
          await rename(this.logPath, `${this.logPath}.1`);
          await restrictFileMode(`${this.logPath}.1`);
        }
        this.size = await this.currentSizeAsync();
      }
      const handle = await open(this.logPath, "a", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.appendFile(payload);
      } finally {
        await handle.close();
      }
      this.size += payload.byteLength;
    } catch {
      // Logging is best effort and must never disrupt MCP traffic.
    }
  }

  private async currentSizeAsync(): Promise<number> {
    try {
      return (await stat(this.logPath)).size;
    } catch {
      return 0;
    }
  }
}
