import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDirectToolExecutor } from "../../direct-tools.ts";
import { executeCall } from "../../proxy-modes.ts";
import { McpServerManager } from "../../server-manager.ts";
import type { McpExtensionState } from "../../state.ts";
import type { DirectToolSpec, ToolMetadata } from "../../types.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

const fixture = fileURLToPath(new URL("../fixtures/output-schema-server.mjs", import.meta.url));
const definition = { command: process.execPath, args: [fixture] };

function createState(manager: McpServerManager, name: string): McpExtensionState {
  const metadata: ToolMetadata[] = [
    {
      name: `real_${name}`,
      originalName: name,
      description: "integration test",
      inputSchema: { type: "object" },
    },
  ];
  return createTestState({
    manager,
    config: { settings: {}, mcpServers: { real: definition } },
    toolMetadata: new Map([["real", metadata]]),
  });
}

function directSpec(originalName: string): DirectToolSpec {
  return {
    serverName: "real",
    originalName,
    prefixedName: `real_${originalName}`,
    description: "integration test",
    inputSchema: { type: "object" },
  };
}

describe("MCP output schema validation", () => {
  let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
  let manager: McpServerManager;

  beforeAll(async () => {
    host = await createTestExtensionContext();
    manager = new McpServerManager();
    await manager.connect("real", definition);
  });

  afterAll(async () => {
    await manager.closeAll();
    await host.dispose();
  });

  function invokeOutputTool(name: string, path: "proxy" | "direct") {
    const state = createState(manager, name);
    return path === "proxy"
      ? executeCall(state, { toolName: `mcp__real__${name}`, args: {} })
      : createDirectToolExecutor(
          () => state,
          () => null,
          directSpec(name),
        )("id", {}, undefined, undefined, host.runner.createToolContext("id", state.owner.signal));
  }

  it.each([
    ["draft07-valid", "proxy"],
    ["draft2020-valid", "proxy"],
    ["draft07-valid", "direct"],
    ["draft2020-valid", "direct"],
  ] as const)("accepts valid %s output through the %s path", async (name, path) => {
    const result = await invokeOutputTool(name, path);
    expect(result.details).not.toMatchObject({ error: "call_failed" });
    expect(result.content).toEqual([
      { type: "text", text: name },
      { type: "text", text: JSON.stringify({ values: ["ok", 1] }, null, 2) },
    ]);
    assert.ok(typeof result.details["resultRef"] === "string");
    const structured = path === "direct" ? result.structuredContent : result.details["mcpResult"];
    expect(structured).toEqual({
      content: [{ type: "text", text: name }],
      structuredContent: { values: ["ok", 1] },
    });
  });

  it.each([
    ["draft07-invalid", "proxy"],
    ["draft2020-invalid", "proxy"],
    ["draft07-invalid", "direct"],
    ["draft2020-invalid", "direct"],
  ] as const)("rejects invalid %s output through the %s path", async (name, path) => {
    const result = await invokeOutputTool(name, path);
    expect(result.details).toMatchObject({ error: "call_failed" });
    const block = result.content[0];
    assert.ok(block?.type === "text");
    expect(block.text).toContain("Structured content does not match the tool's output schema");
    expect(block.text).not.toContain("Expected parameters:");
  });
});
