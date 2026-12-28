import { statSync } from "node:fs";
import { appendFile, chmod, mkdir, open, rename, writeFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { expandHomePath } from "./agent-dir.ts";
import type { Transport, JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/client";
import type { McpTraceSettings } from "./config-types.ts";
import { writeTerminalWarn } from "./logger.ts";
import { sanitizeTerminalText } from "./utils.ts";
import {
  MCP_TRACE_SCHEMA_VERSION,
  createMcpTraceEvent,
  isMcpTraceEnabled,
  messageKind,
  redactTraceText,
  traceTransportKind,
  type McpTraceDirection,
  type McpTraceEvent,
  type McpTraceEventRequest,
  type McpTraceMessageKind,
  type McpTraceTransport,
} from "./mcp-trace-events.ts";

export type { McpTraceSettings } from "./config-types.ts";
export {
  MCP_TRACE_SCHEMA_VERSION,
  createMcpTraceEvent,
  isMcpTraceEnabled,
  redactTraceText,
  traceTransportKind,
  type McpTraceDirection,
  type McpTraceEvent,
  type McpTraceEventRequest,
  type McpTraceMessageKind,
  type McpTraceTransport,
};

export const DEFAULT_MCP_TRACE_MAX_BYTES = 256 * 1024;
export const DEFAULT_MCP_TRACE_MAX_EVENTS = 10_000;

export interface McpTraceWriterOptions {
  filePath: string;
  maxBytes?: number;
  maxEvents?: number;
  truncateOnInit?: boolean;
  appendFile?: (
    path: string,
    data: string,
    options: { encoding: "utf8"; mode?: number },
  ) => Promise<void>;
  writeFile?: (
    path: string,
    data: string,
    options: { encoding: "utf8"; flag?: string; mode?: number },
  ) => Promise<void>;
  mkdir?: (
    path: string,
    options: { recursive: true; mode?: number },
  ) => Promise<string | undefined>;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null
    ? Object.getOwnPropertyDescriptor(error, "code")?.value
    : undefined;
}

async function setPrivateMode(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

function boundedPositiveInteger(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

/**
 * Append-only bounded JSONL trace writer. Appends rather than truncating existing explicit files so
 * shared paths preserve prior events, and rotates `.1` when a pre-existing file is already over budget.
 */
export class McpTraceWriter {
  private readonly maxBytes: number;
  private readonly maxEvents: number;
  private readonly append: NonNullable<McpTraceWriterOptions["appendFile"]>;
  private readonly resetFile: NonNullable<McpTraceWriterOptions["writeFile"]>;
  private readonly makeDirectory: NonNullable<McpTraceWriterOptions["mkdir"]>;
  private bytesWritten = 0;
  private eventsWritten = 0;
  private readonly rotateOnInit: boolean = false;
  private seededFromExisting = false;
  private queue = Promise.resolve();
  /** Why tracing stopped, or undefined while it still records. */
  private stopReason: "initialization" | "serialization" | "budget" | "append" | undefined;
  private persistenceError: unknown;
  private persistenceReported = false;
  private readonly fileReady: Promise<void>;

  private readonly options: McpTraceWriterOptions;

  constructor(options: McpTraceWriterOptions) {
    this.options = options;
    this.maxBytes = boundedPositiveInteger(options.maxBytes, DEFAULT_MCP_TRACE_MAX_BYTES);
    this.maxEvents = boundedPositiveInteger(options.maxEvents, DEFAULT_MCP_TRACE_MAX_EVENTS);
    this.append = options.appendFile ?? appendFile;
    this.resetFile = options.writeFile ?? writeFile;
    this.makeDirectory = options.mkdir ?? mkdir;
    if (options.truncateOnInit !== true && options.appendFile === undefined) {
      try {
        const existingSize = statSync(this.options.filePath).size;
        if (existingSize >= this.maxBytes) {
          this.rotateOnInit = true;
          this.bytesWritten = 0;
        } else {
          this.bytesWritten = existingSize;
          this.seededFromExisting = existingSize > 0;
        }
      } catch {
        this.bytesWritten = 0;
      }
    }
    this.fileReady = this.ensureFileReady();
  }

  private async rotateIfOverSize(threshold: number): Promise<void> {
    try {
      if (statSync(this.options.filePath).size >= threshold) {
        await rename(this.options.filePath, `${this.options.filePath}.1`);
        await setPrivateMode(`${this.options.filePath}.1`, 0o600);
      }
    } catch (error: unknown) {
      if (
        typeof error !== "object" ||
        error === null ||
        Object.getOwnPropertyDescriptor(error, "code")?.value !== "ENOENT"
      ) {
        throw error;
      }
    }
  }

  private async appendLine(line: string): Promise<void> {
    if (this.options.appendFile !== undefined) {
      await this.append(this.options.filePath, line, { encoding: "utf8", mode: 0o600 });
      await setPrivateMode(this.options.filePath, 0o600);
      return;
    }
    const handle = await open(this.options.filePath, "a", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.appendFile(line);
    } finally {
      await handle.close();
    }
  }

  private async ensureFileReady(): Promise<void> {
    try {
      const directory = dirname(this.options.filePath);
      await this.makeDirectory(directory, { recursive: true, mode: 0o700 });
      if (this.options.truncateOnInit === true) {
        await this.resetFile(this.options.filePath, "", { encoding: "utf8", mode: 0o600 });
      } else {
        if (this.rotateOnInit) {
          await this.rotateIfOverSize(this.maxBytes);
        }
        try {
          await this.resetFile(this.options.filePath, "", {
            encoding: "utf8",
            flag: "wx",
            mode: 0o600,
          });
        } catch (error: unknown) {
          if (errorCode(error) !== "EEXIST") {
            throw error;
          }
        }
      }
      await setPrivateMode(this.options.filePath, 0o600);
    } catch (error: unknown) {
      // Tracing must never change MCP request/response behavior.
      this.persistenceError = error;
      this.stopReason = "initialization";
      this.reportPersistenceFailure(error);
    }
  }

  private reportPersistenceFailure(error: unknown): void {
    if (this.persistenceReported) {
      return;
    }
    this.persistenceReported = true;
    const message = error instanceof Error ? error.message : String(error);
    writeTerminalWarn(
      `MCP trace persistence failed for ${sanitizeTerminalText(this.options.filePath)}: ${sanitizeTerminalText(message)}`,
    );
  }

  get filePath(): string {
    return this.options.filePath;
  }

  get isDisabled(): boolean {
    return this.stopReason !== undefined;
  }

  get stats(): { bytes: number; events: number } {
    return { bytes: this.bytesWritten, events: this.eventsWritten };
  }

  write(event: McpTraceEvent): void {
    if (this.isDisabled || this.eventsWritten >= this.maxEvents) {
      return;
    }
    let line: string;
    try {
      line = `${JSON.stringify(event)}\n`;
    } catch {
      this.stopReason = "serialization";
      return;
    }
    const bytes = Buffer.byteLength(line, "utf8");
    const rotateBeforeAppend =
      bytes > this.maxBytes - this.bytesWritten &&
      this.seededFromExisting &&
      this.eventsWritten === 0 &&
      bytes <= this.maxBytes;
    if (rotateBeforeAppend) {
      this.bytesWritten = 0;
      this.seededFromExisting = false;
    } else if (bytes > this.maxBytes - this.bytesWritten) {
      this.stopReason = "budget";
      return;
    }

    this.bytesWritten += bytes;
    this.eventsWritten += 1;
    this.queue = this.queue
      .then(async () => {
        await this.fileReady;
        if (this.stopReason === "initialization") {
          return;
        }
        if (rotateBeforeAppend) {
          await this.rotateIfOverSize(Math.max(1, this.maxBytes - bytes + 1));
        }
        await this.appendLine(line);
        return;
      })
      .catch((error: unknown) => {
        // Tracing must never change MCP request/response behavior.
        this.persistenceError ??= error;
        this.stopReason = "append";
        this.reportPersistenceFailure(error);
      });
  }

  async flush(strict = false): Promise<void> {
    await this.fileReady;
    await this.queue;
    if (strict && this.persistenceError !== undefined) {
      // oxlint-disable-next-line typescript/only-throw-error -- QX-009: preserve the recorded persistence failure.
      throw this.persistenceError;
    }
  }
}

export function createMcpTraceWriter(
  sessionCwd: string | undefined,
  settings: McpTraceSettings = {},
  randomSuffix = randomBytes(4).toString("hex"),
): McpTraceWriter {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const configuredPath = settings.file;
  let filePath: string;
  if (typeof configuredPath === "string" && configuredPath !== "") {
    filePath = resolve(sessionCwd ?? process.cwd(), expandHomePath(configuredPath));
  } else {
    filePath = resolve(
      sessionCwd ?? process.cwd(),
      ".pi",
      "fitch-mcp-adapter",
      "traces",
      `mcp-${timestamp}-${randomSuffix}.jsonl`,
    );
  }
  return new McpTraceWriter({
    filePath,
    ...(settings.maxBytes !== undefined ? { maxBytes: settings.maxBytes } : {}),
    ...(settings.maxEvents !== undefined ? { maxEvents: settings.maxEvents } : {}),
  });
}

export interface McpTraceObserver {
  /** Optional gate; when false, wrappers clear correlation state and pass traffic through untraced. */
  isEnabled?: () => boolean;
  record: (event: McpTraceEvent) => void;
}

const MAX_PENDING_TRACE_REQUESTS = 1024;

function rawRequestId(message: JSONRPCMessage): string | number | undefined {
  if (!("id" in message)) {
    return undefined;
  }
  const { id } = message;
  if (typeof id === "string") {
    return id;
  }
  if (typeof id === "number" && Number.isFinite(id)) {
    return id;
  }
  return undefined;
}

interface PendingOutboundRequest {
  startedAt: number;
  flushSent?: () => void;
}

function trackPendingRequest(
  pending: Map<string | number, number>,
  message: JSONRPCMessage,
  startedAt: number,
): string | number | undefined {
  if (messageKind(message) !== "request") {
    return undefined;
  }
  const id = rawRequestId(message);
  if (id === undefined) {
    return undefined;
  }
  if (!pending.has(id) && pending.size >= MAX_PENDING_TRACE_REQUESTS) {
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) {
      pending.delete(oldest);
    }
  }
  pending.set(id, startedAt);
  return id;
}

function trackPendingOutboundRequest(
  pending: Map<string | number, PendingOutboundRequest>,
  message: JSONRPCMessage,
  startedAt: number,
  flushSent: () => void,
): string | number | undefined {
  if (messageKind(message) !== "request") {
    return undefined;
  }
  const id = rawRequestId(message);
  if (id === undefined) {
    return undefined;
  }
  if (!pending.has(id) && pending.size >= MAX_PENDING_TRACE_REQUESTS) {
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) {
      pending.delete(oldest);
    }
  }
  pending.set(id, { startedAt, flushSent });
  return id;
}

function consumePendingDuration(
  pending: Map<string | number, number>,
  message: JSONRPCMessage,
  now: number,
): number | undefined {
  if (messageKind(message) !== "response") {
    return undefined;
  }
  const id = rawRequestId(message);
  if (id === undefined) {
    return undefined;
  }
  const startedAt = pending.get(id);
  if (startedAt === undefined) {
    return undefined;
  }
  pending.delete(id);
  return now - startedAt;
}

function consumePendingOutboundDuration(
  pending: Map<string | number, PendingOutboundRequest>,
  message: JSONRPCMessage,
  now: number,
): number | undefined {
  if (messageKind(message) !== "response") {
    return undefined;
  }
  const id = rawRequestId(message);
  if (id === undefined) {
    return undefined;
  }
  const entry = pending.get(id);
  if (entry === undefined) {
    return undefined;
  }
  pending.delete(id);
  return now - entry.startedAt;
}

function wrapTransportSend(input: {
  send: Transport["send"];
  server: string;
  transportKind: McpTraceTransport;
  outboundPending: Map<string | number, PendingOutboundRequest>;
  inboundPending: Map<string | number, number>;
  isEnabled: () => boolean;
  record: (event: McpTraceEvent) => void;
}): Transport["send"] {
  const { send, server, transportKind, outboundPending, inboundPending, isEnabled, record } = input;
  return async (message, options) => {
    if (!isEnabled()) {
      outboundPending.clear();
      inboundPending.clear();
      return send(message, options);
    }
    const started = performance.now();
    const messages: JSONRPCMessage[] = Array.isArray(message) ? message : [message];
    const related =
      options?.relatedRequestId !== undefined ? { relatedRequestId: options.relatedRequestId } : {};
    const recorded = new Set<JSONRPCMessage>();
    const flushOutboundSent = (item: JSONRPCMessage, now: number): void => {
      if (recorded.has(item)) {
        return;
      }
      recorded.add(item);
      if (!isEnabled()) {
        outboundPending.clear();
        inboundPending.clear();
        return;
      }
      const durationMs = consumePendingDuration(inboundPending, item, now);
      record(
        createMcpTraceEvent({
          direction: "outbound",
          server,
          transport: transportKind,
          message: item,
          status: "sent",
          ...related,
          ...(durationMs !== undefined ? { durationMs } : {}),
        }),
      );
    };
    const trackedIds = messages.map((item) =>
      trackPendingOutboundRequest(outboundPending, item, started, () => {
        flushOutboundSent(item, performance.now());
      }),
    );
    try {
      await send(message, options);
      const sentAt = performance.now();
      for (const item of messages) {
        flushOutboundSent(item, sentAt);
      }
      for (const id of trackedIds) {
        if (id !== undefined) {
          const entry = outboundPending.get(id);
          if (entry !== undefined) {
            delete entry.flushSent;
          }
        }
      }
    } catch (error) {
      for (const id of trackedIds) {
        if (id !== undefined) {
          outboundPending.delete(id);
        }
      }
      const failedDuration = performance.now() - started;
      for (const item of messages) {
        if (recorded.has(item)) {
          continue;
        }
        if (!isEnabled()) {
          outboundPending.clear();
          inboundPending.clear();
          continue;
        }
        record(
          createMcpTraceEvent({
            direction: "outbound",
            server,
            transport: transportKind,
            message: item,
            status: "error",
            ...related,
            durationMs: failedDuration,
          }),
        );
      }
      throw error;
    }
  };
}

function extractExtraRelatedRequestId(extra: MessageExtraInfo | undefined): unknown {
  if (!extra) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(extra, "relatedRequestId")?.value;
}

interface TransportTraceContext {
  server: string;
  transportKind: McpTraceTransport;
  outboundPending: Map<string | number, PendingOutboundRequest>;
  inboundPending: Map<string | number, number>;
  isEnabled: () => boolean;
  record: (event: McpTraceEvent) => void;
}

function wrapTransportMessageHandler(input: {
  handler: NonNullable<Transport["onmessage"]>;
  context: TransportTraceContext;
}): NonNullable<Transport["onmessage"]> {
  const { handler, context } = input;
  const { server, transportKind, outboundPending, inboundPending, isEnabled, record } = context;
  return (message: JSONRPCMessage, extra?: MessageExtraInfo) => {
    if (!isEnabled()) {
      outboundPending.clear();
      inboundPending.clear();
      handler(message, extra);
      return;
    }
    const receivedAt = performance.now();
    const relatedRequestId = extractExtraRelatedRequestId(extra);
    if (typeof relatedRequestId === "string" || typeof relatedRequestId === "number") {
      outboundPending.get(relatedRequestId)?.flushSent?.();
    }
    if (messageKind(message) === "response") {
      const responseId = rawRequestId(message);
      if (responseId !== undefined) {
        outboundPending.get(responseId)?.flushSent?.();
      }
    }
    trackPendingRequest(inboundPending, message, receivedAt);
    const durationMs = consumePendingOutboundDuration(outboundPending, message, receivedAt);
    const status = messageKind(message) === "response" && "error" in message ? "error" : "received";
    record(
      createMcpTraceEvent({
        direction: "inbound",
        server,
        transport: transportKind,
        message,
        status,
        ...(relatedRequestId !== undefined ? { relatedRequestId } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      }),
    );
    handler(message, extra);
  };
}

function createTransportTraceContext(
  observer: McpTraceObserver,
  server: string,
  transportKind: McpTraceTransport,
): TransportTraceContext {
  return {
    server,
    transportKind,
    outboundPending: new Map<string | number, PendingOutboundRequest>(),
    inboundPending: new Map<string | number, number>(),
    isEnabled: observer.isEnabled ?? (() => true),
    record: (event: McpTraceEvent): void => {
      try {
        observer.record(event);
      } catch {
        // An observer failure must never alter SDK transport behavior.
      }
    },
  };
}

/**
 * Compose the SDK's transport callbacks instead of replacing them. Protocol
 * assigns `onmessage` during connect, so the setter must keep the observer in
 * front of whichever callback the SDK installs. Third layer of transport-callback
 * patching, after connection-http and tool-transport, before connection-handshake;
 * every wrapper calls the previous handler and none are restored.
 */
export function wrapTransportWithMcpTrace(
  transport: Transport,
  server: string,
  transportKind: McpTraceTransport,
  observer: McpTraceObserver,
): Transport {
  // Protocol negotiation saves and restores the pre-connect handler; keep it
  // raw so Protocol's own handler is observed exactly once.
  const initialHandler = transport.onmessage;
  let messageHandler = initialHandler;
  const traceContext = createTransportTraceContext(observer, server, transportKind);
  // The SDK requires the native stdio prototype for sibling probing and reads
  // HTTP hasPerRequestStream for cancellation. Compose callbacks in place.
  const send = transport.send.bind(transport);
  transport.send = wrapTransportSend({
    send,
    ...traceContext,
  });
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    get: () => messageHandler,
    set: (handler: Transport["onmessage"]) => {
      messageHandler =
        handler && handler !== initialHandler
          ? wrapTransportMessageHandler({
              handler,
              context: traceContext,
            })
          : handler;
    },
  });
  return transport;
}
