import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { text as readStreamText } from "node:stream/consumers";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  CallToolRequestParamsSchema,
  JSONObjectSchema,
  JSONRPCRequestSchema,
  TextContentSchema,
  ToolAnnotationsSchema,
} from "@modelcontextprotocol/core";
import { z } from "zod";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { createMcpAdapter } from "../index.ts";
import { McpServerManager } from "../server-manager.ts";
import { executeDescribe } from "../proxy-modes.ts";
import { computeServerHash, reconstructToolMetadata, serializeTools } from "../metadata-cache.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import { resolvePinnedTools } from "./fixtures/pinned-tools.ts";
import type { McpOperationContext, McpToolCallEvent, ServerEntry } from "../types.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

const cleanups: Array<() => Promise<void>> = [];

function requireValue<T>(value: T | undefined | null): T {
  assert.ok(value !== undefined && value !== null, "Expected the fixture to produce this value");
  return value;
}

function textBlock(block: unknown) {
  return TextContentSchema.parse(block).text;
}

function toolResults(messages: readonly AgentSession["messages"][number][]) {
  return messages.filter((message) => message.role === "toolResult");
}

function entryCall(
  entry: string,
  name: string,
  args: ToolCall["arguments"],
): Pick<ToolCall, "name" | "arguments"> {
  switch (entry) {
    case "direct":
      return { name: `mcp__local__${name}`, arguments: args };
    case "proxy":
      return { name: "mcp", arguments: { action: "call", tool: `mcp__local__${name}`, args } };
    default:
      throw new Error(`Unknown fixture entry: ${entry}`);
  }
}

function streamMessage(message: AssistantMessage, toolCall?: ToolCall) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    if (toolCall !== undefined) {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "toolcall_end", partial: message, toolCall, contentIndex: 0 });
    }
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
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups.length = 0;
});

