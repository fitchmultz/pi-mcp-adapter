import { describe, expect, it, vi } from "vitest";
import { noop } from "./helpers.ts";
import { createMcpPanel } from "../../mcp-panel.ts";
import { computeServerHash, type MetadataCache } from "../../metadata-cache.ts";
import type { McpConfig, McpPanelResult } from "../../types.ts";

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("mcp-panel include/exclude tools", () => {
  it("projects canonical tools and resources on initial display and reconnect", async () => {
    const config = {
      settings: { toolPrefix: "server" },
      mcpServers: {
        docs: {
          command: "node",
          toolPrefix: "none",
          directTools: ["search"],
          includeTools: ["search", "details", "app_only", "read_guide", "read_secret"],
          excludeTools: ["read_secret"],
        },
        cold: { command: "node" },
      },
    } satisfies McpConfig;
    const entry = {
      configHash: computeServerHash(config.mcpServers.docs),
      cachedAt: Date.now(),
      tools: [
        {
          name: "search",
          description: "Search docs",
          inputSchema: { type: "object" as const },
        },
        {
          name: "app_only",
          inputSchema: { type: "object" as const },
          _meta: { ui: { visibility: ["app"] } },
        },
        { name: "excluded", inputSchema: { type: "object" as const } },
      ],
      resources: [
        { name: "guide", uri: "docs://guide" },
        { name: "app_ui", uri: "ui://docs/app.html" },
      ],
    };
    const done = vi.fn<(result: McpPanelResult) => void>();
    const panel = createMcpPanel({
      config,
      cache: { version: 2, servers: { docs: entry } },
      provenance: new Map(),
      callbacks: {
        reconnect: async () => true,
        canAuthenticate: () => false,
        authenticate: async () => ({ ok: false }),
        getConnectionStatus: () => "connected",
        refreshCacheAfterReconnect: () => ({
          ...entry,
          tools: [...entry.tools, { name: "details", inputSchema: { type: "object" as const } }],
        }),
      },
      tui: { requestRender: noop },
      done,
    });
    panel.handleInput("\r");
    let output = stripAnsi(panel.render(100).join("\n"));
    expect(output).not.toMatch(/app_only|excluded|read_guide|read_secret/);
    expect(output).toContain("1 tool, 1 pinned, 1 resource");
    expect(output).toContain("resources / read-resource");
    expect(output).toContain("cold  (undiscovered)");

    panel.handleInput("\x12"); // reconnect, then keep existing pin choices
    await vi.waitFor(() => {
      output = stripAnsi(panel.render(100).join("\n"));
      expect(output).toContain("2 tools, 1 pinned, 1 resource");
    });
    expect(output).toContain("details");
    expect(output).not.toMatch(/app_only|excluded|read_guide|read_secret/);
    panel.handleInput(" "); // pin all actual tools
    panel.handleInput("\x13");
    expect(done.mock.calls.at(0)?.[0].changes.get("docs")).toBe(true);
    panel.dispose();
  });

  it("omits resources disabled by policy and respects cache tool visibility", () => {
    const config = {
      mcpServers: { docs: { command: "node", exposeResources: false } },
    } satisfies McpConfig;
    const panel = createMcpPanel({
      config,
      cache: {
        version: 2,
        servers: {
          docs: {
            configHash: computeServerHash(config.mcpServers.docs),
            cachedAt: Date.now(),
            tools: [
              { name: "search", inputSchema: { type: "object" } },
              {
                name: "app_only",
                inputSchema: { type: "object" },
                _meta: { ui: { visibility: ["app"] } },
              },
            ],
            resources: [{ name: "guide", uri: "docs://guide" }],
          },
        },
      },
      provenance: new Map(),
      callbacks: {
        reconnect: async () => true,
        canAuthenticate: () => false,
        authenticate: async () => ({ ok: false }),
        getConnectionStatus: () => "idle",
        refreshCacheAfterReconnect: () => null,
      },
      tui: { requestRender: noop },
      done: noop,
    });
    panel.handleInput("\r");
    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).not.toMatch(/app_only|read_guide|resources \/ read-resource/);
    expect(output).toContain("1 tool, 0 pinned");
    panel.dispose();
  });
  it("hides excluded tools from the panel view", () => {
    const config = {
      settings: { toolPrefix: "server" },
      mcpServers: {
        figma: {
          command: "npx",
          args: ["-y", "figma"],
          directTools: true,
          excludeTools: ["figma_get_screenshot", "read_figjam"],
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        figma: {
          configHash: computeServerHash(config.mcpServers.figma),
          cachedAt: Date.now(),
          tools: [
            { name: "get_screenshot", description: "Screenshot", inputSchema: { type: "object" } },
            { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
          ],
          resources: [{ name: "figjam", uri: "ui://figjam", description: "FigJam" }],
        },
      },
    };

    const panel = createMcpPanel({
      config,
      cache,
      provenance: new Map(),
      callbacks: {
        reconnect: async () => true,
        canAuthenticate: () => false,
        authenticate: async () => ({ ok: false }),
        getConnectionStatus: () => "idle",
        refreshCacheAfterReconnect: () => null,
      },
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("g");
    panel.handleInput("e");
    panel.handleInput("t");
    panel.handleInput("_");

    const output = stripAnsi(panel.render(120).join("\n"));

    expect(output).toContain("get_nodes");
    expect(output).not.toContain("get_screenshot");
    expect(output).not.toContain("read_figjam");

    panel.dispose();
  });

  it("hides non-included tools from the panel view", () => {
    const config = {
      settings: { toolPrefix: "server" },
      mcpServers: {
        figma: {
          command: "npx",
          args: ["-y", "figma"],
          directTools: true,
          includeTools: ["get_node*"],
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        figma: {
          configHash: computeServerHash(config.mcpServers.figma),
          cachedAt: Date.now(),
          tools: [
            { name: "get_screenshot", description: "Screenshot", inputSchema: { type: "object" } },
            { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
          ],
          resources: [{ name: "figjam", uri: "ui://figjam", description: "FigJam" }],
        },
      },
    };

    const panel = createMcpPanel({
      config,
      cache,
      provenance: new Map(),
      callbacks: {
        reconnect: async () => true,
        canAuthenticate: () => false,
        authenticate: async () => ({ ok: false }),
        getConnectionStatus: () => "idle",
        refreshCacheAfterReconnect: () => null,
      },
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("g");
    panel.handleInput("e");
    panel.handleInput("t");
    panel.handleInput("_");

    const output = stripAnsi(panel.render(120).join("\n"));

    expect(output).toContain("get_nodes");
    expect(output).not.toContain("get_screenshot");
    expect(output).not.toContain("read_figjam");

    panel.dispose();
  });
});
