import { hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Stream } from "node:stream";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ServerConnection } from "./server-connection.ts";
import type { ServerDefinition } from "./types.ts";
import { parseInvocation } from "./npx-invocation.ts";
import { resolveNpxBinary } from "./npx-resolver.ts";
import {
  interpolateSecretExpression,
  isCommandSecret,
  resolveConfigPath,
  resolveCommandSecretsRecord,
  sanitizeTerminalText,
} from "./utils.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { isTokenExpired } from "./auth-record-types.ts";
import { logger } from "./logger.ts";
import { asObjectRecord } from "./mcp-output-values.ts";

const MAX_CAPTURED_STDERR_BYTES = 8 * 1024;
const MAX_CAPTURED_STDERR_LINES = 3;
// Fits a typical crash traceback inside an inline tool error without tripping the 50 KiB output guard.
const MAX_STDERR_TAIL_BYTES = 2 * 1024;
const MAX_STDERR_TAIL_LINES = 20;

const NODE_STREAM_ERROR_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

const connectionDiagnostics = new WeakMap<ServerConnection, StdioDiagnostics>();
let checkSdkTransportError: ((error: unknown) => boolean) | undefined;

function boundedStderrChunk(chunk: Buffer | string): Buffer {
  if (Buffer.isBuffer(chunk)) {
    const start = Math.max(0, chunk.byteLength - MAX_CAPTURED_STDERR_BYTES);
    return Buffer.from(chunk.subarray(start));
  }

  // Limit string conversion before encoding; Buffer.from(largeString) would
  // otherwise allocate the entire stderr event before applying the cap.
  const suffix =
    chunk.length > MAX_CAPTURED_STDERR_BYTES ? chunk.slice(-MAX_CAPTURED_STDERR_BYTES) : chunk;
  const bytes = Buffer.from(suffix, "utf8");
  return bytes.byteLength > MAX_CAPTURED_STDERR_BYTES
    ? Buffer.from(bytes.subarray(bytes.byteLength - MAX_CAPTURED_STDERR_BYTES))
    : bytes;
}

function appendStderrTail(tail: Buffer, chunk: Buffer | string): Buffer {
  const bytes = boundedStderrChunk(chunk);
  if (bytes.length === 0) {
    return tail;
  }
  if (tail.length === 0) {
    return bytes;
  }
  const combined = Buffer.concat([tail, bytes]);
  return combined.length > MAX_CAPTURED_STDERR_BYTES
    ? Buffer.from(combined.subarray(combined.length - MAX_CAPTURED_STDERR_BYTES))
    : combined;
}

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength) {
    const byte = bytes[start];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      break;
    }
    start++;
  }
  return bytes.subarray(start).toString("utf8");
}

function boundStderrLines(lines: readonly string[], maxBytes: number): string {
  const kept: string[] = [];
  let totalBytes = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (kept.length > 0 && totalBytes + separatorBytes + lineBytes > maxBytes) {
      break;
    }
    if (lineBytes > maxBytes) {
      kept.push(utf8Tail(line, maxBytes));
      break;
    }
    kept.push(line);
    totalBytes += separatorBytes + lineBytes;
  }
  return kept.reverse().join("\n");
}

const MCP_REMOTE_TOKEN_PATTERN = /(?:^|[\\/])mcp-remote(?:@[^\\/]+)?(?:[\\/]|$)/;
// Other flags may change the stored credential identity or start a new authorization flow.
const MCP_REMOTE_AUTH_NEUTRAL_FLAGS = new Set([
  "--allow-http",
  "--debug",
  "--silent",
  "--ipv4",
  "--transport",
  "--protocol",
  "--host",
  "--bind-host",
  "--callback-path",
  "--auth-timeout",
]);

function parsePortNumber(value: string): number | undefined {
  if (!/^\d{1,5}$/.test(value)) {
    return undefined;
  }
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

export function extractStdioCallbackPort(
  command: string,
  args: readonly string[],
): number | undefined {
  return parseStdioMcpRemoteCallback(command, args)?.port;
}

type McpRemoteCallback = { port: number; tokenUrl: string | undefined };

export function parseStdioMcpRemoteCallback(
  command: string,
  args: readonly string[],
): McpRemoteCallback | undefined {
  const invocation = parseInvocation(command, [...args]);
  if (invocation) {
    return MCP_REMOTE_TOKEN_PATTERN.test(invocation.binName ?? invocation.packageSpec)
      ? parseMcpRemoteCallback(invocation.extraArgs)
      : undefined;
  }
  const separatorIndex = args.indexOf("--");
  const searchTokens = separatorIndex === -1 ? [command, ...args] : args.slice(separatorIndex + 1);
  const launcherIndex = searchTokens.findIndex((token) => MCP_REMOTE_TOKEN_PATTERN.test(token));
  return launcherIndex === -1
    ? undefined
    : parseMcpRemoteCallback(searchTokens.slice(launcherIndex + 1));
}

function parseMcpRemoteCallback(args: readonly string[]): McpRemoteCallback | undefined {
  // mcp-remote removes header options before reading args[0] (URL) and args[1] (port).
  let url: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--header" || arg === "--header-file") {
      index += 1;
      continue;
    }
    if (url !== undefined) {
      const port = parsePortNumber(arg);
      if (port === undefined) {
        return undefined;
      }
      const defaultTokenKey = args.every(
        (token) => !token.startsWith("-") || MCP_REMOTE_AUTH_NEUTRAL_FLAGS.has(token),
      );
      return { port, tokenUrl: defaultTokenKey ? url : undefined };
    }
    if (!/^https?:\/\//i.test(arg)) {
      return undefined;
    }
    url = arg;
  }
  return undefined;
}

