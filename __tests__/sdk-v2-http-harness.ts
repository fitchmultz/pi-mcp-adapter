import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import {
  CallToolRequestParamsSchema,
  JSONObjectSchema,
  JSONRPCRequestSchema,
  TextContentSchema,
} from "@modelcontextprotocol/core";
import { expect, onTestFinished } from "vitest";
import { z } from "zod";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeCall } from "../proxy-modes.ts";
import type { ServerConnection } from "../server-connection.ts";
import { McpServerManager } from "../server-manager.ts";
import type { McpExtensionState } from "../state.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import type { ServerEntry } from "../types.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";

export function requireValue<T>(value: T | undefined | null): T {
  assert.ok(value !== undefined && value !== null, "Expected the fixture to produce this value");
  return value;
}

export const wireRequestSchema = JSONRPCRequestSchema.partial().extend({
  params: CallToolRequestParamsSchema.partial()
    .extend({
      arguments: JSONObjectSchema.default({}),
      requestState: z.string().optional(),
      cursor: z.string().optional(),
    })
    .default({ arguments: {} }),
});

export type WireRequest = z.infer<typeof wireRequestSchema>;
export type Exchange = { req: IncomingMessage; res: ServerResponse; body: WireRequest };
export type HttpExchange = { req: IncomingMessage; res: ServerResponse; body: unknown };
export type EchoCallResult = AgentToolResult<Record<string, unknown>> & { readonly ok: boolean };

export type HttpFixture = {
  readonly manager: McpServerManager;
  readonly url: string;
  readonly requests: Exchange[];
  readonly calls: () => Exchange[];
  readonly connect: (
    options?: ServerEntry,
  ) => Promise<{ readonly connection: ServerConnection; readonly state: McpExtensionState }>;
};

export type NativePiSessionFixture = {
  readonly root: string;
  readonly outputDirectory: string;
  readonly session: AgentSession;
  readonly sessionManager: SessionManager;
};

export const defaultTool = {
  name: "echo",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {} },
};

export const modernDiscovery = {
  resultType: "complete",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: {} },
  instructions: "Local fixture instructions",
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "local-wire", version: "1" } },
};

export function sendResult(
  { res, body }: Exchange,
  payload: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  const response =
    body.method?.endsWith("/list") === true
      ? {
          ttlMs: 60_000,
          cacheScope: "private",
          ...z.record(z.string(), z.unknown()).parse(payload),
        }
      : payload;
  res
    .writeHead(200, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: response }));
}

export function sendRpcError(
  { res, body }: Exchange,
  code: number,
  status = 200,
  id: WireRequest["id"] | null = body.id,
): void {
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "fixture rejection" } }));
}

export function startSse(res: ServerResponse, initialChunk?: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (initialChunk !== undefined) {
    res.write(initialChunk);
  }
}

