import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import { createCommandHost, type TestExtensionHost } from "./resources-prompts-harness.ts";
import { McpServerManager } from "../server-manager.ts";
import { createPromptCommand } from "../prompts.ts";
import { reconstructPromptMetadata } from "../metadata-cache.ts";
import type { McpExtensionState } from "../state.ts";
import { formatPromptCommandName, type PromptMetadata } from "../types.ts";

const promptsFixture = fileURLToPath(new URL("./fixtures/prompts-server.mjs", import.meta.url));
const elicitationFixture = fileURLToPath(
  new URL("./runtime/fixtures/elicitation-server.mjs", import.meta.url),
);
const definition = { command: process.execPath, args: [promptsFixture] };

function createManagedServer(): McpServerManager {
  const manager = new McpServerManager();
  onTestFinished(() => manager.closeAll());
  return manager;
}

function buildPromptMetadata(manager: McpServerManager): PromptMetadata[] {
  const conn = manager.getConnection("real");
  assert.ok(conn, "expected connected prompt server");
  return reconstructPromptMetadata("real", conn.prompts, "server");
}

function findPrompt(metadata: PromptMetadata[], name: string): PromptMetadata {
  const prompt = metadata.find((entry) => entry.originalName === name);
  assert.ok(prompt, `expected prompt ${name}`);
  return prompt;
}

function buildState(
  manager: McpServerManager,
  promptMetadata: PromptMetadata[],
): McpExtensionState {
  const state = createTestState({
    manager,
    config: { mcpServers: { real: definition } },
    promptMetadata: new Map([["real", promptMetadata]]),
  });
  onTestFinished(() => state.owner.stop());
  return state;
}

describe("prompts with the real stdio MCP SDK", () => {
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

  it("discovers advertised prompts and dispatches positional, named, and multi-turn prompts", async () => {
    const manager = createManagedServer();
    await manager.connect("real", definition);
    const metadata = buildPromptMetadata(manager);

    expect(metadata.map((p) => p.commandName).sort((a, b) => a.localeCompare(b))).toEqual(
      [
        formatPromptCommandName("brief", "real", "server"),
        formatPromptCommandName("haiku", "real", "server"),
      ].sort((a, b) => a.localeCompare(b)),
    );

    const brief = findPrompt(metadata, "brief");
    const haiku = findPrompt(metadata, "haiku");
    expect(brief.arguments).toHaveLength(2);
    expect(brief.arguments[0]).toMatchObject({ name: "topic", required: true });

    const state = buildState(manager, metadata);

    const positionalHost = createCommandHost(host);
    await createPromptCommand(host.api, () => state, brief).handler("mcp", positionalHost.context);
    expect(positionalHost.sendUserMessage).toHaveBeenCalledWith(
      "Give me the brief on mcp for today.",
    );

    const namedHost = createCommandHost(host);
    await createPromptCommand(host.api, () => state, brief).handler(
      'topic="model context protocol" date=2026-01-01',
      namedHost.context,
    );
    expect(namedHost.sendUserMessage).toHaveBeenCalledWith(
      "Give me the brief on model context protocol for 2026-01-01.",
    );

    const multiTurnHost = createCommandHost(host);
    await createPromptCommand(host.api, () => state, haiku).handler("", multiTurnHost.context);
    const sent = multiTurnHost.sendUserMessage.mock.calls[0]?.[0];
    assert.equal(typeof sent, "string");
    expect(sent).toContain("[user] Write a haiku about MCP.");
    expect(sent).toContain("[assistant] Bridges of context…");
  });

  it.each<{
    label: string;
    promptName: string;
    cachedArgs: PromptMetadata["arguments"];
    input: string;
    expectedText: string;
  }>([
    {
      label: "resolves positional arguments after lazy discovery replaces cached argument names",
      promptName: "brief",
      cachedArgs: [{ name: "oldTopic", required: true }],
      input: "mcp",
      expectedText: "Give me the brief on mcp for today.",
    },
    {
      label: "does not reject arguments using obsolete cached requirements before discovery",
      promptName: "haiku",
      cachedArgs: [{ name: "obsolete", required: true }],
      input: "",
      expectedText: "Write a haiku",
    },
  ])("$label", async ({ promptName, cachedArgs, input, expectedText }) => {
    const manager = createManagedServer();
    const cached: PromptMetadata = {
      serverName: "real",
      originalName: promptName,
      commandName: formatPromptCommandName(promptName, "real", "server"),
      description: `Cached ${promptName}`,
      arguments: cachedArgs,
    };
    const state = buildState(manager, [cached]);
    const cmdHost = createCommandHost(host);

    await createPromptCommand(host.api, () => state, cached).handler(input, cmdHost.context);

    expect(cmdHost.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining(expectedText));
    expect(cmdHost.notify).not.toHaveBeenCalled();
  });

  it("surfaces prompt server errors as a notify, not a user message", async () => {
    const manager = createManagedServer();
    await manager.connect("real", definition);
    const metadata = buildPromptMetadata(manager);
    const brief = findPrompt(metadata, "brief");
    const state = buildState(manager, metadata);
    const getPrompt = vi.spyOn(manager, "getPrompt");
    const cmdHost = createCommandHost(host);

    await createPromptCommand(host.api, () => state, brief).handler(
      "server-error",
      cmdHost.context,
    );

    expect(getPrompt).toHaveBeenCalledWith(
      "real",
      "brief",
      { topic: "server-error" },
      state.owner.signal,
    );
    expect(cmdHost.sendUserMessage).not.toHaveBeenCalled();
    expect(cmdHost.notify).toHaveBeenCalledWith(
      expect.stringContaining('MCP prompt "brief" failed:'),
      "error",
    );
    expect(cmdHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("Prompt backend unavailable"),
      "error",
    );
  });

  it("returns an empty prompt list for servers that omit the prompts capability", async () => {
    const manager = createManagedServer();
    await manager.connect("elicit", { command: process.execPath, args: [elicitationFixture] });

    const connection = manager.getConnection("elicit");
    assert.ok(connection, "expected connected server");
    expect(connection.prompts).toEqual([]);
  });
});
