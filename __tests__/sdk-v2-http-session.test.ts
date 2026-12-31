import { resolve as resolvePath } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createMcpAdapter } from "../index.ts";
import { computeServerHash, reconstructToolMetadata, serializeTools } from "../metadata-cache.ts";
import { executeDescribe } from "../proxy-modes.ts";
import { resolvePinnedTools } from "./fixtures/pinned-tools.ts";
import {
  createAssistantMessage,
  createHttpFixture,
  createNativePiSession,
  defaultTool,
  modernDiscovery,
  requireValue,
  sendResult,
  streamAssistantMessage,
  textBlock,
  toolResults,
} from "./sdk-v2-http-harness.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

describe("published SDK v2 session over real local HTTP", () => {
  it("applies public proxy connect pagination to the discovered server list", async () => {
    const f = await createHttpFixture((e) => {
      if (e.body.method !== "tools/list") {
        return;
      }
      sendResult(e, {
        resultType: "complete",
        tools: [defaultTool, { ...defaultTool, name: "second" }, { ...defaultTool, name: "third" }],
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
    onTestFinished(async () => {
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
    const f = await createHttpFixture();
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
    const f = await createHttpFixture((e) => {
      if (e.body.method === "server/discover") {
        sendResult(e, {
          ...modernDiscovery,
          instructions: ++discoveries === 1 ? "Original guidance" : instructions,
        });
        return true;
      }
      if (e.body.method === "tools/list") {
        sendResult(e, {
          resultType: "complete",
          tools: [
            { ...defaultTool, description: "Read the original data" },
            ...(discoveries > 1
              ? [{ ...defaultTool, name: "second", description: "Read newly available data" }]
              : []),
          ],
        });
        return true;
      }
      return;
    });
    const { session } = await createNativePiSession({
      prefix: "mcp-stable-prompt-",
      wrapperFilename: "extension.ts",
      baseUrl: f.url,
      wrapperSource: ({ outputDirectory }) => `
        import { createMcpAdapter } from ${JSON.stringify(resolvePath("dist/index.js"))};
        export default createMcpAdapter({ outputDirectory: ${JSON.stringify(outputDirectory)}, config: {
          mcpServers: { local: { url: ${JSON.stringify(f.url)}, auth: false, lifecycle: "lazy" } },
          settings: { sampling: false, elicitation: false },
        } });
      `,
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
      return streamAssistantMessage(
        createAssistantMessage(
          step
            ? [{ type: "toolCall", id: `call-${prefixes.length}`, name: "mcp", arguments: step }]
            : [{ type: "text", text: "done" }],
          step ? "toolUse" : "stop",
        ),
      );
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
    const prefix = z
      .object({ systemPrompt: z.string(), tools: z.array(z.object({ name: z.string() })) })
      .parse(JSON.parse(requireValue(prefixes[0])));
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
        savedRef = z.object({ resultRef: z.string() }).parse(response.details).resultRef;
        savedText = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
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
      return streamAssistantMessage(
        createAssistantMessage(
          next
            ? [{ type: "toolCall", id: `loaded-${stage}`, ...next }]
            : [{ type: "text", text: "done" }],
          next ? "toolUse" : "stop",
        ),
      );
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
      defaultTool.inputSchema,
    );
    expect(savedRef).toBeDefined();
    expect(savedText).toBe(`ok\n${JSON.stringify({ value: "typed" }, null, 2)}`);
    expect(savedText).not.toContain("[MCP result saved:");
    const readback = requireValue(toolResults(session.messages).at(-1));
    expect(readback.isError).toBe(false);
    expect(JSON.parse(textBlock(readback.content[0]))).toEqual({ value: "typed" });
    expect(f.calls().map((e) => e.body.params.name)).toEqual(["second", "second"]);
  }, 20_000);
});
