/**
 * Log messages MCP servers send with `notifications/message`, appended to `mcp.log` in the agent
 * directory via a single append-mode WriteStream. Excess lines arriving under stream backpressure
 * or during rotation are dropped best-effort and reported with a count once drained. The file
 * rotates to `mcp.log.1` once it grows past `MAX_MCP_LOG_BYTES`.
 */
import { createWriteStream, mkdirSync, renameSync, statSync, type WriteStream } from "node:fs";
import { rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { getAgentPath } from "./agent-dir.ts";

// Matches Pi's builtin:mcp MAX_LOG_BYTES (5 MiB) for <agentDir>/mcp.log.
export const MAX_MCP_LOG_BYTES = 5 * 1024 * 1024;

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

function waitForDrain(stream: WriteStream): Promise<void> {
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

function flushStream(stream: WriteStream): Promise<void> {
  if (stream.closed || stream.destroyed || stream.writableEnded) {
    return Promise.resolve();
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

function closeStream(stream: WriteStream): Promise<void> {
  if (stream.closed || stream.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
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
    typeof message.level === "string" && message.level.length > 0 ? message.level : "info";
  const logger =
    typeof message.logger === "string" && message.logger.length > 0 ? ` ${message.logger}:` : "";
  const text = formatData(message.data).replace(/\r?\n/g, "\n    ");
  return `${now.toISOString()} [${server}] ${level}${logger} ${text}\n`;
}

/** Appends server log messages to one file with size-based rotation (`<path>.1`). */
export class McpServerLog {
  private readonly logPath: string;
  private readonly maxBytes: number;
  private readonly highWaterMark: number | undefined;
  private stream: WriteStream | undefined;
  private size = 0;
  private droppedLines = 0;
  private rotating: Promise<void> | undefined;

  constructor(logPath: string, maxBytes = MAX_MCP_LOG_BYTES, highWaterMark?: number) {
    this.logPath = logPath;
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MAX_MCP_LOG_BYTES;
    this.highWaterMark =
      highWaterMark !== undefined && Number.isFinite(highWaterMark) && highWaterMark > 0
        ? highWaterMark
        : undefined;
  }

  get path(): string {
    return this.logPath;
  }

  enqueue(server: string, params: unknown, now = new Date()): void {
    if (this.rotating !== undefined || this.stream?.writableNeedDrain === true) {
      this.droppedLines += 1;
      return;
    }
    const line = formatMcpLogMessage(server, params, now);
    if (this.stream && this.size > this.maxBytes) {
      this.startRotation(line);
      return;
    }
    const stream = this.ensureStream();
    if (!stream) {
      return;
    }
    this.writePayload(stream, this.takeDroppedPrefix(now) + line);
  }

  async flush(): Promise<void> {
    await this.waitForRotation();
    const stream = this.stream;
    if (!stream || stream.destroyed) {
      return;
    }
    if (stream.writableNeedDrain) {
      await waitForDrain(stream);
    }
    if (this.stream === stream) {
      await flushStream(stream);
    }
    await this.waitForRotation();
  }

  async close(): Promise<void> {
    await this.waitForRotation();
    const stream = this.stream;
    this.stream = undefined;
    this.size = 0;
    if (!stream) {
      return;
    }
    if (!stream.destroyed && this.droppedLines > 0) {
      this.writePayload(stream, this.takeDroppedPrefix(new Date()));
    }
    await closeStream(stream);
  }

  private async waitForRotation(): Promise<void> {
    while (this.rotating !== undefined) {
      await this.rotating;
    }
  }

  private ensureStream(): WriteStream | undefined {
    if (this.stream && !this.stream.destroyed) {
      return this.stream;
    }
    try {
      mkdirSync(dirname(this.logPath), { recursive: true });
      let size = this.currentSizeSync();
      if (size > this.maxBytes) {
        renameSync(this.logPath, `${this.logPath}.1`);
        size = this.currentSizeSync();
      }
      const stream = createWriteStream(this.logPath, {
        flags: "a",
        ...(this.highWaterMark !== undefined ? { highWaterMark: this.highWaterMark } : {}),
      });
      this.size = size;
      this.stream = stream;
      stream.on("drain", () => {
        if (this.stream === stream && this.droppedLines > 0 && this.rotating === undefined) {
          this.writePayload(stream, this.takeDroppedPrefix(new Date()));
        }
      });
      stream.on("error", () => {
        if (this.stream === stream) {
          this.stream = undefined;
          this.size = 0;
        }
      });
      return stream;
    } catch {
      return undefined;
    }
  }

  private writePayload(stream: WriteStream, payload: string): void {
    if (payload === "") {
      return;
    }
    try {
      stream.write(payload);
      this.size += Buffer.byteLength(payload);
    } catch {
      if (this.stream === stream) {
        this.stream = undefined;
        this.size = 0;
      }
    }
  }

  private takeDroppedPrefix(now: Date): string {
    if (this.droppedLines === 0) {
      return "";
    }
    const dropped = this.droppedLines;
    this.droppedLines = 0;
    const noun = dropped === 1 ? "message" : "messages";
    return `${now.toISOString()} [mcp-log] warning dropped ${dropped} log ${noun} (stream backpressure)\n`;
  }

  private startRotation(nextLine: string): void {
    const previous = this.stream;
    this.stream = undefined;
    const task = this.rotate(previous, nextLine).finally(() => {
      if (this.rotating === task) {
        this.rotating = undefined;
      }
    });
    this.rotating = task;
  }

  private async rotate(previous: WriteStream | undefined, nextLine: string): Promise<void> {
    try {
      if (previous) {
        await closeStream(previous);
      }
      // Check actual disk size before rotating so concurrent processes do not double-rotate.
      if ((await this.currentSizeAsync()) > this.maxBytes) {
        await rename(this.logPath, `${this.logPath}.1`);
      }
      const stream = this.ensureStream();
      if (stream) {
        this.writePayload(stream, this.takeDroppedPrefix(new Date()) + nextLine);
      }
    } catch {
      // Logging is best effort and must never disrupt MCP traffic.
    }
  }

  private currentSizeSync(): number {
    try {
      return statSync(this.logPath).size;
    } catch {
      return 0;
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
