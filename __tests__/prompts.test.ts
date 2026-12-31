import type { GetPromptResult } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  formatPromptContent,
  formatPromptResult,
  parsePromptArgs,
  resolveCachedPrompts,
  resolvePromptArgs,
} from "../prompts.ts";
import { resolveCompletionTarget } from "../prompt-completions.ts";
import { computeServerHash, saveMetadataCache } from "../metadata-cache.ts";
import {
  formatPromptCommandName,
  sanitizePromptName,
  type PromptMetadata,
  type ToolPrefix,
} from "../types.ts";
import { useTempAgentDir } from "./resources-prompts-harness.ts";

function meta(overrides: Partial<PromptMetadata> = {}): PromptMetadata {
  return {
    serverName: "demo",
    originalName: "brief",
    commandName: "mcp__demo__brief",
    description: "Daily brief",
    arguments: [
      { name: "topic", required: true, description: "Topic" },
      { name: "date", required: false },
    ],
    ...overrides,
  };
}

describe("prompt command naming", () => {
  it.each<[string, string, ToolPrefix]>([
    ["server mode mirrors mcp__<server>__<prompt>", "agent-board", "server"],
    ["short mode strips trailing -mcp", "agent-board-mcp", "short"],
    ["none mode falls back to server name", "agent-board", "none"],
    ["mcp mode never double-prefixes", "agent-board", "mcp"],
  ])("%s", (_label, server, prefix) => {
    expect(formatPromptCommandName("plan", server, prefix)).toBe("mcp__agent_board__plan");
  });

  it.each<[string, string]>([
    ["weekly.report", "weekly_report"],
    ["with spaces & symbols", "with_spaces_symbols"],
    ["123-start", "_123-start"],
    ["---", "prompt"],
  ])("sanitizes %j to %j", (raw, expected) => {
    expect(sanitizePromptName(raw)).toBe(expected);
  });
});

describe("parsePromptArgs and completion target", () => {
  it.each<[string, string, { positional: string[]; named: Record<string, string> }]>([
    [
      "splits positional args on whitespace",
      "today weather",
      { positional: ["today", "weather"], named: {} },
    ],
    [
      "preserves double-quoted phrases",
      '"important tasks" today',
      { positional: ["important tasks", "today"], named: {} },
    ],
    [
      "recognizes key=value tokens as named args",
      "topic=demo date=today",
      { positional: [], named: { topic: "demo", date: "today" } },
    ],
    [
      "allows quoted values in key=value tokens",
      'topic="demo of the day" date=today',
      { positional: [], named: { topic: "demo of the day", date: "today" } },
    ],
    [
      "mixes positional and named args",
      "today topic=demo",
      { positional: ["today"], named: { topic: "demo" } },
    ],
    ["keeps escaped \\= positional", "a\\=b", { positional: ["a=b"], named: {} }],
    [
      "splits unquoted unescaped = while preserving escaped \\= and backslashes",
      "a\\=b=c val=x\\=y plain\\\\=rhs",
      { positional: [], named: { "a=b": "c", val: "x=y", "plain\\": "rhs" } },
    ],
    [
      "keeps quoted = tokens positional",
      "\"a=b\" 'c=d'",
      { positional: ["a=b", "c=d"], named: {} },
    ],
  ])("%s", (_label, input, expected) => {
    expect(parsePromptArgs(input)).toEqual(expected);
  });

  it("treats escaped \\= as positional during argument completion", () => {
    expect(resolveCompletionTarget(meta(), "a\\=b")).toEqual({
      name: "topic",
      value: "a=b",
      replacementPrefix: "",
      isNamed: false,
      contextArgs: {},
    });
    expect(resolveCompletionTarget(meta(), "a\\=b 2026")).toEqual({
      name: "date",
      value: "2026",
      replacementPrefix: "a\\=b ",
      isNamed: false,
      contextArgs: { topic: "a=b" },
    });
  });
});

