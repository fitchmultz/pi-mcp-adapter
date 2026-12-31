import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createPromptCommand, parsePromptArgs, resolvePromptArgs } from "../../prompts.ts";
import { resolveCompletionTarget } from "../../prompt-completions.ts";
import { executeGetPrompt } from "../../prompt-tools.ts";
import { formatPromptContent, formatPromptResult } from "../../prompt-content.ts";
import { resolveCachedPrompts } from "../../prompt-catalog.ts";
import type { PromptMetadata } from "../../types.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import { createInMemoryPeer, defaultPeerReply, stdioDef } from "./fixtures/manager-peer.ts";

const protoPrompt: PromptMetadata = {
  serverName: "demo",
  originalName: "proto",
  commandName: "mcp__demo__proto",
  description: "Proto",
  arguments: [
    { name: "toString", required: true },
    { name: "__proto__", required: true },
  ],
};

describe("MCP prompt input and rendering", () => {
  it("requires own prototype-named arguments and delivers them over the MCP wire", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const capabilities = { prompts: {} };
    const requests: Record<string, unknown>[] = [];
    const peer = createInMemoryPeer(t, {
      onRequest(method, params) {
        if (method === "prompts/list") {
          return {
            prompts: [{ name: protoPrompt.originalName, arguments: protoPrompt.arguments }],
          };
        }
        if (method === "prompts/get") {
          requests.push(params);
        }
        return defaultPeerReply(method, capabilities);
      },
    });
    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    const state = createTestState({
      manager,
      config: { mcpServers: { demo: stdioDef } },
      promptMetadata: new Map([["demo", [protoPrompt]]]),
    });
    t.defer(() => state.owner.stop());

    const missing = await executeGetPrompt(state, { server: "demo", prompt: "proto", args: {} });
    expect(missing.details).toMatchObject({
      error: "missing_arguments",
      missingArguments: ["toString", "__proto__"],
    });
    expect(requests).toEqual([]);

    const args = { toString: "t-val", ["__proto__"]: "p-val" };
    const result = await executeGetPrompt(state, { server: "demo", prompt: "proto", args });
    expect(result.isError).toBeUndefined();
    expect(requests).toEqual([{ name: "proto", arguments: args }]);
  });

  it("handles prototype-key argument names across parse, resolve, and completions", () => {
    const metadata: PromptMetadata = {
      ...protoPrompt,
      arguments: [
        { name: "toString", required: true },
        { name: "constructor", required: true },
        { name: "__proto__", required: true },
      ],
    };

    const parsed = parsePromptArgs("__proto__=p toString=t constructor=c");
    expect(parsed.named).toEqual({ ["__proto__"]: "p", toString: "t", constructor: "c" });

    const resolved = resolvePromptArgs(metadata, parsed);
    assert.ok(resolved.args !== undefined);
    expect(Object.hasOwn(resolved.args, "__proto__")).toBe(true);
    expect(resolved.args["__proto__"]).toBe("p");

    const missing = resolvePromptArgs(metadata, { positional: [], named: {} });
    expect(missing.error).toContain("toString, constructor, __proto__");

    const target1 = resolveCompletionTarget(metadata, "first ");
    assert.ok(target1 !== null);
    expect(target1.name).toBe("constructor");
    expect(Object.hasOwn(target1.contextArgs, "toString")).toBe(true);
    expect(target1.contextArgs["toString"]).toBe("first");

    const target2 = resolveCompletionTarget(metadata, "first second ");
    assert.ok(target2 !== null);
    expect(target2.name).toBe("__proto__");
    expect(target2.contextArgs["constructor"]).toBe("second");
  });

  it("strips structural quotes in tokenizer while preserving escaped literal quotes", () => {
    const metadata: PromptMetadata = {
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [{ name: "topic", required: true }],
    };

    expect(parsePromptArgs('\\"hello\\"')).toEqual({
      positional: ['"hello"'],
      named: {},
    });
    expect(parsePromptArgs('topic=\\"hello\\"')).toEqual({
      positional: [],
      named: { topic: '"hello"' },
    });
    expect(parsePromptArgs('"say \\"hi\\""')).toEqual({
      positional: ['say "hi"'],
      named: {},
    });
    expect(parsePromptArgs('topic="  padded  "')).toEqual({
      positional: [],
      named: { topic: "  padded  " },
    });

    expect(resolveCompletionTarget(metadata, '\\"al')).toMatchObject({
      name: "topic",
      value: '"al',
      isNamed: false,
    });
    expect(resolveCompletionTarget(metadata, 'topic=\\"al')).toMatchObject({
      name: "topic",
      value: '"al',
      isNamed: true,
    });
    expect(resolveCompletionTarget(metadata, '"al')).toMatchObject({
      name: "topic",
      value: "al",
      isNamed: false,
    });
    expect(resolveCompletionTarget(metadata, 'topic="al')).toMatchObject({
      name: "topic",
      value: "al",
      isNamed: true,
    });
  });

  it("warns using a terminal-safe prompt name when the peer returns no usable text", async () => {
    const t = await connectionTestContext();
    const host = await createTestExtensionContext();
    t.defer(host.dispose);
    const manager = t.manager();
    const capabilities = { prompts: {} };
    const metadata = { ...protoPrompt, originalName: "\u001b[31mbrief\u001b[0m", arguments: [] };
    const peer = createInMemoryPeer(t, {
      onRequest(method) {
        if (method === "prompts/list") {
          return { prompts: [{ name: metadata.originalName, arguments: [] }] };
        }
        if (method === "prompts/get") {
          return { messages: [{ role: "user", content: { type: "text", text: "  \n\t  " } }] };
        }
        return defaultPeerReply(method, capabilities);
      },
    });
    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    const state = createTestState({
      manager,
      config: { mcpServers: { demo: stdioDef } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    t.defer(() => state.owner.stop());
    const notify = vi.fn<typeof host.commandContext.ui.notify>();
    const sendUserMessage = vi
      .spyOn(host.api, "sendUserMessage")
      .mockImplementation(() => undefined);

    await createPromptCommand(host.api, () => state, metadata).handler("", {
      ...host.commandContext,
      hasUI: true,
      ui: { ...host.commandContext.ui, notify },
    });

    expect(notify).toHaveBeenCalledWith('MCP prompt "brief" returned no text content.', "warning");
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("uses placeholders for blank images and embedded resources in both prompt renderers", () => {
    const result: Parameters<typeof formatPromptContent>[0] = {
      messages: [
        { role: "user", content: { type: "image", data: " ", mimeType: "image/png" } },
        {
          role: "user",
          content: {
            type: "resource",
            resource: { uri: "img://blank.png", mimeType: "image/png", blob: " " },
          },
        },
        {
          role: "user",
          content: { type: "resource", resource: { uri: "file:///blank.txt", text: " " } },
        },
      ],
    };
    const text =
      "[user] [image image/png]\n\n[user] [resource img://blank.png]\n\n[user] [resource file:///blank.txt]";
    expect(formatPromptContent(result)).toEqual([{ type: "text", text }]);
    expect(formatPromptResult(result)).toBe(text);
  });

  it("ignores cached prompts for prototype names absent from the configured server list", () => {
    expect(
      resolveCachedPrompts(
        { mcpServers: {} },
        {
          version: 1,
          servers: {
            toString: {
              configHash: "abc",
              tools: [],
              resources: [],
              prompts: [{ name: "stale" }],
              cachedAt: 1,
            },
          },
        },
      ),
    ).toEqual([]);
  });
});
