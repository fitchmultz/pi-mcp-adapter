import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createDirectToolExecutor } from "../../direct-tools.ts";
import {
  DEFAULT_MCP_DETAILS_MAX_BYTES,
  guardMcpOutput,
  readMcpResult,
  retainMcpResult,
} from "../../mcp-output-guard.ts";
import { executeDescribe } from "../../proxy-describe.ts";
import { executeCall } from "../../proxy-modes.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function echoRuntime(
  initialResult: CallToolResult = { content: [{ type: "text", text: "ok" }] },
) {
  const directory = await tempDir("mcp-proxy-exec-");
  const runtime = await proxyRuntimeState({
    name: "echo",
    description: "Echo",
    result: initialResult,
  });
  runtime.state.outputDirectory = directory;
  const callTool = vi.spyOn(runtime.connection.client, "callTool");
  return { ...runtime, directory, callTool };
}

const joinedText = (result: Pick<AgentToolResult<unknown>, "content">) =>
  result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

describe("MCP proxy and direct call execution", () => {
  it("skips file retention for plain-text results", async () => {
    const { state } = await echoRuntime();
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(result.details["resultRef"]).toBeUndefined();
  });

  it.each([
    {
      label: "top-level metadata and vendor fields",
      raw: {
        content: [{ type: "text", text: "done" }],
        _meta: { receipt: "saved-42" },
        vendorField: 3,
      } satisfies CallToolResult,
      pointer: "/_meta/receipt",
      expected: "saved-42",
    },
    {
      label: "content-block metadata and annotations",
      raw: {
        content: [
          {
            type: "text",
            text: "done",
            _meta: { receipt: "block-42" },
            annotations: { audience: ["assistant"] },
          },
        ],
      } satisfies CallToolResult,
      pointer: "/content/0/_meta/receipt",
      expected: "block-42",
    },
  ])("retains results with $label for readback", async ({ raw, pointer, expected }) => {
    const { state, directory } = await echoRuntime(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    const ref = result.details["resultRef"];
    assert.ok(typeof ref === "string");
    const readback = await readMcpResult({ ref, path: pointer }, { outputDirectory: directory });
    expect(joinedText(readback)).toBe(expected);
  });

  it("saves unsupported audio/blob files and preserves images and resource links", async () => {
    const raw: CallToolResult = {
      content: [
        {
          type: "audio",
          mimeType: "audio/wav",
          data: Buffer.from("audio bytes").toString("base64"),
        },
        {
          type: "resource",
          resource: {
            uri: "test://file",
            mimeType: "application/octet-stream",
            blob: Buffer.from("blob bytes").toString("base64"),
          },
        },
        { type: "image", mimeType: "image/png", data: Buffer.from("image").toString("base64") },
        { type: "resource_link", name: "Receipt", uri: "test://receipt" },
      ],
    };
    const { state } = await echoRuntime(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    const files = z.array(z.object({ path: z.string() })).parse(result.details["payloadFiles"]);
    expect(await Promise.all(files.map((file) => readFile(file.path, "utf8")))).toEqual([
      "audio bytes",
      "blob bytes",
    ]);
    expect(joinedText(result)).toContain("not rendered");
    expect(joinedText(result)).toContain("test://receipt");
    expect(result.content).toContainEqual(raw.content[2]);
  });

  it("reads JSON pointers, fields, and bounded pages while rejecting invalid targets", async () => {
    const raw: CallToolResult = {
      content: [],
      structuredContent: {
        "a/b": { "~key": Array.from({ length: 4 }, (_, id) => ({ id, extra: "omit" })) },
        arrayRows: [["not an object"]],
      },
    };
    const { state, directory } = await echoRuntime(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    const ref = result.details["resultRef"];
    assert.ok(typeof ref === "string");
    const input = { ref, path: "/structuredContent/a~1b/~0key", fields: ["id"], limit: 7 };

    let offset = 0;
    let joined = "";
    for (let i = 0; i < 100; i += 1) {
      const page = await readMcpResult(
        { ...input, offset },
        { outputDirectory: directory, maxLines: 1 },
      );
      expect(page.details.error).toBeUndefined();
      assert.equal(page.details.error, undefined);
      const block = page.content[0];
      assert.ok(block);
      joined += block.text;
      if (page.details.nextOffset === null) {
        break;
      }
      expect(page.details.nextOffset).toBeGreaterThan(offset);
      offset = page.details.nextOffset;
    }
    expect(JSON.parse(joined)).toEqual([{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]);

    expect(
      (await readMcpResult({ ...input, path: "/missing" }, { outputDirectory: directory })).details
        .error,
    ).toBe("result_read_failed");
    expect(
      (
        await readMcpResult(
          { ...input, path: "/structuredContent/arrayRows", fields: ["0"] },
          { outputDirectory: directory },
        )
      ).details,
    ).toMatchObject({
      error: "result_read_failed",
      message: "fields requires an object or array of objects",
    });

    const unrelated = join(directory, "other.txt");
    await writeFile(unrelated, "private host file");
    expect(
      (await readMcpResult({ ref: unrelated }, { outputDirectory: directory })).details.error,
    ).toBe("result_read_failed");
  });

  it("exposes retained raw JSON through readback without another dispatch", async () => {
    const raw: CallToolResult = {
      content: [{ type: "text", text: "Done" }],
      structuredContent: { rows: [{ id: 1, secret: "omit" }, { id: 2 }] },
    };
    const { state, callTool, directory } = await echoRuntime(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    const ref = result.details["resultRef"];
    assert.ok(typeof ref === "string");
    expect(joinedText(result)).not.toContain("[MCP result saved:");
    expect(JSON.parse(await readFile(ref, "utf8"))).toEqual(raw);

    const page = await readMcpResult(
      { ref, path: "/structuredContent/rows", fields: ["id"] },
      { outputDirectory: directory },
    );
    expect(JSON.parse(joinedText(page))).toEqual([{ id: 1 }, { id: 2 }]);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("rejects normalized live alias collisions and unscoped cross-server ambiguities without dispatch", async () => {
    const { state, connection, callTool } = await echoRuntime();
    connection.tools = [
      { name: "a.b", inputSchema: { type: "object" } },
      { name: "a_b", inputSchema: { type: "object" } },
    ];
    state.toolMetadata.set("demo", [
      { name: "demo_a_b", originalName: "a.b", description: "stale single alias" },
    ]);
    expect(
      (await executeCall(state, { toolName: "mcp__demo__a_b", args: {} })).details["error"],
    ).toBe("ambiguous_tool");

    connection.tools = [{ name: "echo", inputSchema: { type: "object" } }];
    state.toolMetadata.set("demo", [
      { name: "demo_echo", originalName: "echo", description: "Echo" },
    ]);
    state.config.mcpServers["other"] = { command: "fixture" };
    state.toolMetadata.set("other", [
      { name: "mcp__demo__echo", originalName: "different", description: "Other" },
    ]);
    expect(
      (await executeCall(state, { toolName: "mcp__demo__echo", args: {} })).details["error"],
    ).toBe("ambiguous_tool");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("direct calls reject removed tools rather than use frozen specs", async () => {
    const host = await createTestExtensionContext();
    onTestFinished(() => host.dispose());
    const { state, connection, callTool } = await echoRuntime();
    connection.tools = [];
    const execute = createDirectToolExecutor(
      () => state,
      () => null,
      { serverName: "demo", prefixedName: "demo_echo", originalName: "echo", description: "Stale" },
    );
    const result = await execute(
      "id",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("id", state.owner.signal),
    );
    expect(result.details["error"]).toBe("tool_not_found");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("skips redundant metadata recomputation on repeated calls and refreshes when catalog changes", async () => {
    const { state, connection, callTool } = await echoRuntime();
    const firstCall = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(firstCall.details["error"]).toBeUndefined();
    const firstMetadata = state.toolMetadata.get("demo");
    assert.ok(firstMetadata !== undefined);

    const setSpy = vi.spyOn(state.toolMetadata, "set");
    const promptSpy = vi.spyOn(state.promptMetadata, "set");
    const secondCall = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(secondCall.details["error"]).toBeUndefined();
    expect(state.toolMetadata.get("demo")).toBe(firstMetadata);
    expect(setSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(callTool).toHaveBeenCalledTimes(2);

    connection.tools = [
      { name: "echo", description: "Updated echo", inputSchema: { type: "object" } },
    ];
    const thirdCall = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(thirdCall.details["error"]).toBeUndefined();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(state.toolMetadata.get("demo")?.[0]?.description).toBe("Updated echo");
  });

  it("scopes description misses to the enabled server despite a disabled prefix collision", () => {
    const state = createTestState({
      config: {
        mcpServers: {
          "work-docs": { command: "docs" },
          work_docs: { command: "old-docs", disabled: true },
          unrelated: { command: "other" },
        },
      },
    });
    expect(executeDescribe(state, "mcp__work_docs__find").details).toMatchObject({
      error: "tool_not_found",
      undiscoveredServers: ["work-docs"],
    });
  });

  it("keeps image-only output free of default placeholders and omits oversized resource URIs/MIME types from summaries", async () => {
    const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
    expect((await guardMcpOutput([image])).content).toEqual([image]);

    const outputDirectory = await tempDir("resource-summary-");
    const longValue = "x".repeat(DEFAULT_MCP_DETAILS_MAX_BYTES);
    const retained = await retainMcpResult(
      {
        contents: [
          {
            uri: `data:,${longValue}`,
            mimeType: `application/${longValue}`,
            blob: "AQI=",
          },
        ],
      },
      { outputDirectory },
    );
    expect(retained.mcpResult).toMatchObject({
      contentSummary: [{ type: "resource", uriOmitted: true, mimeTypeOmitted: true, blobBytes: 4 }],
    });
    expect(retained.payloadFiles).toMatchObject([{ uriOmitted: true, mimeTypeOmitted: true }]);
    expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThan(DEFAULT_MCP_DETAILS_MAX_BYTES);
  });
});
