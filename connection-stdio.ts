import { ChildProcess, execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { delimiter, isAbsolute, join, resolve, win32 } from "node:path";
import type { Stream } from "node:stream";
import type { Transport } from "@modelcontextprotocol/client";
import { isLiteralRecordKey } from "./literal-secrets.ts";
import type { McpTransportFactoryHooks } from "./connection-contracts.ts";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ConnectionSecrets } from "./connection-secrets.ts";
import type { ServerConnection } from "./server-connection.ts";
import type { ServerDefinition } from "./types.ts";
import { classifyNpxCommand, parseInvocation } from "./npx-invocation.ts";
import {
  assertNoMissingEnvVars,
  interpolateEnvVars,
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
const activeStdioChildren = new Set<ChildProcess>();
const stdioCommands = new WeakMap<object, string>();
let checkSdkTransportError: ((error: unknown) => boolean) | undefined;

function killStdioTree(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) {
    return;
  }
  if (platform() === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const systemRoot = process.env.SystemRoot;
    if (systemRoot !== undefined && /^[A-Za-z]:[\\/]/.test(systemRoot)) {
      try {
        // This also runs during the host's synchronous exit event.
        execFileSync(
          win32.join(systemRoot, "System32", "taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        );
        return;
      } catch {
        // Fall back to the direct child if taskkill cannot terminate the tree.
      }
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // There may be no process group even though the direct child still exists.
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // The child may have exited before the fallback signal.
  }
}

function terminateActiveStdioTransports(): void {
  for (const child of activeStdioChildren) {
    killStdioTree(child);
  }
}

function trackStdioChild(child: ChildProcess): void {
  if (activeStdioChildren.has(child)) {
    return;
  }
  if (activeStdioChildren.size === 0) {
    process.on("exit", terminateActiveStdioTransports);
  }
  activeStdioChildren.add(child);
  let timer: NodeJS.Timeout | undefined;
  const onExit = () => {
    if (!activeStdioChildren.has(child)) {
      return;
    }
    // A grandchild can hold the leader's pipes open and prevent "close".
    timer = setTimeout(finish, 1000);
    timer.unref();
  };
  const finish = () => {
    if (!activeStdioChildren.delete(child)) {
      return;
    }
    child.off("exit", onExit);
    child.off("close", finish);
    clearTimeout(timer);
    killStdioTree(child);
    if (activeStdioChildren.size === 0) {
      process.off("exit", terminateActiveStdioTransports);
    }
  };
  child.once("exit", onExit);
  child.once("close", finish);
}

// SDK 2.6 does not expose spawn options. Both its disposable probe (connect)
// and session (start) spawn synchronously. Scope the Node pre-spawn channel
// to that call only, never across an await or around non-stdio transports.
export function withStdioProcessGroup<T>(transport: object, start: () => T): T {
  const command = stdioCommands.get(transport);
  if (command === undefined) {
    return start();
  }
  const spawning = channel("tracing:child_process.spawn:start");
  const prepare = (event: unknown) => {
    const message = asObjectRecord(event);
    const options = asObjectRecord(message?.options);
    const child = message?.process;
    if (
      options &&
      child instanceof ChildProcess &&
      (options.file === command || platform() === "win32")
    ) {
      options.detached = process.platform !== "win32";
      child.once("spawn", () => trackStdioChild(child));
    }
  };
  spawning.subscribe(prepare);
  try {
    return start();
  } finally {
    spawning.unsubscribe(prepare);
  }
}

function utf8TailStart(bytes: Buffer, maxBytes: number): number {
  if (bytes.length <= maxBytes) {
    return 0;
  }
  let start = bytes.length - maxBytes;
  while (((bytes[start] ?? 0) & 0xc0) === 0x80) {
    start++;
  }
  return start;
}

function boundedStderrChunk(chunk: Buffer | string): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return Buffer.from(chunk.subarray(utf8TailStart(chunk, MAX_CAPTURED_STDERR_BYTES)));
  }

  // Limit string conversion before encoding; Buffer.from(largeString) would
  // otherwise allocate the entire stderr event before applying the cap.
  let start = Math.max(0, chunk.length - MAX_CAPTURED_STDERR_BYTES);
  const unit = chunk.charCodeAt(start);
  if (start > 0 && unit >= 0xdc00 && unit <= 0xdfff) {
    start++;
  }
  const bytes = Buffer.from(chunk.slice(start), "utf8");
  return bytes.byteLength > MAX_CAPTURED_STDERR_BYTES
    ? Buffer.from(bytes.subarray(utf8TailStart(bytes, MAX_CAPTURED_STDERR_BYTES)))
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
    ? Buffer.from(combined.subarray(utf8TailStart(combined, MAX_CAPTURED_STDERR_BYTES)))
    : combined;
}

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  return bytes.subarray(utf8TailStart(bytes, maxBytes)).toString("utf8");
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

const MCP_REMOTE_TOKEN_PATTERN = /(?:^|[\\/])mcp-remote(?:@[^\\/]+|\.(?:cmd|exe))?(?:[\\/]|$)/;
const HTTP_URL_PREFIX = /^https?:\/\//i;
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
  "--connect-timeout",
  "--body-timeout",
  "--headers-timeout",
  "--enable-proxy",
  "--ping-interval",
  "--keep-alive",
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
  return parseStdioMcpRemote(command, args)?.port;
}