function mcpRemoteConfigDir(env: ServerDefinition["env"]): string | undefined {
  const override = env?.MCP_REMOTE_CONFIG_DIR;
  if (isCommandSecret(override)) {
    // A command secret is resolved by the transport, not executed twice to check the gate.
    return undefined;
  }
  const dir =
    override === undefined
      ? process.env.MCP_REMOTE_CONFIG_DIR
      : interpolateSecretExpression(override);
  if (dir !== undefined && dir !== "") {
    return dir;
  }
  return env?.HOME === undefined && env?.USERPROFILE === undefined
    ? join(homedir(), ".mcp-auth")
    : undefined;
}

function stdioWorkingDirectory(
  definition: ServerDefinition,
  defaultCwd: string | undefined,
): string | undefined {
  return resolveConfigPath(definition.cwd) ?? defaultCwd;
}

function isFreshMcpRemoteAccessToken(raw: unknown): boolean {
  const tokens = asObjectRecord(raw);
  if (
    typeof tokens?.access_token !== "string" ||
    tokens.access_token === "" ||
    typeof tokens.token_type !== "string"
  ) {
    return false;
  }
  // mcp-remote's expires_at is in milliseconds, and it starts refreshing 60 seconds early.
  // A failed refresh can start a browser login, so leave those attempts gated.
  const expiry = tokens.expires_at;
  if (expiry === undefined) {
    return true;
  }
  if (typeof expiry !== "number" && typeof expiry !== "string") {
    return false;
  }
  const expiresAt = Number(expiry);
  return (
    Number.isFinite(expiresAt) &&
    !isTokenExpired({ expiresAt: expiresAt / 1000 }, Date.now() / 1000 + 60)
  );
}

export async function hasMcpRemoteAccessToken(
  url: string,
  options: {
    definition: ServerDefinition;
    defaultCwd: string | undefined;
    signal: AbortSignal | undefined;
  },
): Promise<boolean> {
  const { definition, defaultCwd, signal } = options;
  const dir = mcpRemoteConfigDir(definition.env);
  if (dir === undefined) {
    return false;
  }
  const cwd = stdioWorkingDirectory(definition, defaultCwd) ?? process.cwd();
  // mcp-remote's v1 config store uses the MD5 of the exact URL for an uncustomized OAuth identity.
  const path = resolve(cwd, dir, "mcp-remote-v1", `${hash("md5", url)}_tokens.json`);
  try {
    const raw: unknown = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
    return isFreshMcpRemoteAccessToken(raw);
  } catch {
    return false;
  }
}

export function resolveConfiguredCallbackPort(definition: ServerDefinition): number | undefined {
  if (typeof definition.command === "string" && definition.command.length > 0) {
    return extractStdioCallbackPort(definition.command, definition.args ?? []);
  }
  const redirectUri =
    typeof definition.oauth === "object" && definition.oauth !== null
      ? definition.oauth.redirectUri
      : undefined;
  if (typeof redirectUri !== "string" || !URL.canParse(redirectUri)) {
    return undefined;
  }
  const parsed = new URL(redirectUri);
  return parsed.protocol === "http:" && parsed.port !== ""
    ? parsePortNumber(parsed.port)
    : undefined;
}

export class StdioDiagnostics {
  private tail: Buffer = Buffer.alloc(0);
  private detachStream: (() => void) | undefined;
  readonly callbackPort: number | undefined;

  constructor(callbackPort?: number) {
    this.callbackPort = callbackPort;
  }

