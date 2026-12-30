import assert from "node:assert/strict";
import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeCall } from "../proxy-modes.ts";
import type * as Auth from "../mcp-auth-flow.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import { firstText, proxyRuntimeState } from "./fixtures/proxy-runtime.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";

const mocks = vi.hoisted(() => ({ authenticate: vi.fn<typeof Auth.authenticate>() }));
vi.mock("../mcp-auth-flow.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Auth>()),
  authenticate: mocks.authenticate,
}));

const MCP_RESULT: CallToolResult = {
  isError: false,
  content: [{ type: "text", text: "hello" }],
  structuredContent: { greeting: "hello" },
};
let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
beforeAll(async () => {
  host = await createTestExtensionContext();
});
afterAll(async () => {
  await host.dispose();
});

async function expiredState() {
  const http = new MachineHttpServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(request.method === "DELETE" ? 200 : 405).end();
      return;
    }
    const message = machineMessageSchema.parse(JSON.parse(await readMachineBody(request)));
    if (!("id" in message)) {
      response.writeHead(202).end();
      return;
    }
    if (message.method === "tools/call") {
      machineJson(response, { error: "expired" }, 404);
      return;
    }
    if (message.method === "initialize") {
      response.setHeader("Mcp-Session-Id", "expired");
    }
    machineJson(response, {
      jsonrpc: "2.0",
      id: message.id,
      result: machineResult(message.method, "expiry", "hello"),
    });
  });
  const origin = await http.listen();
  const definition = {
    url: `${origin}/mcp`,
    auth: false as const,
    protocolVersion: "legacy" as const,
    requestTimeoutMs: 2000,
  };
  const state = createTestState({
    config: { settings: { autoAuth: true }, mcpServers: { demo: definition } },
  });
  onTestFinished(async () => {
    await state.owner.stop();
    await state.manager.closeAll();
    await http.close();
    vi.restoreAllMocks();
  });
  const stale = await state.manager.connect("demo", definition);
  const needsAuth = { ...stale, status: "needs-auth" as const };
  let current = stale;
  vi.spyOn(state.manager, "getConnection").mockImplementation(() => current);
  const reconnect = vi.spyOn(state.manager, "reconnect").mockImplementation(async () => {
    current = needsAuth;
    return current;
  });
  const connect = vi.spyOn(state.manager, "connect");
  const callTool = vi.spyOn(stale.client, "callTool");
  state.config.mcpServers["demo"] = {
    ...definition,
    auth: "oauth",
    oauth: { grantType: "client_credentials" },
  };
  return { state, reconnect, connect, callTool };
}

