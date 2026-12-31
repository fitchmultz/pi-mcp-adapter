import {
  createPi,
  createState,
  mocks,
  useIndexLifecycleFixture,
} from "./index-lifecycle-harness.ts";
import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as Proxy from "../proxy-modes.ts";
import type { McpAdapterOptions } from "../host-types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

describe("MCP gateway calls on Pi", () => {
  useIndexLifecycleFixture();

  it("pages gateway search through the advertised public call", async () => {
    const config = { mcpServers: { demo: { command: "demo" } } };
    const state = createState();
    state.config = config;
    state.toolMetadata.set(
      "demo",
      ["alpha", "beta"].map((name) => ({
        name: `demo_${name}`,
        originalName: name,
        description: "Find records",
      })),
    );
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);
    const realProxy = await vi.importActual<typeof Proxy>("../proxy-modes.ts");
    mocks.executeSearch.mockImplementation(realProxy.executeSearch);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool: registeredTool } = await createPi();
    adapter(api);
    await handlers.get("session_start")({}, {});
    await Promise.resolve();
    const gateway = registeredTool("mcp");
    const params = { query: "records", server: "demo", limit: 1 };
    // Dispatch the operation printed in the result, rather than constructing page two ourselves.
    const follow = (result: Awaited<ReturnType<typeof gateway.execute>>) => {
      const text = result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
      const call = requireValue(text.match(/mcp\((\{[^\n]+\})\)/));
      const parsed: unknown = JSON.parse(requireValue(call[1]).replace(/(\w+):/g, '"$1":'));
      return gateway.execute("follow", z.record(z.string(), z.unknown()).parse(parsed));
    };
    const before = api.getActiveTools();
    const page = await gateway.execute("page-1", { action: "search", ...params });
    const firstBlock = requireValue(page.content[0]);
    assert.equal(firstBlock.type, "text");
    expect(firstBlock.text).toContain('mcp({ action: "search"');
    expect(page).toMatchObject({ details: { matches: [{ tool: "demo_alpha" }] } });
    const next = await follow(page);
    expect(next).toMatchObject({
      details: { matches: [{ tool: "demo_beta" }], query: params.query },
    });
    expect(api.getActiveTools()).toEqual(before);
    const retry = await gateway.execute("out-of-range", {
      action: "search",
      ...params,
      offset: 99,
    });
    expect(await follow(retry)).toMatchObject({ details: { matches: [{ tool: "demo_alpha" }] } });
    expect(mocks.executeConnect).not.toHaveBeenCalled();
  });

  it("advertises object args and explicit actions while preparing legacy JSON strings", async () => {
    const { default: mcpAdapter } = await import("../index.ts");
    const { api, tool: registeredTool } = await createPi();
    mcpAdapter(api);

    const proxyTool = registeredTool("mcp");
    const schema = z
      .object({
        properties: z.object({ args: z.unknown() }),
        required: z.array(z.string()),
      })
      .parse(proxyTool.parameters);
    const argsSchema = schema.properties.args;
    expect(argsSchema).toMatchObject({ type: "object", additionalProperties: true });
    expect(schema.required).toContain("action");
    expect(
      requireValue(proxyTool.prepareArguments)({
        action: "call",
        tool: "demo_search",
        args: '{"q":"hello"}',
      }),
    ).toEqual({
      action: "call",
      tool: "demo_search",
      args: { q: "hello" },
    });
    expect(JSON.stringify(argsSchema)).not.toContain("patternProperties");
  });

  it.each([
    { label: "object", args: { q: "hello", limit: 10 }, expected: { q: "hello", limit: 10 } },
    { label: "legacy JSON", args: '{"q":"hello"}', expected: { q: "hello" } },
  ])("dispatches $label arguments with the Pi call ID and signal", async ({ args, expected }) => {
    mocks.initializeMcp.mockResolvedValue(createState());
    mocks.executeCall.mockResolvedValue({ content: [], details: {} });
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool } = await createPi();
    adapter(api);
    await handlers.get("session_start")();

    const signal = new AbortController().signal;
    await tool("mcp").execute("call-1", { action: "call", tool: "demo_search", args }, signal);

    expect(mocks.executeCall.mock.calls[0]?.[1]).toMatchObject({
      toolName: "demo_search",
      args: expected,
      signal,
      identity: { toolCallId: "call-1" },
    });
  });

  it("returns the requested page of a server's tools", async () => {
    const state = createState();
    state.config.mcpServers["demo"] = { command: "demo" };
    state.toolMetadata.set("demo", [
      { name: "demo_first", originalName: "first", description: "First" },
      { name: "demo_second", originalName: "second", description: "Second" },
    ]);
    mocks.initializeMcp.mockResolvedValue(state);
    const { executeList } = await vi.importActual<typeof Proxy>("../proxy-modes.ts");
    mocks.executeList.mockImplementation(executeList);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool } = await createPi();
    adapter(api);
    await handlers.get("session_start")();

    expect(
      await tool("mcp").execute("page-2", { action: "list", server: "demo", limit: 1, offset: 1 }),
    ).toMatchObject({ details: { tools: ["demo_second"], count: 2, hasMore: false } });
  });

  it("dispatches manual auth for the selected server and rejects malformed input", async () => {
    const state = createState();
    state.config.mcpServers["demo"] = { url: "https://demo.example.test/mcp", auth: "oauth" };
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeAuthStart.mockResolvedValue({ content: [], details: {} });
    mocks.executeAuthComplete.mockResolvedValue({ content: [], details: {} });
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool } = await createPi();
    adapter(api);
    await handlers.get("session_start")();

    const gateway = tool("mcp");
    const signal = new AbortController().signal;
    await gateway.execute("start", { action: "auth-start", server: "demo" }, signal);
    expect(mocks.executeAuthStart).toHaveBeenCalledWith(state, "demo", signal);

    const redirectUrl = "http://localhost:19876/callback?code=abc&state=state";
    for (const [args, input] of [
      [JSON.stringify({ redirectUrl }), redirectUrl],
      [{ code: "raw-code" }, "raw-code"],
      [{ input: "raw-code" }, "raw-code"],
      [{}, undefined],
      ["{}", undefined],
    ]) {
      await gateway.execute("complete", { action: "auth-complete", server: "demo", args }, signal);
      expect(mocks.executeAuthComplete).toHaveBeenLastCalledWith(state, "demo", input, signal);
    }
    mocks.executeAuthComplete.mockClear();
    for (const args of [{ code: "" }, { redirectUrl: 42 }, { input: "  " }]) {
      await expect(
        gateway.execute("invalid", { action: "auth-complete", server: "demo", args }),
      ).rejects.toThrow("non-empty");
    }
    expect(mocks.executeAuthComplete).not.toHaveBeenCalled();
  });

  it("keeps guarded context properties lazy in commands and beforeExecute hooks", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers, runner } = await createPi();
    const readModelRegistry = vi.fn<() => never>(() => {
      throw new Error("model registry is guarded");
    });
    const beforeExecute = vi.fn<NonNullable<McpAdapterOptions["beforeExecute"]>>(
      async (_id, ctx) => {
        expect(Object.getOwnPropertyDescriptor(ctx, "modelRegistry")).toMatchObject({
          get: readModelRegistry,
        });
        expect(ctx.signal?.aborted).toBe(false);
      },
    );
    const { createMcpAdapter } = await import("../index.ts");
    createMcpAdapter({ config: { mcpServers: {} }, beforeExecute })(api);
    await handlers.get("session_start")();

    const command = requireValue(runner.getCommand("mcp"));
    const descriptor = { enumerable: true, get: readModelRegistry };
    const commandCtx = Object.defineProperty(
      runner.createCommandContext(),
      "modelRegistry",
      descriptor,
    );
    await command.handler("status", commandCtx);
    expect(mocks.showStatus).toHaveBeenCalled();

    mocks.executeStatus.mockReturnValue({
      content: [{ type: "text", text: "ready" }],
      details: {},
    });
    const operation = { server: "demo", tool: "echo", args: {}, annotationsTrusted: false };
    const signal = new AbortController().signal;
    mocks.executeCall.mockImplementationOnce(async (_ready, { beforeDispatch }) => {
      await requireValue(beforeDispatch)(signal, operation);
      return { content: [{ type: "text", text: "ran" }], details: {} };
    });
    const tool = requireValue(runner.getToolDefinition("mcp"));
    const ctx = Object.defineProperty(
      runner.createToolContext("gateway", signal),
      "modelRegistry",
      descriptor,
    );
    await tool.execute("status", { action: "status" }, signal, undefined, ctx);
    await tool.execute("call", { action: "call", tool: "demo_echo" }, signal, undefined, ctx);
    expect(beforeExecute.mock.calls.map(([id]) => id)).toEqual(["status", "call"]);
    expect(beforeExecute.mock.calls[1]?.[2]).toEqual(operation);
    expect(readModelRegistry).not.toHaveBeenCalled();
  });
});
