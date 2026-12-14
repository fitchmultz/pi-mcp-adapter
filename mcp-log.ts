/**
 * Log messages MCP servers send with `notifications/message`, appended to `mcp.log` in the agent
 * directory. Several processes may write to the same file, so every message is one synchronous
 * append. The file rotates to `mcp.log.1` once it grows past `MAX_MCP_LOG_BYTES`.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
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
  private size: number | undefined;
  private readonly pendingLines: string[] = [];
  private flushScheduled = false;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(logPath: string, maxBytes = MAX_MCP_LOG_BYTES) {
    this.logPath = logPath;
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MAX_MCP_LOG_BYTES;
  }

  get path(): string {
    return this.logPath;
  }

  enqueue(server: string, params: unknown, now = new Date()): void {
    this.pendingLines.push(formatMcpLogMessage(server, params, now));
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => {
        this.flushScheduled = false;
        this.drainAsync().catch(() => {
          // Logging is best effort and must never disrupt MCP traffic.
        });
      });
    }
  }

  async flush(): Promise<void> {
    if (this.pendingLines.length > 0) {
      await this.drainAsync();
    } else {
      await this.flushChain;
    }
  }

  write(server: string, params: unknown, now = new Date()): void {
    const buffered = this.pendingLines.length > 0 ? this.pendingLines.splice(0).join("") : "";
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

  private drainAsync(): Promise<void> {
    if (this.pendingLines.length === 0) {
      return this.flushChain;
    }
    const payload = this.pendingLines.splice(0).join("");
    const next = this.flushChain.then(() => this.appendPayloadAsync(payload));
    this.flushChain = next;
    return next;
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
