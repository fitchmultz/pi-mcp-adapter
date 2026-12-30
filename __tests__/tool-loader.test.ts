import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { removedToolsOnBranch } from "../tool-branch.ts";
import { createToolLoader } from "../tool-loader.ts";
import { computeServerHash } from "../metadata-cache.ts";
import { executeCall, executeDescribe, executeSearch } from "../proxy-modes.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import type { McpConfig, McpTool, MetadataCache } from "../types.ts";
import { createLoaderHost, loaderFixtureTool } from "./fixtures/loader-host.ts";
import { firstText, proxyRuntimeConnection } from "./fixtures/proxy-runtime.ts";
import { createTestState } from "./test-state.ts";

const hosts: Awaited<ReturnType<typeof createLoaderHost>>[] = [];
async function host(allow?: (ref: { name: string }) => boolean) {
  const instance = await createLoaderHost(allow);
  hosts.push(instance);
  return instance;
}
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((instance) => instance.dispose()));
  vi.restoreAllMocks();
});
const config: McpConfig = {
  mcpServers: {
    demo: { command: "unused", directTools: ["pinned"] },
    other: { command: "unused" },
  },
};
const unpinned: McpConfig = {
  ...config,
  mcpServers: { ...config.mcpServers, demo: { ...config.mcpServers["demo"], directTools: false } },
};
const schema = {
  type: "object" as const,
  properties: { query: { type: "string", description: "Exact query", enum: ["one", "two"] } },
  additionalProperties: false,
};
const tool = (name: string): McpTool => ({
  name,
  description: name,
  inputSchema: schema,
  outputSchema: { type: "object", properties: { result: { type: "number" } } },
});
function cache(): MetadataCache {
  return {
    version: 2,
    servers: Object.fromEntries(
      Object.entries(config.mcpServers).map(([server, entry]) => [
        server,
        {
          configHash: computeServerHash(entry),
          tools: server === "demo" ? [tool("pinned"), tool("search")] : [tool("search")],
          resources: [],
          cachedAt: Date.now(),
        },
      ]),
    ),
  };
}
function requireEntry(entries: MetadataCache, server: string) {
  const entry = entries.servers[server];
  if (!entry) {
    throw new Error(`Missing ${server} cache entry`);
  }
  return entry;
}
function definition(h: Awaited<ReturnType<typeof host>>, name: string) {
  const found = h.definitions.get(name);
  if (!found) {
    throw new Error(`Missing ${name} definition`);
  }
  return found;
}

