import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestExtensionContext } from "./test-extension-context.ts";
import {
  connectInMemory,
  createCommandHost,
  createInMemoryServer,
  PNG_BASE64,
  textOf,
  useTempAgentDir,
  type TestExtensionHost,
} from "./resources-prompts-harness.ts";
import { executeGetPrompt, executePromptList } from "../prompt-tools.ts";
import { createPromptCommand } from "../prompts.ts";
import { showPrompts } from "../commands.ts";
import { updateMetadataCache } from "../init-metadata.ts";
import { computeServerHash, loadMetadataCache, saveMetadataCache } from "../metadata-cache.ts";
import type { PromptMetadata, ServerDefinition } from "../types.ts";

describe("prompt gateway actions and slash-command boundaries", () => {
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

  it("exposes prompts and get-prompt gateway actions with native images and outputGuard", async () => {
    const server = createInMemoryServer("prompts-gateway", { prompts: {} }, (s) => {
      s.setRequestHandler("prompts/list", () => ({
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
      s.setRequestHandler("prompts/get", ({ params }) => {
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
    });

    const outDir = mkdtempSync(join(tmpdir(), "mcp-210-prompt-guard-"));
    onTestFinished(() => rmSync(outDir, { recursive: true, force: true }));
    const { state } = await connectInMemory("board", server, undefined, {
      outputDirectory: outDir,
    });
    state.config.mcpServers["lazy"] = { command: "never-started" };
    state.config.mcpServers["off"] = { command: "disabled", disabled: true };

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

    state.config.settings = { outputGuard: { maxBytes: 120, maxLines: 5 } };
    const huge = await executeGetPrompt(state, { server: "board", prompt: "huge" });
    expect(huge.details["outputGuard"]).toBeDefined();
    expect(textOf(huge)).toContain("truncated");
  });

  it("enforces slash-command argument validation, native image delivery, and empty-prompt warnings", async () => {
    let getPromptCalls = 0;
    const server = createInMemoryServer("slash-prompts", { prompts: {} }, (s) => {
      s.setRequestHandler("prompts/list", () => ({
        prompts: [
          { name: "brief", arguments: [{ name: "topic", required: true }] },
          { name: "diagram", arguments: [] },
          { name: "empty", arguments: [] },
        ],
      }));
      s.setRequestHandler("prompts/get", ({ params }) => {
        getPromptCalls += 1;
        if (params.name === "diagram") {
          return {
            messages: [
              { role: "user", content: { type: "text", text: "Inspect this diagram" } },
              { role: "user", content: { type: "image", data: PNG_BASE64, mimeType: "image/png" } },
            ],
          };
        }
        return { messages: [] };
      });
    });

    const { state } = await connectInMemory("demo", server);
    const byName = (name: string): PromptMetadata => {
      const found = state.promptMetadata
        .get("demo")
        ?.find((prompt) => prompt.originalName === name);
      assert.ok(found);
      return found;
    };

    const missingHost = createCommandHost(host);
    await createPromptCommand(host.api, () => state, byName("brief")).handler(
      "",
      missingHost.context,
    );
    expect(getPromptCalls).toBe(0);
    expect(missingHost.sendUserMessage).not.toHaveBeenCalled();
    expect(missingHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("Missing required argument"),
      "error",
    );

    const imageHost = createCommandHost(host);
    await createPromptCommand(host.api, () => state, byName("diagram")).handler(
      "",
      imageHost.context,
    );
    expect(imageHost.sendUserMessage).toHaveBeenCalledWith([
      { type: "text", text: "[user] Inspect this diagram" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ]);

    const emptyHost = createCommandHost(host);
    await createPromptCommand(host.api, () => state, byName("empty")).handler(
      "",
      emptyHost.context,
    );
    expect(emptyHost.sendUserMessage).not.toHaveBeenCalled();
    expect(emptyHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("no text content"),
      "warning",
    );
  });

  it("fails closed when live discovery removes a cached prompt and retains cache on prompts/list failure", async () => {
    useTempAgentDir("pi-mcp-prompt-regression-");

    // Live discovery with no prompts fails closed for stale cached slash commands.
    const toolsOnlyServer = createInMemoryServer("tools-only", {}, () => {});
    const { state: removedState } = await connectInMemory("demo", toolsOnlyServer);
    const getPromptSpy = vi.spyOn(removedState.manager, "getPrompt");
    const removedHost = createCommandHost(host);
    const staleMeta: PromptMetadata = {
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [],
    };
    await createPromptCommand(host.api, () => removedState, staleMeta).handler(
      "",
      removedHost.context,
    );
    expect(getPromptSpy).not.toHaveBeenCalled();
    expect(removedHost.sendUserMessage).not.toHaveBeenCalled();
    expect(removedHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("no longer advertised"),
      "error",
    );

    // Advertised prompts/list failure retains same-config cached prompts and surfaces in /mcp prompts.
    const failingDef: ServerDefinition = {
      url: "https://failing-prompts.invalid/mcp",
      auth: false,
    };
    saveMetadataCache({
      version: 1,
      servers: {
        failing: {
          configHash: computeServerHash(failingDef),
          tools: [],
          resources: [],
          prompts: [{ name: "brief", description: "cached" }],
          cachedAt: Date.now(),
        },
      },
    });
    const failingServer = createInMemoryServer("failing-prompts", { prompts: {} }, (s) => {
      s.setRequestHandler("prompts/list", () => {
        throw new Error("Prompt discovery unavailable");
      });
    });
    const { state: failingState, connection } = await connectInMemory(
      "failing",
      failingServer,
      failingDef,
      { metadataCacheEnabled: true },
    );
    expect(connection.promptDiscoveryFailed).toBe(true);

    updateMetadataCache(failingState, "failing");
    expect(loadMetadataCache()?.servers["failing"]?.prompts).toEqual([
      { name: "brief", description: "cached" },
    ]);

    const promptsHost = createCommandHost(host);
    await showPrompts(failingState, promptsHost.context);
    expect(promptsHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("Prompt discovery failed for: failing"),
      "info",
    );
  });
});
