import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer as Server } from "@modelcontextprotocol/server";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi, type MockInstance } from "vitest";
import type { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import { createInitialState } from "../init-state.ts";
import { registerServers } from "../init-startup.ts";
import { updateServerMetadata } from "../init-metadata.ts";
import { executeResourceList } from "../resource-tools.ts";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import type { ProxyToolResult } from "../proxy-result.ts";
import type { ServerConnection } from "../server-manager.ts";
import type { McpExtensionState } from "../state.ts";
import type { ServerDefinition } from "../types.ts";

export type TestExtensionHost = Awaited<ReturnType<typeof createTestExtensionContext>>;

export const PNG_BASE64: string = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]).toString("base64");

export const UNUSED_HTTP_DEFINITION: ServerDefinition = {
  url: "https://unused.invalid/mcp",
  auth: false,
};

export function createInMemoryServer(
  name: string,
  capabilities: Parameters<Server["server"]["registerCapabilities"]>[0],
  configure: (server: Server["server"]) => void,
  options?: ConstructorParameters<typeof Server>[1],
): Server {
  const server =
    options === undefined
      ? new Server({ name, version: "1.0.0" })
      : new Server({ name, version: "1.0.0" }, options);
  server.server.registerCapabilities({ tools: {}, ...capabilities });
  server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
  configure(server.server);
  return server;
}

export function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function useTempAgentDir(prefix = "pi-mcp-test-"): string {
  const previous = process.env["PI_CODING_AGENT_DIR"];
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env["PI_CODING_AGENT_DIR"] = dir;
  onTestFinished(() => {
    if (previous === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function createCommandHost(host: TestExtensionHost): {
  context: ExtensionCommandContext;
  notify: MockInstance<ExtensionCommandContext["ui"]["notify"]>;
  sendUserMessage: MockInstance<ExtensionAPI["sendUserMessage"]>;
} {
  const ui = { ...host.commandContext.ui };
  const notify = vi.spyOn(ui, "notify");
  const sendUserMessage = vi
    .spyOn(host.api, "sendUserMessage")
    .mockClear()
    .mockImplementation(() => {
      // Avoid starting a live agent turn in prompt command tests.
    });
  return { context: { ...host.commandContext, hasUI: true, ui }, notify, sendUserMessage };
}

export async function interceptNextClientConnect(server: Server): Promise<() => void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
    this: Client,
    _transport,
    options,
  ) {
    connectSpy.mockRestore();
    return this.connect(clientTransport, options);
  });
  return () => {
    connectSpy.mockRestore();
  };
}

async function connectStateToServer(
  state: McpExtensionState,
  serverName: string,
  server: Server,
  definition: ServerDefinition,
): Promise<ServerConnection> {
  onTestFinished(async () => {
    await state.owner.stop();
    await state.manager.closeAll();
    await server.close();
  });
  const restore = await interceptNextClientConnect(server);
  try {
    const connection = await state.manager.connect(serverName, definition);
    updateServerMetadata(state, serverName);
    return connection;
  } finally {
    restore();
  }
}

export async function connectInMemory(
  serverName: string,
  server: Server,
  definition: ServerDefinition = UNUSED_HTTP_DEFINITION,
  overrides: Partial<McpExtensionState> = {},
): Promise<{ state: McpExtensionState; connection: ServerConnection }> {
  const state = createTestState({
    config: { settings: {}, mcpServers: { [serverName]: definition } },
    ...overrides,
  });
  const connection = await connectStateToServer(state, serverName, server, definition);
  return { state, connection };
}

export async function connectWithProductionRuntime(
  host: TestExtensionHost,
  serverName: string,
  server: Server,
  definition: ServerDefinition = UNUSED_HTTP_DEFINITION,
): Promise<{ state: McpExtensionState; connection: ServerConnection }> {
  const owner = createMcpRuntimeOwner();
  const state = createInitialState(host.api, host.context, owner, {
    config: { settings: {}, mcpServers: { [serverName]: definition } },
  });
  const connection = await connectStateToServer(state, serverName, server, definition);
  return { state, connection };
}

export async function readColdResourceList(
  serverName: string,
  definition: ServerDefinition,
): Promise<ProxyToolResult> {
  const cold = createTestState({
    config: { settings: {}, mcpServers: { [serverName]: definition } },
    metadataCacheEnabled: true,
  });
  onTestFinished(() => cold.owner.stop());
  registerServers(cold, [[serverName, definition]]);
  const connectSpy = vi.spyOn(cold.manager, "connect");
  const result = await executeResourceList(cold, { server: serverName });
  expect(connectSpy).not.toHaveBeenCalled();
  return result;
}
