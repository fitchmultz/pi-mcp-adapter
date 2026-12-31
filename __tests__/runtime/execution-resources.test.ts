import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { executeGateway } from "../../host-gateway.ts";
import { updateServerMetadata } from "../../init-metadata.ts";
import { executeCall } from "../../proxy-modes.ts";
import { executeResourceList, executeResourceRead } from "../../resource-tools.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";

const joinedText = (result: Pick<AgentToolResult<unknown>, "content">) =>
  result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

async function resourceRuntime(options: Parameters<typeof proxyRuntimeState>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), "mcp-resource-exec-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const runtime = await proxyRuntimeState({
    name: "echo",
    description: "Echo",
    listResources: () => ({ resources: [] }),
    readResource: () => ({ contents: [{ uri: "test://notes", text: "notes" }] }),
    ...options,
  });
  runtime.state.outputDirectory = directory;
  const callTool = vi.spyOn(runtime.connection.client, "callTool");
  const readResource = vi.spyOn(runtime.connection.client, "readResource");
  return { ...runtime, directory, callTool, readResource };
}

describe("MCP resource execution, policy, and tool precedence", () => {
  it("lists the exact resource descriptor including native metadata", async () => {
    const { state, connection } = await resourceRuntime();
    const resource = {
      name: "notes",
      uri: "test://notes",
      title: "Notes",
      mimeType: "text/plain",
      _meta: { vendor: "retained" },
      icons: [{ src: "https://example.invalid/icon.svg" }],
    };
    connection.resources = [resource];
    expect((await executeResourceList(state, { server: "demo" })).details).toMatchObject({
      items: [resource],
    });
  });

  it("keeps resource policy and legacy aliases beside URI reads without letting tool filters hide resources", async () => {
    const { state, connection, readResource } = await resourceRuntime();
    connection.resources = [{ name: "notes", uri: "test://notes" }];
    expect((await executeResourceList(state, { server: "demo" })).details).toMatchObject({
      items: [{ uri: "test://notes" }],
    });
    const read = await executeResourceRead(state, { server: "demo", uri: "test://notes" });
    expect(read.details["error"]).toBeUndefined();
    expect(joinedText(read)).toContain("notes");
    expect(
      (await executeCall(state, { toolName: "mcp__demo__read_notes" })).details["error"],
    ).toBeUndefined();

    for (const toolFilter of [{ excludeTools: ["read_notes"] }, { includeTools: ["echo"] }]) {
      state.config.mcpServers["demo"] = { command: "fixture", ...toolFilter };
      expect((await executeResourceList(state, { server: "demo" })).details).toMatchObject({
        total: 1,
      });
      expect(
        (await executeResourceRead(state, { server: "demo", uri: "test://notes" })).details[
          "error"
        ],
      ).toBeUndefined();
    }

    state.config.mcpServers["demo"] = { command: "fixture", exposeResources: false };
    expect((await executeResourceList(state, { server: "demo" })).details).toMatchObject({
      total: 0,
      resourceTemplates: [],
    });
    expect(
      (await executeResourceRead(state, { server: "demo", uri: "test://notes" })).details["error"],
    ).toBe("resources_disabled");
    expect(readResource).toHaveBeenCalledTimes(4);
  });

  it("keeps same-name resources addressable by URI and rejects the ambiguous legacy alias", async () => {
    const { state, connection, readResource } = await resourceRuntime({
      readResource: () => ({ contents: [{ uri: "test://two", text: "notes" }] }),
    });
    connection.resources = [
      { name: "notes", uri: "test://one" },
      { name: "notes", uri: "test://two" },
    ];
    expect((await executeResourceList(state, { server: "demo" })).details).toMatchObject({
      total: 2,
    });
    expect((await executeCall(state, { toolName: "mcp__demo__read_notes" })).details["error"]).toBe(
      "ambiguous_tool",
    );
    expect(
      (await executeResourceRead(state, { server: "demo", uri: "test://two" })).details["error"],
    ).toBeUndefined();
    expect(readResource).toHaveBeenCalledWith({ uri: "test://two" }, expect.anything());
  });

  it("reads resources by URI through the same approval and capture path", async () => {
    const { state, connection, readResource } = await resourceRuntime();
    connection.resources = [{ name: "notes", uri: "test://notes" }];
    const onToolCall = vi.fn<NonNullable<typeof state.onToolCall>>(async () => {});
    state.onToolCall = onToolCall;
    const before = vi.fn<NonNullable<Parameters<typeof executeResourceRead>[1]["beforeDispatch"]>>(
      async () => {},
    );

    const result = await executeResourceRead(state, {
      server: "demo",
      uri: "test://notes",
      identity: { toolCallId: "read-1" },
      beforeDispatch: before,
    });
    expect(joinedText(result)).toContain("notes");
    expect(readResource).toHaveBeenCalledTimes(1);
    expect(before).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.objectContaining({ resourceUri: "test://notes" }),
    );
    expect(onToolCall.mock.calls.map((call) => call[0].phase)).toEqual(["before", "after"]);

    state.config.settings = { approveTools: ["read_notes"] };
    expect(
      (await executeResourceRead(state, { server: "demo", uri: "test://notes" })).details["error"],
    ).toBe("approval_required");
    expect(readResource).toHaveBeenCalledTimes(1);
  });

  it("resolves scoped original tools over generated resource aliases with precise guidance", async () => {
    const host = await createTestExtensionContext();
    onTestFinished(() => host.dispose());
    const { state, callTool, readResource } = await resourceRuntime({
      name: "read_notes",
      result: { content: [{ type: "text", text: "real tool result" }] },
      listResources: () => ({ resources: [{ name: "notes", uri: "test://notes" }] }),
      readResource: () => ({ contents: [{ uri: "test://notes", text: "notes" }] }),
    });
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
      syncToolSurface: () => {},
      applyDirectToolConfigChanges: () => {},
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
    expect(joinedText(ambiguousCall)).toContain(
      "Specify its exact server and tool name; no call was dispatched.",
    );

    const called = await invoke("call", { action: "call", tool: "read_notes", server: "demo" });
    expect(called.details).toMatchObject({ mode: "call", server: "demo", tool: "read_notes" });
    expect(joinedText(called)).toBe("real tool result");
    expect(callTool).toHaveBeenCalledOnce();
    expect(readResource).not.toHaveBeenCalled();

    const ambiguousDescribe = await invoke("describe", { action: "describe", tool: "read_notes" });
    expect(ambiguousDescribe.details).toMatchObject({ mode: "describe", error: "ambiguous_tool" });
    expect(joinedText(ambiguousDescribe)).toContain("Specify server and original tool name");

    const described = await invoke("describe", {
      action: "describe",
      tool: "read_notes",
      server: "demo",
    });
    expect(described.details).toMatchObject({ mode: "describe", server: "demo" });
    expect(described.details["error"]).toBeUndefined();
    expect(JSON.parse(joinedText(described))).toMatchObject({
      server: "demo",
      path: "mcp__demo__read_notes",
      name: "read_notes",
    });
    expect(JSON.parse(joinedText(described))).not.toHaveProperty("resourceUri");

    const describedResource = await invoke("resource-describe", {
      action: "describe",
      tool: resource.name,
      server: "demo",
    });
    expect(JSON.parse(joinedText(describedResource))).toMatchObject({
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
    expect(joinedText(resourceRead)).toContain("notes");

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
    expect(joinedText(scopedResource)).toContain("notes");
    expect(callTool).toHaveBeenCalledOnce();
    expect(readResource).toHaveBeenCalledTimes(2);
  });
});
