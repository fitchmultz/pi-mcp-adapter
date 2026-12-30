import assert from "node:assert/strict";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { readMcpResult } from "../mcp-output-guard.ts";
import { withMcpScriptOutput } from "../mcp-script-output.ts";
import { executeCall } from "../proxy-modes.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { firstText, proxyRuntimeState } from "./fixtures/proxy-runtime.ts";

let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
beforeAll(async () => {
  host = await createTestExtensionContext();
});
afterAll(async () => {
  await host.dispose();
});

function textOf(result: Pick<AgentToolResult<unknown>, "content">): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

describe("structuredContent and CallToolResult parity — direct tool executor", () => {
  it("surfaces structuredContent to the model when content is empty and returns full CallToolResult", async () => {
    const structured = { status: "available", summary: "## Notes" };
    const { state } = await proxyRuntimeState({
      result: { isError: false, content: [], structuredContent: structured },
      name: "get-summary",
    });
    const executor = createDirectToolExecutor(
      () => state,
      () => null,
      {
        serverName: "demo",
        originalName: "get-summary",
        prefixedName: "demo_get-summary",
        description: "Get summary",
        outputSchema: { type: "object" },
      },
    );
    const result = await executor(
      "id",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("id", state.owner.signal),
    );
    expect(firstText(result)).toBe(JSON.stringify(structured, null, 2));
    expect(result.content).toHaveLength(1);
    expect(result.details["resultRef"]).toEqual(expect.any(String));
    expect(textOf(result)).not.toContain("(empty result)");
    expect(result.structuredContent).toEqual({
      isError: false,
      content: [],
      structuredContent: structured,
    });
  });

  it("returns untruncated CallToolResult above 16 KiB detailsMaxBytes while bounding details and content, stripping _meta", async () => {
    const { state, setResult } = await proxyRuntimeState({
      result: {
        isError: true,
        content: [{ type: "text", text: "human failure", _meta: { block: "secret-block" } }],
        structuredContent: { failed: true },
        _meta: { private: "secret" },
      },
    });
    const executor = createDirectToolExecutor(
      () => state,
      () => null,
      {
        serverName: "demo",
        originalName: "tool",
        prefixedName: "demo_tool",
        description: "Tool",
        outputSchema: { type: "object" },
      },
    );
    const failed = await executor(
      "failed",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("failed", state.owner.signal),
    );
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toEqual({
      isError: true,
      content: [{ type: "text", text: "human failure" }],
      structuredContent: { failed: true },
    });
    expect(textOf(failed)).toContain("human failure");
    expect(JSON.stringify(failed.structuredContent)).not.toContain("secret");

    state.config.settings = { outputGuard: { maxBytes: 1000, detailsMaxBytes: 100 } };
    const largeValue = "x".repeat(5000);
    setResult({
      content: [{ type: "text", text: largeValue, _meta: { private: "block-secret" } }],
      structuredContent: { large: largeValue },
      _meta: { private: "top-secret" },
    });
    const large = await executor(
      "large",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("large", state.owner.signal),
    );
    expect(large.structuredContent).toEqual({
      content: [{ type: "text", text: largeValue }],
      structuredContent: { large: largeValue },
    });
    expect(large.details["mcpResult"]).toMatchObject({ omitted: true });
    expect(large.details["outputGuard"]).toMatchObject({ truncated: true });
    expect(textOf(large)).toContain(large.details["resultRef"]);
  });

  it("returns CallToolResult for schema-less tools and rejects non-provider failures via isError without structuredContent", async () => {
    const { state } = await proxyRuntimeState({
      result: { isError: false, content: [] },
      name: "noop",
    });
    const executor = createDirectToolExecutor(
      () => state,
      () => null,
      { serverName: "demo", originalName: "noop", prefixedName: "demo_noop", description: "Noop" },
    );
    const result = await executor(
      "id",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("id", state.owner.signal),
    );
    expect(textOf(result)).toBe("(empty result)");
    expect(result.structuredContent).toEqual({ isError: false, content: [] });

    const uninitialized = createDirectToolExecutor(
      () => null,
      () => null,
      { serverName: "demo", originalName: "noop", prefixedName: "demo_noop", description: "Noop" },
    );
    const missingState = await uninitialized(
      "missing",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("missing", state.owner.signal),
    );
    expect(missingState.isError).toBe(true);
    expect(missingState.structuredContent).toBeUndefined();
    expect(textOf(missingState)).toBe("MCP not initialized");

    const failedInit = createDirectToolExecutor(
      () => null,
      () => Promise.reject(new Error("init boom")),
      { serverName: "demo", originalName: "noop", prefixedName: "demo_noop", description: "Noop" },
    );
    const failedState = await failedInit(
      "failed-init",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("failed-init", state.owner.signal),
    );
    expect(failedState.isError).toBe(true);
    expect(failedState.details).toMatchObject({ error: "init_failed", message: "init boom" });
  });
});

