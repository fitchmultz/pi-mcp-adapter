import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { McpConfig } from "../types.ts";
import {
  cache,
  config,
  definition,
  host,
  loaderFor,
  requireEntry,
  schema,
  tool,
  unpinned,
} from "./tool-loader-fixture.ts";

describe("MCP catalog registration", () => {
  it("registers pins as active direct tools and the rest of the catalog deferred", async () => {
    const h = await host();
    const loader = loaderFor(h);
    const gatewayPins: string[][] = [];
    const pins = loader.sync(config, cache(), undefined, (registeredPins) => {
      gatewayPins.push([...registeredPins.keys()]);
    });
    expect(pins.map((spec) => spec.prefixedName)).toEqual(["mcp__demo__pinned"]);
    expect(gatewayPins).toEqual([["demo"]]);
    expect(h.definitions.size).toBe(3);
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }, { name: "mcp__demo__pinned" }]);
    expect(definition(h, "mcp__demo__pinned")).not.toHaveProperty("exposure");
    const search = definition(h, "mcp__demo__search");
    expect(search.exposure).toBe("deferred");
    expect(search.parameters).toEqual(schema);
    expect(search.namespace).toEqual({ name: "mcp_demo", aliases: ["demo"] });
    expect(search).not.toHaveProperty("promptSnippet");
    expect(search).not.toHaveProperty("promptGuidelines");
    expect(definition(h, "mcp__other__search").exposure).toBe("deferred");
  });

  it("isolates published parameter and result schemas from mutable catalog descriptors", async () => {
    const h = await host();
    const loader = loaderFor(h);
    const entries = cache();
    const inputSchema = { ...structuredClone(schema), "~unsafe": "server value" };
    const outputSchema = { type: "object" as const, properties: { count: { type: "number" } } };
    requireEntry(entries, "other").tools = [{ name: "search", inputSchema, outputSchema }];
    loader.sync(config, entries);
    inputSchema.properties.query.enum.push("third");
    outputSchema.properties.count.type = "string";
    const published = definition(h, "mcp__other__search");
    expect(published.parameters).toEqual(schema);
    expect(published.outputSchema).toMatchObject({
      properties: { structuredContent: { properties: { count: { type: "number" } } } },
    });
  });

  it("registers guarded tools as sequential for Pi", async () => {
    const guardedHost = await host();
    const guarded = loaderFor(guardedHost, {
      async beforeExecute() {
        /* Gate intentionally allows the call; registration must still be sequential. */
      },
    });
    guarded.sync(config, cache());
    expect(definition(guardedHost, "mcp__demo__search").executionMode).toBe("sequential");
  });

  it("attaches CallToolResult outputSchema without codemode description boilerplate and forwards server description", async () => {
    const h = await host();
    const loader = loaderFor(h);
    const entries = cache();
    const other = requireEntry(entries, "other");
    other.tools = [{ name: "raw-search", description: "Raw search", inputSchema: schema }];
    const withDescription: McpConfig = {
      mcpServers: {
        ...config.mcpServers,
        other: { ...config.mcpServers["other"], description: "Other knowledge base" },
      },
    };
    loader.sync(withDescription, entries);

    expect(definition(h, "mcp__demo__search").description).toBe("search");
    const unstructured = definition(h, "mcp__other__raw-search");
    expect(unstructured.description).toBe("Raw search");
    expect(unstructured.outputSchema).toMatchObject({
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "array" },
        structuredContent: {},
        isError: { type: "boolean" },
      },
    });
    expect(unstructured.namespace).toEqual({
      name: "mcp_other",
      aliases: ["other"],
      description: "Other knowledge base",
    });
  });

  it("re-registers a tool when its pin, schema, server description, or server instructions change", async () => {
    const h = await host();
    const loader = loaderFor(h);
    loader.sync(config, cache());
    expect(loader.sync(unpinned, cache())).toEqual([]);
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("deferred");
    expect(h.active()).not.toContainEqual({ name: "mcp__demo__pinned" });
    loader.sync(config, cache());
    expect(definition(h, "mcp__demo__pinned")).not.toHaveProperty("exposure");
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
    const updated = cache();
    const first = updated.servers["demo"]?.tools[0];
    assert.ok(first);
    first.outputSchema = { type: "object", properties: { changed: { type: "boolean" } } };
    updated.servers["demo"] = { ...requireEntry(updated, "demo"), instructions: "Demo guidance" };
    const describedConfig: McpConfig = {
      mcpServers: {
        ...config.mcpServers,
        demo: { ...config.mcpServers["demo"], description: "Demo server" },
      },
    };
    loader.sync(describedConfig, updated);
    expect(definition(h, "mcp__demo__pinned").outputSchema).toMatchObject({
      type: "object",
      properties: {
        structuredContent: { type: "object", properties: { changed: { type: "boolean" } } },
      },
    });
    expect(definition(h, "mcp__demo__search").namespace).toEqual({
      name: "mcp_demo",
      aliases: ["demo"],
      description: "Demo server",
      instructions: "Demo guidance",
    });

    const verboseInstructions =
      "This is an MCP server for Datadog (a software observability platform). See Datadog docs at https://docs.datadoghq.com/bits_ai/mcp_server/setup/ When `execute_code` is available, use it to read Datadog data across products.";
    updated.servers["demo"] = {
      ...requireEntry(updated, "demo"),
      instructions: verboseInstructions,
    };
    loader.sync(config, updated);
    expect(definition(h, "mcp__demo__search").namespace).toEqual({
      name: "mcp_demo",
      aliases: ["demo"],
      description: "This is an MCP server for Datadog (a software observability platform).",
      instructions: verboseInstructions,
    });
  });
  it("registers nothing when direct tools are suppressed by the environment", async () => {
    const h = await host();
    const loader = loaderFor(h);
    expect(loader.sync(config, cache(), null)).toEqual([]);
    expect(h.definitions.size).toBe(0);
  });

  it("refreshes deferred catalog tools via syncDeferred while keeping pins and active tools frozen", async () => {
    const h = await host();
    const loader = loaderFor(h);
    loader.sync(config, cache());
    // Simulate tool_search activating one deferred tool before freezing.
    h.api.setActiveTools([...h.active().map((entry) => entry.name), "mcp__demo__search"]);
    const activeBefore = h.active();

    const updated = cache();
    const demo = requireEntry(updated, "demo");
    demo.tools = [
      { ...tool("pinned"), description: "pinned changed" },
      { ...tool("search"), description: "active deferred changed" },
      { ...tool("fresh"), description: "new deferred tool" },
    ];
    const other = requireEntry(updated, "other");
    other.tools = [];

    loader.syncDeferred(config, updated);

    // Pinned and active tools stay untouched; inactive deferred tools add/withdraw cleanly.
    expect(h.active()).toEqual(activeBefore);
    expect(definition(h, "mcp__demo__pinned").description).toBe("pinned");
    expect(definition(h, "mcp__demo__search").description).toBe("search");
    expect(definition(h, "mcp__demo__fresh").exposure).toBe("deferred");
    expect(definition(h, "mcp__other__search").exposure).toBe("hidden");
  });
});
