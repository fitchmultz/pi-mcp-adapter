import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE as RESOURCE_MIME_TYPE_OFFICIAL } from "@modelcontextprotocol/ext-apps/app-bridge";
import { resolvePinnedTools } from "./fixtures/pinned-tools.ts";
import { createTestState } from "./test-state.ts";
import {
  computeServerHash,
  reconstructToolMetadata,
  serializeResources,
  serializeTools,
} from "../metadata-cache.ts";
import { isCacheEntry } from "../metadata-cache-format.ts";
import { rankToolMatches } from "../search-ranking.ts";
import { buildToolMetadata, findToolByName } from "../tool-metadata.ts";
import { RESOURCE_MIME_TYPE } from "../ui-resource-handler.ts";
import type { McpTool, ServerCacheEntry, ServerEntry } from "../types.ts";

function cacheEntry(tools: McpTool[], definition: ServerEntry = {}): ServerCacheEntry {
  return {
    configHash: computeServerHash(definition),
    cachedAt: Date.now(),
    tools: serializeTools(tools),
    resources: [],
  };
}

const descriptor = {
  name: "list_issues",
  title: "Browse issues",
  description: "List issues in the workspace",
  inputSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object" as const,
    title: "Issue filters",
    properties: {
      query: {
        type: "string",
        description: "Search issue title or description",
        minLength: 2,
        maxLength: 100,
        pattern: "\\S",
        default: "open",
      },
      state: { $ref: "#/$defs/state" },
      limit: { type: "integer", minimum: 1, maximum: 250 },
    },
    $defs: { state: { enum: ["backlog", "triage"] } },
    required: ["query"],
    additionalProperties: { type: "string" },
    allOf: [
      {
        if: { required: ["state"] },
        // oxlint-disable-next-line unicorn/no-thenable -- QX-7001: JSON Schema conditional keyword, not a Promise thenable.
        then: { required: ["limit"] },
      },
    ],
  },
  outputSchema: {
    type: "object" as const,
    properties: { issues: { type: "array", items: { type: "string" }, minItems: 0 } },
    required: ["issues"],
    additionalProperties: false,
  },
  annotations: { title: "Issue listing", readOnlyHint: true, idempotentHint: true },
  icons: [{ src: "https://example.test/icon.png", mimeType: "image/png" }],
  _meta: {
    ui: {
      resourceUri: "ui://issues",
      visibility: ["model", "app"],
      "pi-mcp-adapter.streamMode": "stream-first",
    },
    "example/guidance": { preserve: true },
  },
};

