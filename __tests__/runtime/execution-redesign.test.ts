import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import assert from "node:assert/strict";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDirectToolExecutor } from "../../direct-tools.ts";
import { executeGateway } from "../../host-gateway.ts";
import { updateServerMetadata } from "../../init-metadata.ts";
import { executeCall } from "../../proxy-modes.ts";
import { resolveMcpResultContent } from "../../tool-registrar.ts";
import * as output from "../../mcp-output-guard.ts";
import * as resources from "../../resource-tools.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function fixture(
  initialResult: CallToolResult = { content: [{ type: "text", text: "ok" }] },
) {
  const directory = await mkdtemp(join(tmpdir(), "mcp-redesign-test-"));
  directories.push(directory);
  let result = initialResult;
  const tool = {
    name: "echo",
    description: "Echo",
    inputSchema: { type: "object" as const, properties: {} },
  };
  const server = new McpServer({ name: "execution-redesign", version: "1" });
  server.server.registerCapabilities({ tools: {}, resources: {} });
  server.server.setRequestHandler("tools/list", () => ({ tools: [tool] }));
  server.server.setRequestHandler("tools/call", () => result);
  server.server.setRequestHandler("resources/list", () => ({ resources: [] }));
  server.server.setRequestHandler("resources/read", ({ params }) => ({
    contents: [{ uri: params.uri, text: "notes" }],
  }));
  const definition = { url: "https://unused.invalid/mcp", auth: false as const };
  const state = createTestState({
    config: { settings: {}, mcpServers: { demo: definition } },
    toolMetadata: new Map([["demo", [{ ...tool, name: "demo_echo", originalName: "echo" }]]]),
    outputDirectory: directory,
  });
  onTestFinished(async () => {
    await state.manager.closeAll();
    await server.close();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const connect = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
    this: Client,
    _transport,
    options,
  ) {
    connect.mockRestore();
    return this.connect(clientTransport, options);
  });
  try {
    await state.manager.connect("demo", definition);
  } finally {
    connect.mockRestore();
  }
  const connection = state.manager.getConnection("demo");
  assert.ok(connection, "expected connected server");
  const callTool = vi.spyOn(connection.client, "callTool");
  const readResource = vi.spyOn(connection.client, "readResource");
  return {
    state,
    connection,
    directory,
    callTool,
    readResource,
    setResult: (next: CallToolResult) => {
      result = next;
    },
  };
}
const text = (result: Pick<AgentToolResult<unknown>, "content">) =>
  result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

