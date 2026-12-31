import { describe, expect, it } from "vitest";
import { getMissingConfiguredDirectToolServers } from "../../direct-tools.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import { buildToolMetadata } from "../../tool-metadata.ts";
import {
  formatPromptCommandName,
  formatToolName,
  resolveToolPrefix,
  type McpConfig,
  type ServerCacheEntry,
  type ServerEntry,
  type ToolPrefix,
} from "../../types.ts";
import { resolvePinnedTools } from "../fixtures/pinned-tools.ts";

describe("direct tool names", () => {
  it.each([
    { prefix: "server", expected: "demo_mcp_namespace_tool" },
    { prefix: "short", expected: "demo_namespace_tool" },
    { prefix: "none", expected: "namespace_tool" },
    { prefix: "mcp", expected: "mcp__demo_mcp__namespace_tool" },
  ] satisfies { prefix: ToolPrefix; expected: string }[])(
    "formats dotted tool names with $prefix",
    ({ prefix, expected }) => {
      expect(formatToolName("namespace.tool", "demo-mcp", prefix)).toBe(expected);
    },
  );

  it("gives long names distinct, provider-compatible aliases", () => {
    const prefix = resolveToolPrefix();
    const first = formatToolName(`a${"x".repeat(80)}_one`, "demo", prefix);
    const second = formatToolName(`a${"x".repeat(80)}_two`, "demo", prefix);
    expect(first).toMatch(/^mcp__demo__[A-Za-z0-9_-]+$/);
    expect(first.length).toBeLessThanOrEqual(64);
    expect(second.length).toBeLessThanOrEqual(64);
    expect(second).not.toBe(first);
    expect(formatPromptCommandName("daily-brief", "demo", prefix)).toBe("mcp__demo__daily-brief");
  });

  it("honors a server prefix override without changing the name sent to MCP", () => {
    const { metadata } = buildToolMetadata({
      tools: [{ name: "namespace.tool", inputSchema: { type: "object" } }],
      resources: [],
      definition: { toolPrefix: "none" },
      serverName: "demo",
      prefix: "server",
    });
    expect(metadata).toEqual([
      expect.objectContaining({ name: "namespace_tool", originalName: "namespace.tool" }),
    ]);
  });
});

describe("direct tools from cached catalogs", () => {
  it.each([
    {
      prefix: "none",
      definition: { toolPrefix: "server", excludeTools: ["demo_get_screenshot"] },
      expected: ["demo_get_nodes", "demo_get_nodes_secret"],
    },
    {
      prefix: "server",
      definition: {
        includeTools: ["get_node*", "demo_read_guide"],
        excludeTools: ["get_nodes_secret"],
      },
      expected: ["demo_get_nodes"],
    },
    {
      prefix: "mcp",
      definition: { excludeTools: ["mcp__demo__get_screenshot"] },
      expected: ["mcp__demo__get_nodes", "mcp__demo__get_nodes_secret"],
    },
    {
      prefix: "none",
      definition: { excludeTools: ["get_screenshot"] },
      expected: ["get_nodes", "get_nodes_secret"],
    },
  ] satisfies { prefix: ToolPrefix; definition: ServerEntry; expected: string[] }[])(
    "applies $definition to pinned tools with $prefix prefix",
    async ({ prefix, definition, expected }) => {
      const server = { ...definition, command: "demo", directTools: true };
      const entry: ServerCacheEntry = {
        configHash: computeServerHash(server),
        cachedAt: Date.now(),
        tools: ["get_screenshot", "get_nodes", "get_nodes_secret"].map((name) => ({
          name,
          inputSchema: { type: "object" },
        })),
        resources: [{ name: "guide", uri: "docs://guide" }],
      };
      const specs = await resolvePinnedTools(
        { mcpServers: { demo: server } },
        { version: 2, servers: { demo: entry } },
        prefix,
      );
      expect(specs.map((spec) => spec.prefixedName)).toEqual(expected);
    },
  );

  it("includes env-selected servers without config-level direct tool settings", () => {
    const config = {
      mcpServers: {
        selected: { command: "selected-server" },
        cached: { command: "cached-server" },
        other: { command: "other-server" },
        disabled: { command: "disabled-server", disabled: true },
      },
    } satisfies McpConfig;
    const cache = {
      version: 1,
      servers: {
        cached: {
          configHash: computeServerHash(config.mcpServers.cached),
          cachedAt: Date.now(),
          tools: [],
          resources: [],
        },
      },
    };

    expect(
      getMissingConfiguredDirectToolServers(config, cache, [
        "selected/search",
        "cached",
        "disabled",
      ]),
    ).toEqual(["selected"]);
  });
});
