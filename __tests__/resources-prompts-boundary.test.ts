import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/client";
import { McpServer as Server } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";
import { executeResourceList, executeResourceRead } from "../resource-tools.ts";
import { executeGetPrompt, executePromptList } from "../prompt-tools.ts";
import { parsePromptArgs, resolvePromptArgs } from "../prompt-args.ts";
import { createPromptCommand } from "../prompts.ts";
import { executeCall } from "../proxy-modes.ts";
import { executeGateway } from "../host-gateway.ts";
import { reconnectServer } from "../mcp-connection-commands.ts";
import { flushMetadataCache, updateMetadataCache, updateServerMetadata } from "../init-metadata.ts";
import { computeServerHash, loadMetadataCache, saveMetadataCache } from "../metadata-cache.ts";
import { createInitialState } from "../init-state.ts";
import { registerServers } from "../init-startup.ts";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import { formatPromptCommandName, type PromptMetadata, type ServerDefinition } from "../types.ts";

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function connectInMemory(
  serverName: string,
  server: Server,
  definition: ServerDefinition = { url: "https://unused.invalid/mcp", auth: false },
  overrides: Partial<Parameters<typeof createTestState>[0]> = {},
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const state = createTestState({
    config: { settings: {}, mcpServers: { [serverName]: definition } },
    ...overrides,
  });
  onTestFinished(async () => {
    await state.owner.stop();
    await state.manager.closeAll();
    await server.close();
  });
  const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
    this: Client,
    _transport,
    options,
  ) {
    connectSpy.mockRestore();
    return this.connect(clientTransport, options);
  });
  try {
    const connection = await state.manager.connect(serverName, definition);
    updateServerMetadata(state, serverName);
    return { state, connection };
  } finally {
    connectSpy.mockRestore();
  }
}

async function connectWithProductionRuntime(
  host: Awaited<ReturnType<typeof createTestExtensionContext>>,
  serverName: string,
  server: Server,
  definition: ServerDefinition = { url: "https://unused.invalid/mcp", auth: false },
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const owner = createMcpRuntimeOwner();
  const state = createInitialState(host.api, host.context, owner, {
    config: { settings: {}, mcpServers: { [serverName]: definition } },
  });
  onTestFinished(async () => {
    await state.owner.stop();
    await state.manager.closeAll();
    await server.close();
  });
  const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
    this: Client,
    _transport,
    options,
  ) {
    connectSpy.mockRestore();
    return this.connect(clientTransport, options);
  });
  try {
    const connection = await state.manager.connect(serverName, definition);
    updateServerMetadata(state, serverName);
    return { state, connection };
  } finally {
    connectSpy.mockRestore();
  }
}