describe("proxy and direct tool call parity", () => {
  it.each(["direct", "proxy"])(
    "cancels post-expiry auth on caller abort and prevents late reconnect through %s",
    async (entry) => {
      const { state, connect, reconnect, callTool } = await expiredState();
      const authentication = Promise.withResolvers<Awaited<ReturnType<typeof Auth.authenticate>>>();
      const started = Promise.withResolvers<null>();
      onTestFinished(() => {
        authentication.resolve("authenticated");
      });
      let authSignal: AbortSignal | undefined;
      mocks.authenticate.mockImplementation((_name, _url, _definition, options) => {
        authSignal = options.signal;
        started.resolve(null);
        return authentication.promise;
      });
      const controller = new AbortController();
      const pending =
        entry === "direct"
          ? createDirectToolExecutor(
              () => state,
              () => null,
              {
                serverName: "demo",
                originalName: "echo",
                prefixedName: "demo_echo",
                description: "Echo",
              },
            )(
              "call-id",
              {},
              controller.signal,
              undefined,
              host.runner.createToolContext("call-id", controller.signal),
            )
          : executeCall(state, {
              toolName: "mcp__demo__echo",
              args: {},
              signal: controller.signal,
            });
      await started.promise;
      controller.abort(new Error("user cancelled auth"));
      const output = await pending;
      expect(output.details["error"]).toBe("aborted");
      expect(firstText(output)).not.toContain("Expected parameters:");
      expect(authSignal?.aborted).toBe(true);
      authentication.resolve("authenticated");
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(connect).not.toHaveBeenCalled();
      expect(reconnect).toHaveBeenCalledOnce();
      expect(callTool).toHaveBeenCalledOnce();
    },
  );

  it("returns the same details from both paths, including details.mcpResult", async () => {
    const proxyFixture = await proxyRuntimeState({ name: "echo", result: MCP_RESULT });
    const directFixture = await proxyRuntimeState({ name: "echo", result: MCP_RESULT });
    const proxy = await executeCall(proxyFixture.state, {
      toolName: "mcp__demo__echo",
      args: { x: 1 },
    });
    const direct = await createDirectToolExecutor(
      () => directFixture.state,
      () => null,
      {
        serverName: "demo",
        originalName: "echo",
        prefixedName: "demo_echo",
        description: "Echo tool",
      },
    )(
      "call-1",
      { x: 1 },
      undefined,
      undefined,
      host.runner.createToolContext("call-1", directFixture.state.owner.signal),
    );
    expect(direct.details["mcpResult"]).toEqual(MCP_RESULT);
    expect(proxy.details["mcpResult"]).toEqual(MCP_RESULT);
    const resultRef: unknown = expect.any(String);
    expect(proxy.details).toEqual({ mode: "call", ...direct.details, resultRef });
    expect(direct.content).toEqual(proxy.content);
    expect(direct.content).toEqual([
      { type: "text", text: "hello" },
      { type: "text", text: JSON.stringify(MCP_RESULT.structuredContent, null, 2) },
    ]);
    expect(direct.structuredContent).toEqual(MCP_RESULT);
  });

  it("does not format the input schema on the success path", async () => {
    const { state, connection } = await proxyRuntimeState({ name: "echo", result: MCP_RESULT });
    const tool = state.toolMetadata.get("demo")?.[0];
    const live = connection.tools[0];
    assert.ok(tool && live);
    const schema = { type: "object" as const };
    tool.inputSchema = schema;
    live.inputSchema = schema;
    Object.defineProperty(schema, "properties", {
      enumerable: true,
      get() {
        throw new Error("input schema formatted on the success path");
      },
    });
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: { x: 1 } });
    expect(result.details["error"]).toBeUndefined();
    expect(result.details["mcpResult"]).toEqual(MCP_RESULT);
  });

  it.each([
    { diagnostic: "Input validation error: Invalid arguments for tool echo", hint: true },
    { diagnostic: "Validation error: query must be a string", hint: true },
    { diagnostic: 'validating "arguments": unexpected additional properties ["x"]', hint: true },
    { diagnostic: 'Unrecognized key: "query"', hint: true },
    { diagnostic: 'Missing required parameter: "query"', hint: true },
    { diagnostic: 'Unknown enum value: "query"', hint: true },
    { diagnostic: "HTTP 422: SQL query failed near timeout", hint: false },
    { diagnostic: 'Validation error (UnknownType@[query]): Unknown type "Query"', hint: false },
    { diagnostic: "Cloudflare API 400: request validation error", hint: false },
    { diagnostic: "Datadog script failed: invalid arguments to the query function", hint: false },
    { diagnostic: "Token refresh failed: not authorized", hint: false },
  ])("only hints on argument validation: $diagnostic", async ({ diagnostic, hint }) => {
    const upstream = { isError: true, content: [{ type: "text" as const, text: diagnostic }] };
    const { state, connection } = await proxyRuntimeState({ name: "echo", result: upstream });
    const tool = connection.tools[0];
    assert.ok(tool);
    tool.inputSchema = { type: "object", properties: { timeout: { type: "number" } } };

    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(result).toMatchObject({
      isError: true,
      details: { error: "tool_error", mcpResult: upstream },
    });
    const suffix = hint ? "\n\nExpected parameters:\n  timeout (number)" : "";
    expect(firstText(result)).toBe(`Error: ${diagnostic}${suffix}`);
  });

  it("validates and coerces gateway call arguments locally before connecting, prompting, or dispatching", async () => {
    const { state, connection } = await proxyRuntimeState({ name: "echo", result: MCP_RESULT });
    const schema = {
      type: "object" as const,
      properties: {
        count: { type: "number" },
        verbose: { type: "boolean" },
        query: { type: "string" },
      },
      required: ["count", "query"],
    };
    const meta = state.toolMetadata.get("demo")?.[0];
    const live = connection.tools[0];
    assert.ok(meta && live);
    meta.inputSchema = schema;
    live.inputSchema = schema;
    state.config.settings = { ...state.config.settings, approveTools: true };
    const connect = vi.spyOn(state.manager, "connect");
    const callTool = vi.spyOn(connection.client, "callTool");
    const getConnection = vi.spyOn(state.manager, "getConnection").mockImplementation(() => {
      return;
    });

    // Invalid arguments fail locally before connect or approval prompt.
    const rejected = await executeCall(state, {
      toolName: "mcp__demo__echo",
      args: { count: "not-a-number" },
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.details).toMatchObject({
      mode: "call",
      error: "invalid_arguments",
      server: "demo",
      tool: "echo",
    });
    expect(firstText(rejected)).toContain("Validation failed for tool");
    expect(firstText(rejected)).toContain("Expected parameters:");
    expect(connect).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();

    // Valid string-encoded primitives coerce before dispatch.
    state.config.settings = { ...state.config.settings, approveTools: false };
    getConnection.mockReturnValue(connection);
    const ok = await executeCall(state, {
      toolName: "mcp__demo__echo",
      args: { count: "42", verbose: "true", query: "hello" },
    });
    expect(ok.isError).not.toBe(true);
    expect(callTool).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "echo",
        arguments: { count: 42, verbose: true, query: "hello" },
      }),
      expect.anything(),
    );
  });

  it("always appends Expected parameters on JSON-RPC -32602 and inspects all text blocks on isError", async () => {
    const { state, connection } = await proxyRuntimeState({ name: "echo", result: MCP_RESULT });
    const schema = {
      type: "object" as const,
      properties: { workspace: { type: "string" } },
    };
    const meta = state.toolMetadata.get("demo")?.[0];
    const live = connection.tools[0];
    assert.ok(meta && live);
    meta.inputSchema = schema;
    live.inputSchema = schema;

    vi.spyOn(connection.client, "callTool").mockRejectedValueOnce(
      new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown workspace"),
    );
    const invalidParams = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(invalidParams.isError).toBe(true);
    expect(firstText(invalidParams)).toContain("Unknown workspace");
    expect(firstText(invalidParams)).toContain("Expected parameters:\n  workspace (string)");

    vi.spyOn(connection.client, "callTool").mockRejectedValueOnce(
      new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Tool 'echo' has an invalid outputSchema: unsupported $schema dialect",
      ),
    );
    const invalidOutputSchema = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(invalidOutputSchema.isError).toBe(true);
    expect(firstText(invalidOutputSchema)).toContain("invalid outputSchema");
    expect(firstText(invalidOutputSchema)).not.toContain("Expected parameters:");

    vi.spyOn(connection.client, "callTool").mockResolvedValueOnce({
      isError: true,
      content: [
        { type: "text", text: "Tool rejected call" },
        { type: "text", text: 'Missing required parameter: "workspace"' },
      ],
    });
    const multiBlock = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(multiBlock.isError).toBe(true);
    expect(
      multiBlock.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
    ).toContain("Expected parameters:\n  workspace (string)");
  });
});