function isMcpRemoteLauncher(token: string): boolean {
  return !HTTP_URL_PREFIX.test(token) && MCP_REMOTE_TOKEN_PATTERN.test(token);
}

function mcpRemoteArgsStart(command: string, args: readonly string[]): number | undefined {
  const invocation = parseInvocation(command, [...args]);
  if (invocation) {
    const launcher = invocation.binName ?? invocation.packageSpec;
    if (!isMcpRemoteLauncher(launcher)) {
      return undefined;
    }
    // Search before the forwarded args so --package or a repeated token is not mistaken for the bin.
    return args.lastIndexOf(launcher, args.length - invocation.extraArgs.length - 1) + 1;
  }
  if (isMcpRemoteLauncher(command)) {
    return 0;
  }
  const separator = args.indexOf("--");
  const forwarded = args.findIndex((arg, index) => index > separator && isMcpRemoteLauncher(arg));
  const launcher = forwarded === -1 ? args.findIndex(isMcpRemoteLauncher) : forwarded;
  return launcher === -1 ? undefined : launcher + 1;
}

function isMcpRemoteValueFlag(arg: string): boolean {
  return (
    arg === "--header" ||
    arg === "--header-file" ||
    arg === "--header-command" ||
    arg === "--instructions-file"
  );
}

function withoutMcpRemoteValueArgs(args: readonly string[], start: number): string[] {
  const remaining: string[] = [];
  for (let index = start; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (isMcpRemoteValueFlag(arg) && index + 1 < args.length) {
      index += 1;
    } else {
      remaining.push(arg);
    }
  }
  return remaining;
}

export type StdioMcpRemote = {
  port: number | undefined;
  tokenUrl: string | undefined;
  browserOAuth: boolean;
};

export function parseStdioMcpRemote(
  command: string,
  args: readonly string[],
): StdioMcpRemote | undefined {
  const start = mcpRemoteArgsStart(command, args);
  if (start === undefined) {
    return undefined;
  }
  // mcp-remote removes header and instruction options before reading the URL, port and other flags.
  const remoteArgs = withoutMcpRemoteValueArgs(args, start);
  const [url, port] = remoteArgs;
  if (url === undefined || !HTTP_URL_PREFIX.test(url) || !URL.canParse(url)) {
    return undefined;
  }
  const defaultTokenKey =
    remoteArgs.length === args.length - start &&
    remoteArgs.every((arg) => !arg.startsWith("-") || MCP_REMOTE_AUTH_NEUTRAL_FLAGS.has(arg));
  return {
    port: parsePortNumber(port ?? ""),
    tokenUrl: defaultTokenKey ? url : undefined,
    browserOAuth:
      !remoteArgs.includes("--device-code") && !remoteArgs.includes("--client-credentials"),
  };
}

export function enableMcpRemoteAuthPrompt(command: string, args: string[]): string[] {
  const start = mcpRemoteArgsStart(command, args);
  if (start === undefined || !args.includes("--silent", start)) {
    return args;
  }
  const result = args.slice(0, start);
  for (let index = start; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg !== "--silent") {
      result.push(arg);
      if (isMcpRemoteValueFlag(arg) && index + 1 < args.length) {
        index += 1;
        result.push(args[index] ?? "");
      }
    }
  }
  return result;
}

function stdioEnvKey(env: ServerDefinition["env"], name: string): string | undefined {
  if (env === undefined) {
    return undefined;
  }
  if (platform() === "win32") {
    return Object.keys(env).findLast((key) => key.toUpperCase() === name);
  }
  return Object.hasOwn(env, name) ? name : undefined;
}