describe("MCP catalog registration", () => {
  it("registers pins as active direct tools and the rest of the catalog deferred", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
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
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    const entries = cache();
    const inputSchema = { ...structuredClone(schema), "~unsafe": "server value" };
    const outputSchema = { type: "object" as const, properties: { count: { type: "number" } } };
    requireEntry(entries, "other").tools = [{ name: "search", inputSchema, outputSchema }];
    loader.sync(config, entries);
    inputSchema.properties.query.enum.push("third");
    outputSchema.properties.count.type = "string";
    const published = definition(h, "mcp__other__search");
    expect(published.parameters).toEqual(schema);
    expect(Object.getOwnPropertyDescriptor(published.parameters, "~unsafe")).toEqual(
      Object.getOwnPropertyDescriptor(Type.Unsafe(inputSchema), "~unsafe"),
    );
    expect(published.outputSchema).toMatchObject({
      properties: { structuredContent: { properties: { count: { type: "number" } } } },
    });
  });

  it("serializes guarded calls at the public execution boundary", async () => {
    const guardedHost = await host();
    const guarded = createToolLoader(guardedHost.api, {
      getState: () => null,
      getInitPromise: () => null,
      async beforeExecute() {
        /* Gate intentionally allows the call; registration must still be sequential. */
      },
    });
    guarded.sync(config, cache());
    expect(definition(guardedHost, "mcp__demo__search").executionMode).toBe("sequential");
  });

  it("attaches CallToolResult outputSchema without codemode description boilerplate and forwards server description", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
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
    expect(unstructured.description).not.toContain("Codemode:");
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
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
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

  it("uses unique public names with hash disambiguation without touching foreign tools", async () => {
    const h = await host();
    h.api.registerTool(loaderFixtureTool("search", { name: "outside" }));
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    loader.sync({ ...config, settings: { toolPrefix: "none" } }, cache());
    expect(definition(h, "search").namespace).toEqual({ name: "outside" });
    expect(h.definitions.has("pinned")).toBe(true);
    const disambiguated = [...h.definitions.keys()]
      .filter((name) => name.startsWith("search_"))
      .sort();
    expect(disambiguated).toHaveLength(2);
    expect(
      disambiguated
        .map((name) => definition(h, name).namespace?.name ?? "")
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(["mcp_demo", "mcp_other"]);
    loader.sync(config, cache());
    expect([...h.definitions.keys()].sort()).toEqual([
      "mcp__demo__pinned",
      "mcp__demo__search",
      "mcp__other__search",
      "pinned",
      "search",
      ...disambiguated,
    ]);
    expect(h.active()).toContainEqual({ name: "search" });
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
  });

  it("reports no pins when the host excludes them", async () => {
    const h = await host((ref) => ["mcp", "read"].includes(ref.name));
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    expect(loader.sync(config, cache())).toEqual([]);
  });

  it("omits a removed server's still-registered tool from gateway pins", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    const other = { command: "unused", directTools: ["search"] };
    const cached = cache();
    const removed = "mcp__demo__pinned";
    const retained = "mcp__other__search";
    const initial = loader.sync({ mcpServers: { ...config.mcpServers, other } }, cached);
    expect(initial.map((spec) => spec.prefixedName)).toEqual([removed, retained]);

    const gatewayPins: string[][] = [];
    const pins = loader.sync({ mcpServers: { other } }, cached, undefined, (registeredPins) => {
      gatewayPins.push([...registeredPins.keys()]);
    });
    expect(definition(h, removed).exposure).toBe("hidden");
    expect(h.api.getAllTools().map((entry) => entry.name)).toContain(removed);
    expect(h.active()).not.toContainEqual({ name: removed });
    expect(h.active()).toContainEqual({ name: retained });
    expect(pins.map((spec) => spec.prefixedName)).toEqual([retained]);
    expect(gatewayPins).toEqual([["other"]]);
  });

  it("defers images when replaying a recorded tool removal", () => {
    const manager = SessionManager.inMemory();
    const name = "mcp__demo__pinned";
    manager.appendMessage({ role: "system", content: "", toolsRemoved: [{ name }], timestamp: 1 });
    const getBranch = vi.spyOn(manager, "getBranch");

    expect(removedToolsOnBranch(manager)).toEqual(new Set([name]));
    expect(getBranch.mock.calls).toEqual([[undefined, { images: "defer" }]]);
  });

  it("scans the session branch once when activating both tool_search and codemode", async () => {
    const h = await host();
    h.api.registerTool({
      ...loaderFixtureTool("tool_search"),
      defaultActive: false,
      reachesTools: () => "all",
    });
    h.api.registerTool({
      ...loaderFixtureTool("codemode"),
      defaultActive: false,
      reachesTools: () => "all",
    });
    expect(h.api.getActiveTools()).not.toContain("tool_search");
    expect(h.api.getActiveTools()).not.toContain("codemode");
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: "tool_search" }],
      timestamp: 1,
    });
    const loader = createToolLoader(h.api, {
      getState: () => null,
      getInitPromise: () => null,
    });
    const demoDef = {
      command: "unused",
      directTools: false as const,
      toolExposure: { code_only: "codemode" as const },
    };
    const mixedConfig: McpConfig = {
      mcpServers: { demo: demoDef },
    };
    const mixedCache: MetadataCache = {
      version: 2,
      servers: {
        demo: {
          configHash: computeServerHash(demoDef),
          tools: [tool("deferred_tool"), tool("code_only")],
          resources: [],
          cachedAt: Date.now(),
        },
      },
    };
    loader.sync(mixedConfig, mixedCache);
    const getBranch = vi.spyOn(manager, "getBranch");

    loader.activateDiscoverers(manager);

    expect(getBranch).toHaveBeenCalledTimes(1);
    expect(h.api.getActiveTools()).not.toContain("tool_search");
    expect(h.api.getActiveTools()).toContain("codemode");
  });

  it("replays tool removal and addition precedence in a single getBranch pass", () => {
    const manager = SessionManager.inMemory();
    const removedOnce = "mcp__demo__removed_once";
    const removedThenAdded = "mcp__demo__removed_then_added";
    const addedThenRemoved = "mcp__demo__added_then_removed";
    const sameEntryAddedWins = "mcp__demo__same_entry_added_wins";
    const neverTouched = "mcp__demo__never_touched";
    const addedTool = (name: string) => ({
      name,
      description: name,
      parameters: Type.Object({}),
    });
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: removedOnce }, { name: removedThenAdded }],
      toolsAdded: [addedTool(addedThenRemoved)],
      timestamp: 1,
    });
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "ignored non-system entry" }],
      timestamp: 2,
    });
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: addedThenRemoved }, { name: sameEntryAddedWins }],
      toolsAdded: [addedTool(removedThenAdded), addedTool(sameEntryAddedWins)],
      timestamp: 3,
    });

    const getBranch = vi.spyOn(manager, "getBranch");
    const removed = removedToolsOnBranch(manager);
    expect(getBranch).toHaveBeenCalledTimes(1);
    expect(getBranch.mock.calls).toEqual([[undefined, { images: "defer" }]]);
    expect(removed).toEqual(new Set([removedOnce, addedThenRemoved]));
    expect(removed.has(removedThenAdded)).toBe(false);
    expect(removed.has(sameEntryAddedWins)).toBe(false);
    expect(removed.has(neverTouched)).toBe(false);
  });

  it("scans the branch once across multiple pins in sync and settlePins", async () => {
    const h = await host();
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: "mcp__demo__pin_b" }, { name: "mcp__demo__pin_d" }],
      timestamp: 1,
    });
    const getBranch = vi.spyOn(manager, "getBranch");
    const loader = createToolLoader(h.api, {
      getState: () => null,
      getInitPromise: () => null,
      removedToolsOnBranch: () => removedToolsOnBranch(manager),
    });
    const multiPinDef = { command: "unused", directTools: ["pin_a", "pin_b", "pin_c", "pin_d"] };
    const multiPinConfig: McpConfig = {
      mcpServers: { demo: multiPinDef },
    };
    const multiPinCache: MetadataCache = {
      version: 2,
      servers: {
        demo: {
          configHash: computeServerHash(multiPinDef),
          tools: [tool("pin_a"), tool("pin_b"), tool("pin_c"), tool("pin_d")],
          resources: [],
          cachedAt: Date.now(),
        },
      },
    };

    loader.sync(multiPinConfig, multiPinCache);
    expect(getBranch).toHaveBeenCalledTimes(1);
    expect(h.active()).toEqual([
      { name: "mcp" },
      { name: "read" },
      { name: "mcp__demo__pin_a" },
      { name: "mcp__demo__pin_c" },
    ]);

    // Withdraw two pins while keeping two active, then settlePins across both withdrawn and live pins.
    const partialDef = { command: "unused", directTools: ["pin_a", "pin_b"] };
    const partialConfig: McpConfig = {
      mcpServers: { demo: partialDef },
    };
    const partialCache: MetadataCache = {
      version: 2,
      servers: {
        demo: {
          configHash: computeServerHash(partialDef),
          tools: [tool("pin_a"), tool("pin_b")],
          resources: [],
          cachedAt: Date.now(),
        },
      },
    };
    loader.sync(partialConfig, partialCache);
    getBranch.mockClear();

    loader.settlePins();
    expect(getBranch).toHaveBeenCalledTimes(1);
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }, { name: "mcp__demo__pin_a" }]);
  });

  it("keeps a live pin deselection on refresh and a recorded removal on resume", async () => {
    const h = await host();
    let recorded = false;
    const loader = createToolLoader(h.api, {
      getState: () => null,
      getInitPromise: () => null,
      removedToolsOnBranch: () => (recorded ? new Set(["mcp__demo__pinned"]) : new Set()),
    });
    loader.sync(config, cache());
    h.api.setActiveTools(["mcp", "read"]);
    const refreshed = cache();
    refreshed.servers["demo"] = { ...requireEntry(refreshed, "demo"), instructions: "Changed" };
    loader.sync(config, refreshed);
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    recorded = true;
    loader.settlePins();
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
  });

  it("decides a withdrawn pin's return from the branch reached while it was away", async () => {
    const h = await host();
    let recorded = false;
    const loader = createToolLoader(h.api, {
      getState: () => null,
      getInitPromise: () => null,
      removedToolsOnBranch: () => (recorded ? new Set(["mcp__demo__pinned"]) : new Set()),
    });
    loader.sync(config, cache());
    loader.sync({ mcpServers: {} }, null);
    h.api.setActiveTools(["mcp", "read"]);
    recorded = true;
    loader.settlePins();
    loader.sync(config, cache());
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    loader.sync({ mcpServers: {} }, null);
    recorded = false;
    loader.settlePins();
    // A prompt sent while the pin is withdrawn records it removed; that is not a deselection.
    recorded = true;
    loader.sync(config, cache());
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
  });

  it("re-activates a deferred tool that returns pinned after leaving the catalog", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, {
      getState: () => null,
      getInitPromise: () => null,
      removedToolsOnBranch: () => new Set(["mcp__demo__pinned"]),
    });
    loader.sync(unpinned, cache());
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("deferred");
    loader.sync({ mcpServers: {} }, null);
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("hidden");
    // It never had a pin to lose, so its return is a gain even with a recorded removal.
    loader.sync(config, cache());
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
  });

  it("withdraws tools that leave the catalog and restores them when they return", async () => {
    const h = await host();
    let recorded = false;
    const loader = createToolLoader(h.api, {
      getState: () => null,
      getInitPromise: () => null,
      removedToolsOnBranch: () => (recorded ? new Set(["mcp__demo__pinned"]) : new Set()),
    });
    loader.sync(config, cache());
    const shrunk = cache();
    shrunk.servers["demo"] = { ...requireEntry(shrunk, "demo"), tools: [tool("pinned")] };
    loader.sync(config, shrunk);
    expect(definition(h, "mcp__demo__search").exposure).toBe("hidden");
    expect(definition(h, "mcp__demo__pinned")).not.toHaveProperty("exposure");
    loader.sync(config, cache());
    expect(definition(h, "mcp__demo__search").exposure).toBe("deferred");
    loader.sync({ mcpServers: {} }, null);
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("hidden");
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    // The next prompt records the withdrawn pin as removed, which is not a user deselection.
    recorded = true;
    loader.sync(config, cache());
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
    // A pin the user deselected stays off when it leaves and returns.
    h.api.setActiveTools(["mcp", "read"]);
    loader.sync({ mcpServers: {} }, null);
    loader.sync(config, cache());
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    loader.settlePins();
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
  });

  it("registers nothing when direct tools are suppressed by the environment", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    expect(loader.sync(config, cache(), null)).toEqual([]);
    expect(h.definitions.size).toBe(0);
  });

  it("refreshes deferred catalog tools via syncDeferred while keeping pins and active tools frozen", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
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

  it("hides and deactivates previous public names on collision rename and restores cleanly when collision clears", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    const alphaOnly: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: { alpha: { command: "unused", directTools: ["search"] } },
    };
    const colliding: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        alpha: { command: "unused", directTools: ["search"] },
        beta: { command: "unused", directTools: ["search"] },
      },
    };
    const buildCache = (cfg: McpConfig): MetadataCache => ({
      version: 2,
      servers: Object.fromEntries(
        Object.entries(cfg.mcpServers).map(([server, entry]) => [
          server,
          {
            configHash: computeServerHash(entry),
            tools: [tool("search")],
            resources: [],
            cachedAt: Date.now(),
          },
        ]),
      ),
    });

    loader.sync(alphaOnly, buildCache(alphaOnly));
    expect(h.active()).toContainEqual({ name: "search" });
    expect(loader.serverForTool("search")).toBe("alpha");

    loader.sync(colliding, buildCache(colliding));
    const hashed = [...h.definitions.keys()].filter((name) => name.startsWith("search_")).sort();
    expect(hashed).toHaveLength(2);
    expect(definition(h, "search").exposure).toBe("hidden");
    expect(h.active().map((entry) => entry.name)).not.toContain("search");
    expect(h.active().map((entry) => entry.name)).toEqual(expect.arrayContaining(hashed));
    expect(loader.serverForTool("search")).toBeUndefined();

    // Removing the colliding server restores the natural unhashed name and hides the hashed ones.
    loader.sync(alphaOnly, buildCache(alphaOnly));
    expect(definition(h, "search")).not.toHaveProperty("exposure");
    expect(h.active().map((entry) => entry.name)).toContain("search");
    for (const oldName of hashed) {
      expect(definition(h, oldName).exposure).toBe("hidden");
      expect(h.active().map((entry) => entry.name)).not.toContain(oldName);
    }
    expect(loader.serverForTool("search")).toBe("alpha");
  });

  it("keeps a new owner active when a demoted tool is renamed off its old name", async () => {
    const h = await host();
    const loader = createToolLoader(h.api, { getState: () => null, getInitPromise: () => null });
    const initial: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: { alpha: { command: "unused", directTools: ["search"] } },
    };
    const updated: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        alpha: { command: "unused", directTools: ["search"], toolPrefix: "short" },
        beta: { command: "unused" },
      },
    };
    const buildCache = (cfg: McpConfig, demoted: boolean): MetadataCache => ({
      version: 2,
      servers: Object.fromEntries(
        Object.entries(cfg.mcpServers).map(([server, entry]) => [
          server,
          {
            configHash: computeServerHash(entry),
            tools: [
              server === "alpha" && demoted
                ? {
                    ...tool("search"),
                    inputSchema: {
                      ...schema,
                      properties: { ...schema.properties, $invalid: { type: "string" } },
                    },
                  }
                : tool("search"),
            ],
            resources: [],
            cachedAt: Date.now(),
          },
        ]),
      ),
    });

    loader.sync(initial, buildCache(initial, false));
    expect(h.active().map((entry) => entry.name)).toContain("search");

    loader.sync(updated, buildCache(updated, true));
    expect(definition(h, "alpha_search").exposure).toBe("codemode");
    expect(definition(h, "search").exposure).toBe("deferred");
    expect(loader.serverForTool("search")).toBe("beta");
    expect(h.active().map((entry) => entry.name)).toContain("search");
  });

  it("propagates disambiguated catalog names into state.toolMetadata for gateway search, describe, and call", async () => {
    const h = await host();
    const collidingConfig: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        alpha: { command: "unused" },
        beta: { command: "unused" },
      },
    };
    const alphaDef = collidingConfig.mcpServers["alpha"];
    const betaDef = collidingConfig.mcpServers["beta"];
    assert.ok(alphaDef && betaDef);
    const state = createTestState({
      config: collidingConfig,
      toolMetadata: new Map([
        [
          "alpha",
          buildToolMetadata({
            tools: [tool("search")],
            resources: [],
            definition: alphaDef,
            serverName: "alpha",
            prefix: "none",
          }).metadata,
        ],
        [
          "beta",
          buildToolMetadata({
            tools: [tool("search")],
            resources: [],
            definition: betaDef,
            serverName: "beta",
            prefix: "none",
          }).metadata,
        ],
      ]),
    });

    const loader = createToolLoader(h.api, {
      getState: () => state,
      getInitPromise: () => null,
    });
    loader.sync(collidingConfig, null);

    const alphaName = state.toolMetadata.get("alpha")?.[0]?.name;
    const betaName = state.toolMetadata.get("beta")?.[0]?.name;
    assert.ok(alphaName !== undefined && betaName !== undefined);
    expect(alphaName).toMatch(/^search_[a-f0-9]{8}$/);
    expect(betaName).toMatch(/^search_[a-f0-9]{8}$/);
    expect(alphaName).not.toBe(betaName);

    const searched = executeSearch(state, { query: "search" });
    const searchText = searched.content[0]?.type === "text" ? searched.content[0].text : "";
    expect(searchText).toContain(`- ${alphaName} - search`);
    expect(searchText).toContain(`- ${betaName} - search`);
    expect(searchText).not.toContain("\n- search -");

    const described = executeDescribe(state, alphaName);
    expect(described.details).toMatchObject({ server: "alpha" });
    expect(described.details["error"]).toBeUndefined();

    const ambiguous = await executeCall(state, { toolName: "search" });
    expect(ambiguous.details).toMatchObject({ error: "ambiguous_tool" });

    // Calling the exact hashed public name against a live connected server survives refreshCallMetadata
    // and dispatches end-to-end without reverting state.toolMetadata back to the colliding name.
    const alphaConnection = await proxyRuntimeConnection(alphaDef, "search");
    vi.spyOn(state.manager, "getConnection").mockImplementation((server) =>
      server === "alpha" ? alphaConnection : undefined,
    );
    const targeted = await executeCall(state, { toolName: alphaName, args: {} });
    expect(targeted.details["error"]).toBeUndefined();
    expect(targeted.isError).not.toBe(true);
    expect(targeted.details["server"]).toBe("alpha");
    expect(firstText(targeted)).toBe("demo result");
    expect(state.toolMetadata.get("alpha")?.[0]?.name).toBe(alphaName);

    // Removing the colliding server restores the natural unhashed name in state.toolMetadata.
    const alphaOnlyConfig: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: { alpha: alphaDef },
    };
    state.config = alphaOnlyConfig;
    state.toolMetadata.delete("beta");
    loader.sync(alphaOnlyConfig, null);
    expect(state.toolMetadata.get("alpha")?.[0]?.name).toBe("search");
  });

  it("shares one frozen namespace object across all tools on a server and caches codemode namespaces", async () => {
    const h = await createLoaderHost();
    try {
      const loader = createToolLoader(h.api, {
        getState: () => null,
        getInitPromise: () => null,
      });
      const serverDef = { command: "demo", description: "Demo server" };
      const testConfig: McpConfig = { mcpServers: { demo: serverDef } };
      const testCache: MetadataCache = {
        version: 2,
        servers: {
          demo: {
            configHash: computeServerHash(serverDef),
            cachedAt: Date.now(),
            tools: [tool("alpha"), tool("beta"), tool("gamma")],
            resources: [],
            instructions: "Shared server instructions ".repeat(100),
          },
        },
      };

      loader.sync(testConfig, testCache);
      const alphaDef = definition(h, "mcp__demo__alpha");
      const betaDef = definition(h, "mcp__demo__beta");
      const gammaDef = definition(h, "mcp__demo__gamma");
      expect(alphaDef.namespace).toBe(betaDef.namespace);
      expect(betaDef.namespace).toBe(gammaDef.namespace);
      expect(Object.isFrozen(alphaDef.namespace)).toBe(true);
      expect(Object.isFrozen(alphaDef.namespace?.aliases)).toBe(true);
      expect([...loader.codemodeNamespaces()]).toEqual(["mcp_demo"]);

      // Withdrawing tools hides them cleanly and updates cached codemode namespaces.
      loader.sync({ mcpServers: {} }, null);
      expect(definition(h, "mcp__demo__alpha").exposure).toBe("hidden");
      expect([...loader.codemodeNamespaces()]).toEqual([]);
    } finally {
      await h.dispose();
    }
  });
});