const wireRequestSchema = JSONRPCRequestSchema.partial().extend({
  params: CallToolRequestParamsSchema.partial()
    .extend({
      arguments: JSONObjectSchema.default({}),
      requestState: z.string().optional(),
      cursor: z.string().optional(),
    })
    .default({ arguments: {} }),
});
type WireRequest = z.infer<typeof wireRequestSchema>;
type Exchange = { req: IncomingMessage; res: ServerResponse; body: WireRequest };
type HttpExchange = { req: IncomingMessage; res: ServerResponse; body: unknown };
const operationSchema = z.object({
  toolCallId: z.string().exactOptional(),
  server: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  annotations: ToolAnnotationsSchema.optional(),
  resourceUri: z.string().exactOptional(),
  annotationsTrusted: z.boolean(),
}) satisfies z.ZodType<McpOperationContext>;
const captureEventSchema = operationSchema.omit({ annotationsTrusted: true }).extend({
  phase: z.enum(["before", "after"]),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
}) satisfies z.ZodType<Omit<McpToolCallEvent, "signal">>;
const captureSchema = z.object({ event: captureEventSchema, bytes: z.string() });
const checkpointSchema = z.object({
  toolCallId: z.string(),
  operation: operationSchema.optional(),
  bytes: z.string(),
  workspace: z.string().nullable(),
  artifacts: z.array(z.string()),
});
const tool = {
  name: "echo",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {} },
};
const modern = {
  resultType: "complete",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: {} },
  instructions: "Local fixture instructions",
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "local-wire", version: "1" } },
};
function result({ res, body }: Exchange, payload: unknown, headers: OutgoingHttpHeaders = {}) {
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
function rpcError(
  { res, body }: Exchange,
  code: number,
  status = 200,
  id: WireRequest["id"] | null = body.id,
) {
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "fixture rejection" } }));
}
async function fixture(
  handler: (exchange: Exchange) => boolean | undefined | Promise<boolean | undefined> = () => false,
  routes: Record<string, (exchange: HttpExchange) => void> = {},
) {
  const requests: Exchange[] = [];
  const failures: unknown[] = [];
  let sessions = 0;
  const receive = async (req: IncomingMessage, res: ServerResponse) => {
    const data = await readStreamText(req);
    const body: unknown = data === "" ? {} : JSON.parse(data);
    const route = routes[req.url ?? ""];
    if (route !== undefined) {
      route({ req, res, body });
      return;
    }
    const exchange = { req, res, body: wireRequestSchema.parse(body) };
    requests.push(exchange);
    if ((await handler(exchange)) === true) {
      return;
    }
    serveDefault(exchange);
  };
  const serveDefault = (exchange: Exchange) => {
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
      result(exchange, modern);
      return;
    }
    if (body.method === "initialize") {
      result(
        exchange,
        {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "legacy", version: "1" },
        },
        { "mcp-session-id": `session-${++sessions}` },
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (body.method === "tools/list") {
      result(exchange, { resultType: "complete", tools: [tool] });
      return;
    }
    if (body.method === "tools/call") {
      result(exchange, {
        resultType: "complete",
        content: [{ type: "text", text: "ok" }],
        structuredContent: body.params.arguments,
      });
      return;
    }
    rpcError(exchange, -32601);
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
  cleanups.push(async () => {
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
    expect(failures).toEqual([]);
  });
  const manager = new McpServerManager();
  cleanups.push(() => manager.closeAll());
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const calls = () => requests.filter((r) => r.body.method === "tools/call");
  const connect = async (options: ServerEntry = {}) => {
    const definition = { url, auth: false as const, requestTimeoutMs: 500, ...options };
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

describe("published SDK v2 session over real local HTTP", () => {
  it("applies public proxy connect pagination to the discovered server list", async () => {
    const f = await fixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      result(e, {
        resultType: "complete",
        tools: [tool, { ...tool, name: "second" }, { ...tool, name: "third" }],
      });
      return true;
    });
    const context = await createTestExtensionContext(
      "all",
      createMcpAdapter({
        config: {
          mcpServers: { local: { url: f.url, auth: false, lifecycle: "lazy" } },
          settings: { sampling: false, elicitation: false },
        },
      }),
    );
    cleanups.push(async () => {
      await context.runner.emit({ type: "session_shutdown", reason: "quit" });
      await context.dispose();
    });
    const gateway = requireValue(context.runner.getToolDefinition("mcp"));
    const page = await gateway.execute(
      "connect-page",
      { action: "connect", server: "local", limit: 1, offset: 1 },
      undefined,
      undefined,
      context.runner.createToolContext("connect-page", context.context.signal),
    );
    expect(page.details).toMatchObject({
      mode: "list",
      server: "local",
      tools: ["mcp__local__second"],
      count: 3,
      hasMore: true,
      nextOffset: 2,
    });
    expect(textBlock(page.content[0])).toContain(
      '2-2 of 3 — mcp({ action: "list", server: "local", limit: 1, offset: 2 }) for more',
    );
  });

  it("preserves native annotations through cached metadata, direct tools and gateway describe", async () => {
    const f = await fixture();
    const { state, connection } = await f.connect({ directTools: true });
    const definition = requireValue(state.config.mcpServers["local"]);
    const entry = {
      configHash: computeServerHash(definition),
      tools: serializeTools(connection.tools),
      resources: [],
      cachedAt: Date.now(),
    };
    const metadata = reconstructToolMetadata("local", entry, "server", definition);
    expect(metadata).toEqual(state.toolMetadata.get("local"));
    const specs = await resolvePinnedTools(
      state.config,
      { version: 1, servers: { local: entry } },
      "server",
    );
    expect(requireValue(specs[0]).annotations).toEqual({ readOnlyHint: true });
    expect(JSON.parse(textBlock(executeDescribe(state, "local_echo").content[0]))).toMatchObject({
      annotations: { readOnlyHint: true },
    });
    expect(f.calls()).toHaveLength(0);
  });

  it("keeps Pi's provider prompt stable while proxy discovery and instructions refresh", async () => {
    let discoveries = 0;
    const instructions = "Read the data guide before querying. ".repeat(20);
    const f = await fixture((e) => {
      if (e.body.method === "server/discover") {
        result(e, {
          ...modern,
          instructions: ++discoveries === 1 ? "Original guidance" : instructions,
        });
        return true;
      }
      if (e.body.method === "tools/list") {
        result(e, {
          resultType: "complete",
          tools: [
            { ...tool, description: "Read the original data" },
            ...(discoveries > 1
              ? [{ ...tool, name: "second", description: "Read newly available data" }]
              : []),
          ],
        });
        return true;
      }
      return;
    });
    const root = await mkdtemp(
      join(process.env["PI_MCP_NATIVE_TEST_ROOT"] ?? tmpdir(), "mcp-stable-prompt-"),
    );
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    const previousEnv = {
      HOME: process.env["HOME"],
      PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
      MCP_DIRECT_TOOLS: process.env["MCP_DIRECT_TOOLS"],
    };
    process.env["HOME"] = root;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["MCP_DIRECT_TOOLS"];
    cleanups.unshift(async () => {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      // The Pi session is in memory; no native session files are removed.
      await rm(root, { recursive: true, force: true });
    });
    const wrapper = join(root, "extension.ts");
    await writeFile(
      wrapper,
      `
      import { createMcpAdapter } from ${JSON.stringify(resolvePath("dist/index.js"))};
      export default createMcpAdapter({ outputDirectory: ${JSON.stringify(join(root, "output"))}, config: {
        mcpServers: { local: { url: ${JSON.stringify(f.url)}, auth: false, lifecycle: "lazy" } },
        settings: { sampling: false, elicitation: false },
      } });
    `,
    );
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
      baseUrl: f.url,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 1000,
    };
    modelRuntime.registerProvider("fixture", {
      baseUrl: f.url,
      api: model.api,
      apiKey: "fixture-key",
      models: [model],
    });
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(root),
      settingsManager,
      modelRuntime,
      model,
    });
    cleanups.push(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(() => session.dispose());
    });
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        throw new Error(error.error);
      },
    });
    expect(session.getActiveToolNames()).toContain("mcp");
    const steps = [
      { action: "connect", server: "local" },
      { action: "search", query: "echo" },
      { action: "connect", server: "local" },
      { action: "instructions", server: "local" },
      { action: "describe", tool: "mcp__local__second" },
      { action: "call", tool: "mcp__local__second", args: {} },
    ];
    const prefixes: string[] = [];
    session.agent.streamFunction = async (_model, context) => {
      prefixes.push(
        JSON.stringify({
          systemPrompt: getCurrentSystemPrompt(context.messages),
          tools: getCurrentTools(context.messages),
        }),
      );
      const step = steps[prefixes.length - 1];
      const message: AssistantMessage = {
        role: "assistant",
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        timestamp: Date.now(),
        content: step
          ? [{ type: "toolCall", id: `call-${prefixes.length}`, name: "mcp", arguments: step }]
          : [{ type: "text", text: "done" }],
        stopReason: step ? "toolUse" : "stop",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      return streamMessage(message);
    };
    await session.prompt("Read the server guidance and discover the newly available tool.");
    const outputs = toolResults(session.messages);
    expect(outputs).toHaveLength(steps.length);
    expect(
      outputs.every(
        (message) =>
          !message.isError &&
          z.record(z.string(), z.unknown()).parse(message.details ?? {})["error"] === undefined,
      ),
    ).toBe(true);
    expect(JSON.stringify(requireValue(outputs[1]).content)).toContain("Read the original data");
    expect(textBlock(requireValue(outputs[3]).content[0])).toBe(
      `local instructions:\n\n${instructions}`,
    );
    expect(JSON.stringify(requireValue(outputs[4]).content)).toContain("Read newly available data");
    expect(f.calls().map((e) => e.body.params.name)).toEqual(["second"]);
    expect(prefixes).toHaveLength(steps.length + 1);
    const prefixSchema = z.object({
      systemPrompt: z.string(),
      tools: z.array(z.object({ name: z.string() })),
    });
    const prefix = prefixSchema.parse(JSON.parse(requireValue(prefixes[0])));
    expect(prefix.systemPrompt).toContain("MCP server operations");
    expect(prefix.tools.map((item) => item.name)).toContain("mcp");
    expect(new Set(prefixes).size).toBe(1);

    let stage = 0;
    let savedRef: string | undefined;
    let savedText: string | undefined;
    const loadingStages: Array<{
      hasGateway: boolean;
      selected: ReturnType<typeof getCurrentTools>[number] | undefined;
      callable: string[];
    }> = [];
    session.agent.streamFunction = async (_model, context) => {
      const active = getCurrentTools(context.messages);
      const selected = active.find(
        (candidate) =>
          candidate.name === "mcp__local__second" &&
          candidate.description.startsWith("Read newly available data"),
      );
      loadingStages.push({
        hasGateway: active.some((candidate) => candidate.name === "mcp"),
        selected,
        callable: session.getCallableToolNames(),
      });
      let next: Pick<ToolCall, "name" | "arguments"> | undefined;
      if (stage === 0) {
        // tool_search loads a deferred catalog tool through the same native active-tool set.
        session.setActiveToolsByName([...session.getActiveToolNames(), "mcp__local__second"]);
        next = { name: "mcp", arguments: { action: "describe", tool: "mcp__local__second" } };
      } else if (stage === 1) {
        next = { name: requireValue(selected).name, arguments: { value: "typed" } };
      } else if (stage === 2) {
        const response = requireValue(
          context.messages.findLast((message) => message.role === "toolResult"),
        );
        const text = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        savedRef = z.object({ resultRef: z.string() }).parse(response.details).resultRef;
        savedText = text;
        next = { name: "mcp", arguments: { action: "status" } };
      } else if (stage === 3) {
        next = {
          name: "mcp",
          arguments: {
            action: "read-result",
            ref: requireValue(savedRef),
            path: "/structuredContent",
          },
        };
      }
      stage++;
      const message: AssistantMessage = {
        role: "assistant",
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        timestamp: Date.now(),
        content: next
          ? [{ type: "toolCall", id: `loaded-${stage}`, ...next }]
          : [{ type: "text", text: "done" }],
        stopReason: next ? "toolUse" : "stop",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      return streamMessage(message);
    };
    await session.prompt(
      "Load the matching typed tool, call it, then inspect its saved structured data without another remote call.",
    );
    expect(stage).toBe(5);
    expect(loadingStages.map((snapshot) => snapshot.hasGateway)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(requireValue(loadingStages[0]).selected).toBeUndefined();
    expect(requireValue(loadingStages[0]).callable).toContain("mcp__local__second");
    expect(requireValue(requireValue(loadingStages[1]).selected).parameters).toEqual(
      tool.inputSchema,
    );
    expect(savedRef).toBeDefined();
    expect(savedText).toBe(`ok\n${JSON.stringify({ value: "typed" }, null, 2)}`);
    expect(savedText).not.toContain("[MCP result saved:");
    const readback = requireValue(toolResults(session.messages).at(-1));
    expect(readback.isError).toBe(false);
    expect(JSON.parse(textBlock(readback.content[0]))).toEqual({ value: "typed" });
    expect(f.calls().map((e) => e.body.params.name)).toEqual(["second", "second"]);
  }, 20_000);

  it("awaits native Pi factory checkpoints and capture across Jiti without replaying completed effects", async () => {
    const root = await mkdtemp(
      join(process.env["PI_MCP_NATIVE_TEST_ROOT"] ?? tmpdir(), "mcp-native-capture-"),
    );
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    const previousEnv = {
      HOME: process.env["HOME"],
      PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
      MCP_DIRECT_TOOLS: process.env["MCP_DIRECT_TOOLS"],
    };
    process.env["HOME"] = root;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["MCP_DIRECT_TOOLS"];
    cleanups.unshift(async () => {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      // Preserve native fixture histories for inspection; never delete Pi sessions.
    });
    const captures: Array<z.infer<typeof captureSchema> & { res: ServerResponse }> = [];
    const checkpoints: Array<z.infer<typeof checkpointSchema> & { res: ServerResponse }> = [];
    const outputDirectory = join(root, "output");
    const largeOutput = "saved detail: π\n".repeat(10_000);
    let checkpointMode = "hold";
    let writer: ServerResponse | undefined;
    let mode = "hold";
    let effects = 0;
    const receipts = new Map<string, unknown>();
    let readbackAnnotations: { readOnlyHint: boolean } | undefined = { readOnlyHint: true };
    const resourceUri = "fixture://saved-data";
    const f = await fixture(
      (e) => {
        if (e.body.method === "server/discover") {
          result(e, { ...modern, capabilities: { tools: {}, resources: {} } });
          return true;
        }
        if (e.body.method === "resources/list") {
          result(e, {
            resultType: "complete",
            resources: [{ name: "saved_data", uri: resourceUri }],
          });
          return true;
        }
        if (e.body.method === "resources/read") {
          result(e, {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            contents: [{ uri: resourceUri, text: "saved resource" }],
          });
          return true;
        }
        if (e.body.method === "tools/list") {
          result(e, {
            resultType: "complete",
            tools: [
              { name: "echo", inputSchema: tool.inputSchema },
              { ...tool, name: "readback", annotations: readbackAnnotations },
              {
                name: "upsert",
                inputSchema: tool.inputSchema,
                annotations: { readOnlyHint: false, idempotentHint: true },
              },
            ],
          });
          return true;
        }
        if (e.body.method === "tools/call") {
          const value = z.string().parse(e.body.params.arguments["value"]);
          if (e.body.params.name !== "readback") {
            receipts.set(value, { id: `resource-${++effects}`, value });
          }
          if (value === "lose-response" && e.body.params.name === "echo") {
            e.res.writeHead(200, { "content-type": "text/event-stream" });
            e.res.write(": committed\n\n");
            setTimeout(() => e.res.destroy(), 20);
          } else {
            result(e, {
              resultType: "complete",
              content: value === "first" ? [{ type: "text", text: largeOutput }] : [],
              structuredContent: receipts.get(value),
            });
          }
          return true;
        }
        return;
      },
      {
        "/writer": ({ res }) => {
          writer = res;
        },
        "/checkpoint": ({ body, res }) => {
          checkpoints.push({ ...checkpointSchema.parse(body), res });
          if (checkpointMode !== "hold") {
            res.writeHead(checkpointMode === "reject" ? 503 : 200).end();
          }
        },
        "/capture": ({ body, res }) => {
          const capture = captureSchema.parse(body);
          captures.push({ ...capture, res });
          if (mode !== "hold") {
            res.writeHead(mode === `reject-${capture.event.phase}` ? 503 : 200).end();
          }
        },
      },
    );
    const wrapper = join(root, "capture-extension.ts");
    await writeFile(
      wrapper,
      `
      import { createMcpAdapter } from ${JSON.stringify(resolvePath("dist/index.js"))};
      import { createNativeCaptureExtension } from ${JSON.stringify(resolvePath("__tests__/fixtures/native-capture-extension.ts"))};
      export default createNativeCaptureExtension({
        createAdapter: createMcpAdapter,
        outputDirectory: ${JSON.stringify(outputDirectory)},
        workspaceFile: ${JSON.stringify(join(root, "work.txt"))},
        url: ${JSON.stringify(f.url)},
      });
    `,
    );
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
    const sessionManager = SessionManager.create(root, join(root, "sessions"));
    const model: Model<"openai-completions"> = {
      id: "fixture",
      name: "fixture",
      api: "openai-completions",
      provider: "fixture",
      baseUrl: f.url,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 1000,
    };
    modelRuntime.registerProvider("fixture", {
      baseUrl: f.url,
      api: model.api,
      apiKey: "fixture-key",
      models: [model],
    });
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      resourceLoader: loader,
      sessionManager,
      settingsManager,
      modelRuntime,
      model,
    });
    cleanups.push(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(() => session.dispose());
    });
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        throw new Error(error.error);
      },
    });
    // This safety/capture fixture explicitly selects its entry points; lazy loading is exercised above.
    session.setActiveToolsByName([...session.getActiveToolNames(), "mcp"]);
    // The eager server's pinned tools register once its connection completes.
    await expect.poll(() => session.getActiveToolNames().includes("mcp__local__echo")).toBe(true);
    let nativeTurns: ToolCall[][] = [
      [
        { type: "toolCall", id: "native-writer", name: "fixture_writer", arguments: {} },
        {
          type: "toolCall",
          id: "native-direct",
          name: "mcp__local__echo",
          arguments: { value: "first" },
        },
      ],
      [
        {
          type: "toolCall",
          id: "native-proxy",
          name: "mcp",
          arguments: { action: "call", tool: "mcp__local__echo", args: { value: "resource-1" } },
        },
      ],
    ];
    let modelCalls = 0;
    session.agent.streamFunction = async (_model, _context, options) => {
      const aborted = options?.signal?.aborted === true;
      let content: AssistantMessage["content"] = [];
      let stopReason: AssistantMessage["stopReason"] = "aborted";
      if (!aborted) {
        const turn = nativeTurns[modelCalls++];
        content = turn ?? [{ type: "text", text: "done" }];
        stopReason = turn === undefined ? "stop" : "toolUse";
      }
      const message: AssistantMessage = {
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
      return streamMessage(message);
    };
    const pending = session.prompt("fixture: finish the workspace write, then both effects");
    await expect.poll(() => writer !== undefined).toBe(true);
    expect(checkpoints).toHaveLength(0);
    expect(effects).toBe(0);
    requireValue(writer).writeHead(200).end();
    await expect.poll(() => checkpoints.length).toBe(1);
    expect(checkpoints[0]).toMatchObject({
      toolCallId: "native-direct",
      workspace: "writer finished",
      artifacts: [],
      operation: {
        toolCallId: "native-direct",
        server: "local",
        tool: "echo",
        args: { value: "first" },
        annotationsTrusted: true,
      },
    });
    expect(requireValue(requireValue(checkpoints[0]).operation).annotations).toBeUndefined();
    // A real wait longer than the 1s service deadline must not consume that deadline.
    await delay(1200);
    expect(requireValue(checkpoints[0]).bytes).toContain(
      '"role":"toolResult","toolCallId":"native-writer"',
    );
    expect(captures).toHaveLength(0);
    expect(effects).toBe(0);
    requireValue(checkpoints[0]).res.writeHead(200).end();
    await expect.poll(() => captures.length).toBe(1);
    expect(effects).toBe(0);
    expect(requireValue(captures[0]).event).toMatchObject({
      phase: "before",
      toolCallId: "native-direct",
      args: { value: "first" },
    });
    expect(requireValue(captures[0]).bytes).toContain('"name":"mcp__local__echo"');
    requireValue(captures[0]).res.writeHead(200).end();
    await expect.poll(() => captures.length).toBe(2);
    expect(effects).toBe(1);
    const checkpoint = requireValue(captures[1]).bytes;
    expect(
      z.object({ structuredContent: z.unknown() }).parse(requireValue(captures[1]).event.result)
        .structuredContent,
    ).toEqual({
      id: "resource-1",
      value: "first",
    });
    mode = "pass";
    requireValue(captures[1]).res.writeHead(200).end();
    await expect.poll(() => checkpoints.length).toBe(2);
    expect(checkpoints[1]).toMatchObject({
      toolCallId: "native-proxy",
      operation: { toolCallId: "native-proxy", args: { value: "resource-1" } },
    });
    // The dependent call's checkpoint already holds the first result and its retained raw JSON.
    expect(requireValue(checkpoints[1]).bytes).toContain(
      '"role":"toolResult","toolCallId":"native-direct"',
    );
    expect(
      requireValue(checkpoints[1]).artifacts.map((bytes): unknown =>
        bytes.startsWith("{") ? JSON.parse(bytes) : null,
      ),
    ).toContainEqual(
      expect.objectContaining({
        content: [{ type: "text", text: largeOutput }],
        structuredContent: { id: "resource-1", value: "first" },
      }),
    );
    expect(captures).toHaveLength(2);
    expect(effects).toBe(1);
    checkpointMode = "pass";
    requireValue(checkpoints[1]).res.writeHead(200).end();
    await pending;
    await session.waitForIdle();
    expect(effects).toBe(2);
    expect(requireValue(captures[2]).event).toMatchObject({
      phase: "before",
      toolCallId: "native-proxy",
      args: { value: "resource-1" },
    });
    const directResult = requireValue(
      toolResults(
        sessionManager
          .getEntries()
          .filter((entry) => entry.type === "message")
          .map((entry) => entry.message),
      ).find((message) => message.toolCallId === "native-direct"),
    );
    const directDetails = z
      .object({
        resultRef: z.string(),
        outputGuard: z.object({
          truncated: z.literal(true),
          fullOutputPath: z.undefined().optional(),
        }),
      })
      .parse(directResult.details);
    expect(dirname(dirname(directDetails.resultRef))).toBe(outputDirectory);
    expect(
      z
        .object({ content: z.array(z.object({ text: z.string() })) })
        .parse(JSON.parse(await readFile(directDetails.resultRef, "utf8"))).content[0]?.text,
    ).toBe(largeOutput);
    const restoredPath = join(root, "restored.jsonl");
    await writeFile(restoredPath, checkpoint);
    const restored = SessionManager.open(restoredPath);
    const entries = restored
      .getEntries()
      .filter((entry) => entry.type === "custom")
      .filter((entry) => entry.customType === "fixture-mcp-call")
      .map((entry) => captureEventSchema.parse(entry.data));
    expect(entries.map((entry) => entry.phase)).toEqual(["before", "after"]);
    expect(requireValue(entries[1]).result).toMatchObject({
      structuredContent: { id: "resource-1" },
    });
    expect(effects).toBe(2); // Opening native history does not replay its calls.

    const registered = session.extensionRunner.getAllRegisteredTools();
    for (const name of ["mcp__local__echo", "mcp"]) {
      expect(
        requireValue(registered.find((t) => t.definition.name === name)).definition.executionMode,
      ).toBe("sequential");
    }
    const execute = async (name: string, id: string, params: unknown, signal?: AbortSignal) => {
      const definition = requireValue(
        registered.find((t) => t.definition.name === name),
      ).definition;
      const output = await definition.execute(
        id,
        params,
        signal,
        undefined,
        session.extensionRunner.createToolContext(id, signal),
      );
      return { ...output, details: z.record(z.string(), z.unknown()).parse(output.details) };
    };
    mode = "reject-before";
    const blocked = await execute("mcp__local__echo", "blocked-outer", { value: "never" });
    expect(blocked.details).toMatchObject({
      error: "call_capture_failed",
      recovery: { phase: "before", toolCallId: "blocked-outer" },
    });
    expect(effects).toBe(2);
    expect(JSON.stringify(blocked)).not.toContain("synthetic-secret-must-not-leak");
    mode = "reject-after";
    const interrupted = await execute("mcp__local__echo", "interrupted-outer", { value: "first" });
    expect(interrupted.details).toMatchObject({
      error: "call_capture_failed",
      recovery: {
        phase: "after",
        toolCallId: "interrupted-outer",
        args: { value: "first" },
        result: { structuredContent: { id: "resource-3" } },
      },
    });
    expect(effects).toBe(3); // The completed effect is reported for recovery, never repeated.
    expect(JSON.stringify(interrupted)).not.toContain("synthetic-secret-must-not-leak");
    mode = "hold";
    const controller = new AbortController();
    const stoppedCaptureCount = captures.length;
    const stopped = execute(
      "mcp__local__echo",
      "stopped-outer",
      { value: "first" },
      controller.signal,
    );
    await expect.poll(() => captures.length).toBe(stoppedCaptureCount + 1);
    controller.abort(new Error("Stop"));
    expect((await stopped).details["error"]).toBe("aborted");
    expect(effects).toBe(3);
    mode = "pass";
    const proxy = await execute("mcp", "proxy-outer", {
      action: "call",
      tool: "mcp__local__echo",
      args: { value: "proxy" },
    });
    expect(proxy.details["error"]).toBeUndefined();
    expect(requireValue(captures.at(-1)).event).toMatchObject({
      phase: "after",
      toolCallId: "proxy-outer",
      args: { value: "proxy" },
    });
    expect(effects).toBe(4);
    const lost = await execute("mcp__local__echo", "lost-outer", { value: "lose-response" });
    expect(lost.details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { toolCallId: "lost-outer", action: "readback" },
    });
    expect(textBlock(lost.content[0])).toContain("Read back the original operation");
    expect(effects).toBe(5);
    const lostPath = join(root, "lost-response.jsonl");
    await writeFile(lostPath, requireValue(captures.at(-1)).bytes);
    const lostHistory = SessionManager.open(lostPath)
      .getEntries()
      .filter((entry) => entry.type === "custom")
      .filter((entry) => entry.customType === "fixture-mcp-call")
      .map((entry) => captureEventSchema.parse(entry.data));
    const intent = requireValue(lostHistory.at(-2));
    expect(intent).toMatchObject({
      phase: "before",
      toolCallId: "lost-outer",
      args: { value: "lose-response" },
    });
    const readback = await execute("mcp", "readback-outer", {
      action: "call",
      tool: "mcp__local__readback",
      args: intent.args,
    });
    expect(
      z.object({ structuredContent: z.unknown() }).parse(readback.details["mcpResult"])
        .structuredContent,
    ).toEqual({
      id: "resource-5",
      value: "lose-response",
    });
    expect(requireValue(captures.at(-1)).event.result).toMatchObject({
      structuredContent: { id: "resource-5" },
    });
    expect(effects).toBe(5);
    expect(checkpoints.map((c) => c.toolCallId)).toEqual([
      "native-direct",
      "native-proxy",
      "blocked-outer",
      "interrupted-outer",
      "stopped-outer",
      "proxy-outer",
      "lost-outer",
      "readback-outer",
    ]);
    checkpointMode = "reject";
    await expect(
      execute("mcp__local__echo", "checkpoint-rejected", { value: "never" }),
    ).rejects.toThrow("checkpoint unavailable");
    expect(effects).toBe(5);

    for (const entry of ["direct", "proxy"]) {
      checkpointMode = "hold";
      const beforeCount = checkpoints.length;
      const captureCount = captures.length;
      const { name, arguments: args } = entryCall(entry, "echo", { value: "never" });
      const id = `native-stop-${name}`;
      nativeTurns = [[{ type: "toolCall", id, name, arguments: args }]];
      modelCalls = 0;
      const stopping = session.prompt(`fixture: stop ${name} during its checkpoint`);
      await expect.poll(() => checkpoints.length).toBe(beforeCount + 1);
      expect(requireValue(checkpoints.at(-1)).toolCallId).toBe(id);
      await session.abort();
      await stopping;
      await session.waitForIdle();
      requireValue(checkpoints.at(-1)).res.end();
      expect(modelCalls).toBe(1);
      expect(captures).toHaveLength(captureCount);
      expect(effects).toBe(5);
    }

    checkpointMode = "pass";
    mode = "pass";
    expect(registered.some((t) => t.definition.name === "mcp__local__read_saved_data")).toBe(false);
    const operationMetadata = new Map<
      string,
      Pick<McpOperationContext, "annotations" | "resourceUri">
    >([
      ["readback", { annotations: { readOnlyHint: true } }],
      ["upsert", { annotations: { readOnlyHint: false, idempotentHint: true } }],
      ["read_saved_data", { resourceUri }],
    ]);
    for (const { entry, names } of [
      { entry: "direct", names: ["readback", "upsert"] },
      { entry: "proxy", names: ["readback", "upsert", "read_saved_data"] },
    ]) {
      for (const name of names) {
        const id = `${entry}-${name}`;
        const beforeCount = checkpoints.length;
        const captureCount = captures.length;
        const args = { value: id };
        const invocation = entryCall(entry, name, args);
        const output = await execute(invocation.name, id, invocation.arguments);
        expect(
          output.details["error"],
          JSON.stringify({ id, details: output.details }),
        ).toBeUndefined();
        expect(checkpoints).toHaveLength(beforeCount + 1);
        const operation = requireValue(checkpoints.at(-1)).operation;
        expect(operation).toEqual({
          toolCallId: id,
          server: "local",
          tool: name,
          args,
          annotationsTrusted: true,
          ...requireValue(operationMetadata.get(name)),
        });
        const { annotationsTrusted: _trust, ...nativeFields } = requireValue(operation);
        expect(captures.slice(captureCount).map((c) => c.event.phase)).toEqual(["before", "after"]);
        expect(requireValue(captures[captureCount]).event).toEqual({
          ...nativeFields,
          phase: "before",
        });
        expect(requireValue(captures.at(-1)).event).toMatchObject({
          ...nativeFields,
          phase: "after",
        });
        expect(requireValue(captures.at(-1)).event).not.toHaveProperty("annotationsTrusted");
      }
    }
    await execute("mcp__untrusted__readback", "untrusted-read", { value: "untrusted" });
    expect(requireValue(checkpoints.at(-1)).operation).toEqual({
      toolCallId: "untrusted-read",
      server: "untrusted",
      tool: "readback",
      args: { value: "untrusted" },
      annotationsTrusted: false,
      annotations: { readOnlyHint: true },
    });

    // Keep invoking the old direct definition while the native live connection refreshes.
    for (const annotations of [undefined, { readOnlyHint: false }]) {
      readbackAnnotations = annotations;
      await execute("mcp", "refresh", { action: "connect", server: "local" });
      expect(requireValue(checkpoints.at(-1)).operation).toBeUndefined();
      await execute("mcp__local__readback", "stale-direct", { value: "stale" });
      expect(requireValue(requireValue(checkpoints.at(-1)).operation).annotations).toEqual(
        annotations,
      );
      expect(requireValue(captures.at(-1)).event.annotations).toEqual(annotations);
    }
    for (const params of [
      { action: "status" },
      { action: "search", query: "echo" },
      { action: "ui-messages" },
    ]) {
      const count = captures.length;
      await execute("mcp", "unresolved-mode", params);
      expect(requireValue(checkpoints.at(-1)).operation).toBeUndefined();
      expect(captures).toHaveLength(count);
    }
  }, 20000);
});