function mcpRemoteConfigDir(env: ServerDefinition["env"]): string | undefined {
  const key = stdioEnvKey(env, "MCP_REMOTE_CONFIG_DIR");
  const override = key === undefined ? undefined : env?.[key];
  const isLiteral = key !== undefined && isLiteralRecordKey(env, key);
  if (!isLiteral && isCommandSecret(override)) {
    // A command secret is resolved by the transport, not executed twice to check the gate.
    return undefined;
  }
  let dir: string | undefined;
  if (override === undefined) {
    dir = process.env.MCP_REMOTE_CONFIG_DIR;
  } else {
    dir = isLiteral ? override : interpolateSecretExpression(override);
  }
  if (dir !== undefined && dir !== "") {
    return dir;
  }
  return stdioEnvKey(env, "HOME") === undefined && stdioEnvKey(env, "USERPROFILE") === undefined
    ? join(homedir(), ".mcp-auth")
    : undefined;
}

export function stdioWorkingDirectory(
  definition: ServerDefinition,
  defaultCwd: string | undefined,
): string | undefined {
  if (definition.cwd !== undefined) {
    assertNoMissingEnvVars(definition.cwd, "cwd");
  }
  const cwd = resolveConfigPath(definition.cwd);
  if (cwd === undefined || cwd === "") {
    return defaultCwd;
  }
  return isAbsolute(cwd) || defaultCwd === undefined ? cwd : resolve(defaultCwd, cwd);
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
    typeof definition.oauth === "object" ? definition.oauth.redirectUri : undefined;
  if (typeof redirectUri !== "string" || !URL.canParse(redirectUri)) {
    return undefined;
  }
  const parsed = new URL(redirectUri);
  return parsed.protocol === "http:" && parsed.port !== ""
    ? parsePortNumber(parsed.port)
    : undefined;
}

class McpRemoteReauthenticationError extends Error {
  constructor(serverName: string, reason: string) {
    super(
      `MCP server "${serverName}" requires interactive OAuth sign-in via mcp-remote (${reason}); authenticate it interactively and reconnect.`,
    );
  }
}

export class McpRemoteCallbackPortInUseError extends Error {}

const MCP_REMOTE_BROWSER_PROMPT = /^(?:\[\d+\] )?Please authorize this client by visiting:/;
// Only the start of each line is needed; SDK warnings may end with an arbitrarily long response body.
const MAX_AUTH_LINE_PREFIX = 256;

function mcpRemoteAuthWarning(line: string): string | undefined {
  const code =
    /^\[mcp-sdk\] OAuth "(invalid_client|unauthorized_client|invalid_grant|invalid_dpop_proof)"/.exec(
      line,
    )?.[1];
  if (code !== undefined) {
    return `OAuth ${code}`;
  }
  return line.startsWith("[mcp-sdk] Could not refresh OAuth tokens;")
    ? "could not refresh OAuth tokens"
    : undefined;
}

export class StdioDiagnostics {
  private tail: Buffer = Buffer.alloc(0);
  private detachStream: (() => void) | undefined;
  private mcpRemoteAuth:
    | {
        linePrefix: string;
        warning?: string;
        promptReason?: string;
        onPrompt?: (reason: string) => void;
      }
    | undefined;
  readonly callbackPort: number | undefined;

  constructor(callbackPort?: number, scanForMcpRemoteAuth = false) {
    this.callbackPort = callbackPort;
    this.mcpRemoteAuth = scanForMcpRemoteAuth ? { linePrefix: "" } : undefined;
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
    this.scanAuthLines(chunk);
    this.tail = appendStderrTail(this.tail, chunk);
  }