describe("MCP-210 resources, templates, prompts, and completions at real SDK boundaries", () => {
  let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
  const originalAgentDir = process.env["PI_CODING_AGENT_DIR"];

  beforeAll(async () => {
    host = await createTestExtensionContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = originalAgentDir;
    }
  });

  afterAll(async () => {
    await host.dispose();
  });

  it("reads dynamic, templated, and resource_link URIs with approval, hooks, and native media rendering", async () => {
    const server = new Server({ name: "linear-mock", version: "1.0.0" });
    server.server.registerCapabilities({ tools: {}, resources: {} });
    server.server.setRequestHandler("tools/list", () => ({
      tools: [{ name: "find_issue", inputSchema: { type: "object", properties: {} } }],
    }));
    server.server.setRequestHandler("tools/call", () => ({
      content: [
        {
          type: "resource_link",
          uri: "linear://attachment/screenshot-9",
          name: "Screenshot 9",
          mimeType: "image/png",
        },
      ],
    }));
    server.server.setRequestHandler("resources/list", () => ({
      resources: [
        { name: "handbook", uri: "linear://docs/handbook", mimeType: "text/plain" },
        {
          name: "app_ui",
          uri: "ui://linear/dashboard.html",
          mimeType: "text/html;profile=mcp-app",
        },
      ],
    }));
    server.server.setRequestHandler("resources/templates/list", () => ({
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
    server.server.setRequestHandler("resources/read", ({ params }) => {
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
        return {
          contents: [{ uri: params.uri, mimeType: "image/png", blob: PNG_BASE64 }],
        };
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

    const definition: ServerDefinition = {
      url: "https://unused.invalid/mcp",
      auth: false,
      includeTools: ["find_issue"],
      excludeTools: ["read_handbook", "read_resource"],
    };
    const { state } = await connectInMemory("linear", server, definition);

    // Tool filters must not hide resources, and ui:// must be excluded from model listings.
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

    // MCP App UI loader must still read ui:// resources normally from connection.resources.
    const uiResource = await state.uiResourceHandler.readUiResource(
      "linear",
      "ui://linear/dashboard.html",
    );
    expect(uiResource.html).toContain("Dashboard");

    // Templated URI read succeeds even though it is absent from static resources/list.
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

    // resource_link URI from a tool call succeeds and renders PNG blob as native ImageContent.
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

    // Approval gates still protect dynamic resource reads and preview the URI.
    const select = vi.fn<typeof host.context.ui.select>().mockResolvedValue("Deny");
    state.ui = { ...host.context.ui, select };
    state.config.settings = { approveTools: ["mcp__linear__read_*"] };
    const denied = await executeResourceRead(state, {
      server: "linear",
      uri: "linear://issue/ENG-123",
    });
    expect(denied.details["error"]).toBe("approval_denied");
    expect(select.mock.calls[0]?.[0]).toContain("linear://issue/ENG-123");

    // exposeResources: false blocks both listing and dynamic reading.
    state.config.settings = {};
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

  it("keeps cached resources and templates when tools/list_changed follows empty resource discovery", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "mcp-resource-cache-"));
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    const definition: ServerDefinition = { url: "https://docs.invalid/mcp", auth: false };
    const resources = [{ name: "guide", uri: "docs://guide" }];
    const resourceTemplates = [{ name: "template", uriTemplate: "docs://{id}" }];
    saveMetadataCache({
      version: 2,
      servers: {
        docs: {
          configHash: computeServerHash(definition),
          cachedAt: Date.now(),
          tools: [],
          resources,
          resourceTemplates,
        },
      },
    });

    const server = new Server({ name: "docs", version: "1" });
    server.server.registerCapabilities({
      tools: { listChanged: true },
      resources: { listChanged: true },
    });
    let toolName = "initial";
    server.server.setRequestHandler("tools/list", () => ({
      tools: [{ name: toolName, inputSchema: { type: "object" } }],
    }));
    server.server.setRequestHandler("resources/list", () => ({ resources: [] }));
    server.server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
    const { connection } = await connectWithProductionRuntime(host, "docs", server, definition);
    expect(connection.resources).toEqual([]);
    expect(connection.resourceTemplates).toEqual([]);

    const cached = () => loadMetadataCache()?.servers["docs"];
    toolName = "updated";
    await server.server.sendToolListChanged();
    await expect.poll(() => cached()?.tools[0]?.name).toBe("updated");
    expect(cached()).toMatchObject({ resources, resourceTemplates });
  });

  it("ignores MethodNotFound for resources/templates/list, caches templates, and reflects live changes", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "mcp-210-cache-"));
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));

    // Server A advertises resources capability without implementing resources/templates/list.
    const noTemplatesServer = new Server({ name: "no-templates", version: "1.0.0" });
    noTemplatesServer.server.registerCapabilities({ tools: {}, resources: {} });
    noTemplatesServer.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    noTemplatesServer.server.setRequestHandler("resources/list", () => ({
      resources: [{ name: "readme", uri: "docs://readme" }],
    }));
    const noTemplates = await connectInMemory("plain", noTemplatesServer);
    expect(noTemplates.connection.resourceTemplates).toEqual([]);
    expect(
      (await executeResourceList(noTemplates.state, { server: "plain" })).details,
    ).toMatchObject({
      items: [{ name: "readme", uri: "docs://readme" }],
      resourceTemplates: [],
    });

    // Server B serves dynamic templates and persists them in metadata cache.
    let resources = [{ name: "index", uri: "docs://index" }];
    let templates = [{ name: "doc", uriTemplate: "docs://v1/{slug}" }];
    let rejectTemplatesMethodNotFound = false;
    const templateServer = new Server({ name: "with-templates", version: "1.0.0" });
    templateServer.server.registerCapabilities({
      tools: {},
      resources: { listChanged: true },
    });
    templateServer.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    templateServer.server.setRequestHandler("resources/list", () => ({
      resources,
    }));
    templateServer.server.setRequestHandler("resources/templates/list", () => {
      if (rejectTemplatesMethodNotFound) {
        throw new ProtocolError(
          ProtocolErrorCode.MethodNotFound,
          "resources/templates/list not supported",
        );
      }
      return {
        resourceTemplates: templates,
      };
    });
    const def: ServerDefinition = { url: "https://templates.invalid/mcp", auth: false };
    const { state, connection } = await connectWithProductionRuntime(
      host,
      "docs",
      templateServer,
      def,
    );
    updateMetadataCache(state, "docs");

    // Fresh cold state restores cached templates without connecting.
    const cold = createTestState({
      config: { settings: {}, mcpServers: { docs: def } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => cold.owner.stop());
    registerServers(cold, [["docs", def]]);
    const connectSpy = vi.spyOn(cold.manager, "connect");
    const cachedList = await executeResourceList(cold, { server: "docs" });
    expect(connectSpy).not.toHaveBeenCalled();
    expect(cachedList.details).toMatchObject({
      items: [{ name: "index", uri: "docs://index" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v1/{slug}" }],
    });

    // resources/list_changed refreshes BOTH resources and resourceTemplates before persisting
    // state/cache, so even without an intervening live resources call, cold cache is consistent.
    resources = [{ name: "index_v2", uri: "docs://index-v2" }];
    templates = [{ name: "doc_v2", uriTemplate: "docs://v2/{slug}" }];
    await templateServer.server.sendResourceListChanged();
    await expect
      .poll(() => state.resourceTemplates.get("docs")?.[0]?.uriTemplate)
      .toBe("docs://v2/{slug}");
    expect(connection.resourceTemplatesStale).toBe(false);

    const coldAfterChange = createTestState({
      config: { settings: {}, mcpServers: { docs: def } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldAfterChange.owner.stop());
    registerServers(coldAfterChange, [["docs", def]]);
    const coldAfterSpy = vi.spyOn(coldAfterChange.manager, "connect");
    const cachedAfterChange = await executeResourceList(coldAfterChange, { server: "docs" });
    expect(coldAfterSpy).not.toHaveBeenCalled();
    expect(cachedAfterChange.details).toMatchObject({
      items: [{ name: "index_v2", uri: "docs://index-v2" }],
      resourceTemplates: [{ name: "doc_v2", uriTemplate: "docs://v2/{slug}" }],
    });

    // Clearing all templates after list_changed also clears them from memory and disk cache.
    templates = [];
    await templateServer.server.sendResourceListChanged();
    await expect.poll(() => state.resourceTemplates.get("docs")).toEqual([]);
    expect(connection.resourceTemplatesStale).toBe(false);
    const coldAfterClear = createTestState({
      config: { settings: {}, mcpServers: { docs: def } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldAfterClear.owner.stop());
    registerServers(coldAfterClear, [["docs", def]]);
    const coldClearSpy = vi.spyOn(coldAfterClear.manager, "connect");
    const cachedAfterClear = await executeResourceList(coldAfterClear, { server: "docs" });
    expect(coldClearSpy).not.toHaveBeenCalled();
    expect(cachedAfterClear.details).toMatchObject({ resourceTemplates: [] });

    // Switching resources/templates/list to MethodNotFound (-32601) clears previously advertised
    // templates both in memory and in the metadata cache.
    templates = [{ name: "doc_v3", uriTemplate: "docs://v3/{slug}" }];
    await templateServer.server.sendResourceListChanged();
    await expect
      .poll(() => state.resourceTemplates.get("docs")?.[0]?.uriTemplate)
      .toBe("docs://v3/{slug}");

    rejectTemplatesMethodNotFound = true;
    await templateServer.server.sendResourceListChanged();
    await expect.poll(() => state.resourceTemplates.get("docs")).toEqual([]);
    expect(connection.resourceTemplatesStale).toBe(false);
    const coldAfterMethodNotFound = createTestState({
      config: { settings: {}, mcpServers: { docs: def } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldAfterMethodNotFound.owner.stop());
    registerServers(coldAfterMethodNotFound, [["docs", def]]);
    const coldMethodNotFoundSpy = vi.spyOn(coldAfterMethodNotFound.manager, "connect");
    const cachedAfterMethodNotFound = await executeResourceList(coldAfterMethodNotFound, {
      server: "docs",
    });
    expect(coldMethodNotFoundSpy).not.toHaveBeenCalled();
    expect(cachedAfterMethodNotFound.details).toMatchObject({ resourceTemplates: [] });
  });

  it("exposes prompts and get-prompt gateway actions with native images and outputGuard", async () => {
    const server = new Server({ name: "prompts-gateway", version: "1.0.0" });
    server.server.registerCapabilities({ tools: {}, prompts: {} });
    server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    server.server.setRequestHandler("prompts/list", () => ({
      prompts: [
        {
          name: "review",
          title: "Code Review",
          description: "Review a change with visual context",
          arguments: [
            { name: "target", description: "Target path", required: true },
            { name: "style", description: "Optional tone", required: false },
          ],
        },
        { name: "huge", description: "Large text prompt", arguments: [] },
      ],
    }));
    server.server.setRequestHandler("prompts/get", ({ params }) => {
      if (params.name === "review") {
        const target = params.arguments?.["target"] ?? "unknown";
        return {
          description: "Review packet",
          messages: [
            { role: "user", content: { type: "text", text: `Review ${target}` } },
            { role: "user", content: { type: "image", data: PNG_BASE64, mimeType: "image/png" } },
            {
              role: "user",
              content: {
                type: "resource",
                resource: { uri: "file:///notes.md", text: "Check edge cases." },
              },
            },
            {
              role: "user",
              content: {
                type: "resource_link",
                uri: "docs://style-guide",
                name: "Style Guide",
                title: "Team Style Guide",
              },
            },
          ],
        };
      }
      if (params.name === "huge") {
        return {
          messages: [{ role: "user", content: { type: "text", text: "line\n".repeat(400) } }],
        };
      }
      throw new Error(`Unknown prompt: ${params.name}`);
    });

    const outDir = mkdtempSync(join(tmpdir(), "mcp-210-prompt-guard-"));
    onTestFinished(() => rmSync(outDir, { recursive: true, force: true }));
    const { state } = await connectInMemory("board", server, undefined, {
      outputDirectory: outDir,
    });
    state.config.mcpServers["lazy"] = { command: "never-started" };
    state.config.mcpServers["off"] = { command: "disabled", disabled: true };

    // Global prompts listing skips disabled servers and reports undiscovered lazy coverage.
    const allPrompts = await executePromptList(state, {});
    expect(allPrompts.details).toMatchObject({
      mode: "prompts",
      total: 2,
      coverage: { complete: false, knownServers: ["board"], unknownServers: ["lazy"] },
    });
    expect(allPrompts.details["items"]).toContainEqual({
      server: "board",
      name: "review",
      title: "Code Review",
      description: "Review a change with visual context",
      arguments: [
        { name: "target", description: "Target path", required: true },
        { name: "style", description: "Optional tone", required: false },
      ],
    });

    // Missing required args and non-string args return structured errors.
    expect(
      (await executeGetPrompt(state, { server: "board", prompt: "review", args: {} })).details,
    ).toMatchObject({ error: "missing_arguments", missingArguments: ["target"] });
    expect(
      (
        await executeGetPrompt(state, {
          server: "board",
          prompt: "review",
          args: { target: 42 },
        })
      ).details,
    ).toMatchObject({ error: "invalid_arguments" });

    // Valid get-prompt returns native Pi text + ImageContent + resource/link content.
    const rendered = await executeGetPrompt(state, {
      server: "board",
      prompt: "review",
      args: { target: "src/app.ts" },
    });
    expect(rendered.details).toMatchObject({
      mode: "get-prompt",
      server: "board",
      prompt: "review",
      description: "Review packet",
      messageCount: 4,
    });
    expect(rendered.content).toContainEqual({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    });
    const combinedText = textOf(rendered);
    expect(combinedText).toContain("Review src/app.ts");
    expect(combinedText).toContain("[resource file:///notes.md]\nCheck edge cases.");
    expect(combinedText).toContain("[resource_link docs://style-guide — Style Guide]");
    expect(combinedText).toContain("Title: Team Style Guide");

    // Output guard bounds oversized prompt output.
    state.config.settings = { outputGuard: { maxBytes: 120, maxLines: 5 } };
    const huge = await executeGetPrompt(state, { server: "board", prompt: "huge" });
    expect(huge.details["outputGuard"]).toBeDefined();
    expect(textOf(huge)).toContain("truncated");
  });

  it("recovers prompts/get across expired HTTP sessions and OAuth autoAuth for slash commands and gateway", async () => {
    const control = {
      sessionCounter: 0,
      expireNextGetPrompt: true,
      requireBearer: false,
      issuedTokens: new Set<string>(),
      origin: "",
    };
    const handleOAuthEndpoint = async (
      request: IncomingMessage,
      url: URL,
      response: ServerResponse,
    ): Promise<boolean> => {
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        machineJson(response, {
          resource: `${control.origin}/mcp`,
          authorization_servers: [control.origin],
        });
        return true;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        machineJson(response, {
          issuer: control.origin,
          authorization_endpoint: `${control.origin}/authorize`,
          token_endpoint: `${control.origin}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["client_credentials"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
        return true;
      }
      if (url.pathname === "/token") {
        await readMachineBody(request);
        const token = `tok-${control.issuedTokens.size + 1}`;
        control.issuedTokens.add(token);
        machineJson(response, { access_token: token, token_type: "Bearer", expires_in: 3600 });
        return true;
      }
      return false;
    };
    const handleRpc = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      const message = machineMessageSchema.parse(JSON.parse(await readMachineBody(request)));
      if (!("id" in message)) {
        response.writeHead(202).end();
        return;
      }
      switch (message.method) {
        case "initialize":
          response.setHeader("Mcp-Session-Id", `session-${++control.sessionCounter}`);
          machineJson(response, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {}, prompts: {} },
              serverInfo: { name: "http-prompt-recovery", version: "1.0.0" },
            },
          });
          return;
        case "tools/list":
          machineJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [] } });
          return;
        case "prompts/list":
          machineJson(response, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              prompts: [{ name: "brief", arguments: [{ name: "topic", required: true }] }],
            },
          });
          return;
        case "prompts/get":
          if (control.expireNextGetPrompt) {
            control.expireNextGetPrompt = false;
            response.writeHead(404).end("Session expired");
            return;
          }
          machineJson(response, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              messages: [
                {
                  role: "user",
                  content: { type: "text", text: `Recovered on session-${control.sessionCounter}` },
                },
              ],
            },
          });
          return;
        default:
          response.writeHead(500).end(`Unexpected method: ${message.method}`);
      }
    };
    const server = new MachineHttpServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (await handleOAuthEndpoint(request, url, response)) {
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(request.method === "DELETE" ? 200 : 405).end();
        return;
      }
      if (control.requireBearer) {
        const authHeader = request.headers.authorization;
        const token =
          typeof authHeader === "string" && authHeader.startsWith("Bearer ")
            ? authHeader.slice(7)
            : "";
        if (!control.issuedTokens.has(token)) {
          response
            .writeHead(401, {
              "WWW-Authenticate": `Bearer resource_metadata="${control.origin}/.well-known/oauth-protected-resource/mcp"`,
            })
            .end();
          return;
        }
      }
      await handleRpc(request, response);
    });

    control.origin = await server.listen();
    onTestFinished(() => server.close());

    const definition: ServerDefinition = {
      url: `${control.origin}/mcp`,
      protocolVersion: "legacy",
      oauth: {
        grantType: "client_credentials",
        clientId: "test-client",
        clientSecret: "test-secret",
      },
    };
    const state = createTestState({
      config: { settings: { autoAuth: true }, mcpServers: { remote: definition } },
    });
    state.manager.setOAuthRuntime(state.oauthRuntime);
    onTestFinished(async () => {
      await state.owner.stop();
      await state.manager.closeAll();
    });

    // 1) Gateway get-prompt recovers from HTTP 404 expired session automatically.
    await state.manager.connect("remote", definition);
    updateServerMetadata(state, "remote");
    const gwRecovered = await executeGetPrompt(state, {
      server: "remote",
      prompt: "brief",
      args: { topic: "gateway" },
    });
    expect(gwRecovered.details["error"]).toBeUndefined();
    expect(textOf(gwRecovered)).toBe("Recovered on session-2");

    // 2) Gateway tool dispatch connects on demand for prompts and runs get-prompt cleanly.
    const fakeHost = {
      state,
      initPromise: null,
      owner: state.owner,
      config: state.config,
      configPath: undefined,
      directToolsFrozen: false,
      programmaticConfig: true,
      getToolState: async () => state,
      ensureCommandState: async () => state,
      applyDirectToolConfigChanges: () => {
        // Not used by gateway prompt dispatch.
      },
      syncToolSurface: () => {
        // Not used by gateway prompt dispatch.
      },
      syncWorkingDirectory: () => Promise.resolve(host.context),
      setServerDisabled: () => Promise.resolve({ applied: false }),
    };
    const gatewayPrompts = await executeGateway(host.api, fakeHost, {}, [
      "gw-prompts",
      { action: "prompts", server: "remote" },
      undefined,
      undefined,
      host.runner.createToolContext("gw-prompts", state.owner.signal),
    ]);
    expect(gatewayPrompts.details).toMatchObject({
      mode: "prompts",
      server: "remote",
      total: 1,
    });
    const gatewayPrompt = await executeGateway(host.api, fakeHost, {}, [
      "gw-get-prompt",
      { action: "get-prompt", server: "remote", prompt: "brief", args: { topic: "via-gateway" } },
      undefined,
      undefined,
      host.runner.createToolContext("gw-get-prompt", state.owner.signal),
    ]);
    expect(textOf(gatewayPrompt)).toBe("Recovered on session-2");

    // 3) Slash command recovers from HTTP 404 expired session AND OAuth autoAuth challenge.
    const sendUserMessage = vi.spyOn(host.api, "sendUserMessage").mockImplementation(() => {
      // Avoid starting a live agent turn.
    });
    const metadata: PromptMetadata = {
      serverName: "remote",
      originalName: "brief",
      commandName: formatPromptCommandName("brief", "remote", "mcp"),
      description: "Brief",
      arguments: [{ name: "topic", required: true }],
    };
    expect(metadata.commandName).toBe("mcp__remote__brief");
    const command = createPromptCommand(host.api, () => state, metadata);

    control.expireNextGetPrompt = true;
    await command.handler("slash", { ...host.commandContext, hasUI: true });
    expect(sendUserMessage).toHaveBeenLastCalledWith("Recovered on session-3");

    // Enable OAuth bearer requirement while still anonymously connected: mid-call 401 recovers via autoAuth!
    control.requireBearer = true;
    await command.handler("oauth-midcall-slash", { ...host.commandContext, hasUI: true });
    expect(control.issuedTokens.size).toBe(1);
    expect(sendUserMessage).toHaveBeenLastCalledWith("Recovered on session-4");

    // Revoke token and close connection: gateway get-prompt reconnects with fresh OAuth token via autoAuth.
    control.issuedTokens.clear();
    await state.manager.close("remote");
    const oauthGateway = await executeGetPrompt(state, {
      server: "remote",
      prompt: "brief",
      args: { topic: "oauth-gateway" },
    });
    expect(oauthGateway.details["error"]).toBeUndefined();
    expect(control.issuedTokens.size).toBe(1);
    expect(textOf(oauthGateway)).toBe("Recovered on session-5");
  });

  it("wires completion/complete into slash-command getArgumentCompletions with cancellation and graceful fallback", async () => {
    let releaseSlowCompletion: (() => void) | undefined;
    let slowAborted = false;
    const observedRequests: Array<{
      argName: string;
      argValue: string;
      context?: Record<string, string>;
    }> = [];

    const server = new Server({ name: "completions-server", version: "1.0.0" });
    server.server.registerCapabilities({ tools: {}, prompts: {}, completions: {} });
    server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    server.server.setRequestHandler("prompts/list", () => ({
      prompts: [
        {
          name: "brief",
          description: "Brief",
          arguments: [
            { name: "topic", required: true },
            { name: "date", required: false },
          ],
        },
      ],
    }));
    server.server.setRequestHandler("completion/complete", async ({ params }, ctx) => {
      observedRequests.push({
        argName: params.argument.name,
        argValue: params.argument.value,
        ...(params.context?.arguments ? { context: params.context.arguments } : {}),
      });
      if (params.argument.value === "slow") {
        await new Promise<void>((resolve) => {
          releaseSlowCompletion = resolve;
          ctx.mcpReq.signal.addEventListener(
            "abort",
            () => {
              slowAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { completion: { values: ["stale"] } };
      }
      if (params.argument.name === "topic") {
        if (params.argument.value === "bs") {
          return { completion: { values: ["C:\\temp", "a\\"] } };
        }
        return {
          completion: {
            values: ["alpha", "alpha team"].filter((item) =>
              item.startsWith(params.argument.value),
            ),
          },
        };
      }
      if (params.argument.name === "date") {
        const prefix = params.context?.arguments?.["topic"] === "alpha" ? "2026-11-" : "2026-01-";
        return { completion: { values: [`${prefix}26`] } };
      }
      return { completion: { values: [] } };
    });

    const { state } = await connectInMemory("comp", server);
    const promptMeta = state.promptMetadata.get("comp")?.[0];
    assert.ok(promptMeta);
    const command = createPromptCommand(host.api, () => state, promptMeta);
    assert.ok(command.getArgumentCompletions);

    // 1) Positional completion quotes multi-word values cleanly.
    const first = await command.getArgumentCompletions("al");
    expect(first).toEqual([
      { value: "alpha", label: "alpha" },
      { value: '"alpha team"', label: "alpha team" },
    ]);

    // 2) Named key=value completion preserves prefix and quotes spaced values.
    const named = await command.getArgumentCompletions("topic=al");
    expect(named).toEqual([
      { value: "topic=alpha", label: "alpha" },
      { value: 'topic="alpha team"', label: "alpha team" },
    ]);

    // 2b) Completion values containing backslashes (including trailing) round-trip cleanly.
    const backslashPositional = await command.getArgumentCompletions("bs");
    expect(backslashPositional).toEqual([
      { value: '"C:\\\\temp"', label: "C:\\temp" },
      { value: '"a\\\\"', label: "a\\" },
    ]);
    for (const item of backslashPositional ?? []) {
      expect(resolvePromptArgs(promptMeta, parsePromptArgs(item.value))).toEqual({
        ok: true,
        args: { topic: item.label },
      });
    }
    const backslashNamed = await command.getArgumentCompletions("topic=bs");
    expect(backslashNamed).toEqual([
      { value: 'topic="C:\\\\temp"', label: "C:\\temp" },
      { value: 'topic="a\\\\"', label: "a\\" },
    ]);
    for (const item of backslashNamed ?? []) {
      expect(resolvePromptArgs(promptMeta, parsePromptArgs(item.value))).toEqual({
        ok: true,
        args: { topic: item.label },
      });
    }

    // 3) Second argument forwards prior argument context and preserves prefix.
    const second = await command.getArgumentCompletions("alpha 2026");
    expect(second).toEqual([{ value: "alpha 2026-11-26", label: "2026-11-26" }]);
    expect(observedRequests.at(-1)).toEqual({
      argName: "date",
      argValue: "2026",
      context: { topic: "alpha" },
    });

    // 4) Superseding completion aborts the earlier slow request without hanging.
    const slowPromise = command.getArgumentCompletions("slow");
    await expect.poll(() => releaseSlowCompletion !== undefined).toBe(true);
    const fast = await command.getArgumentCompletions("al");
    expect(fast).toHaveLength(2);
    expect(await slowPromise).toBeNull();
    expect(slowAborted).toBe(true);

    // 5) Gracefully returns null when disconnected.
    await state.manager.close("comp");
    expect(await command.getArgumentCompletions("al")).toBeNull();

    // 6) Gracefully returns null when server does not advertise completions capability.
    const noCompServer = new Server({ name: "no-comp", version: "1.0.0" });
    noCompServer.server.registerCapabilities({ tools: {}, prompts: {} });
    noCompServer.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    noCompServer.server.setRequestHandler("prompts/list", () => ({
      prompts: [{ name: "brief", arguments: [{ name: "topic", required: true }] }],
    }));
    const noComp = await connectInMemory("nocomp", noCompServer);
    const noCompMeta = noComp.state.promptMetadata.get("nocomp")?.[0];
    assert.ok(noCompMeta);
    const noCompCmd = createPromptCommand(host.api, () => noComp.state, noCompMeta);
    assert.ok(noCompCmd.getArgumentCompletions);
    expect(await noCompCmd.getArgumentCompletions("al")).toBeNull();
  });

  it("scopes dynamic resource session approvals per URI, retries failed template refreshes, and preserves offline cache & prompt coverage", async () => {
    // 1) Dynamic resource session approval is scoped per URI.
    const approvalServer = new Server({ name: "approval-res", version: "1.0.0" });
    approvalServer.server.registerCapabilities({ tools: {}, resources: {} });
    approvalServer.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    approvalServer.server.setRequestHandler("resources/list", () => ({ resources: [] }));
    approvalServer.server.setRequestHandler("resources/templates/list", () => ({
      resourceTemplates: [{ name: "issue", uriTemplate: "linear://issue/{id}" }],
    }));
    approvalServer.server.setRequestHandler("resources/read", (req) => ({
      contents: [{ uri: req.params.uri, text: `Body of ${req.params.uri}` }],
    }));

    const promptsSeen: string[] = [];
    const { state: approvalState } = await connectInMemory(
      "linear",
      approvalServer,
      { url: "https://unused.invalid/mcp", auth: false, approveTools: true },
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

    const firstRead = await executeResourceRead(approvalState, {
      server: "linear",
      uri: "linear://issue/ENG-123",
    });
    expect(firstRead.details["error"]).toBeUndefined();
    expect(textOf(firstRead)).toContain("Body of linear://issue/ENG-123");

    // Same URI reuses the session approval without re-prompting.
    const repeatRead = await executeResourceRead(approvalState, {
      server: "linear",
      uri: "linear://issue/ENG-123",
    });
    expect(repeatRead.details["error"]).toBeUndefined();
    expect(promptsSeen).toHaveLength(1);

    // A different URI on the same server still prompts and honors Deny.
    const otherRead = await executeResourceRead(approvalState, {
      server: "linear",
      uri: "linear://issue/ENG-999",
    });
    expect(otherRead.details).toMatchObject({ error: "approval_denied" });
    expect(promptsSeen).toHaveLength(2);
    expect(promptsSeen[1]).toContain("ENG-999");

    // 2) Transient resources/templates/list failure keeps stale flag without persisting mixed
    //    resources+templates to state or disk cache, and commits both atomically once retry succeeds.
    const retryAgentDir = mkdtempSync(join(tmpdir(), "mcp-210-transient-cache-"));
    process.env["PI_CODING_AGENT_DIR"] = retryAgentDir;
    onTestFinished(() => rmSync(retryAgentDir, { recursive: true, force: true }));

    let version = 1;
    let failTemplateList = false;
    let listChangedNotifications = 0;
    let templateAttempts = 0;
    let skillListAttempts = 0;
    const oldSkillText = "---\nname: old-skill\ndescription: Original skill.\n---\nOld.\n";
    const currentSkillText =
      "---\nname: current-skill\ndescription: Current skill.\n---\nCurrent.\n";
    const oldSkill = await skillEntry("old-skill", { "SKILL.md": oldSkillText });
    const currentSkill = await skillEntry("current-skill", { "SKILL.md": currentSkillText });
    const initialSkillRead = Promise.withResolvers<AbortSignal>();
    const releaseOldSkill = Promise.withResolvers<undefined>();
    onTestFinished(() => {
      releaseOldSkill.resolve(undefined);
    });
    const retrySkills = new SkillsExtension({
      source: {
        list: async () => {
          skillListAttempts += 1;
          return { skills: [version === 1 ? oldSkill : currentSkill] };
        },
        get: async (uri) => [oldSkill, currentSkill].find((skill) => skill.uri === uri),
        read: async (uri, ctx) => {
          if (uri === oldSkill.uri) {
            initialSkillRead.resolve(ctx.mcpReq.signal);
            await releaseOldSkill.promise;
            return { text: oldSkillText };
          }
          return uri === currentSkill.uri ? { text: currentSkillText } : undefined;
        },
      },
    });
    const retryServer = new Server(
      { name: "template-retry", version: "1.0.0" },
      { extensions: [retrySkills] },
    );
    retryServer.server.registerCapabilities({ tools: {}, resources: { listChanged: true } });
    retryServer.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    retryServer.server.setRequestHandler("resources/list", () => ({
      resources: [{ name: `index_v${version}`, uri: `docs://index-v${version}` }],
    }));
    retryServer.server.setRequestHandler("resources/templates/list", () => {
      templateAttempts += 1;
      if (failTemplateList) {
        throw new Error("transient template backend failure");
      }
      return {
        resourceTemplates: [{ name: "doc", uriTemplate: `docs://v${version}/{slug}` }],
      };
    });
    const retryDef: ServerDefinition = { url: "https://retry.invalid/mcp", auth: false };
    const { state: retryState } = await connectWithProductionRuntime(
      host,
      "docs",
      retryServer,
      retryDef,
    );
    updateMetadataCache(retryState, "docs");
    retryState.onToolMetadataUpdated = (_server, reason) => {
      if (reason === "resources-list-changed") {
        listChangedNotifications += 1;
      }
    };
    const initialSkillSignal = await initialSkillRead.promise;

    version = 2;
    failTemplateList = true;
    const attemptsBefore = templateAttempts;
    await retryServer.server.sendResourceListChanged();
    await expect.poll(() => templateAttempts).toBeGreaterThan(attemptsBefore);
    expect(retryState.manager.getConnection("docs")?.resourceTemplatesStale).toBe(true);
    expect(listChangedNotifications).toBe(0);
    await expect.poll(() => initialSkillSignal.aborted).toBe(true);
    releaseOldSkill.resolve(undefined);
    await expect
      .poll(() => retryState.skillMetadata?.get("docs")?.map((skill) => skill.name))
      .toEqual(["current-skill"]);
    expect(retryState.manager.getConnection("docs")?.resourceTemplatesStale).toBe(true);
    expect(skillListAttempts).toBe(2);

    // Flushing cache or starting cold before retry never mixes index-v2 with v1 templates.
    flushMetadataCache(retryState);
    const coldDuringTransient = createTestState({
      config: { settings: {}, mcpServers: { docs: retryDef } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldDuringTransient.owner.stop());
    registerServers(coldDuringTransient, [["docs", retryDef]]);
    expect(
      (await executeResourceList(coldDuringTransient, { server: "docs" })).details,
    ).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v1/{slug}" }],
    });

    const afterFailure = await executeResourceList(retryState, { server: "docs" });
    expect(afterFailure.details).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v1/{slug}" }],
    });
    expect(retryState.manager.getConnection("docs")?.resourceTemplatesStale).toBe(true);

    failTemplateList = false;
    const afterRetry = await executeResourceList(retryState, { server: "docs" });
    expect(afterRetry.details).toMatchObject({
      items: [{ name: "index_v2", uri: "docs://index-v2" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v2/{slug}" }],
    });
    expect(retryState.manager.getConnection("docs")?.resourceTemplatesStale).toBe(false);
    await retryState.manager.waitForSkills(["docs"]);
    expect(skillListAttempts).toBe(2);
    expect(retryState.skillMetadata?.get("docs")?.map((skill) => skill.name)).toEqual([
      "current-skill",
    ]);

    const coldAfterRetry = createTestState({
      config: { settings: {}, mcpServers: { docs: retryDef } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldAfterRetry.owner.stop());
    registerServers(coldAfterRetry, [["docs", retryDef]]);
    expect((await executeResourceList(coldAfterRetry, { server: "docs" })).details).toMatchObject({
      items: [{ name: "index_v2", uri: "docs://index-v2" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v2/{slug}" }],
    });

    // 3) Cached disconnected server lacking resourceTemplates serves cached resources without connecting,
    //    and tool-only catalog entries do not mark prompt coverage as complete.
    const offlineState = createTestState({
      config: {
        settings: {},
        mcpServers: {
          offline: { url: "http://127.0.0.1:1/unreachable", auth: false },
        },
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
    const connectSpy = vi.spyOn(offlineState.manager, "connect");
    const offlineResources = await executeResourceList(offlineState, { server: "offline" });
    expect(connectSpy).not.toHaveBeenCalled();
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

  it("retains resource and prompt invalidation after failed list-change refreshes and retries on listing", async () => {
    let version = 1;
    let failResources = false;
    let failPrompts = false;
    const server = new Server({ name: "retry-list", version: "1.0.0" });
    server.server.registerCapabilities({
      tools: {},
      resources: { listChanged: true },
      prompts: { listChanged: true },
    });
    server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    server.server.setRequestHandler("resources/list", () => {
      if (failResources) {
        throw new Error("resources temporarily unavailable");
      }
      return {
        resources: [{ name: `res_v${version}`, uri: `docs://res/v${version}` }],
      };
    });
    server.server.setRequestHandler("resources/templates/list", () => ({
      resourceTemplates: [{ name: `tpl_v${version}`, uriTemplate: `docs://v${version}/{slug}` }],
    }));
    server.server.setRequestHandler("prompts/list", () => {
      if (failPrompts) {
        throw new Error("prompts temporarily unavailable");
      }
      return { prompts: [{ name: `prompt_v${version}` }] };
    });
    const definition: ServerDefinition = { url: "https://retry-list.invalid/mcp", auth: false };
    const { state, connection } = await connectWithProductionRuntime(
      host,
      "retry-list",
      server,
      definition,
    );
    expect(connection.resources[0]?.name).toBe("res_v1");
    expect(connection.resourceTemplates?.[0]?.name).toBe("tpl_v1");
    expect(connection.prompts[0]?.name).toBe("prompt_v1");
    expect(state.promptMetadata.get("retry-list")?.[0]?.originalName).toBe("prompt_v1");

    version = 2;
    failResources = true;
    failPrompts = true;
    await server.server.sendResourceListChanged();
    await server.server.sendPromptListChanged();
    await expect.poll(() => connection.resourceTemplatesStale).toBe(true);
    await expect.poll(() => connection.promptsInvalidated).toBe(true);

    const staleResources = await executeResourceList(state, { server: "retry-list" });
    expect(staleResources.details).toMatchObject({
      items: [{ name: "res_v1", uri: "docs://res/v1" }],
      resourceTemplates: [{ name: "tpl_v1", uriTemplate: "docs://v1/{slug}" }],
    });
    const stalePrompts = await executePromptList(state, { server: "retry-list" });
    expect(stalePrompts.details).toMatchObject({
      items: [expect.objectContaining({ server: "retry-list", name: "prompt_v1" })],
    });
    expect(connection.resourceTemplatesStale).toBe(true);
    expect(connection.promptsInvalidated).toBe(true);

    failResources = false;
    failPrompts = false;
    const freshResources = await executeResourceList(state, { server: "retry-list" });
    expect(freshResources.details).toMatchObject({
      items: [{ name: "res_v2", uri: "docs://res/v2" }],
      resourceTemplates: [{ name: "tpl_v2", uriTemplate: "docs://v2/{slug}" }],
    });
    const freshPrompts = await executePromptList(state, { server: "retry-list" });
    expect(freshPrompts.details).toMatchObject({
      items: [expect.objectContaining({ server: "retry-list", name: "prompt_v2" })],
    });
    expect(connection.resourceTemplatesStale).toBe(false);
    expect(connection.promptsInvalidated).toBe(false);
  });

  it("stages startup resource invalidation and refreshes templates after activation", async () => {
    let version = 1;
    let resourceCalls = 0;
    const toolsStarted = Promise.withResolvers<undefined>();
    const releaseTools = Promise.withResolvers<undefined>();
    const server = new Server({ name: "startup-resources", version: "1.0.0" });
    server.server.registerCapabilities({
      tools: {},
      resources: { listChanged: true },
      prompts: {},
    });
    server.server.setRequestHandler("tools/list", async () => {
      toolsStarted.resolve(undefined);
      await releaseTools.promise;
      return { tools: [] };
    });
    server.server.setRequestHandler("resources/list", () => {
      resourceCalls += 1;
      return { resources: [{ name: `res_v${version}`, uri: `docs://res/v${version}` }] };
    });
    server.server.setRequestHandler("resources/templates/list", () => ({
      resourceTemplates: [{ name: `tpl_v${version}`, uriTemplate: `docs://v${version}/{slug}` }],
    }));
    server.server.setRequestHandler("prompts/list", () => ({ prompts: [] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const owner = createMcpRuntimeOwner();
    const definition: ServerDefinition = { url: "https://startup.invalid/mcp", auth: false };
    const state = createInitialState(host.api, host.context, owner, {
      config: { settings: {}, mcpServers: { startup: definition } },
    });
    onTestFinished(async () => {
      releaseTools.resolve(undefined);
      await state.owner.stop();
      await state.manager.closeAll();
      await server.close();
    });
    const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
      this: Client,
      _transport,
      options,
    ) {
      connectSpy.mockRestore();
      return this.connect(clientTransport, options);
    });
    let established:
      | {
          resources: string | undefined;
          templates: string | undefined;
          stale: boolean | undefined;
        }
      | undefined;
    state.manager.setConnectionChangeListener(() => {
      const current = state.manager.getConnection("startup");
      if (current) {
        established = {
          resources: current.resources[0]?.name,
          templates: current.resourceTemplates?.[0]?.name,
          stale: current.resourceTemplatesStale,
        };
      }
    });
    const connecting = state.manager.connect("startup", definition);
    try {
      await toolsStarted.promise;
      await expect.poll(() => resourceCalls).toBeGreaterThanOrEqual(1);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      version = 2;
      await server.server.sendResourceListChanged();
      await expect.poll(() => resourceCalls).toBeGreaterThanOrEqual(2);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
      releaseTools.resolve(undefined);
      const connection = await connecting;
      expect(established).toEqual({
        resources: "res_v1",
        templates: "tpl_v1",
        stale: true,
      });
      await expect.poll(() => connection.resourceTemplates?.[0]?.name).toBe("tpl_v2");
      expect(connection.resources[0]?.name).toBe("res_v2");
      expect(connection.resourceTemplatesStale).toBe(false);
    } finally {
      releaseTools.resolve(undefined);
      await connecting.catch(() => {
        // Join failed setup cleanup.
      });
      connectSpy.mockRestore();
    }
  });

  it("projects filtered resource counts and resource templates on /mcp reconnect and preserves them after disconnect", async () => {
    const server = new Server({ name: "reconnect-resources", version: "1.0.0" });
    server.server.registerCapabilities({ tools: {}, resources: {} });
    server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    server.server.setRequestHandler("resources/list", () => ({
      resources: [
        { name: "handbook", uri: "docs://handbook", mimeType: "text/plain" },
        { name: "app_ui", uri: "ui://docs/panel.html", mimeType: "text/html;profile=mcp-app" },
      ],
    }));
    server.server.setRequestHandler("resources/templates/list", () => ({
      resourceTemplates: [
        { name: "article", uriTemplate: "docs://articles/{id}", mimeType: "text/markdown" },
        { name: "ui_template", uriTemplate: "ui://docs/view/{id}" },
      ],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const definition: ServerDefinition = { url: "https://unused.invalid/mcp", auth: false };
    const state = createTestState({
      config: { settings: {}, mcpServers: { reconn: definition } },
    });
    onTestFinished(async () => {
      await state.owner.stop();
      await state.manager.closeAll();
      await server.close();
    });
    const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
      this: Client,
      _transport,
      options,
    ) {
      connectSpy.mockRestore();
      return this.connect(clientTransport, options);
    });

    const ok = await reconnectServer(state, host.context, "reconn");
    expect(ok).toBe(true);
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
  });

  it("drops stale overlapping executeResourceList template refreshes when a newer resources/list_changed arrives", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "mcp-210-overlap-cache-"));
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));

    let version = 1;
    let holdTemplates = false;
    const heldResolvers: Array<() => void> = [];
    const server = new Server({ name: "overlap-templates", version: "1.0.0" });
    server.server.registerCapabilities({ tools: {}, resources: { listChanged: true } });
    server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
    server.server.setRequestHandler("resources/list", () => ({
      resources: [{ name: `index_v${version}`, uri: `docs://index-v${version}` }],
    }));
    server.server.setRequestHandler("resources/templates/list", async () => {
      const captured = version;
      if (holdTemplates) {
        await new Promise<void>((resolve) => {
          heldResolvers.push(resolve);
        });
      }
      return {
        resourceTemplates: [
          { name: `doc_v${captured}`, uriTemplate: `docs://v${captured}/{slug}` },
        ],
      };
    });

    const def: ServerDefinition = { url: "https://overlap.invalid/mcp", auth: false };
    const { state } = await connectWithProductionRuntime(host, "overlap", server, def);
    updateMetadataCache(state, "overlap");

    // 1) list_changed v2 starts a gated callback template refresh.
    version = 2;
    holdTemplates = true;
    await server.server.sendResourceListChanged();
    await expect.poll(() => heldResolvers.length).toBe(1);

    // 2) Concurrent executeResourceList joins the same-generation v2 template refresh.
    const refreshSpy = vi.spyOn(state.manager, "refreshStaleResourceCatalogs");
    const inFlightList = executeResourceList(state, { server: "overlap" });
    await expect.poll(() => refreshSpy.mock.calls.length).toBe(1);
    expect(heldResolvers).toHaveLength(1);

    // 3) Newer list_changed v3 arrives while the v2 refresh is in flight.
    version = 3;
    await server.server.sendResourceListChanged();
    await expect.poll(() => heldResolvers.length).toBe(2);

    // 4) Resolve the older v2 refresh first: neither live state nor disk cache may mix index-v3 with v2 templates.
    heldResolvers[0]?.();
    const listResult = await inFlightList;
    expect(listResult.details).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc_v1", uriTemplate: "docs://v1/{slug}" }],
    });
    const coldMidFlight = createTestState({
      config: { settings: {}, mcpServers: { overlap: def } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldMidFlight.owner.stop());
    registerServers(coldMidFlight, [["overlap", def]]);
    expect((await executeResourceList(coldMidFlight, { server: "overlap" })).details).toMatchObject(
      {
        items: [{ name: "index_v1", uri: "docs://index-v1" }],
        resourceTemplates: [{ name: "doc_v1", uriTemplate: "docs://v1/{slug}" }],
      },
    );

    // 5) Resolving the v3 refresh commits (index-v3, v3) atomically to live state and disk cache.
    heldResolvers[1]?.();
    await expect
      .poll(() => state.resourceTemplates.get("overlap")?.[0]?.uriTemplate)
      .toBe("docs://v3/{slug}");
    const coldAfterV3 = createTestState({
      config: { settings: {}, mcpServers: { overlap: def } },
      metadataCacheEnabled: true,
    });
    onTestFinished(() => coldAfterV3.owner.stop());
    registerServers(coldAfterV3, [["overlap", def]]);
    expect((await executeResourceList(coldAfterV3, { server: "overlap" })).details).toMatchObject({
      items: [{ name: "index_v3", uri: "docs://index-v3" }],
      resourceTemplates: [{ name: "doc_v3", uriTemplate: "docs://v3/{slug}" }],
    });
  });
});
