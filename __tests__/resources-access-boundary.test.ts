import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import {
  connectInMemory,
  createInMemoryServer,
  interceptNextClientConnect,
  PNG_BASE64,
  textOf,
  UNUSED_HTTP_DEFINITION,
  type TestExtensionHost,
} from "./resources-prompts-harness.ts";
import { executeResourceList, executeResourceRead } from "../resource-tools.ts";
import { executePromptList } from "../prompt-tools.ts";
import { executeCall } from "../proxy-modes.ts";
import { reconnectServer } from "../mcp-connection-commands.ts";
import type { ServerDefinition } from "../types.ts";

function createLinearResourceServer() {
  return createInMemoryServer("linear-mock", { resources: {} }, (s) => {
    s.setRequestHandler("tools/list", () => ({
      tools: [{ name: "find_issue", inputSchema: { type: "object", properties: {} } }],
    }));
    s.setRequestHandler("tools/call", () => ({
      content: [
        {
          type: "resource_link",
          uri: "linear://attachment/screenshot-9",
          name: "Screenshot 9",
          mimeType: "image/png",
        },
      ],
    }));
    s.setRequestHandler("resources/list", () => ({
      resources: [
        { name: "handbook", uri: "linear://docs/handbook", mimeType: "text/plain" },
        {
          name: "app_ui",
          uri: "ui://linear/dashboard.html",
          mimeType: "text/html;profile=mcp-app",
        },
      ],
    }));
    s.setRequestHandler("resources/templates/list", () => ({
      resourceTemplates: [
        {
          name: "issue",
          uriTemplate: "linear://issue/{id}",
          description: "Read a Linear issue by identifier",
          mimeType: "application/json",
        },
        {
          name: "app_template",
          uriTemplate: "ui://linear/panel/{id}",
          description: "Internal MCP App template",
        },
      ],
    }));
    s.setRequestHandler("resources/read", ({ params }) => {
      if (params.uri === "linear://issue/ENG-123") {
        return {
          contents: [
            {
              uri: params.uri,
              mimeType: "application/json",
              blob: Buffer.from(JSON.stringify({ id: "ENG-123", status: "open" })).toString(
                "base64",
              ),
            },
          ],
        };
      }
      if (params.uri === "linear://attachment/screenshot-9") {
        return { contents: [{ uri: params.uri, mimeType: "image/png", blob: PNG_BASE64 }] };
      }
      if (params.uri === "ui://linear/dashboard.html") {
        return {
          contents: [
            {
              uri: params.uri,
              mimeType: "text/html;profile=mcp-app",
              text: "<html><body>Dashboard</body></html>",
            },
          ],
        };
      }
      throw new Error(`Unknown URI: ${params.uri}`);
    });
  });
}