  attach(stream: Stream | null | undefined): void {
    this.detach();
    if (!stream) {
      return;
    }
    const onData = (chunk: Buffer | string) => this.append(chunk);
    const onEnd = () => this.detach();
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onEnd);
    this.detachStream = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      this.detachStream = undefined;
    };
  }

  detach(): void {
    this.detachStream?.();
  }

  append(chunk: Buffer | string): void {
    this.tail = appendStderrTail(this.tail, chunk);
  }

  getTail(): string {
    if (this.tail.length === 0) {
      return "";
    }
    const lines = this.tail
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => sanitizeTerminalText(line))
      .filter((line) => line.length > 0)
      .slice(-MAX_STDERR_TAIL_LINES);
    if (lines.length === 0) {
      return "";
    }
    return boundStderrLines(lines, MAX_STDERR_TAIL_BYTES);
  }

  report(error: unknown): unknown {
    const lines = this.tail
      .toString("utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      return error;
    }
    const base = error instanceof Error ? error.message : String(error);
    const detail = lines.slice(-MAX_CAPTURED_STDERR_LINES).join(" — ");
    const combined = `${base} ${detail}`;
    const portHint =
      this.callbackPort !== undefined && /EADDRINUSE|address already in use/i.test(combined)
        ? `; OAuth callback port ${this.callbackPort} is already in use — finish or stop the other OAuth/mcp-remote process sharing port ${this.callbackPort}, or configure a distinct callback port`
        : "";
    return new Error(`${base} (${detail}${portHint})`, {
      cause: error,
    });
  }
}

export function attachStdioDiagnostics(
  connection: ServerConnection,
  diagnostics: StdioDiagnostics,
): void {
  connectionDiagnostics.set(connection, diagnostics);
}

export function detachStdioDiagnostics(connection: ServerConnection): void {
  connectionDiagnostics.get(connection)?.detach();
}

export function isConnectionTransportError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (checkSdkTransportError?.(current) === true) {
      return true;
    }
    const code = "code" in current ? current.code : undefined;
    if (typeof code === "string" && NODE_STREAM_ERROR_CODES.has(code)) {
      return true;
    }
    if (current.cause !== undefined) {
      pending.push(current.cause);
    }
  }
  return false;
}

export function connectionStderrTail(
  connection: Pick<ServerConnection, "status" | "getStderrTail"> | undefined,
  error?: unknown,
): string {
  if (!connection?.getStderrTail) {
    return "";
  }
  if (connection.status !== "closed" && !isConnectionTransportError(error)) {
    return "";
  }
  return connection.getStderrTail();
}

export function appendStderrToError(
  error: unknown,
  connection: Pick<ServerConnection, "status" | "getStderrTail"> | undefined,
): Error | undefined {
  const stderrTail = connectionStderrTail(connection, error);
  if (stderrTail.length === 0) {
    return undefined;
  }
  const base = error instanceof Error ? error.message : String(error);
  if (base.includes(stderrTail)) {
    return undefined;
  }
  return new Error(`${base}\n\nRecent server stderr:\n${stderrTail}`, { cause: error });
}

export async function createStdioConnection(
  runtime: typeof ConnectionRuntime,
  definition: ServerDefinition,
  diagnostics: StdioDiagnostics,
  options: {
    name: string;
    defaultCwd: string | undefined;
    signal: AbortSignal | undefined;
    command: string;
    args: string[];
  },
): Promise<ConnectionRuntime.StdioClientTransport> {
  throwIfAborted(options.signal);
  const cwd = stdioWorkingDirectory(definition, options.defaultCwd);
  const transport = new runtime.StdioClientTransport({
    command: options.command,
    args: options.args,
    env: await resolveEnv(definition.env, options.name, options.signal),
    ...(cwd !== undefined ? { cwd } : {}),
    stderr: definition.debug === true ? "inherit" : "pipe",
  });
  diagnostics.attach(transport.stderr);
  const closed = new AbortController();
  const onclose = transport.onclose;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- QX-010: native Transport exposes a callback, not EventTarget.
  transport.onclose = () => {
    closed.abort(new Error("MCP stdio transport closed"));
    onclose?.();
  };
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    closed.signal.throwIfAborted();
    // The native writer can wait for drain after its pipe has closed. Actual
    // onclose ends that stdio-only wait; other client operations still drain.
    await abortable(send(message), closed.signal);
  };
  checkSdkTransportError = runtime.isSdkTransportError;
  return transport;
}

export async function resolveStdioCommand(
  command: string,
  args: string[],
  options: { name: string; signal: AbortSignal | undefined },
): Promise<{ command: string; args: string[] }> {
  const resolved = await resolveNpxBinary(command, args, options.signal);
  if (!resolved) {
    return { command, args };
  }
  logger.debug(`${options.name} resolved to ${resolved.binPath} (skipping npm parent)`);
  return {
    command: resolved.isJs ? "node" : resolved.binPath,
    args: resolved.isJs ? [resolved.binPath, ...resolved.extraArgs] : resolved.extraArgs,
  };
}

async function resolveEnv(
  env: Record<string, string> | undefined,
  serverName: string,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      resolved[key] = value;
    }
  }
  const overrides = await resolveCommandSecretsRecord(
    env,
    (key) => `MCP server "${serverName}" stdio env "${key}"`,
    signal,
  );
  throwIfAborted(signal);
  return overrides ? { ...resolved, ...overrides } : resolved;
}
