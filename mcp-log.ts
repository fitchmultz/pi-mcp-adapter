/**
 * Log messages MCP servers send with `notifications/message`, appended to `mcp.log` in the agent
 * directory. Synchronous `write()` performs one append; asynchronous `enqueue()` coalesces into a
 * single in-flight append with a byte-bounded pending buffer. The file rotates to `mcp.log.1` once
 * it grows past `MAX_MCP_LOG_BYTES`.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { getAgentPath } from "./agent-dir.ts";

// Matches Pi's builtin:mcp MAX_LOG_BYTES (5 MiB) for <agentDir>/mcp.log.
export const MAX_MCP_LOG_BYTES = 5 * 1024 * 1024;
// Bound in-memory async notification backlog so chatty servers outpacing disk cannot grow RSS unboundedly.
export const MAX_MCP_LOG_PENDING_BYTES = 256 * 1024;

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
  private readonly maxPendingBytes: number;
  private size: number | undefined;
  private readonly pendingLines: string[] = [];
  private pendingBytes = 0;
  private droppedLines = 0;
  private flushScheduled = false;
  private activeFlush: Promise<void> | undefined;

  constructor(
    logPath: string,
    maxBytes = MAX_MCP_LOG_BYTES,
    maxPendingBytes = MAX_MCP_LOG_PENDING_BYTES,
  ) {
    this.logPath = logPath;
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MAX_MCP_LOG_BYTES;
    this.maxPendingBytes =
      Number.isFinite(maxPendingBytes) && maxPendingBytes >= 0
        ? maxPendingBytes
        : MAX_MCP_LOG_PENDING_BYTES;
  }

  get path(): string {
    return this.logPath;
  }

  enqueue(server: string, params: unknown, now = new Date()): void {
    const line = formatMcpLogMessage(server, params, now);
    const lineBytes = Buffer.byteLength(line);
    if (this.pendingBytes + lineBytes <= this.maxPendingBytes) {
      this.pendingLines.push(line);
      this.pendingBytes += lineBytes;
    } else {
      this.droppedLines += 1;
    }
    if (!this.flushScheduled && this.activeFlush === undefined) {
      this.flushScheduled = true;
      queueMicrotask(() => {
        this.flushScheduled = false;
        this.startFlushLoop();
      });
    }
  }

  async flush(): Promise<void> {
    if (this.activeFlush === undefined && this.hasPendingWork()) {
      this.startFlushLoop();
    }
    while (this.activeFlush !== undefined) {
      await this.activeFlush;
    }
  }

  write(server: string, params: unknown, now = new Date()): void {
    const buffered = this.takePendingPayload(now);
    const payload = buffered + formatMcpLogMessage(server, params, now);
    try {
      if (this.size === undefined) {
        mkdirSync(dirname(this.logPath), { recursive: true });
        this.size = this.currentSize();
      }
      if (this.size > this.maxBytes) {
        // Check actual disk size before rotating so concurrent processes do not double-rotate.
        if (this.currentSize() > this.maxBytes) {
          renameSync(this.logPath, `${this.logPath}.1`);
        }
        this.size = this.currentSize();
      }
      appendFileSync(this.logPath, payload);
      this.size += Buffer.byteLength(payload);
    } catch {
      // Logging is best effort and must never disrupt MCP traffic.
    }
  }

  private hasPendingWork(): boolean {
    return this.pendingLines.length > 0 || this.droppedLines > 0;
  }

  private takePendingPayload(now = new Date()): string {
    if (!this.hasPendingWork()) {
      return "";
    }
    let payload = this.pendingLines.splice(0).join("");
    this.pendingBytes = 0;
    if (this.droppedLines > 0) {
      const dropped = this.droppedLines;
      this.droppedLines = 0;
      const noun = dropped === 1 ? "message" : "messages";
      payload += `${now.toISOString()} [mcp-log] warning dropped ${dropped} log ${noun} (pending buffer limit reached)\n`;
    }
    return payload;
  }

  private startFlushLoop(): void {
    if (this.activeFlush !== undefined || !this.hasPendingWork()) {
      return;
    }
    const task = this.runFlushLoop().finally(() => {
      if (this.activeFlush === task) {
        this.activeFlush = undefined;
      }
      if (!this.flushScheduled && this.hasPendingWork()) {
        this.startFlushLoop();
      }
    });
    this.activeFlush = task;
  }

  private async runFlushLoop(): Promise<void> {
    while (this.hasPendingWork()) {
      const payload = this.takePendingPayload();
      if (payload !== "") {
        await this.appendPayloadAsync(payload);
      }
    }
  }

  private async appendPayloadAsync(payload: string): Promise<void> {
    try {
      if (this.size === undefined) {
        await mkdir(dirname(this.logPath), { recursive: true });
        this.size = await this.currentSizeAsync();
      }
      if (this.size > this.maxBytes) {
        if ((await this.currentSizeAsync()) > this.maxBytes) {
          await rename(this.logPath, `${this.logPath}.1`);
        }
        this.size = await this.currentSizeAsync();
      }
      await appendFile(this.logPath, payload);
      this.size += Buffer.byteLength(payload);
    } catch {
      // Logging is best effort and must never disrupt MCP traffic.
    }
  }

  private currentSize(): number {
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