describe("canonical tool catalog", () => {
  it("matches the official UI resource MIME type", () =>
    expect(RESOURCE_MIME_TYPE).toBe(RESOURCE_MIME_TYPE_OFFICIAL));

  it("keeps colliding tool and resource identities callable in live and cached catalogs", () => {
    const entry = {
      ...cacheEntry([
        { name: "find.item", inputSchema: { type: "object" } },
        { name: "find_item", inputSchema: { type: "object" } },
        { name: "read_guide", inputSchema: { type: "object" } },
      ]),
      resources: [
        { name: "Guide", uri: "docs://one" },
        { name: "Guide", uri: "docs://two" },
        { name: "Only", uri: "docs://three" },
      ],
    };
    const live = buildToolMetadata({
      tools: entry.tools,
      resources: entry.resources,
      definition: {},
      serverName: "demo",
      prefix: "server",
    }).metadata;
    const cached = reconstructToolMetadata("demo", entry, "server", {});
    expect(cached).toEqual(live);
    expect(live.map(({ originalName, resourceUri }) => resourceUri ?? originalName)).toEqual([
      "find.item",
      "find_item",
      "read_guide",
      "docs://one",
      "docs://two",
      "docs://three",
    ]);
    expect(new Set(live.map(({ name }) => name)).size).toBe(6);
    for (const tool of live) {
      expect(findToolByName(cached, tool.name)).toMatchObject({
        originalName: tool.originalName,
        name: tool.name,
      });
    }
    expect(findToolByName(cached, "demo_find_item")).toBeUndefined();
    expect(findToolByName(cached, "demo_read_guide")?.originalName).toBe("read_guide");
  });

  it("preserves complete raw descriptors through cache, live metadata and direct selection", async () => {
    const definition: ServerEntry = { directTools: true };
    const entry = cacheEntry([descriptor], definition);
    expect(entry.tools).toEqual([descriptor]);
    expect(entry.tools[0]).not.toHaveProperty("uiResourceUri");
    const stored: unknown = JSON.parse(JSON.stringify(entry));
    assert.ok(isCacheEntry(stored));
    const live = buildToolMetadata({
      tools: [descriptor],
      resources: [],
      definition,
      serverName: "linear",
      prefix: "server",
    }).metadata;
    const cached = reconstructToolMetadata("linear", stored, "server", definition);
    expect(cached).toEqual(live);
    expect(live[0]).toMatchObject({
      ...descriptor,
      name: "linear_list_issues",
      originalName: "list_issues",
      uiResourceUri: "ui://issues",
      uiVisibility: ["model", "app"],
      uiStreamMode: "stream-first",
    });
    const direct = await resolvePinnedTools(
      { mcpServers: { linear: definition } },
      { version: 2, servers: { linear: stored } },
      "server",
    );
    expect(direct).toMatchObject([
      {
        serverName: "linear",
        originalName: "list_issues",
        prefixedName: "linear_list_issues",
        inputSchema: descriptor.inputSchema,
        outputSchema: descriptor.outputSchema,
      },
    ]);
  });

  it("applies visibility and configured filters identically to live, cached and pinned tools", async () => {
    const tools = [
      { name: "visible", inputSchema: { type: "object" as const } },
      {
        name: "app_only",
        inputSchema: { type: "object" as const },
        _meta: { ui: { visibility: ["app"] } },
      },
      {
        name: "invalid",
        inputSchema: { type: "object" as const },
        _meta: { ui: { visibility: ["model", "unknown"] } },
      },
      {
        name: "empty",
        inputSchema: { type: "object" as const },
        _meta: { ui: { visibility: [] } },
      },
      {
        name: "malformed",
        inputSchema: { type: "object" as const },
        _meta: { ui: { visibility: "model" } },
      },
      {
        name: "both",
        inputSchema: { type: "object" as const },
        _meta: { ui: { visibility: ["model", "app"] } },
      },
      { name: "excluded", inputSchema: { type: "object" as const } },
    ];
    const definition = { directTools: true, includeTools: ["demo_*"], excludeTools: ["excluded"] };
    const entry = cacheEntry(tools, definition);
    const live = buildToolMetadata({
      tools,
      resources: [],
      definition,
      serverName: "demo",
      prefix: "server",
    }).metadata;
    expect(live.map((tool) => tool.originalName)).toEqual(["visible", "both"]);
    expect(reconstructToolMetadata("demo", entry, "server", definition)).toEqual(live);
    const state = createTestState({
      config: { mcpServers: { demo: definition } },
      toolMetadata: new Map([["demo", live]]),
    });
    expect(rankToolMatches(state, "app only invalid empty malformed")).toEqual([]);
    const config = { mcpServers: { demo: definition } };
    const cache = { version: 2 as const, servers: { demo: entry } };
    expect(
      (await resolvePinnedTools(config, cache, "server")).map((tool) => tool.originalName),
    ).toEqual(["visible", "both"]);
    expect(await resolvePinnedTools(config, cache, "server", ["demo/app_only"])).toEqual([]);
    const noAutomaticPins = { mcpServers: { demo: { ...definition, directTools: false } } };
    expect(
      await resolvePinnedTools(noAutomaticPins, cache, "server", ["demo/visible"]),
    ).toMatchObject([{ originalName: "visible" }]);
  });

  it("keeps resource aliases readable outside tool filters and excludes ui:// app resources", async () => {
    const definition = {
      directTools: true,
      includeTools: ["get_guide"],
      excludeTools: ["read_secret"],
    };
    const resources = [
      {
        name: "guide",
        title: "Guide",
        uri: "docs://guide",
        mimeType: "text/plain",
        _meta: { source: "docs" },
      },
      { name: "secret", uri: "docs://secret" },
      { name: "app_bundle", uri: "ui://demo/app.html" },
    ];
    const entry = {
      ...cacheEntry([{ name: "get_guide", inputSchema: { type: "object" } }], definition),
      resources: serializeResources(resources),
    };
    expect(entry.resources).toEqual(resources);
    const reconstructed = reconstructToolMetadata("demo", entry, "server", definition);
    expect(
      reconstructed
        .filter((tool) => tool.resourceUri !== undefined)
        .map((tool) => tool.resourceUri),
    ).toEqual(["docs://guide", "docs://secret"]);
    expect(
      reconstructed.find((tool) => tool.resourceUri === "docs://guide")?.resourceDescriptor,
    ).toEqual(resources[0]);
    const live = buildToolMetadata({
      tools: entry.tools,
      resources,
      definition,
      serverName: "demo",
      prefix: "server",
    });
    expect(reconstructed).toEqual(live.metadata);
    expect(
      (
        await resolvePinnedTools(
          { mcpServers: { demo: definition } },
          { version: 2, servers: { demo: entry } },
          "server",
        )
      ).map((tool) => tool.originalName),
    ).toEqual(["get_guide"]);
    expect(
      await resolvePinnedTools(
        { mcpServers: { demo: definition } },
        { version: 2, servers: { demo: entry } },
        "server",
        ["demo/read_guide"],
      ),
    ).toEqual([]);
  });

  it("finds issue listing from parameter guidance without changing exact identity lookup", () => {
    const metadata = buildToolMetadata({
      tools: [
        descriptor,
        { name: "get_issue", description: "Get an issue", inputSchema: { type: "object" } },
      ],
      resources: [],
      definition: {},
      serverName: "linear",
      prefix: "server",
    }).metadata;
    const state = createTestState({
      config: { mcpServers: { linear: {} } },
      toolMetadata: new Map([["linear", metadata]]),
    });
    expect(rankToolMatches(state, "search issues", "linear")[0]?.tool.originalName).toBe(
      "list_issues",
    );
    expect(
      rankToolMatches(state, "triage", "linear").map((match) => match.tool.originalName),
    ).toEqual(["list_issues"]);
    expect(findToolByName(metadata, "linear_list_issues")?.originalName).toBe("list_issues");
    expect(findToolByName(metadata, "linear_list_issuse")).toBeUndefined();
    expect(findToolByName(metadata, "search issues")).toBeUndefined();
  });
});
