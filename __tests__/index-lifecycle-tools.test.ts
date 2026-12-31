import {
  createPi,
  createState,
  mocks,
  useIndexLifecycleFixture,
} from "./index-lifecycle-harness.ts";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { McpConfig, ToolMetadata } from "../types.ts";
import type * as Proxy from "../proxy-modes.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

describe("MCP tool registration across session changes", () => {
  useIndexLifecycleFixture();

  it("waits for env-selected cold-cache tools and registers their exact schemas", async () => {
    vi.stubEnv("MCP_DIRECT_TOOLS", "demo/search");
    const config = { mcpServers: { demo: { command: "demo" } } };
    const state = createState();
    state.config = config;
    const schema: NonNullable<ToolMetadata["inputSchema"]> = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { query: { type: "string", description: "Query" } },
      additionalProperties: false,
    };
    const initialization = Promise.withResolvers<typeof state>();
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue(["demo"]);
    mocks.initializeMcp.mockReturnValue(initialization.promise);
    const { default: adapter } = await import("../index.ts");
    const { api, spies, handlers, tool: registeredTool } = await createPi();
    adapter(api);
    let started = false;
    const start = handlers
      .get("session_start")({}, {})
      .finally(() => {
        started = true;
      });
    await nextTurn();
    expect(started).toBe(false);
    expect(spies.registerTool).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "demo_search" }),
    );
    state.toolMetadata.set("demo", [
      { name: "demo_search", originalName: "search", description: "Search", inputSchema: schema },
    ]);
    initialization.resolve(state);
    await start;
    const definition = registeredTool("demo_search");
    expect(definition.parameters).toEqual(schema);
    expect(definition).not.toHaveProperty("promptSnippet");
    expect(api.getActiveTools()).toContain("demo_search");
  });

  it("offers the gateway when a pin disappears and restores returning tool metadata", async () => {
    const config = {
      mcpServers: { demo: { command: "demo", directTools: true } },
      settings: { disableProxyTool: true },
    };
    const state = createState();
    state.config = config;
    const tool = { name: "demo_search", originalName: "search", description: "Search" };
    state.toolMetadata.set("demo", [tool]);
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool: registeredTool } = await createPi();
    adapter(api);
    await handlers.get("session_start")({}, {});
    await Promise.resolve();
    expect(api.getActiveTools()).toContain("demo_search");
    expect(api.getActiveTools()).not.toContain("mcp");
    expect(registeredTool("demo_search").description).not.toContain("tools.mcp(");
    state.toolMetadata.set("demo", []);
    await requireValue(state.onToolMetadataUpdated)("demo", "tools-list-changed");
    expect(api.getActiveTools()).not.toContain("demo_search");
    expect(registeredTool("demo_search").exposure).toBe("hidden");
    expect(api.getActiveTools()).toContain("mcp");
    state.toolMetadata.set("demo", [{ ...tool, description: "Search v2" }]);
    await requireValue(state.onToolMetadataUpdated)("demo", "tools-list-changed");
    expect(registeredTool("demo_search").description).toBe("Search v2");
    expect(registeredTool("demo_search").description).not.toContain("tools.mcp(");
    expect(registeredTool("demo_search")).not.toHaveProperty("exposure");
    expect(api.getActiveTools()).toContain("demo_search");
  });

  it("keeps the gateway for legacy resource pins without registering fake functions", async () => {
    const config = {
      mcpServers: { demo: { command: "demo", directTools: true } },
      settings: { disableProxyTool: true },
    };
    const state = createState();
    state.config = config;
    state.toolMetadata.set("demo", [
      { name: "demo_search", originalName: "search", description: "Search" },
      {
        name: "demo_read_doc",
        originalName: "read_doc",
        description: "Doc",
        resourceUri: "docs://doc",
      },
    ]);
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: adapter } = await import("../index.ts");
    const { api, spies, handlers, tool: registeredTool } = await createPi();
    adapter(api);
    await handlers.get("session_start")({}, {});
    await Promise.resolve();
    expect(api.getActiveTools()).toContain("demo_search");
    expect(api.getActiveTools()).toContain("mcp");
    expect(registeredTool("demo_search").description).toBe("Search");
    expect(spies.registerTool).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "demo_read_doc" }),
    );
  });

  it("keeps cached unselected tools inactive after the gateway's config refresh on official Pi", async () => {
    const config = { mcpServers: { demo: { command: "demo" } } };
    const { computeServerHash } = await import("../metadata-cache.ts");
    const state = createState();
    state.config = config;
    const init = Promise.withResolvers<typeof state>();
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockReturnValue(init.promise);
    mocks.loadMetadataCache.mockReturnValue({
      version: 2,
      servers: {
        demo: {
          configHash: computeServerHash(config.mcpServers.demo),
          cachedAt: Date.now(),
          resources: [],
          tools: [{ name: "search", inputSchema: { type: "object" } }],
        },
      },
    });
    const { default: adapter } = await import("../index.ts");
    const { api, handlers } = await createPi();
    adapter(api);
    try {
      await handlers.get("session_start")({}, {});
      expect(api.getAllTools().map(({ name }) => name)).toContain("mcp__demo__search");
      expect(api.getActiveTools()).not.toContain("mcp__demo__search");
    } finally {
      init.resolve(state);
      await Promise.resolve();
      await handlers.get("session_shutdown")();
    }
  });

  it("registers unpinned schemas deferred so Pi's tool_search can load them", async () => {
    const config = { mcpServers: { demo: { command: "demo" } } };
    const state = createState();
    state.config = config;
    state.toolMetadata.set("demo", [
      { name: "demo_search", originalName: "search", description: "Search" },
    ]);
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool: registeredTool } = await createPi();
    adapter(api);
    await handlers.get("session_start")({}, {});
    await Promise.resolve();
    expect(api.getActiveTools()).not.toContain("demo_search");
    expect(registeredTool("demo_search").exposure).toBe("deferred");
    expect(registeredTool("demo_search").namespace).toEqual({
      name: "mcp_demo",
      aliases: ["demo"],
    });
  });

  it("keeps tools available through the gateway under MCP_DIRECT_TOOLS=__none__", async () => {
    vi.stubEnv("MCP_DIRECT_TOOLS", "__none__");
    const config: McpConfig = {
      mcpServers: { demo: { command: "demo", lifecycle: "lazy", directTools: true } },
      settings: { directTools: true, disableProxyTool: true },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);
    const { executeList } = await vi.importActual<typeof Proxy>("../proxy-modes.ts");
    mocks.executeList.mockImplementation(executeList);
    const { default: adapter } = await import("../index.ts");
    const { api, handlers, tool } = await createPi();
    adapter(api);
    await handlers.get("session_start")();
    await nextTurn();
    expect(api.getActiveTools()).toEqual(["bash", "mcp"]);

    state.toolMetadata.set("demo", [
      { name: "demo_search", originalName: "search", description: "Search" },
    ]);
    await requireValue(state.onToolMetadataUpdated)("demo", "tools-list-changed");

    expect(api.getAllTools().map(({ name }) => name)).not.toContain("demo_search");
    expect(api.getActiveTools()).toEqual(["bash", "mcp"]);
    expect(await tool("mcp").execute("catalog", { action: "list", server: "demo" })).toMatchObject({
      details: { tools: ["demo_search"] },
    });
  });

  it("reconciles in place on cwd change while keeping unaffected servers and frozen direct tools intact", async () => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {
      // Suppress stdout in test output while asserting no stdout log was written.
    });
    try {
      const config: McpConfig = {
        mcpServers: {
          remote: { url: "https://remote.example.test/mcp", directTools: true },
        },
        settings: { freezeDirectTools: true },
      };
      const state = createState();
      state.config = structuredClone(config);
      state.toolMetadata.set("remote", [
        { name: "remote_search", originalName: "search", description: "Search" },
      ]);
      state.approvedToolCalls.set("remote\u0000search", true);
      mocks.loadMcpConfig.mockImplementation(() => structuredClone(config));
      mocks.initializeMcp.mockResolvedValue(state);

      const { default: adapter } = await import("../index.ts");
      const { api, spies, handlers, tool: registeredTool } = await createPi();
      adapter(api);
      await handlers.get("session_start")({}, { cwd: "/workspace/a" });
      await nextTurn();

      expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
      // Routine freeze activation must not log to stdout and corrupt the interactive TUI.
      expect(consoleLog).not.toHaveBeenCalled();
      expect(api.getActiveTools()).toContain("remote_search");
      const firstOwner = requireValue(mocks.initializeMcp.mock.calls[0]?.[2]);
      spies.registerTool.mockClear();
      spies.setActiveTools.mockClear();

      await handlers.emitBeforeAgentStart({ cwd: "/workspace/b" });
      await nextTurn();

      expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
      expect(firstOwner.isActive()).toBe(true);
      expect(state.approvedToolCalls.get("remote\u0000search")).toBe(true);
      expect(spies.registerTool).not.toHaveBeenCalled();
      expect(spies.setActiveTools).not.toHaveBeenCalled();
      expect(registeredTool("remote_search").description).toBe("Search");

      const nextFrozenConfig: McpConfig = {
        mcpServers: {
          remote: { url: "https://remote.example.test/mcp", directTools: true },
          extra: { url: "https://extra.example.test/mcp" },
        },
        settings: { freezeDirectTools: true },
      };
      mocks.loadMcpConfig.mockImplementation(() => structuredClone(nextFrozenConfig));
      await handlers.emitBeforeAgentStart({ cwd: "/workspace/c" });
      await nextTurn();

      expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
      expect(firstOwner.isActive()).toBe(true);
      expect(state.config.mcpServers["extra"]).toBeDefined();
      expect(spies.registerTool).not.toHaveBeenCalled();

      const unfrozenConfig: McpConfig = {
        mcpServers: {
          remote: { url: "https://remote.example.test/mcp", directTools: true },
          extra: { url: "https://extra.example.test/mcp", directTools: true },
        },
        settings: { freezeDirectTools: false },
      };
      mocks.loadMcpConfig.mockImplementation(() => structuredClone(unfrozenConfig));
      state.toolMetadata.set("extra", [
        { name: "extra_ping", originalName: "ping", description: "Ping" },
      ]);
      await handlers.emitBeforeAgentStart({ cwd: "/workspace/d" });
      await nextTurn();

      expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
      expect(firstOwner.isActive()).toBe(true);
      expect(spies.registerTool).toHaveBeenCalled();
      expect(api.getActiveTools()).toContain("extra_ping");
    } finally {
      consoleLog.mockRestore();
    }
  });

  it.each([true, false])(
    "updates the model's tool surface on model_select only if unfrozen (%s)",
    async (frozen) => {
      const config: McpConfig = {
        mcpServers: { demo: { command: "demo", directTools: true } },
        settings: { freezeDirectTools: frozen },
      };
      const state = createState();
      state.config = structuredClone(config);
      const search = { name: "demo_search", originalName: "search", description: "Search" };
      state.toolMetadata.set("demo", [search]);
      mocks.loadMcpConfig.mockReturnValue(config);
      mocks.initializeMcp.mockResolvedValue(state);
      const { default: adapter } = await import("../index.ts");
      const { api, handlers, tool } = await createPi();
      adapter(api);
      await handlers.get("session_start")();
      await nextTurn();
      expect(api.getActiveTools()).toContain("demo_search");

      state.toolMetadata.set("demo", [
        { ...search, description: "Search v2" },
        { name: "demo_extra", originalName: "extra", description: "Extra" },
      ]);
      await handlers.emitModelSelect();

      expect(tool("demo_search").description).toBe(frozen ? "Search" : "Search v2");
      expect(api.getActiveTools().includes("demo_extra")).toBe(!frozen);
    },
  );
});