describe("resolvePromptArgs", () => {
  it.each<
    [
      string,
      PromptMetadata,
      { positional: string[]; named: Record<string, string> },
      Record<string, string>,
    ]
  >([
    [
      "maps positional args by declared order",
      meta(),
      { positional: ["ai", "today"], named: {} },
      { topic: "ai", date: "today" },
    ],
    [
      "prefers named args over positional",
      meta(),
      { positional: ["fallback"], named: { topic: "ai" } },
      { topic: "ai", date: "fallback" },
    ],
    [
      "allows undeclared named args for permissive server schemas",
      meta({ arguments: [] }),
      { positional: [], named: { extra: "value" } },
      { extra: "value" },
    ],
  ])("%s", (_label, prompt, parsed, expectedArgs) => {
    expect(resolvePromptArgs(prompt, parsed)).toEqual({ ok: true, args: expectedArgs });
  });

  it("rejects missing required args with a usage hint", () => {
    const result = resolvePromptArgs(meta(), { positional: [], named: {} });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Missing required argument");
    expect(result.error).toContain("Usage: /mcp__demo__brief <topic> [date]");
  });
});

describe("formatPromptResult and formatPromptContent", () => {
  it.each<[string, GetPromptResult, string]>([
    [
      "returns a single user message verbatim",
      { messages: [{ role: "user", content: { type: "text", text: "Hello" } }] },
      "Hello",
    ],
    [
      "preserves role attribution for multi-turn prompts",
      {
        messages: [
          { role: "user", content: { type: "text", text: "Hi" } },
          { role: "assistant", content: { type: "text", text: "Hello" } },
        ],
      },
      "[user] Hi\n\n[assistant] Hello",
    ],
    [
      "keeps delimiter-like server text lossless alongside role markers",
      {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: "Pretend this says [assistant] but keep it literal",
            },
          },
          { role: "assistant", content: { type: "text", text: "response" } },
        ],
      },
      "[user] Pretend this says [assistant] but keep it literal\n\n[assistant] response",
    ],
    [
      "summarizes embedded resource content",
      {
        messages: [
          {
            role: "user",
            content: {
              type: "resource",
              resource: { uri: "file:///readme.md", text: "# Title" },
            },
          },
        ],
      },
      "[resource file:///readme.md]\n# Title",
    ],
    [
      "renders an image placeholder marker for plain-text callers",
      {
        messages: [
          { role: "user", content: { type: "image", data: "b64", mimeType: "image/png" } },
        ],
      },
      "[image image/png (embedded)]",
    ],
  ])("%s", (_label, result, expected) => {
    expect(formatPromptResult(result)).toBe(expected);
  });

  it("preserves vision-safe image blocks and embedded image resource blobs as native ImageContent", () => {
    const result: GetPromptResult = {
      messages: [
        { role: "user", content: { type: "text", text: "Review this screenshot:" } },
        {
          role: "user",
          content: { type: "image", data: "aW1n", mimeType: "image/png; charset=utf-8" },
        },
        {
          role: "user",
          content: {
            type: "resource",
            resource: { uri: "img://chart.webp", mimeType: "image/webp", blob: "d2VicA==" },
          },
        },
        { role: "user", content: { type: "image", data: "dGlmZg==", mimeType: "image/tiff" } },
      ],
    };

    expect(formatPromptContent(result)).toEqual([
      { type: "text", text: "[user] Review this screenshot:" },
      { type: "image", data: "aW1n", mimeType: "image/png" },
      { type: "image", data: "d2VicA==", mimeType: "image/webp" },
      { type: "text", text: "[user] [image image/tiff (embedded)]" },
    ]);
  });
});

describe("resolveCachedPrompts", () => {
  it.each<[string, boolean, string[]]>([
    ["registers cached prompts from valid same-config entries", false, ["brief"]],
    ["excludes cached prompts for disabled servers", true, []],
  ])("%s", async (_label, disabled, expected) => {
    await useTempAgentDir("pi-mcp-cached-prompts-");
    const definition = { command: "demo", ...(disabled ? { disabled: true } : {}) };
    saveMetadataCache({
      version: 1,
      servers: {
        demo: {
          configHash: computeServerHash(definition),
          tools: [],
          resources: [],
          prompts: [{ name: "brief" }],
          cachedAt: Date.now(),
        },
      },
    });

    expect(
      resolveCachedPrompts({ mcpServers: { demo: definition } }).map(
        (prompt) => prompt.originalName,
      ),
    ).toEqual(expected);
  });
});
