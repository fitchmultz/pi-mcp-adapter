import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type * as Init from "../init-catalog.ts";
import type * as HostCatalog from "../host-catalog.ts";

// These fixtures supply a live initialization promise regardless of configured lifecycle.
vi.mock("../host-catalog.ts", async (original) => {
  const catalog = await original<typeof HostCatalog>();
  return {
    ...catalog,
    startupMode: (...args: Parameters<typeof HostCatalog.startupMode>) => ({
      ...catalog.startupMode(...args),
      deferred: false,
    }),
  };
});
import type * as MetadataCacheModule from "../metadata-cache.ts";
import {
  MAX_CODEMODE_SUMMARY_CHARS,
  MAX_SERVERS_SECTION_CHARS,
  MCP_SERVERS_SECTION,
  mcpCodemodeSummary,
  renderMcpServersSection,
} from "../mcp-servers-prompt.ts";
import { computeServerHash, reconstructToolMetadata } from "../metadata-cache.ts";
import { createMcpAdapter } from "../index.ts";
import { formatToolName } from "../tool-names.ts";
import type { McpConfig, ServerEntry } from "../types.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";

const mocks = vi.hoisted(() => ({
  initializeMcp: vi.fn<typeof Init.initializeMcp>(),
  loadMetadataCache: vi.fn<typeof MetadataCacheModule.loadMetadataCache>(),
  flushMetadataCache: vi.fn<typeof Init.flushMetadataCache>(),
  updateStatusBar: vi.fn<typeof Init.updateStatusBar>(),
}));

vi.mock("../init-catalog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Init>()),
  initializeMcp: mocks.initializeMcp,
  flushMetadataCache: mocks.flushMetadataCache,
  updateStatusBar: mocks.updateStatusBar,
}));