describe("MCP execution redesign", () => {
  let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
  beforeAll(async () => {
    host = await createTestExtensionContext();
  });
  afterAll(async () => {
    await host.dispose();
  });
  it("only uses the no-file path for fully visible plain-text results", async () => {
    const { state, setResult, directory } = await fixture();
    expect(
      (await executeCall(state, { toolName: "mcp__demo__echo", args: {} })).details["resultRef"],
    ).toBeUndefined();
    const raw: CallToolResult = {
      content: [{ type: "text", text: "done" }],
      _meta: { receipt: "saved-42" },
      vendorField: 3,
    };
    setResult(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    assert.ok(typeof result.details["resultRef"] === "string");
    const readback = await output.readMcpResult(
      { ref: result.details["resultRef"], path: "/_meta/receipt" },
      { outputDirectory: directory },
    );
    expect(text(readback)).toBe("saved-42");
  });

  it("retains metadata attached to otherwise plain text content blocks", async () => {
    const raw: CallToolResult = {
      content: [
        {
          type: "text",
          text: "done",
          _meta: { receipt: "block-42" },
          annotations: { audience: ["assistant"] },
        },
      ],
    };
    const { state, directory } = await fixture(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(result.details["resultRef"]).toEqual(expect.any(String));
    assert.ok(typeof result.details["resultRef"] === "string");
    const readback = await output.readMcpResult(
      { ref: result.details["resultRef"], path: "/content/0/_meta/receipt" },
      { outputDirectory: directory },
    );
    expect(text(readback)).toBe("block-42");
  });

  it("saves unsupported audio/blob files and preserves images and links", async () => {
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
    const { state } = await fixture(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    const files = z.array(z.object({ path: z.string() })).parse(result.details["payloadFiles"]);
    expect(await Promise.all(files.map((file) => readFile(file.path, "utf8")))).toEqual([
      "audio bytes",
      "blob bytes",
    ]);
    expect(text(result)).toContain("not rendered");
    expect(text(result)).toContain("test://receipt");
    expect(result.content).toContainEqual(raw.content[2]);
  });

  it("reads JSON pointers, fields and bounded pages without losing line boundaries", async () => {
    const raw: CallToolResult = {
      content: [],
      structuredContent: {
        "a/b": { "~key": Array.from({ length: 4 }, (_, id) => ({ id, extra: "omit" })) },
        arrayRows: [["not an object"]],
      },
    };
    const { state, directory } = await fixture(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    assert.ok(typeof result.details["resultRef"] === "string");
    const input = {
      ref: result.details["resultRef"],
      path: "/structuredContent/a~1b/~0key",
      fields: ["id"],
      limit: 7,
    };
    let offset = 0;
    let joined = "";
    for (let i = 0; i < 100; i++) {
      const page = await output.readMcpResult(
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
    const unknown = await output.readMcpResult(
      { ...input, path: "/missing" },
      { outputDirectory: directory },
    );
    expect(unknown.details.error).toBe("result_read_failed");
    const arrayRows = await output.readMcpResult(
      { ...input, path: "/structuredContent/arrayRows", fields: ["0"] },
      { outputDirectory: directory },
    );
    expect(arrayRows.details).toMatchObject({
      error: "result_read_failed",
      message: "fields requires an object or array of objects",
    });
    const unrelated = join(directory, "other.txt");
    await writeFile(unrelated, "private host file");
    expect(
      (await output.readMcpResult({ ref: unrelated }, { outputDirectory: directory })).details
        .error,
    ).toBe("result_read_failed");
  });

  it("lists the exact resource descriptor including native metadata", async () => {
    const { state, connection } = await fixture();
    const resource = {
      name: "notes",
      uri: "test://notes",
      title: "Notes",
      mimeType: "text/plain",
      _meta: { vendor: "retained" },
      icons: [{ src: "https://example.invalid/icon.svg" }],
    };
    connection.resources = [resource];
    expect((await resources.executeResourceList(state, { server: "demo" })).details).toMatchObject({
      items: [resource],
    });
  });

  it("keeps resource policy and legacy aliases beside URI reads without letting tool filters hide resources", async () => {
    const { state, connection, readResource } = await fixture();
    connection.resources = [{ name: "notes", uri: "test://notes" }];
    expect((await resources.executeResourceList(state, { server: "demo" })).details).toMatchObject({
      items: [{ uri: "test://notes" }],
    });
    const read = await resources.executeResourceRead(state, {
      server: "demo",
      uri: "test://notes",
    });
    expect(read.details["error"]).toBeUndefined();
    expect(text(read)).toContain("notes");
    expect(
      (await executeCall(state, { toolName: "mcp__demo__read_notes" })).details["error"],
    ).toBeUndefined();
    for (const toolFilter of [{ excludeTools: ["read_notes"] }, { includeTools: ["echo"] }]) {
      state.config.mcpServers["demo"] = { command: "fixture", ...toolFilter };
      expect(
        (await resources.executeResourceList(state, { server: "demo" })).details,
      ).toMatchObject({
        total: 1,
      });
      expect(
        (await resources.executeResourceRead(state, { server: "demo", uri: "test://notes" }))
          .details["error"],
      ).toBeUndefined();
    }
    state.config.mcpServers["demo"] = { command: "fixture", exposeResources: false };
    expect((await resources.executeResourceList(state, { server: "demo" })).details).toMatchObject({
      total: 0,
      resourceTemplates: [],
    });
    expect(
      (await resources.executeResourceRead(state, { server: "demo", uri: "test://notes" })).details[
        "error"
      ],
    ).toBe("resources_disabled");
    expect(readResource).toHaveBeenCalledTimes(4);
  });

  it("rejects normalized live alias collisions without dispatch", async () => {
    const { state, connection, callTool } = await fixture();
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
    expect(callTool).not.toHaveBeenCalled();
  });

  it("keeps same-name resources addressable by URI and rejects the ambiguous legacy alias", async () => {
    const { state, connection, readResource } = await fixture();
    connection.resources = [
      { name: "notes", uri: "test://one" },
      { name: "notes", uri: "test://two" },
    ];
    expect((await resources.executeResourceList(state, { server: "demo" })).details).toMatchObject({
      total: 2,
    });
    expect((await executeCall(state, { toolName: "mcp__demo__read_notes" })).details["error"]).toBe(
      "ambiguous_tool",
    );
    expect(
      (await resources.executeResourceRead(state, { server: "demo", uri: "test://two" })).details[
        "error"
      ],
    ).toBeUndefined();
    expect(readResource).toHaveBeenCalledWith({ uri: "test://two" }, expect.anything());
  });

  it("appends non-duplicate structuredContent and avoids duplicating equal JSON content", () => {
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: "Done" }],
        structuredContent: { id: 7 },
      }),
    ).toEqual([
      { type: "text", text: "Done" },
      { type: "text", text: JSON.stringify({ id: 7 }, null, 2) },
    ]);
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: '{"id":7}' }],
        structuredContent: { id: 7 },
      }),
    ).toEqual([{ type: "text", text: '{"id":7}' }]);
  });

  it("does not dispatch an ambiguous unscoped name", async () => {
    const { state, callTool } = await fixture();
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
    const { state, connection, callTool } = await fixture();
    connection.tools = [];
    const execute = createDirectToolExecutor(
      () => state,
      () => null,
      { serverName: "demo", prefixedName: "demo_echo", originalName: "echo", description: "Stale" },
    );
    expect(
      (
        await execute(
          "id",
          {},
          undefined,
          undefined,
          host.runner.createToolContext("id", state.owner.signal),
        )
      ).details["error"],
    ).toBe("tool_not_found");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("exposes retained raw JSON through gateway readback without another dispatch", async () => {
    const raw: CallToolResult = {
      content: [{ type: "text", text: "Done" }],
      structuredContent: { rows: [{ id: 1, secret: "omit" }, { id: 2 }] },
    };
    const { state, callTool, directory } = await fixture(raw);
    const result = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    const ref = result.details["resultRef"];
    expect(ref).toEqual(expect.any(String));
    assert.ok(typeof ref === "string");
    expect(text(result)).not.toContain("[MCP result saved:");
    expect(JSON.parse(await readFile(ref, "utf8"))).toEqual(raw);
    const page = await output.readMcpResult(
      { ref, path: "/structuredContent/rows", fields: ["id"] },
      { outputDirectory: directory },
    );
    expect(JSON.parse(text(page))).toEqual([{ id: 1 }, { id: 2 }]);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("reads resources by URI through the same approval and capture path", async () => {
    const { state, connection, readResource } = await fixture();
    connection.resources = [{ name: "notes", uri: "test://notes" }];
    const onToolCall = vi.fn<NonNullable<typeof state.onToolCall>>(async () => {
      // Capture only.
    });
    state.onToolCall = onToolCall;
    const before = vi.fn<
      NonNullable<Parameters<typeof resources.executeResourceRead>[1]["beforeDispatch"]>
    >(async () => {
      // Record admission without changing it.
    });
    const result = await resources.executeResourceRead(state, {
      server: "demo",
      uri: "test://notes",
      signal: undefined,
      identity: { toolCallId: "read-1" },
      beforeDispatch: before,
    });
    expect(text(result)).toContain("notes");
    expect(readResource).toHaveBeenCalledTimes(1);
    expect(before).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.objectContaining({ resourceUri: "test://notes" }),
    );
    expect(onToolCall.mock.calls.map((call) => call[0].phase)).toEqual(["before", "after"]);
    state.config.settings = { approveTools: ["read_notes"] };
    expect(
      (await resources.executeResourceRead(state, { server: "demo", uri: "test://notes" })).details[
        "error"
      ],
    ).toBe("approval_required");
    expect(readResource).toHaveBeenCalledTimes(1);
  });

  it("resolves scoped original tools over generated resource aliases with precise guidance", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mcp-redesign-test-"));
    directories.push(directory);
    const { state, connection } = await proxyRuntimeState({
      name: "read_notes",
      result: { content: [{ type: "text", text: "real tool result" }] },
      listResources: () => ({ resources: [{ name: "notes", uri: "test://notes" }] }),
      readResource: () => ({ contents: [{ uri: "test://notes", text: "notes" }] }),
    });
    state.outputDirectory = directory;
    const callTool = vi.spyOn(connection.client, "callTool");
    const readResource = vi.spyOn(connection.client, "readResource");
    updateServerMetadata(state, "demo");
    const resource = state.toolMetadata
      .get("demo")
      ?.find((entry) => entry.resourceUri === "test://notes");
    assert.ok(resource);
    const adapterHost = {
      state,
      owner: state.owner,
      initPromise: null,
      config: state.config,
      configPath: undefined,
      programmaticConfig: true,
      directToolsFrozen: false,
      syncToolSurface: () => {
        // Gateway surface sync is not under test.
      },
      applyDirectToolConfigChanges: () => {
        // Gateway config changes are not under test.
      },
      setServerDisabled: async () => ({ applied: false }),
      syncWorkingDirectory: async () => host.context,
      ensureCommandState: async () => state,
      getToolState: async () => state,
    };
    const invoke = (id: string, params: Record<string, unknown>) =>
      executeGateway(host.api, adapterHost, {}, [
        id,
        params,
        undefined,
        undefined,
        host.runner.createToolContext(id, state.owner.signal),
      ]);

    const ambiguousCall = await invoke("call", { action: "call", tool: "read_notes" });
    expect(ambiguousCall.details).toMatchObject({
      mode: "call",
      error: "ambiguous_tool",
      candidates: [
        { server: "demo", tool: "mcp__demo__read_notes" },
        { server: "demo", tool: resource.name },
      ],
    });
    expect(text(ambiguousCall)).toContain(
      "Specify its exact server and tool name; no call was dispatched.",
    );
    const called = await invoke("call", { action: "call", tool: "read_notes", server: "demo" });
    expect(called.details).toMatchObject({ mode: "call", server: "demo", tool: "read_notes" });
    expect(text(called)).toBe("real tool result");
    expect(callTool).toHaveBeenCalledOnce();
    expect(readResource).not.toHaveBeenCalled();

    const ambiguousDescribe = await invoke("describe", { action: "describe", tool: "read_notes" });
    expect(ambiguousDescribe.details).toMatchObject({ mode: "describe", error: "ambiguous_tool" });
    expect(text(ambiguousDescribe)).toContain("Specify server and original tool name");
    const described = await invoke("describe", {
      action: "describe",
      tool: "read_notes",
      server: "demo",
    });
    expect(described.details).toMatchObject({ mode: "describe", server: "demo" });
    expect(described.details["error"]).toBeUndefined();
    expect(JSON.parse(text(described))).toMatchObject({
      server: "demo",
      path: "mcp__demo__read_notes",
      name: "read_notes",
    });
    expect(JSON.parse(text(described))).not.toHaveProperty("resourceUri");
    const describedResource = await invoke("resource-describe", {
      action: "describe",
      tool: resource.name,
      server: "demo",
    });
    expect(JSON.parse(text(describedResource))).toMatchObject({
      server: "demo",
      resourceUri: "test://notes",
      readWith: { action: "read-resource", server: "demo", uri: "test://notes" },
    });

    const resourceRead = await invoke("resource", {
      action: "read-resource",
      server: "demo",
      uri: "test://notes",
    });
    expect(resourceRead.details).toMatchObject({
      mode: "call",
      server: "demo",
      resourceUri: "test://notes",
    });
    expect(text(resourceRead)).toContain("notes");
    const scopedResource = await executeCall(state, {
      toolName: "read_notes",
      serverOverride: "demo",
      options: { resourceUri: "test://notes" },
    });
    expect(scopedResource.details).toMatchObject({
      mode: "call",
      server: "demo",
      resourceUri: "test://notes",
    });
    expect(text(scopedResource)).toContain("notes");
    expect(callTool).toHaveBeenCalledOnce();
    expect(readResource).toHaveBeenCalledTimes(2);
  });

  it("skips redundant metadata recomputation on repeated calls and refreshes when catalog changes", async () => {
    const { state, connection, callTool } = await fixture();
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

    // Replacing the connection's tools array forces a fresh metadata projection on the next call.
    connection.tools = [
      { name: "echo", description: "Updated echo", inputSchema: { type: "object" } },
    ];
    const thirdCall = await executeCall(state, { toolName: "mcp__demo__echo", args: {} });
    expect(thirdCall.details["error"]).toBeUndefined();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(state.toolMetadata.get("demo")?.[0]?.description).toBe("Updated echo");
  });
});