  private scanAuthLines(chunk: Buffer | string): void {
    const auth = this.mcpRemoteAuth;
    if (!auth || auth.promptReason !== undefined) {
      return;
    }
    const text = chunk.toString();
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf("\n", start);
      const end = newline === -1 ? text.length : newline;
      auth.linePrefix += text.slice(
        start,
        Math.min(end, start + MAX_AUTH_LINE_PREFIX - auth.linePrefix.length),
      );
      if (newline === -1) {
        break;
      }
      if (MCP_REMOTE_BROWSER_PROMPT.test(auth.linePrefix)) {
        auth.promptReason = auth.warning ?? "interactive sign-in requested";
        auth.onPrompt?.(auth.promptReason);
        break;
      }
      // A sibling process may still provide a fresh token after this warning.
      const warning = mcpRemoteAuthWarning(auth.linePrefix);
      if (warning !== undefined) {
        auth.warning = warning;
      }
      auth.linePrefix = "";
      start = end + 1;
    }
  }

  watchMcpRemoteAuth(serverName: string): AbortSignal | undefined {
    const auth = this.mcpRemoteAuth;
    if (!auth) {
      return undefined;
    }
    const controller = new AbortController();
    const abort = (reason: string) =>
      controller.abort(new McpRemoteReauthenticationError(serverName, reason));
    if (auth.promptReason === undefined) {
      auth.onPrompt = abort;
    } else {
      abort(auth.promptReason);
    }
    return controller.signal;
  }

  stopWatchingMcpRemoteAuth(): void {
    this.mcpRemoteAuth = undefined;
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
    if (error instanceof McpRemoteReauthenticationError) {
      return error;
    }
    const lines = this.tail
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => sanitizeTerminalText(line))
      .filter((line) => line.length > 0);
    const base = error instanceof Error ? error.message : String(error);
    const detail = lines.slice(-MAX_CAPTURED_STDERR_LINES).join(" — ");
    const port = this.callbackPort;
    // If the proxy exited, the bind error can be several stack frames above the short display tail.
    const collisionText = isConnectionTransportError(error)
      ? `${base}\n${this.tail.toString("utf8")}`
      : base;
    if (
      port !== undefined &&
      new RegExp(
        `callback port ${port} is already in use|\\b(?:EADDRINUSE|address already in use)\\b[^\\r\\n]*:${port}\\b`,
        "i",
      ).test(collisionText)
    ) {
      const hint = `OAuth callback port ${port} is already in use. Finish the other sign-in or free the port, then reconnect. Use a distinct callback port if the OAuth registration allows it.`;
      const diagnostics = detail.length === 0 ? hint : `${detail}; ${hint}`;
      return new McpRemoteCallbackPortInUseError(`${base} (${diagnostics})`, { cause: error });
    }
    return detail.length > 0 ? new Error(`${base} (${detail})`, { cause: error }) : error;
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

