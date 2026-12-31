import assert from "node:assert/strict";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished } from "vitest";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { readMcpResult } from "../mcp-output-guard.ts";
import { withMcpScriptOutput } from "../mcp-script-output.ts";
import { executeCall } from "../proxy-modes.ts";
import type { McpExtensionState } from "../state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { firstText, proxyRuntimeState } from "./fixtures/proxy-runtime.ts";

function textOf(result: Pick<AgentToolResult<unknown>, "content">): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function createHost() {
  const host = await createTestExtensionContext();
  onTestFinished(() => host.dispose());
  return host;
}

function invokeDirect(
  host: Awaited<ReturnType<typeof createTestExtensionContext>>,
  getState: () => McpExtensionState | null,
  getInit: Parameters<typeof createDirectToolExecutor>[1],
  spec: Parameters<typeof createDirectToolExecutor>[2],
  id = "id",
) {
  const executor = createDirectToolExecutor(getState, getInit, spec);
  return executor(
    id,
    {},
    undefined,
    undefined,
    host.runner.createToolContext(id, getState()?.owner.signal),
  );
}

describe("structuredContent and CallToolResult parity — direct tool executor", () => {
  it("surfaces structuredContent when content is empty and returns full CallToolResult", async () => {
    const host = await createHost();
    const structured = { status: "available", summary: "## Notes" };
    const { state } = await proxyRuntimeState({
      result: { isError: false, content: [], structuredContent: structured },
      name: "get-summary",
    });
    const result = await invokeDirect(
      host,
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

  it("returns untruncated CallToolResult above detailsMaxBytes while bounding details and stripping _meta", async () => {
    const host = await createHost();
    const { state, setResult } = await proxyRuntimeState({
      result: {
        isError: true,
        content: [{ type: "text", text: "human failure", _meta: { block: "secret-block" } }],
        structuredContent: { failed: true },
        _meta: { private: "secret" },
      },
    });
    const spec = {
      serverName: "demo",
      originalName: "tool",
      prefixedName: "demo_tool",
      description: "Tool",
      outputSchema: { type: "object" },
    };
    const failed = await invokeDirect(
      host,
      () => state,
      () => null,
      spec,
      "failed",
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
    const large = await invokeDirect(
      host,
      () => state,
      () => null,
      spec,
      "large",
    );
    expect(large.structuredContent).toEqual({
      content: [{ type: "text", text: largeValue }],
      structuredContent: { large: largeValue },
    });
    expect(large.details["mcpResult"]).toMatchObject({ omitted: true });
    expect(large.details["outputGuard"]).toMatchObject({ truncated: true });
    expect(textOf(large)).toContain(large.details["resultRef"]);
  });

  it("returns CallToolResult for schema-less tools and rejects non-provider failures via isError", async () => {
    const host = await createHost();
    const { state } = await proxyRuntimeState({
      result: { isError: false, content: [] },
      name: "noop",
    });
    const spec = {
      serverName: "demo",
      originalName: "noop",
      prefixedName: "demo_noop",
      description: "Noop",
    };
    const result = await invokeDirect(
      host,
      () => state,
      () => null,
      spec,
    );
    expect(textOf(result)).toBe("(empty result)");
    expect(result.structuredContent).toEqual({ isError: false, content: [] });

    const missingState = await invokeDirect(
      host,
      () => null,
      () => null,
      spec,
      "missing",
    );
    expect(missingState.isError).toBe(true);
    expect(missingState.structuredContent).toBeUndefined();
    expect(textOf(missingState)).toBe("MCP not initialized");

    const failedState = await invokeDirect(
      host,
      () => null,
      () => Promise.reject(new Error("init boom")),
      spec,
      "failed-init",
    );
    expect(failedState.isError).toBe(true);
    expect(failedState.details).toMatchObject({ error: "init_failed", message: "init boom" });
  });
});

describe("structuredContent fallback — proxy executeCall", () => {
  it.each([
    {
      label: "surfaces structuredContent when content is empty",
      name: "get-summary",
      structuredContent: { status: "available", summary: "## Notes" },
      expected: JSON.stringify({ status: "available", summary: "## Notes" }, null, 2),
      absent: "(empty result)",
    },
    {
      label: "shows (empty result) when both content and structuredContent are empty",
      name: "noop",
      structuredContent: undefined,
      expected: "(empty result)",
      absent: undefined,
    },
  ])("$label", async ({ name, structuredContent, expected, absent }) => {
    const { state } = await proxyRuntimeState({
      result: {
        isError: false,
        content: [],
        ...(structuredContent === undefined ? {} : { structuredContent }),
      },
      name,
    });
    const result = await executeCall(state, {
      toolName: `mcp__demo__${name}`,
      args: {},
      serverOverride: "demo",
    });
    expect(textOf(result)).toContain(expected);
    expect(absent === undefined || !textOf(result).includes(absent)).toBe(true);
  });

  it("renders summary content plus structuredContent inline in one turn without a saved-result footer", async () => {
    const host = await createHost();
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
    const direct = await invokeDirect(
      host,
      () => state,
      () => null,
      {
        serverName: "demo",
        originalName: "query",
        prefixedName: "demo_query",
        description: "Query",
      },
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
