import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createMcpPanel } from "../../mcp-panel.ts";
import type { McpConfig, McpPanelResult, ServerEntry } from "../../types.ts";
import { createPanelCallbacks, createServerCacheEntry, noop, stripSgr } from "./helpers.ts";

describe("mcp-panel include, exclude, and toolExposure filtering", () => {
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
    const entry = createServerCacheEntry(
      config.mcpServers.docs,
      [
        { name: "search", description: "Search docs", inputSchema: { type: "object" } },
        {
          name: "app_only",
          inputSchema: { type: "object" },
          _meta: { ui: { visibility: ["app"] } },
        },
        { name: "excluded", inputSchema: { type: "object" } },
      ],
      [
        { name: "guide", uri: "docs://guide" },
        { name: "app_ui", uri: "ui://docs/app.html" },
      ],
    );
    const done = vi.fn<(result: McpPanelResult) => void>();
    const panel = createMcpPanel({
      config,
      cache: { version: 2, servers: { docs: entry } },
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: () => "connected",
        refreshCacheAfterReconnect: () => ({
          ...entry,
          tools: [...entry.tools, { name: "details", inputSchema: { type: "object" as const } }],
        }),
      }),
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput("\r");
      let output = stripSgr(panel.render(100).join("\n"));
      expect(output).not.toMatch(/app_only|excluded|read_guide|read_secret/);
      expect(output).toContain("1 tool, 1 pinned, 1 resource");
      expect(output).toContain("resources / read-resource");
      expect(output).toContain("cold  (undiscovered)");

      panel.handleInput("\x12");
      await vi.waitFor(() => {
        output = stripSgr(panel.render(100).join("\n"));
        expect(output).toContain("2 tools, 1 pinned, 1 resource");
      });
      expect(output).toContain("details");
      expect(output).not.toMatch(/app_only|excluded|read_guide|read_secret/);
      panel.handleInput(" ");
      panel.handleInput("\x13");
      expect(done.mock.calls.at(0)?.[0].changes.get("docs")).toBe(true);
    } finally {
      panel.dispose();
    }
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
          docs: createServerCacheEntry(
            config.mcpServers.docs,
            [
              { name: "search", inputSchema: { type: "object" } },
              {
                name: "app_only",
                inputSchema: { type: "object" },
                _meta: { ui: { visibility: ["app"] } },
              },
            ],
            [{ name: "guide", uri: "docs://guide" }],
          ),
        },
      },
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\r");
      const output = stripSgr(panel.render(100).join("\n"));
      expect(output).not.toMatch(/app_only|read_guide|resources \/ read-resource/);
      expect(output).toContain("1 tool, 0 pinned");
    } finally {
      panel.dispose();
    }
  });

  it.each([
    {
      label: "excludeTools",
      filter: {
        excludeTools: ["figma_get_screenshot", "read_figjam"],
      } satisfies Partial<ServerEntry>,
    },
    {
      label: "includeTools",
      filter: { includeTools: ["get_node*"] } satisfies Partial<ServerEntry>,
    },
  ])("hides filtered tools from the panel view via $label", ({ filter }) => {
    const figma: ServerEntry = {
      command: "npx",
      args: ["-y", "figma"],
      directTools: true,
      ...filter,
    };
    const panel = createMcpPanel({
      config: { settings: { toolPrefix: "server" }, mcpServers: { figma } },
      cache: {
        version: 2,
        servers: {
          figma: createServerCacheEntry(
            figma,
            [
              {
                name: "get_screenshot",
                description: "Screenshot",
                inputSchema: { type: "object" },
              },
              { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
            ],
            [{ name: "figjam", uri: "ui://figjam", description: "FigJam" }],
          ),
        },
      },
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      for (const ch of "get_") {
        panel.handleInput(ch);
      }
      const output = stripSgr(panel.render(120).join("\n"));
      expect(output).toContain("get_nodes");
      expect(output).not.toContain("get_screenshot");
      expect(output).not.toContain("read_figjam");
    } finally {
      panel.dispose();
    }
  });

  it("enforces toolExposure direct/deferred/codemode overrides, locks toggles, and saves only unlocked pins", () => {
    const mixed: ServerEntry = {
      command: "node",
      directTools: false,
      toolExposure: {
        pinned_exact: "direct",
        "auto_*": "direct",
        deferred_tool: "deferred",
      },
    };
    const allDirectWithOverride: ServerEntry = {
      command: "node",
      directTools: true,
      toolExposure: {
        demoted_one: "deferred",
        code_one: "codemode",
      },
    };
    let saved: McpPanelResult | undefined;
    const panel = createMcpPanel({
      config: { mcpServers: { mixed, allDirectWithOverride } },
      cache: {
        version: 1,
        servers: {
          mixed: createServerCacheEntry(mixed, [
            "pinned_exact",
            "auto_read",
            "deferred_tool",
            "plain_tool",
          ]),
          allDirectWithOverride: createServerCacheEntry(allDirectWithOverride, [
            "demoted_one",
            "code_one",
            "kept_direct",
          ]),
        },
      },
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 30, columns: 100 } },
      done: (result) => {
        saved = result;
      },
    });
    try {
      panel.handleInput("\r");
      const expandedMixed = stripSgr(panel.render(100).join("\n"));
      expect(expandedMixed).toMatch(/●\s+pinned_exact/);
      expect(expandedMixed).toMatch(/●\s+auto_read/);
      expect(expandedMixed).toMatch(/○\s+deferred_tool/);
      expect(expandedMixed).toMatch(/○\s+plain_tool/);

      // Locked exact-direct tool rejects Space and Enter toggles without becoming dirty.
      panel.handleInput("\x1b[B");
      panel.handleInput(" ");
      expect(stripSgr(panel.render(100).join("\n"))).toContain("locked by toolExposure config");
      expect(stripSgr(panel.render(100).join("\n"))).not.toContain("(unsaved)");
      panel.handleInput("\r");
      expect(stripSgr(panel.render(100).join("\n"))).not.toContain("(unsaved)");

      // Pin unlocked plain_tool (cursor: pinned_exact -> auto_read -> deferred_tool -> plain_tool).
      panel.handleInput("\x1b[B");
      panel.handleInput("\x1b[B");
      panel.handleInput("\x1b[B");
      panel.handleInput(" ");
      expect(stripSgr(panel.render(100).join("\n"))).toContain("(unsaved)");

      // Expand allDirectWithOverride and verify deferred/codemode overrides render unpinned.
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      const bothExpanded = stripSgr(panel.render(100).join("\n"));
      expect(bothExpanded).toMatch(/○\s+demoted_one/);
      expect(bothExpanded).toMatch(/○\s+code_one/);
      expect(bothExpanded).toMatch(/●\s+kept_direct/);

      panel.handleInput("\x13");
      assert.ok(saved);
      expect(saved.cancelled).toBe(false);
      expect(saved.changes.get("mixed")).toEqual(["plain_tool"]);
      expect(saved.changes.has("allDirectWithOverride")).toBe(false);
    } finally {
      panel.dispose();
    }
  });
});