vi.mock("../metadata-cache.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof MetadataCacheModule>()),
  loadMetadataCache: mocks.loadMetadataCache,
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe("<mcp_servers> system prompt section and lifecycle", () => {
  it("renders sorted enabled servers with description/instructions fallback and stays within 4096 chars", () => {
    const beta = { command: "beta" };
    const config: McpConfig = {
      mcpServers: {
        zeta: { command: "zeta", description: "Zeta usage:\n\nZeta search\nSecond line ignored" },
        alpha: { command: "alpha" },
        disabled_one: { command: "off", disabled: true, description: "Hidden" },
        beta,
      },
      settings: { disableProxyTool: true },
    };
    const instructions = new Map([["alpha", "Alpha live instructions\nDetails omitted"]]);
    const cache = {
      version: 2,
      servers: {
        beta: {
          configHash: computeServerHash(beta),
          tools: [],
          resources: [],
          instructions: "Beta usage:\nBeta cached summary",
          cachedAt: Date.now(),
        },
      },
    };

    const section = renderMcpServersSection(config, instructions, cache);
    assert.ok(section !== undefined);
    expect(section).not.toContain("disabled_one");
    expect(section).not.toContain("with `mcp`");
    expect(section).toContain("- alpha: Alpha live instructions");
    expect(section).toContain("- beta: Beta cached summary");
    expect(section).toContain("- zeta: Zeta search");
    expect(section.indexOf("- alpha:")).toBeLessThan(section.indexOf("- beta:"));
    expect(section.indexOf("- beta:")).toBeLessThan(section.indexOf("- zeta:"));
    expect(section).not.toContain("Second line ignored");

    expect(
      renderMcpServersSection(
        { mcpServers: { off: { command: "off", disabled: true } } },
        new Map(),
        null,
      ),
    ).toBeUndefined();

    const hugeServers: McpConfig["mcpServers"] = {};
    for (let i = 0; i < 160; i++) {
      hugeServers[`server-${String(i).padStart(3, "0")}-long-namespace-name`] = {
        command: "demo",
        description: "Detailed server description ".repeat(15),
      };
    }
    const bounded = renderMcpServersSection({ mcpServers: hugeServers }, new Map(), null);
    assert.ok(bounded !== undefined);
    expect(bounded.length).toBeLessThanOrEqual(MAX_SERVERS_SECTION_CHARS);
    expect(bounded).toContain("more server");
  });

  it("caps an individual server summary at 250 characters", () => {
    const description = "x".repeat(300);
    const section = renderMcpServersSection(
      { mcpServers: { docs: { command: "docs", description } } },
      new Map(),
      null,
    );
    expect(section?.split("\n").at(-1)).toBe(`- docs: ${"x".repeat(249)}…`);
  });

  it("caps <codemode> namespace summaries to crisp 1-liners at sentence, clause, or word boundaries", () => {
    expect(mcpCodemodeSummary("x".repeat(300), undefined)).toBe(
      `${"x".repeat(MAX_CODEMODE_SUMMARY_CHARS - 1)}…`,
    );

    // Multi-sentence raw instructions stop cleanly at the first sentence, ignoring domain dots and abbreviations.
    expect(
      mcpCodemodeSummary(
        undefined,
        "This is an MCP server for Datadog (e.g. logs, traces at docs.datadoghq.com). See Datadog docs if unsure. When `execute_code` is available, prefer it.",
      ),
    ).toBe("This is an MCP server for Datadog (e.g. logs, traces at docs.datadoghq.com).");

    // Long first sentence with balanced colon clause cuts cleanly before the colon instead of inside parentheses or mid-word.
    expect(
      mcpCodemodeSummary(
        undefined,
        "The user's deployed Cloudflare resources (Workers, D1, R2, KV, DNS): what is deployed, how it's set up and what it's connected to. Local files show what's intended.",
      ),
    ).toBe("The user's deployed Cloudflare resources (Workers, D1, R2, KV, DNS)");

    // Long first sentence without strong clause separator cuts at a balanced comma or word/code boundary, never mid-word or mid-backtick.
    const commaBounded = mcpCodemodeSummary(
      undefined,
      "Begin with tars_status, then use an exact ID in tars_activity or tars_investigate, search tars_events in the same window, and retrieve proof.",
    );
    expect(commaBounded).toBe(
      "Begin with tars_status, then use an exact ID in tars_activity or tars_investigate…",
    );
    expect(commaBounded.length).toBeLessThanOrEqual(MAX_CODEMODE_SUMMARY_CHARS);

    const shortMultiSentence = mcpCodemodeSummary(
      undefined,
      "Welcome. Search deployment logs by service and environment.",
    );
    expect(shortMultiSentence).toBe("Welcome. Search deployment logs by service and environment.");

    const codeSpanBounded = mcpCodemodeSummary(
      undefined,
      "Search and retrieve public game development documentation across every SDK release using `execute_very_long_tool_name` for lookups",
    );
    expect(codeSpanBounded).toBe(
      "Search and retrieve public game development documentation across every SDK release using…",
    );
    expect(codeSpanBounded.length).toBeLessThanOrEqual(MAX_CODEMODE_SUMMARY_CHARS);
  });

  it("renders cache-stable <mcp_servers> in Pi system prompt even with disableProxyTool and surfaces tool_search instructions once", async () => {
    const config: McpConfig = {
      mcpServers: {
        docs: {
          command: "docs",
          description: "Docs catalog",
          directTools: ["ping"],
        },
        issues: { command: "issues" },
      },
      settings: { disableProxyTool: true, freezeDirectTools: true },
    };
    const state = createTestState({ config });
    state.toolMetadata.set("docs", [
      { name: "mcp__docs__ping", originalName: "ping", description: "Ping" },
    ]);
    state.toolMetadata.set("issues", [
      { name: "mcp__issues__list", originalName: "list", description: "List issues" },
    ]);
    state.serverInstructions.set("issues", "Always pass team_id when querying issues.");
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.initializeMcp.mockResolvedValue(state);

    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });

      const first = await host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "hello" },
        { cwd: host.context.cwd },
      );
      const firstSection = first.systemPromptOptions.sections[MCP_SERVERS_SECTION];
      assert.ok(firstSection !== undefined);
      expect(firstSection).toContain("- docs: Docs catalog");
      expect(firstSection).toContain("- issues: Always pass team_id when querying issues.");
      expect(firstSection).not.toContain("with `mcp`");

      // Mutating instructions after freeze keeps the <mcp_servers> section byte-identical.
      state.serverInstructions.set("issues", "Changed instructions after reconnect");
      const second = await host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "hello again" },
        { cwd: host.context.cwd },
      );
      expect(second.systemPromptOptions.sections[MCP_SERVERS_SECTION]).toBe(firstSection);

      // Inline codemode declarations surface instructions once, even across a later direct load.
      const firstLoad = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "ts-1",
        toolName: "tool_search",
        input: { query: "issues" },
        content: [{ type: "text", text: "Found 1 tool." }],
        details: { loaded: [], inline: ["mcp__issues__list"] },
        isError: false,
      });
      assert.ok(firstLoad?.content !== undefined);
      expect(firstLoad.content).toHaveLength(2);
      const secondBlock = firstLoad.content[1];
      assert.ok(secondBlock?.type === "text");
      expect(secondBlock.text).toContain("Server instructions (issues):");
      expect(secondBlock.text).toContain("Changed instructions after reconnect");

      const secondLoad = await host.runner.emitToolResult({
        type: "tool_result",
        toolCallId: "ts-2",
        toolName: "tool_search",
        input: { query: "issues" },
        content: [{ type: "text", text: "Loaded 1 tool." }],
        details: { loaded: ["mcp__issues__list"] },
        isError: false,
      });
      expect(secondLoad).toBeUndefined();

      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      await host.dispose();
    }
  });

  it("surfaces cached tool instructions on the first turn before initialization finishes", async () => {
    const issues = { url: "https://issues.example.test/mcp", auth: false as const };
    const config: McpConfig = { mcpServers: { issues }, settings: { disableProxyTool: true } };
    const state = createTestState({ config });
    const init = Promise.withResolvers<typeof state>();
    mocks.initializeMcp.mockReturnValue(init.promise);
    mocks.loadMetadataCache.mockReturnValue({
      version: 2,
      servers: {
        issues: {
          configHash: computeServerHash(issues),
          cachedAt: Date.now(),
          resources: [],
          tools: [{ name: "list", inputSchema: { type: "object" } }],
          instructions: "Always pass team_id.",
        },
      },
    });

    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });
      await host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "List my issues" },
        { cwd: host.context.cwd },
      );
      expect(host.runner.getToolDefinition("mcp__issues__list")?.exposure).toBe("deferred");
      const event = {
        type: "tool_result",
        toolCallId: "cached-search",
        toolName: "tool_search",
        input: { query: "issues" },
        content: [{ type: "text", text: "Loaded 1 tool." }],
        details: { loaded: ["mcp__issues__list"] },
        isError: false,
      } as const;
      const result = await host.runner.emitToolResult({ ...event, content: [...event.content] });
      expect(result?.content).toEqual([
        ...event.content,
        { type: "text", text: "Server instructions (issues):\nAlways pass team_id." },
      ]);
      expect(
        await host.runner.emitToolResult({
          ...event,
          toolCallId: "cached-search-again",
          content: [...event.content],
        }),
      ).toBeUndefined();
    } finally {
      init.resolve(state);
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      await host.dispose();
    }
  });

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

  it("refreshes deferred catalog tools under freezeDirectTools while keeping pinned tools frozen", async () => {
    const config: McpConfig = {
      mcpServers: {
        demo: { command: "demo", directTools: ["pinned"] },
      },
      settings: { freezeDirectTools: true },
    };
    const state = createTestState({ config });
    state.toolMetadata.set("demo", [
      { name: "mcp__demo__pinned", originalName: "pinned", description: "Pinned v1" },
      { name: "mcp__demo__deferred", originalName: "deferred", description: "Deferred v1" },
    ]);
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.initializeMcp.mockResolvedValue(state);

    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });
      expect(host.runner.getToolDefinition("mcp__demo__pinned")?.description).toBe("Pinned v1");
      expect(host.runner.getToolDefinition("mcp__demo__deferred")?.description).toBe("Deferred v1");
      const activeBefore = host.api.getActiveTools();

      state.toolMetadata.set("demo", [
        { name: "mcp__demo__pinned", originalName: "pinned", description: "Pinned v2" },
        { name: "mcp__demo__deferred", originalName: "deferred", description: "Deferred v2" },
        { name: "mcp__demo__added", originalName: "added", description: "Added deferred" },
      ]);
      await state.onToolMetadataUpdated?.("demo", "tools-list-changed");

      // Pinned tool and active tool set stay frozen.
      expect(host.runner.getToolDefinition("mcp__demo__pinned")?.description).toBe("Pinned v1");
      expect(host.api.getActiveTools()).toEqual(activeBefore);
      // Deferred tools refresh cleanly.
      expect(host.runner.getToolDefinition("mcp__demo__deferred")?.description).toBe("Deferred v2");
      expect(host.runner.getToolDefinition("mcp__demo__added")?.exposure).toBe("deferred");

      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      await host.dispose();
    }
  });

  it("awaits cold-cache directTools from mcp.json at session_start without MCP_DIRECT_TOOLS env", async () => {
    const config: McpConfig = {
      mcpServers: {
        cold: { command: "cold", directTools: true },
      },
    };
    const state = createTestState({ config });
    state.toolMetadata.set("cold", [
      { name: "mcp__cold__ping", originalName: "ping", description: "Ping" },
    ]);
    const deferredInit = Promise.withResolvers<typeof state>();
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.initializeMcp.mockReturnValue(deferredInit.promise);

    const directory = await mkdtemp(join(tmpdir(), "pi-mcp-cold-direct-"));
    try {
      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd: directory,
        agentDir: directory,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [createMcpAdapter({ config })],
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd: directory,
        agentDir: directory,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(directory),
        noTools: "builtin",
      });
      try {
        let bound = false;
        const bindPromise = (async () => {
          await session.bindExtensions({});
          bound = true;
        })();
        await delay(25);
        expect(bound).toBe(false);

        deferredInit.resolve(state);
        await bindPromise;
        expect(bound).toBe(true);
        expect(session.getActiveToolNames()).toContain("mcp__cold__ping");

        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        await Promise.try(() => session.dispose());
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("avoids scanning pi.getAllTools() on every before_agent_start turn when codemode is active", async () => {
    const docs = {
      url: "https://docs.example.test/mcp",
      description: "Docs catalog",
      auth: false as const,
    };
    const remote = { url: "https://remote.example.test/mcp", description: "Remote catalog" };
    const config: McpConfig = {
      mcpServers: { docs, remote },
      settings: { disableProxyTool: true },
    };
    const state = createTestState({ config });
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.loadMetadataCache.mockReturnValue({
      version: 2,
      servers: {
        docs: {
          configHash: computeServerHash(docs),
          cachedAt: Date.now(),
          resources: [],
          tools: [{ name: "search", description: "Search docs", inputSchema: { type: "object" } }],
        },
      },
    });

    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      host.api.registerTool({
        name: "codemode",
        label: "Codemode",
        description: "Run JS against deferred tools",
        reachesTools: () => "all",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
      });
      host.api.setActiveTools([...host.api.getActiveTools(), "codemode"]);

      await host.runner.emit({ type: "session_start", reason: "startup" });
      const first = await host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "turn 1" },
        { cwd: host.context.cwd },
      );
      expect(first.systemPromptOptions.sections[MCP_SERVERS_SECTION]).toContain("- remote:");
      expect(first.systemPromptOptions.sections[MCP_SERVERS_SECTION]).not.toContain("- docs:");

      const getAllToolsSpy = vi.spyOn(host.api, "getAllTools");
      const second = await host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "turn 2" },
        { cwd: host.context.cwd },
      );
      expect(second.systemPromptOptions.sections[MCP_SERVERS_SECTION]).toBe(
        first.systemPromptOptions.sections[MCP_SERVERS_SECTION],
      );
      expect(getAllToolsSpy).not.toHaveBeenCalled();

      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      await host.dispose();
    }
  });

  it("skips duplicate startup syncTools in completeHostInitialization when cached lazy startup connects zero servers", async () => {
    const docs: ServerEntry = {
      url: "https://docs.example.test/mcp",
      description: "Docs catalog",
      auth: false,
    };
    const config: McpConfig = { mcpServers: { docs } };
    const docsEntry: MetadataCacheModule.ServerCacheEntry = {
      configHash: computeServerHash(docs),
      cachedAt: Date.now(),
      resources: [],
      tools: [{ name: "search", description: "Search docs", inputSchema: { type: "object" } }],
    };
    // A shallow freeze cannot establish ownership of the nested descriptors. Use the
    // real cache boundary so both startup phases read the same immutable projection.
    const directory = await mkdtemp(join(tmpdir(), "pi-mcp-cached-start-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", directory);
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      mocks.loadMetadataCache.mockReset();
      await rm(directory, { recursive: true, force: true });
    });
    const disk = await vi.importActual<typeof MetadataCacheModule>("../metadata-cache.ts");
    expect(disk.saveMetadataCache({ version: 2, servers: { docs: docsEntry } })).toBe("saved");
    const entry = disk.loadMetadataCache(true, config)?.servers["docs"];
    assert.ok(entry);
    const state = createTestState({ config });
    state.toolMetadata.set("docs", reconstructToolMetadata("docs", entry, undefined, docs));
    const init = Promise.withResolvers<typeof state>();
    mocks.loadMetadataCache.mockImplementation(disk.loadMetadataCache);
    mocks.initializeMcp.mockReturnValue(init.promise);

    const host = await createTestExtensionContext("builtin", createMcpAdapter({ config }));
    try {
      await host.runner.emit({ type: "session_start", reason: "startup" });
      expect(host.runner.getToolDefinition("mcp__docs__search")?.exposure).toBe("deferred");

      // Once initialization settles with 0 connected servers and identical cached toolMetadata,
      // completeHostInitialization must skip the duplicate syncTools() pass.
      const loadCacheCallsBeforeSettle = mocks.loadMetadataCache.mock.calls.length;
      const getAllToolsSpy = vi.spyOn(host.api, "getAllTools");
      const settled = Promise.withResolvers<undefined>();
      mocks.updateStatusBar.mockImplementationOnce(() => settled.resolve(undefined));
      init.resolve(state);
      await settled.promise;
      expect(getAllToolsSpy).not.toHaveBeenCalled();
      // Only syncPrompts reads cache; syncTools did not run again.
      expect(
        mocks.loadMetadataCache.mock.calls.length - loadCacheCallsBeforeSettle,
      ).toBeLessThanOrEqual(1);
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      await host.dispose();
    }
  });
});