describe("resource access, UI isolation, approvals, and offline listings", () => {
  let host: TestExtensionHost;

  beforeAll(async () => {
    host = await createTestExtensionContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await host.dispose();
  });

  it("isolates ui:// resources from model listings, ignores tool filters, and honors exposeResources: false", async () => {
    const definition: ServerDefinition = {
      ...UNUSED_HTTP_DEFINITION,
      includeTools: ["find_issue"],
      excludeTools: ["read_handbook", "read_resource"],
    };
    const { state } = await connectInMemory("linear", createLinearResourceServer(), definition);

    const listed = await executeResourceList(state, { server: "linear" });
    expect(listed.details).toMatchObject({
      mode: "resources",
      server: "linear",
      total: 1,
      items: [{ name: "handbook", uri: "linear://docs/handbook", mimeType: "text/plain" }],
      resourceTemplates: [
        {
          name: "issue",
          uriTemplate: "linear://issue/{id}",
          description: "Read a Linear issue by identifier",
          mimeType: "application/json",
        },
      ],
    });
    expect(
      (state.toolMetadata.get("linear") ?? []).some(
        (entry) => entry.resourceUri?.startsWith("ui://") === true,
      ),
    ).toBe(false);

    const uiResource = await state.uiResourceHandler.readUiResource(
      "linear",
      "ui://linear/dashboard.html",
    );
    expect(uiResource.html).toContain("Dashboard");

    state.config.mcpServers["linear"] = { ...definition, exposeResources: false };
    expect((await executeResourceList(state, { server: "linear" })).details).toMatchObject({
      total: 0,
      items: [],
      resourceTemplates: [],
    });
    expect(
      (await executeResourceRead(state, { server: "linear", uri: "linear://issue/ENG-123" }))
        .details["error"],
    ).toBe("resources_disabled");
  });

  it("reads templated and resource_link URIs with lifecycle hooks and native PNG ImageContent", async () => {
    const { state } = await connectInMemory("linear", createLinearResourceServer());
    const events: string[] = [];
    state.onToolCall = async (event) => {
      events.push(`${event.phase}:${event.resourceUri ?? ""}`);
    };
    const beforeDispatch = vi.fn<
      NonNullable<Parameters<typeof executeResourceRead>[1]["beforeDispatch"]>
    >(async () => {
      // Observe hook invocation.
    });

    const issueRead = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://issue/ENG-123",
      identity: { toolCallId: "res-1" },
      beforeDispatch,
    });
    expect(issueRead.details).toMatchObject({
      mode: "call",
      server: "linear",
      resourceUri: "linear://issue/ENG-123",
    });
    expect(JSON.parse(textOf(issueRead))).toEqual({ id: "ENG-123", status: "open" });
    expect(beforeDispatch).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.objectContaining({ resourceUri: "linear://issue/ENG-123" }),
    );
    expect(events).toEqual(["before:linear://issue/ENG-123", "after:linear://issue/ENG-123"]);

    const toolResult = await executeCall(state, { toolName: "mcp__linear__find_issue", args: {} });
    expect(textOf(toolResult)).toContain("linear://attachment/screenshot-9");
    const attachmentRead = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://attachment/screenshot-9",
    });
    expect(attachmentRead.content).toContainEqual({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    });
  });

  it("gates dynamic resource reads with approval previews and scopes session approvals per URI", async () => {
    const server = createInMemoryServer("approval-res", { resources: {} }, (s) => {
      s.setRequestHandler("resources/list", () => ({ resources: [] }));
      s.setRequestHandler("resources/templates/list", () => ({
        resourceTemplates: [{ name: "issue", uriTemplate: "linear://issue/{id}" }],
      }));
      s.setRequestHandler("resources/read", (req) => ({
        contents: [{ uri: req.params.uri, text: `Body of ${req.params.uri}` }],
      }));
    });

    const promptsSeen: string[] = [];
    const { state } = await connectInMemory(
      "linear",
      server,
      { ...UNUSED_HTTP_DEFINITION, approveTools: true },
      {
        ui: {
          ...host.context.ui,
          select: vi.fn<(prompt: string) => Promise<string>>(async (prompt) => {
            promptsSeen.push(prompt);
            return prompt.includes("ENG-123") ? "Allow for session" : "Deny";
          }),
        },
      },
    );

    const firstRead = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://issue/ENG-123",
    });
    expect(firstRead.details["error"]).toBeUndefined();
    expect(textOf(firstRead)).toContain("Body of linear://issue/ENG-123");

    const repeatRead = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://issue/ENG-123",
    });
    expect(repeatRead.details["error"]).toBeUndefined();
    expect(promptsSeen).toHaveLength(1);
    expect(promptsSeen[0]).toContain("linear://issue/ENG-123");

    const otherRead = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://issue/ENG-999",
    });
    expect(otherRead.details).toMatchObject({ error: "approval_denied" });
    expect(promptsSeen).toHaveLength(2);
    expect(promptsSeen[1]).toContain("ENG-999");

    // Global wildcard approveTools also gates dynamic reads with URI preview.
    const denySelect = vi.fn<typeof host.context.ui.select>().mockResolvedValue("Deny");
    state.ui = { ...host.context.ui, select: denySelect };
    state.config.mcpServers["linear"] = UNUSED_HTTP_DEFINITION;
    state.config.settings = { approveTools: ["mcp__linear__read_*"] };
    const wildcardDenied = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://issue/ENG-777",
    });
    expect(wildcardDenied.details["error"]).toBe("approval_denied");
    expect(denySelect.mock.calls[0]?.[0]).toContain("linear://issue/ENG-777");
  });

  it("projects filtered counts and templates on /mcp reconnect and preserves offline catalog behavior", async () => {
    const server = createInMemoryServer("reconnect-resources", { resources: {} }, (s) => {
      s.setRequestHandler("resources/list", () => ({
        resources: [
          { name: "handbook", uri: "docs://handbook", mimeType: "text/plain" },
          { name: "app_ui", uri: "ui://docs/panel.html", mimeType: "text/html;profile=mcp-app" },
        ],
      }));
      s.setRequestHandler("resources/templates/list", () => ({
        resourceTemplates: [
          { name: "article", uriTemplate: "docs://articles/{id}", mimeType: "text/markdown" },
          { name: "ui_template", uriTemplate: "ui://docs/view/{id}" },
        ],
      }));
    });

    const state = createTestState({
      config: { settings: {}, mcpServers: { reconn: UNUSED_HTTP_DEFINITION } },
    });
    onTestFinished(async () => {
      await state.owner.stop();
      await state.manager.closeAll();
      await server.close();
    });
    const restore = await interceptNextClientConnect(server);
    try {
      expect(await reconnectServer(state, host.context, "reconn")).toBe(true);
    } finally {
      restore();
    }

    expect(state.resourceCounts.get("reconn")).toBe(1);
    expect(state.resourceTemplates.get("reconn")).toEqual([
      { name: "article", uriTemplate: "docs://articles/{id}", mimeType: "text/markdown" },
    ]);

    await state.manager.close("reconn");
    const managerConnectSpy = vi.spyOn(state.manager, "connect");
    const afterDisconnect = await executeResourceList(state, { server: "reconn" });
    expect(managerConnectSpy).not.toHaveBeenCalled();
    expect(afterDisconnect.details).toMatchObject({
      total: 1,
      items: [{ name: "handbook", uri: "docs://handbook", mimeType: "text/plain" }],
      resourceTemplates: [
        { name: "article", uriTemplate: "docs://articles/{id}", mimeType: "text/markdown" },
      ],
    });

    // Cached disconnected server lacking resourceTemplates serves resources without connecting,
    // and tool-only catalog entries do not mark prompt coverage as complete.
    const offlineState = createTestState({
      config: {
        settings: {},
        mcpServers: { offline: { url: "http://127.0.0.1:1/unreachable", auth: false } },
      },
      toolMetadata: new Map([
        [
          "offline",
          [
            {
              name: "offline_read_guide",
              originalName: "read_guide",
              description: "Guide",
              resourceUri: "docs://guide",
              resourceDescriptor: {
                name: "guide",
                uri: "docs://guide",
                description: "Cached guide",
              },
            },
          ],
        ],
      ]),
    });
    onTestFinished(() => offlineState.owner.stop());
    const offlineConnectSpy = vi.spyOn(offlineState.manager, "connect");
    const offlineResources = await executeResourceList(offlineState, { server: "offline" });
    expect(offlineConnectSpy).not.toHaveBeenCalled();
    expect(offlineResources.details["error"]).toBeUndefined();
    expect(offlineResources.details["items"]).toEqual([
      { name: "guide", uri: "docs://guide", description: "Cached guide" },
    ]);
    expect(offlineResources.details["resourceTemplates"]).toEqual([]);

    const promptList = await executePromptList(offlineState, {});
    expect(promptList.details["coverage"]).toEqual({
      complete: false,
      knownServers: [],
      unknownServers: ["offline"],
    });
  });
});