export function sseMessageFrame(payload: unknown): string {
  return `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

export async function createTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function serveDefault(exchange: Exchange, nextSessionId: () => string): void {
  const { req, res, body } = exchange;
  if (req.method === "GET") {
    res.writeHead(405).end();
    return;
  }
  if (req.method === "DELETE") {
    res.writeHead(200).end();
    return;
  }
  if (body.method === "server/discover") {
    sendResult(exchange, modernDiscovery);
    return;
  }
  if (body.method === "initialize") {
    sendResult(
      exchange,
      {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "legacy", version: "1" },
      },
      { "mcp-session-id": nextSessionId() },
    );
    return;
  }
  if (body.method === "notifications/initialized") {
    res.writeHead(202).end();
    return;
  }
  if (body.method === "tools/list") {
    sendResult(exchange, { resultType: "complete", tools: [defaultTool] });
    return;
  }
  if (body.method === "tools/call") {
    sendResult(exchange, {
      resultType: "complete",
      content: [{ type: "text", text: "ok" }],
      structuredContent: body.params.arguments,
    });
    return;
  }
  sendRpcError(exchange, -32601);
}

export async function createHttpFixture(
  handler: (exchange: Exchange) => boolean | undefined | Promise<boolean | undefined> = () => false,
  routes: Record<string, (exchange: HttpExchange) => void> = {},
): Promise<HttpFixture> {
  const requests: Exchange[] = [];
  const failures: unknown[] = [];
  let sessions = 0;
  const receive = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const data = await readStreamText(req);
    const body: unknown = data === "" ? {} : JSON.parse(data);
    const route = routes[req.url ?? ""];
    if (route !== undefined) {
      route({ req, res, body });
      return;
    }
    const exchange: Exchange = { req, res, body: wireRequestSchema.parse(body) };
    requests.push(exchange);
    if ((await handler(exchange)) === true) {
      return;
    }
    serveDefault(exchange, () => `session-${++sessions}`);
  };
  const server = createServer((req, res) => {
    receive(req, res).catch((error: unknown) => {
      failures.push(error);
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fixture did not bind");
  }
  const manager = new McpServerManager();
  onTestFinished(async () => {
    try {
      await manager.closeAll();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
      });
    }
    expect(failures).toEqual([]);
  });
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const calls = (): Exchange[] => requests.filter((r) => r.body.method === "tools/call");
  const connect = async (
    options: ServerEntry = {},
  ): Promise<{ readonly connection: ServerConnection; readonly state: McpExtensionState }> => {
    const definition: ServerEntry = { url, auth: false, requestTimeoutMs: 500, ...options };
    const connection = await manager.connect("local", definition);
    const state = createTestState({
      manager,
      config: { mcpServers: { local: definition }, settings: {} },
      toolMetadata: new Map([
        [
          "local",
          buildToolMetadata({
            tools: connection.tools,
            resources: [],
            definition,
            serverName: "local",
            prefix: "server",
          }).metadata,
        ],
      ]),
      failureTracker: new Map(),
      serverInstructions: new Map(),
      completedUiSessions: [],
    });
    return { connection, state };
  };
  return { manager, url, requests, calls, connect };
}

export async function invokeEcho(
  state: McpExtensionState,
  entry: "direct" | "proxy",
  signal?: AbortSignal,
): Promise<EchoCallResult> {
  if (entry === "direct") {
    const context = await createTestExtensionContext();
    onTestFinished(() => context.dispose());
    const output = await createDirectToolExecutor(
      () => state,
      () => null,
      {
        serverName: "local",
        originalName: "echo",
        prefixedName: "local_echo",
        description: "Echo",
      },
    )(
      "call-id",
      { value: "test" },
      signal,
      undefined,
      context.runner.createToolContext("call-id", signal),
    );
    return { ok: output.details["error"] === undefined, ...output };
  }
  const output = await executeCall(state, {
    toolName: "mcp__local__echo",
    args: { value: "test" },
    ...(signal !== undefined ? { signal } : {}),
  });
  return { ok: output.details["error"] === undefined, ...output };
}

export function textBlock(block: unknown): string {
  return TextContentSchema.parse(block).text;
}

export function toolResults(
  messages: readonly AgentSession["messages"][number][],
): Extract<AgentSession["messages"][number], { role: "toolResult" }>[] {
  return messages.filter((message) => message.role === "toolResult");
}

export function entryCall(
  entry: "direct" | "proxy",
  name: string,
  args: ToolCall["arguments"],
): Pick<ToolCall, "name" | "arguments"> {
  if (entry === "direct") {
    return { name: `mcp__local__${name}`, arguments: args };
  }
  return { name: "mcp", arguments: { action: "call", tool: `mcp__local__${name}`, args } };
}

export function createAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: Exclude<AssistantMessage["stopReason"], "pending">,
): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    timestamp: Date.now(),
    content,
    stopReason,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

export function streamAssistantMessage(
  message: AssistantMessage,
): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } else {
      assert.ok(message.stopReason !== "pending");
      stream.push({ type: "done", reason: message.stopReason, message });
    }
    stream.end();
  });
  return stream;
}

export async function createNativePiSession(options: {
  readonly prefix: string;
  readonly wrapperFilename: string;
  readonly wrapperSource: (paths: {
    readonly root: string;
    readonly outputDirectory: string;
  }) => string;
  readonly persistent?: boolean;
  readonly baseUrl: string;
}): Promise<NativePiSessionFixture> {
  const persistent = options.persistent ?? false;
  const root = await mkdtemp(
    join(process.env["PI_MCP_NATIVE_TEST_ROOT"] ?? tmpdir(), options.prefix),
  );
  const agentDir = join(root, "agent");
  await mkdir(agentDir);
  const outputDirectory = join(root, "output");
  const previousEnv = {
    HOME: process.env["HOME"],
    PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
    MCP_DIRECT_TOOLS: process.env["MCP_DIRECT_TOOLS"],
  };
  process.env["HOME"] = root;
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  delete process.env["MCP_DIRECT_TOOLS"];
  onTestFinished(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    if (!persistent) {
      await rm(root, { recursive: true, force: true });
    }
  });
  const wrapper = join(root, options.wrapperFilename);
  await writeFile(wrapper, options.wrapperSource({ root, outputDirectory }));
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    additionalExtensionPaths: [wrapper],
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
  });
  const model: Model<"openai-completions"> = {
    id: "fixture",
    name: "fixture",
    api: "openai-completions",
    provider: "fixture",
    baseUrl: options.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100000,
    maxTokens: 1000,
  };
  modelRuntime.registerProvider("fixture", {
    baseUrl: options.baseUrl,
    api: model.api,
    apiKey: "fixture-key",
    models: [model],
  });
  const sessionManager = persistent
    ? SessionManager.create(root, join(root, "sessions"))
    : SessionManager.inMemory(root);
  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    resourceLoader: loader,
    sessionManager,
    settingsManager,
    modelRuntime,
    model,
  });
  onTestFinished(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(() => session.dispose());
  });
  await session.bindExtensions({
    mode: "print",
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  return { root, outputDirectory, session, sessionManager };
}