function isStdioStreamError(error: Error): boolean {
  return (
    "code" in error && typeof error.code === "string" && NODE_STREAM_ERROR_CODES.has(error.code)
  );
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
    if (checkSdkTransportError?.(current) === true || isStdioStreamError(current)) {
      return true;
    }
    if (current.cause !== undefined) {
      pending.push(current.cause);
    }
    if (current instanceof AggregateError) {
      for (const child of current.errors as readonly unknown[]) {
        pending.push(child);
      }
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

interface StdioConnectionOptions {
  name: string;
  defaultCwd: string | undefined;
  signal: AbortSignal | undefined;
  watchBrowserOAuth: boolean;
  createStdioTransport: McpTransportFactoryHooks["createStdioTransport"];
  secrets: ConnectionSecrets | undefined;
  command: string;
  args: string[];
}

async function prepareStdioLaunch(definition: ServerDefinition, options: StdioConnectionOptions) {
  throwIfAborted(options.signal);
  // Transport hooks resolve home directories on the machine that runs the server.
  let cwd = options.defaultCwd;
  if (!options.createStdioTransport) {
    cwd = stdioWorkingDirectory(definition, options.defaultCwd);
  } else if (definition.cwd !== undefined) {
    assertNoMissingEnvVars(definition.cwd, "cwd");
    const configured = interpolateEnvVars(definition.cwd);
    cwd = configured === "" ? options.defaultCwd : configured;
  }
  const envOverrides = await resolveCommandSecretsRecord(
    definition.env,
    (key) => `MCP server "${options.name}" stdio env "${key}"`,
    options.signal,
    options.secrets?.resolve,
  );
  throwIfAborted(options.signal);
  const env = launchEnvironment(envOverrides);
  // A transport hook may launch on another machine. Only resolve local npm binaries here.
  const launch = options.createStdioTransport
    ? { command: options.command, args: options.args }
    : await resolveStdioCommand(options.command, options.args, { ...options, cwd, env });
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    command: launch.command,
    args: options.watchBrowserOAuth
      ? enableMcpRemoteAuthPrompt(launch.command, launch.args)
      : launch.args,
    env: launch.binDirectories === undefined ? env : withBinPath(env, launch.binDirectories),
    envOverrides,
  };
}

async function loadStdioSdk(signal: AbortSignal | undefined) {
  throwIfAborted(signal);
  const sdk = await import("@modelcontextprotocol/client/stdio");
  throwIfAborted(signal);
  return sdk;
}

export async function createStdioConnection(
  runtime: typeof ConnectionRuntime,
  definition: ServerDefinition,
  diagnostics: StdioDiagnostics,
  options: StdioConnectionOptions,
): Promise<Transport> {
  const { envOverrides, ...params } = await prepareStdioLaunch(definition, options);
  checkSdkTransportError = runtime.isSdkTransportError;
  if (options.createStdioTransport) {
    throwIfAborted(options.signal);
    const creating = Promise.resolve(
      options.createStdioTransport({
        ...params,
        ...(envOverrides !== undefined ? { envOverrides } : {}),
        serverName: options.name,
        definition,
        cwd: params.cwd ?? process.cwd(),
        ...(options.signal ? { signal: options.signal } : {}),
        onStderr: (chunk) => diagnostics.append(chunk),
      }),
    );
    return abortable(creating, options.signal).catch((error: unknown) => {
      if (options.signal?.aborted === true) {
        void creating
          .then(
            (late) => late.close(),
            () => undefined,
          )
          .catch((failure: unknown) => {
            logger.debug(
              `MCP late stdio transport cleanup failed for ${options.name}: ${String(failure)}`,
            );
          });
      }
      throw error;
    });
  }
  const sdk = await loadStdioSdk(options.signal);
  throwIfAborted(options.signal);
  // The SDK probes stdio subclasses in place; its disposable sibling discards the OAuth prompt.
  const transport = new (
    options.watchBrowserOAuth ? class extends sdk.StdioClientTransport {} : sdk.StdioClientTransport
  )({
    ...params,
    stderr: definition.debug === true ? "inherit" : "pipe",
  });
  const closed = new AbortController();
  const { onclose, onerror } = transport;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- QX-010: native Transport exposes a callback, not EventTarget.
  transport.onclose = () => {
    closed.abort(new Error("MCP stdio transport closed"));
    onclose?.();
  };
  diagnostics.attach(transport.stderr);
  const start = transport.start.bind(transport);
  const send = transport.send.bind(transport);
  stdioCommands.set(transport, params.command);
  Object.assign(transport, {
    onerror(error: Error) {
      if (isStdioStreamError(error)) {
        closed.abort(error);
      }
      onerror?.(error);
    },
    start: () => withStdioProcessGroup(transport, start),
    async send(message: Parameters<typeof send>[0]) {
      closed.signal.throwIfAborted();
      // The native writer can wait for drain even after a pipe failure.
      await abortable(send(message), closed.signal);
    },
  });
  return transport;
}

export async function resolveStdioCommand(
  command: string,
  args: string[],
  options: {
    name: string;
    signal: AbortSignal | undefined;
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ command: string; args: string[]; binDirectories?: string[] }> {
  throwIfAborted(options.signal);
  if (classifyNpxCommand(command) === null) {
    return { command, args };
  }
  const { resolveNpxBinary } = await import("./npx-resolver.ts");
  const resolved = await resolveNpxBinary(command, args, options.signal, options);
  throwIfAborted(options.signal);
  if (!resolved) {
    return { command, args };
  }
  logger.debug(`${options.name} resolved to ${resolved.binPath} (skipping npm parent)`);
  return resolved.nodeArgs === null
    ? {
        command: resolved.binPath,
        args: resolved.extraArgs,
        binDirectories: resolved.binDirectories,
      }
    : {
        command: "node",
        args: [...resolved.nodeArgs, resolved.binPath, ...resolved.extraArgs],
        binDirectories: resolved.binDirectories,
      };
}

function withBinPath(
  env: Record<string, string>,
  binDirectories: string[],
): Record<string, string> {
  const augmented = { ...env };
  const existing = new Set<string>();
  const windows = platform() === "win32";
  for (const [key, value] of Object.entries(augmented)) {
    if (key === "PATH" || (windows && /^path$/i.test(key))) {
      delete augmented[key];
      for (const dir of value.split(delimiter)) {
        existing.add(dir);
      }
    }
  }
  augmented.PATH = [...new Set([...binDirectories, ...existing])].join(delimiter);
  return augmented;
}

function launchEnvironment(overrides: Record<string, string> | undefined): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      resolved[key] = value;
    }
  }
  if (overrides === undefined) {
    return resolved;
  }
  if (platform() !== "win32") {
    return { ...resolved, ...overrides };
  }
  // Windows variable names are case-insensitive; server overrides win even
  // when Node inherited a different spelling, such as Path versus PATH.
  const byName = new Map<string, [string, string]>();
  for (const [key, value] of [...Object.entries(resolved), ...Object.entries(overrides)]) {
    byName.set(key.toUpperCase(), [key, value]);
  }
  return Object.fromEntries(byName.values());
}
