import { mocks } from "./mcp-servers-prompt-fixture.ts";
import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { computeServerHash } from "../metadata-cache.ts";
import { createMcpAdapter } from "../index.ts";
import { formatToolName } from "../tool-names.ts";
import type { McpConfig } from "../types.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";

describe("tool_search hints for undiscovered MCP catalogs", () => {
  it.each([
    {
      unavailable: ["audit-logs"],
      remaining: [],
      disableProxyTool: false,
    },
    {
      unavailable: [formatToolName("list-events__get", "audit-logs", "mcp")],
      remaining: [],
      disableProxyTool: false,
    },
    {
      unavailable: ["mcp__audit_logs__list", "mcp__disabled__list", "mcp__custom__list"],
      remaining: ["mcp__disabled__list", "mcp__custom__list"],
      disableProxyTool: true,
    },
    {
      unavailable: ["+audit_logs", "missing", "disabled", "discovered"],
      remaining: ["missing", "disabled", "discovered"],
      disableProxyTool: true,
    },
  ])(
    "clarifies search misses for configured undiscovered servers: $unavailable",
    async ({ unavailable, remaining, disableProxyTool }) => {
      const config: McpConfig = {
        mcpServers: {
          "audit-logs": { command: "audit" },
          audit_logs__list_events: { command: "events" },
          disabled: { command: "disabled", disabled: true },
          custom: { command: "custom", toolPrefix: "short" },
          discovered: { command: "discovered" },
        },
        settings: { disableProxyTool },
      };
      const state = createTestState({ config });
      // Discovery can succeed and return an empty catalog.
      state.toolMetadata.set("discovered", []);
      mocks.loadMetadataCache.mockReturnValue(null);
      mocks.initializeMcp.mockResolvedValue(state);
      const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
      try {
        await host.runner.emit({ type: "session_start", reason: "startup" });
        const result = await host.runner.emitToolResult({
          type: "tool_result",
          toolCallId: "search-miss",
          toolName: "tool_search",
          input: { query: unavailable.join(" ") },
          content: [
            {
              type: "text",
              text: `No tool or server in this session has ${unavailable.join(" or ")} in its name.\nOther search output.`,
            },
          ],
          details: { loaded: [], unavailable },
          isError: false,
        });
        const unknown =
          remaining.length > 0
            ? `No tool or server in this session has ${remaining.join(" or ")} in its name.\n`
            : "";
        const nextAction = disableProxyTool
          ? ""
          : ' Use mcp({ action: "connect", server: "audit-logs" }) to load it.';
        expect(result?.content).toEqual([
          { type: "text", text: `${unknown}Other search output.` },
          {
            type: "text",
            text: `"audit-logs" is configured, but its tool catalog is not loaded in this session.${nextAction}`,
          },
        ]);
      } finally {
        await host.runner.emit({ type: "session_shutdown", reason: "quit" });
        await host.dispose();
      }
    },
  );

  it("prefers normalized server and prefix matches over prefix ownership for undiscovered servers", async () => {
    const config: McpConfig = {
      mcpServers: {
        foo: { command: "foo" },
        "foo-bar": { command: "foo-bar" },
        "audit-logs": { command: "audit" },
      },
      settings: { toolPrefix: "server" },
    };
    const state = createTestState({ config });
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.initializeMcp.mockResolvedValue(state);
    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });
      let call = 0;
      const miss = (token: string) =>
        host.runner.emitToolResult({
          type: "tool_result",
          toolCallId: `search-miss-${++call}`,
          toolName: "tool_search",
          input: { query: token },
          content: [
            { type: "text", text: `No tool or server in this session has ${token} in its name.` },
          ],
          details: { loaded: [], unavailable: [token] },
          isError: false,
        });
      const hint = (server: string) => ({
        type: "text",
        text: `${JSON.stringify(server)} is configured, but its tool catalog is not loaded in this session. Use mcp({ action: "connect", server: ${JSON.stringify(server)} }) to load it.`,
      });

      expect((await miss("+foo_bar"))?.content).toEqual([hint("foo-bar")]);
      expect(
        (await miss(formatToolName("list-events__get", "audit-logs", "server")))?.content,
      ).toEqual([hint("audit-logs")]);
      expect((await miss("+foo-bar"))?.content).toEqual([hint("foo-bar")]);

      // A loaded server sharing foo-bar's prefix must not mask foo-bar or be suggested itself.
      state.toolMetadata.set("foo", []);
      expect((await miss("+foo_bar"))?.content).toEqual([hint("foo-bar")]);
      expect(await miss("+foo_ping")).toBeUndefined();

      // Exact server names still take precedence over normalized collisions.
      state.config.mcpServers["foo_bar"] = { command: "exact" };
      expect((await miss("+foo_bar"))?.content).toEqual([hint("foo_bar")]);
    } finally {
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      await host.dispose();
    }
  });

  it("keeps the startup catalog snapshot while eager discovery is pending", async () => {
    const endpoint = { url: "https://example.test/mcp", auth: false as const };
    const config: McpConfig = {
      mcpServers: {
        empty: endpoint,
        late: endpoint,
        busy: { command: "busy", lifecycle: "eager", exposeSkills: false },
      },
    };
    const init = Promise.withResolvers<ReturnType<typeof createTestState>>();
    const state = createTestState({ config });
    state.toolMetadata.set("empty", []);
    mocks.initializeMcp.mockReturnValue(init.promise);
    const cached = {
      configHash: computeServerHash(endpoint),
      cachedAt: Date.now(),
      resources: [],
      tools: [],
    };
    mocks.loadMetadataCache.mockReturnValue({ version: 2, servers: { empty: cached } });
    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });
      // A sibling writes a different valid cache before this session's eager connection settles.
      mocks.loadMetadataCache.mockReturnValue({ version: 2, servers: { late: cached } });
      const result = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "pending",
        toolName: "tool_search",
        input: { query: "+empty +late" },
        content: [
          {
            type: "text",
            text: "No tool or server in this session has empty or late in its name.",
          },
        ],
        details: { loaded: [], unavailable: ["empty", "late"] },
        isError: false,
      });
      expect(result?.content).toEqual([
        { type: "text", text: "No tool or server in this session has empty in its name." },
        {
          type: "text",
          text: '"late" is configured, but its tool catalog is not loaded in this session. Use mcp({ action: "connect", server: "late" }) to load it.',
        },
      ]);
    } finally {
      init.resolve(state);
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      await host.dispose();
    }
  });

  it("only recommends a reachable gateway and names the exact search for a deferred one", async () => {
    const config: McpConfig = { mcpServers: { docs: { command: "unused" } } };
    mocks.initializeMcp.mockResolvedValue(createTestState({ config }));
    mocks.loadMetadataCache.mockReturnValue(null);
    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });
      const gateway = host.runner.getToolDefinition("mcp");
      assert.ok(gateway);
      const miss = async () => {
        const result = await host.runner.emitToolResult({
          type: "tool_result",
          toolCallId: "search-docs",
          toolName: "tool_search",
          input: { query: "+docs search" },
          content: [
            { type: "text", text: "No tool or server in this session has docs in its name." },
          ],
          details: { loaded: [], unavailable: ["docs"] },
          isError: false,
        });
        const block = result?.content?.[0];
        assert.ok(block?.type === "text");
        return block.text;
      };
      host.api.setActiveTools([]);
      expect(await miss()).not.toContain("mcp(");
      host.api.registerTool({ ...gateway, exposure: "deferred" });
      expect(await miss()).toContain('tool_search({ query: "mcp" })');
      host.api.registerTool({ ...gateway, name: "codemode", exposure: "direct" });
      host.api.setActiveTools(["codemode"]);
      const inlineHint = await miss();
      expect(inlineHint).toContain('tool_search({ query: "mcp" })');
      expect(inlineHint).toContain('await tools.mcp({ action: "connect", server: "docs" })');
      expect(inlineHint).toContain("if loaded");
      host.api.setActiveTools(["mcp"]);
      expect(await miss()).toContain('Use mcp({ action: "connect", server: "docs" })');
      host.api.registerTool({ ...gateway, exposure: "hidden" });
      expect(await miss()).not.toContain("mcp(");
    } finally {
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      await host.dispose();
    }
  });

  it("clarifies configured undiscovered servers on official Pi (no details.unavailable) and avoids alias/CJK/notOffered false positives", async () => {
    const config: McpConfig = {
      mcpServers: {
        "audit-logs": { command: "disabled-audit", disabled: true },
        audit_logs: { command: "enabled-audit" },
        生产: { command: "prod" },
        git__status: { command: "git-status" },
      },
    };
    const state = createTestState({ config });
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.initializeMcp.mockResolvedValue(state);
    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });

      // Official Pi omits details.unavailable; disabled alias before enabled server must still match enabled server.
      const official = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "official-miss",
        toolName: "tool_search",
        input: { query: "+AUDIT-LOGS" },
        content: [{ type: "text", text: "No matching tools found." }],
        details: { loaded: [] },
        isError: false,
      });
      expect(official?.content).toEqual([
        { type: "text", text: "No matching tools found." },
        {
          type: "text",
          text: '"audit_logs" is configured, but its tool catalog is not loaded in this session. Use mcp({ action: "connect", server: "audit_logs" }) to load it.',
        },
      ]);

      const fullNameMiss = () =>
        host.runner.emitToolResult({
          type: "tool_result",
          toolCallId: "official-full-name",
          toolName: "tool_search",
          input: { query: "mcp__audit_logs__list_events" },
          content: [{ type: "text", text: "No matching tools found." }],
          details: { loaded: [] },
          isError: false,
        });
      expect((await fullNameMiss())?.content).toEqual(official?.content);

      // Two different server names can share a provider prefix. A connected
      // server is still a possible owner even when its catalog lacks this tool.
      state.config.mcpServers["audit-logs"] = { command: "enabled-audit" };
      state.toolMetadata.set("audit-logs", []);
      expect(await fullNameMiss()).toBeUndefined();

      // Unrelated CJK names must not collide through lossy underscore normalization.
      const cjkMiss = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "cjk-miss",
        toolName: "tool_search",
        input: { query: "开发" },
        content: [
          { type: "text", text: "No tool or server in this session has 开发 in its name." },
        ],
        details: { loaded: [], unavailable: ["开发"] },
        isError: false,
      });
      expect(cjkMiss).toBeUndefined();

      // Inactive notOffered tools in details.unavailable without an unknown-name line must not suggest an unrelated server.
      const inactiveTool = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "inactive-tool",
        toolName: "tool_search",
        input: { query: "status" },
        content: [{ type: "text", text: "git__status is not offered in this session." }],
        details: { loaded: [], unavailable: ["git__status"] },
        isError: false,
      });
      expect(inactiveTool).toBeUndefined();

      // Fitch Pi already-active hits omit details.unavailable and must not fall into the official-Pi miss path.
      const alreadyActive = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "already-active",
        toolName: "tool_search",
        input: { query: "audit_logs" },
        content: [
          { type: "text", text: "mcp__github__audit_logs is already active; call it directly." },
        ],
        details: { loaded: [], active: ["mcp__github__audit_logs"] },
        isError: false,
      });
      expect(alreadyActive).toBeUndefined();
    } finally {
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      await host.dispose();
    }
  });
});