describe("structuredContent fallback — proxy executeCall", () => {
  it("surfaces structuredContent to the model when content is empty", async () => {
    const structured = { status: "available", summary: "## Notes" };
    const { state } = await proxyRuntimeState({
      result: { isError: false, content: [], structuredContent: structured },
      name: "get-summary",
    });
    const result = await executeCall(state, {
      toolName: "mcp__demo__get-summary",
      args: {},
      serverOverride: "demo",
    });
    expect(textOf(result)).toContain(JSON.stringify(structured, null, 2));
    expect(textOf(result)).not.toContain("(empty result)");
  });

  it("still shows (empty result) when both content and structuredContent are empty", async () => {
    const { state } = await proxyRuntimeState({
      result: { isError: false, content: [] },
      name: "noop",
    });
    const result = await executeCall(state, {
      toolName: "mcp__demo__noop",
      args: {},
      serverOverride: "demo",
    });
    expect(textOf(result)).toContain("(empty result)");
  });

  it("renders summary content plus structuredContent inline in one turn without a saved-result footer", async () => {
    const structured = {
      rows: [
        { id: 1, name: "alpha" },
        { id: 2, name: "beta" },
      ],
    };
    const { state } = await proxyRuntimeState({
      result: {
        isError: false,
        content: [{ type: "text", text: "Query returned 2 rows." }],
        structuredContent: structured,
      },
      name: "query",
    });
    const proxy = await executeCall(state, {
      toolName: "mcp__demo__query",
      args: {},
      serverOverride: "demo",
    });
    const executor = createDirectToolExecutor(
      () => state,
      () => null,
      {
        serverName: "demo",
        originalName: "query",
        prefixedName: "demo_query",
        description: "Query",
      },
    );
    const direct = await executor(
      "id",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("id", state.owner.signal),
    );

    const expectedBlocks = [
      { type: "text", text: "Query returned 2 rows." },
      { type: "text", text: JSON.stringify(structured, null, 2) },
    ];
    expect(proxy.content).toEqual(expectedBlocks);
    expect(direct.content).toEqual(expectedBlocks);
    expect(textOf(proxy)).not.toContain("[MCP result saved:");
    expect(proxy.details["outputGuard"]).toBeUndefined();
    expect(proxy.details["resultRef"]).toEqual(expect.any(String));
    expect(direct.structuredContent).toEqual({
      isError: false,
      content: [{ type: "text", text: "Query returned 2 rows." }],
      structuredContent: structured,
    });
  });

  it.each([
    { label: "compact JSON", format: (value: unknown) => JSON.stringify(value) },
    { label: "pretty-printed JSON", format: (value: unknown) => JSON.stringify(value, null, 2) },
  ])(
    "deduplicates spec backwards-compatible $label content without duplicating or adding a footer",
    async ({ format }) => {
      const structured = { rows: [{ id: 1, title: "spec" }], total: 1 };
      const serialized = format(structured);
      const { state } = await proxyRuntimeState({
        result: {
          isError: false,
          content: [{ type: "text", text: serialized }],
          structuredContent: structured,
        },
        name: "spec-compat",
      });
      const result = await executeCall(state, {
        toolName: "mcp__demo__spec-compat",
        args: {},
        serverOverride: "demo",
      });

      expect(result.content).toEqual([{ type: "text", text: serialized }]);
      expect(textOf(result)).not.toContain("[MCP result saved:");
      expect(result.details["outputGuard"]).toBeUndefined();
      expect(result.details["resultRef"]).toEqual(expect.any(String));
    },
  );

  it("spills summary plus oversized (>50 KiB) structuredContent through the output guard with intact read-result path", async () => {
    const rows = Array.from({ length: 400 }, (_, index) => ({
      id: index,
      payload: `row-${index}-${"x".repeat(150)}`,
    }));
    expect(Buffer.byteLength(JSON.stringify({ rows }, null, 2), "utf8")).toBeGreaterThan(50 * 1024);

    const { state } = await proxyRuntimeState({
      result: {
        isError: false,
        content: [{ type: "text", text: "Query returned 400 rows." }],
        structuredContent: { rows },
      },
      name: "big-query",
    });
    const result = await executeCall(state, {
      toolName: "mcp__demo__big-query",
      args: {},
      serverOverride: "demo",
    });

    expect(result.details["outputGuard"]).toMatchObject({ truncated: true });
    const ref = result.details["resultRef"];
    assert.ok(typeof ref === "string" && ref !== "");
    const rendered = textOf(result);
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(rendered).toContain("Query returned 400 rows.");
    expect(rendered).toContain("MCP text output truncated");
    expect(rendered).toContain(ref);

    const readBack = await readMcpResult(
      { ref, path: "/structuredContent/rows/399" },
      state.outputDirectory !== undefined ? { outputDirectory: state.outputDirectory } : {},
    );
    expect(readBack.details.error).toBeUndefined();
    expect(JSON.parse(textOf(readBack))).toEqual(rows[399]);

    const scripted = withMcpScriptOutput(result);
    expect(scripted.structuredContent).toMatchObject({
      mcpResult: {
        content: [{ type: "text", text: "Query returned 400 rows." }],
        structuredContent: { rows },
      },
      mcpAdapter: {
        omitted: false,
        resultRef: ref,
      },
    });
  });
});
