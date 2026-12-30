import assert from "node:assert/strict";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { firstText, parsedRecord, proxyRuntimeConnection } from "./fixtures/proxy-runtime.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeCall,
  executeConnect,
  executeDescribe,
  executeList,
  executeSearch,
  executeStatus,
} from "../proxy-modes.ts";
import { clearFailure, recordFailure } from "../init-status.ts";
import type { McpExtensionState } from "../state.ts";

function createState(): McpExtensionState {
  return createTestState({
    config: {
      settings: { toolPrefix: "server" },
      mcpServers: {
        demo: { command: "npx", args: ["demo"] },
      },
    },
    toolMetadata: new Map([
      [
        "demo",
        [
          {
            name: "demo_search",
            originalName: "search",
            description: "Search demo records",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "demo_find",
            originalName: "find",
            description: "Find demo records",
          },
        ],
      ],
    ]),
    serverInstructions: new Map(),
    failureTracker: new Map(),
  });
}

describe("proxy discovery", () => {
  const anyNumber: unknown = expect.any(Number);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it("returns exact input/output schemas and guidance in describe and search content", () => {
    const state = createState();
    const tool = state.toolMetadata.get("demo")?.[0];
    assert.ok(tool);
    tool.inputSchema = {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Unique lookup guidance",
          pattern: "^[a-z]+$",
          default: "open",
        },
      },
      additionalProperties: false,
    };
    tool.outputSchema = {
      type: "object",
      properties: { total: { type: "integer" } },
      required: ["total"],
    };
    tool.title = "Record search";
    tool._meta = { "example/hint": "retain" };
    const described = parsedRecord(firstText(executeDescribe(state, "demo_search")));
    expect(described).toMatchObject({
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      title: tool.title,
      _meta: tool._meta,
    });
    expect(described).not.toHaveProperty("inputTypeScript");
    const compact = firstText(executeSearch(state, { query: "unique lookup" }));
    expect(compact).toContain("demo_search");
    expect(compact).not.toContain('"inputSchema"');
    const text = firstText(executeSearch(state, { query: "unique lookup", includeSchemas: true }));
    const searched = parsedRecord(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    expect(searched["inputSchema"]).toEqual(tool.inputSchema);
    expect(searched["outputSchema"]).toEqual(tool.outputSchema);
  });

  it("reports partial catalog coverage and keeps resources out of the tool inventory", () => {
    const state = createState();
    state.config.mcpServers["unknown"] = { command: "not-started" };
    const metadata = state.toolMetadata.get("demo");
    assert.ok(metadata);
    metadata.push({
      name: "demo_read_guide",
      originalName: "read_guide",
      description: "Guide",
      resourceUri: "docs://guide",
    });
    const search = executeSearch(state, { query: "guide" });
    expect(search.details).toMatchObject({
      count: 0,
      coverage: { complete: false, unknownServers: ["unknown"] },
    });
    expect(firstText(search)).toContain("Catalog is incomplete");
    expect(executeList(state, "demo").details["count"]).toBe(2);
    expect(executeStatus(state).details["totalTools"]).toBe(2);
  });

  it("searches MCP tools only", () => {
    const result = executeSearch(createState(), { query: "read" });

    expect(firstText(result)).toBe('No tools matching "read"');
    expect(result.details).toMatchObject({ count: 0, matches: [] });
  });

  it("treats a long query as plain text rather than a pattern", () => {
    const result = executeSearch(createState(), { query: ".*[unknown](terms)? ".repeat(40) });

    expect(result.details).toMatchObject({ count: 0 });
  });

  it("paginates server listings", () => {
    const result = executeList(createState(), "demo", 1, 0);

    expect(firstText(result)).toContain("demo_search");
    expect(firstText(result)).not.toContain("demo_find");
    expect(firstText(result)).toContain(
      '1-1 of 2 — mcp({ action: "list", server: "demo", limit: 1, offset: 1 }) for more',
    );
    expect(result.details).toMatchObject({
      count: 2,
      hasMore: true,
      nextOffset: 1,
      tools: ["demo_search"],
    });
  });

  it("explains an out-of-range server-list offset", () => {
    const result = executeList(createState(), "demo", 1, 99);

    expect(firstText(result)).toBe(
      'No tools at offset 99; "demo" has 2 tools. Retry with mcp({ action: "list", server: "demo", limit: 1, offset: 0 }).',
    );
    expect(result.details).toMatchObject({ error: "offset_out_of_range", count: 2, tools: [] });
  });

  it("explains lazy connection state", () => {
    const result = executeStatus(createState());

    expect(firstText(result)).toContain(
      "MCP: 0/1 connected, 2 tools available (calls connect lazily)",
    );
  });

  it("returns ranked paged search details", () => {
    const result = executeSearch(createState(), {
      query: "demo",
      includeSchemas: false,
      limit: 1,
      offset: 0,
    });

    expect(firstText(result)).toContain(
      '1-1 of 2 — mcp({ action: "search", query: "demo", limit: 1, offset: 1 }) for more',
    );

    expect(result.details).toMatchObject({
      count: 2,
      hasMore: true,
      nextOffset: 1,
      matches: [{ server: "demo", tool: "demo_find", score: anyNumber }],
    });
  });

  it("keeps the default compact schema mode implicit and preserves includeSchemas: true in continuations", () => {
    const compact = executeSearch(createState(), { query: "demo", limit: 1, offset: 0 });
    expect(firstText(compact)).not.toContain("includeSchemas");
    const expanded = executeSearch(createState(), {
      query: "demo",
      includeSchemas: true,
      limit: 1,
      offset: 0,
    });
    expect(firstText(expanded)).toContain(
      'mcp({ action: "search", query: "demo", includeSchemas: true, limit: 1, offset: 1 })',
    );
  });

  it("preserves server-scoped search in continuation and retry calls", () => {
    const state = createState();
    const page = executeSearch(state, {
      query: "demo",
      server: "demo",
      includeSchemas: true,
      limit: 1,
      offset: 0,
    });
    const retry = executeSearch(state, {
      query: "demo",
      server: "demo",
      includeSchemas: true,
      limit: 1,
      offset: 99,
    });

    expect(firstText(page)).toContain(
      'mcp({ action: "search", query: "demo", server: "demo", includeSchemas: true, limit: 1, offset: 1 })',
    );
    expect(firstText(retry)).toContain(
      'mcp({ action: "search", query: "demo", server: "demo", includeSchemas: true, limit: 1, offset: 0 })',
    );
  });

  it("paginates search results without changing their order", () => {
    const result = executeSearch(createState(), {
      query: "demo",
      includeSchemas: false,
      limit: 1,
      offset: 1,
    });

    expect(firstText(result)).toContain("2-2 of 2 — end");
    expect(result.details).toMatchObject({
      count: 2,
      hasMore: false,
      nextOffset: null,
      matches: [{ server: "demo", tool: "demo_search", score: anyNumber }],
    });
  });

  it("explains an out-of-range search offset", () => {
    const result = executeSearch(createState(), {
      query: "demo",
      includeSchemas: false,
      limit: 1,
      offset: 99,
    });

    expect(firstText(result)).toContain("No search results at offset 99; 2 tools match");
    expect(result.details).toMatchObject({ error: "offset_out_of_range", count: 2, matches: [] });
  });

  it("scopes prefix-mangled suggestions to the matching server", () => {
    const state = createState();
    state.config.mcpServers["noise"] = { command: "npx", args: ["noise"] };
    state.toolMetadata.set("noise", [
      {
        name: "noise_search",
        originalName: "search",
        description: "Search demo records",
      },
    ]);

    const result = executeDescribe(state, "demo_sear");

    expect(result.details).toMatchObject({ suggestions: ["demo_search"] });
    expect(firstText(result)).toContain(
      'Inspect with mcp({ action: "describe", tool: "demo_search" })',
    );
  });

  it("keeps cached prefixed call typos bounded without connecting", async () => {
    const state = createState();
    const connect = vi.spyOn(state.manager, "connect");

    const result = await executeCall(state, { toolName: "demo_sear" });

    expect(connect).not.toHaveBeenCalled();
    expect(firstText(result)).toContain("Did you mean: demo_search");
    expect(firstText(result)).not.toContain("demo_find");
    expect(firstText(result)).toContain('mcp({ action: "connect", server: "demo" })');
    expect(firstText(result).length).toBeLessThan(300);

    const missing = await executeCall(state, { toolName: "demo_new_tool" });
    expect(firstText(missing)).toContain('mcp({ action: "connect", server: "demo" })');
    expect(connect).not.toHaveBeenCalled();
  });

  it("prefers the explicit server's original tool name over another server's exact name", async () => {
    const state = createState();
    state.config.mcpServers["noise"] = { command: "noise", toolPrefix: "none" };
    state.toolMetadata.set("noise", [
      { name: "search", originalName: "search", description: "Search noise" },
    ]);

    const definition = state.config.mcpServers["demo"];
    assert.ok(definition);
    const connection = await proxyRuntimeConnection(definition);
    const callTool = vi.spyOn(connection.client, "callTool");
    vi.spyOn(state.manager, "getConnection").mockImplementation((server) =>
      server === "demo" ? connection : undefined,
    );
    const result = await executeCall(state, { toolName: "search", serverOverride: "demo" });

    expect(result.details).toMatchObject({ server: "demo", tool: "search" });
    expect(callTool).toHaveBeenCalledOnce();
    expect(firstText(result)).toBe("demo result");
  });

  it("normalizes the explicit server's original tool name before redirecting", async () => {
    const state = createState();
    state.config.mcpServers["noise"] = { command: "noise", toolPrefix: "none" };
    state.toolMetadata.set("demo", [
      { name: "demo_list_issues", originalName: "list_issues", description: "List demo issues" },
    ]);
    state.toolMetadata.set("noise", [
      { name: "list_issues", originalName: "list_issues", description: "List noise issues" },
    ]);

    const result = await executeCall(state, { toolName: "list-issues", serverOverride: "demo" });

    expect(result.details).toMatchObject({ hintServer: "demo", suggestions: ["demo_list_issues"] });
    expect(firstText(result)).not.toContain('server "noise"');
  });

  it("suggests unprefixed tools when an explicit server is provided", async () => {
    const state = createState();
    const definition = state.config.mcpServers["demo"];
    assert.ok(definition);
    definition.toolPrefix = "none";
    state.toolMetadata.set("demo", [
      { name: "search", originalName: "search", description: "Search" },
    ]);

    const result = await executeCall(state, { toolName: "sear", serverOverride: "demo" });

    expect(result.details).toMatchObject({ hintServer: "demo", suggestions: ["search"] });
  });

  it("recovers from an explicit server that does not own the tool", async () => {
    const state = createState();
    state.config.mcpServers["gh"] = { command: "gh" };
    state.config.mcpServers["slack"] = { command: "slack" };
    state.toolMetadata = new Map([
      ["gh", [{ name: "gh_list_issues", originalName: "list_issues", description: "List issues" }]],
      [
        "slack",
        [
          { name: "slack_send", originalName: "send", description: "Send" },
          { name: "gh_list_issue", originalName: "gh_list_issue", description: "Near match" },
        ],
      ],
    ]);

    const result = await executeCall(state, {
      toolName: "gh_list_issues",
      serverOverride: "slack",
    });

    expect(result.details).toMatchObject({
      hintServer: "slack",
      suggestedServer: "gh",
      suggestions: ["gh_list_issues"],
    });
    expect(firstText(result)).toBe(
      'Tool "gh_list_issues" is on server "gh", not "slack". Retry the same call with server: "gh" or omit server.',
    );

    const alias = await executeCall(state, { toolName: "gh-list-issues", serverOverride: "slack" });
    expect(alias.details).toMatchObject({ suggestedServer: "gh" });
  });

  it("uses effective per-server prefixes for lazy routing", async () => {
    const state = createState();
    state.config.mcpServers = {
      "github-enterprise": { command: "enterprise", toolPrefix: "none" },
      github: { command: "github" },
    };
    state.toolMetadata = new Map([
      [
        "github-enterprise",
        [
          {
            name: "search",
            originalName: "search",
            description: "Search enterprise",
          },
        ],
      ],
    ]);
    const connect = vi
      .spyOn(state.manager, "connect")
      .mockRejectedValue(new Error("stop after routing"));

    await executeCall(state, { toolName: "github_enterprise_search" });

    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0]?.[0]).toBe("github");
  });

  it("honors a server prefix override when the global prefix is none", async () => {
    const state = createState();
    state.config.settings = { toolPrefix: "none" };
    state.config.mcpServers = { github: { command: "github", toolPrefix: "server" } };
    state.toolMetadata.clear();
    const connect = vi
      .spyOn(state.manager, "connect")
      .mockRejectedValue(new Error("stop after routing"));

    await executeCall(state, { toolName: "github_search" });

    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0]?.[0]).toBe("github");
  });

  it("reports equal-prefix ambiguity without fabricated candidates or connection attempts", async () => {
    const state = createState();
    state.config.mcpServers = {
      "github-enterprise": { command: "enterprise" },
      github_enterprise: { command: "github" },
    };
    state.toolMetadata.clear();
    const connect = vi.spyOn(state.manager, "connect");

    const result = await executeCall(state, { toolName: "github_enterprise_search" });

    expect(connect).not.toHaveBeenCalled();
    expect(result.details).toEqual({
      mode: "call",
      error: "ambiguous_tool",
      requestedTool: "github_enterprise_search",
    });
    expect(firstText(result)).toBe(
      'Tool "github_enterprise_search" is ambiguous. Specify its exact server and tool name; no call was dispatched.',
    );
  });

  it("does not connect a shorter overlapping prefix after a cached miss", async () => {
    const state = createState();
    state.config.mcpServers = {
      "github-enterprise": { command: "enterprise" },
      github: { command: "github" },
    };
    state.toolMetadata = new Map([
      [
        "github-enterprise",
        [
          {
            name: "github_enterprise_search",
            originalName: "search",
            description: "Search enterprise",
          },
        ],
      ],
    ]);
    const connect = vi.spyOn(state.manager, "connect");

    const result = await executeCall(state, { toolName: "github_enterprise_sear" });

    expect(connect).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      hintServer: "github-enterprise",
      suggestions: ["github_enterprise_search"],
    });
  });

  it("tells callers to invoke native Pi tools directly", async () => {
    const host = await createTestExtensionContext("builtin");
    let result;
    try {
      assert.ok(host.api.getAllTools().some((tool) => tool.name === "read"));
      result = await executeCall(createState(), {
        toolName: "read",
        getPiTools: () => host.api.getAllTools(),
      });
    } finally {
      await host.dispose();
    }

    expect(firstText(result)).toBe(
      '"read" is a native Pi tool. Call read directly instead of using mcp({ action: "call", tool: "read" }).',
    );
    expect(result.details).toMatchObject({ error: "native_tool", requestedTool: "read" });
  });

  it("surfaces sanitized failure reasons, retry countdown, and connect bypass guidance in server_backoff", async () => {
    vi.useFakeTimers();
    const state = createState();
    recordFailure(state, "demo", "ECONNREFUSED \x1b]52;c;secret\x07port 8123");

    const result = await executeCall(state, { toolName: "demo_search", args: {} });
    const text = firstText(result);

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      error: "server_backoff",
      dispatched: false,
      server: "demo",
      tool: "search",
      failedAgoSeconds: 0,
      retryAfterSeconds: 2,
      failureMessage: "ECONNREFUSED port 8123",
    });
    expect(text).toContain("retry in 2s");
    expect(text).toContain("ECONNREFUSED port 8123");
    expect(text).toContain('mcp({ action: "connect", server: "demo" })');
    expect(text).not.toContain("secret");

    // Explicit connect bypasses backoff immediately.
    const definition = state.config.mcpServers["demo"];
    assert.ok(definition);
    const liveConnection = await proxyRuntimeConnection(definition);
    vi.spyOn(state.manager, "connect").mockResolvedValueOnce(liveConnection);
    const connected = await executeConnect(state, { serverName: "demo" });
    expect(connected.details).not.toHaveProperty("error");
    expect(state.failureMessages.has("demo")).toBe(false);
  });

  it("surfaces failure reasons in status both during backoff and after backoff expires until clearFailure", () => {
    vi.useFakeTimers();
    const state = createState();
    recordFailure(state, "demo", "spawn ENOENT \x1b[31mmissing-binary\x1b[0m");

    const duringBackoff = executeStatus(state);
    expect(firstText(duringBackoff)).toContain(
      "✗ demo (failed 0s ago — spawn ENOENT missing-binary)",
    );
    expect(duringBackoff.details).toMatchObject({
      servers: [
        expect.objectContaining({
          name: "demo",
          status: "failed",
          failureMessage: "spawn ENOENT missing-binary",
        }),
      ],
    });

    // Advance past the 2s initial backoff: status transitions to cached, but last error survives.
    vi.advanceTimersByTime(2_000);
    const afterExpiry = executeStatus(state);
    expect(firstText(afterExpiry)).toContain(
      "○ demo (2 tools, cached; last error: spawn ENOENT missing-binary)",
    );
    expect(afterExpiry.details).toMatchObject({
      servers: [
        expect.objectContaining({
          name: "demo",
          status: "cached",
          failedAgo: null,
          failureMessage: "spawn ENOENT missing-binary",
        }),
      ],
    });

    // Once cleared, failure diagnostics disappear from status.
    clearFailure(state, "demo");
    const afterClear = executeStatus(state);
    expect(firstText(afterClear)).toContain("○ demo (2 tools, cached)");
    expect(firstText(afterClear)).not.toContain("last error");
    expect(afterClear.details).toMatchObject({
      servers: [expect.objectContaining({ name: "demo", status: "cached" })],
    });
    const servers = afterClear.details["servers"];
    assert.ok(Array.isArray(servers));
    expect(servers[0]).not.toHaveProperty("failureMessage");
  });

  it("scopes tool_not_found suggestions strictly to the requested server and hints undiscovered servers", async () => {
    const state = createState();
    state.config.mcpServers = {
      "cloudflare-workos": { command: "cf" },
      slack: { command: "slack" },
      linear: { command: "linear" },
    };
    state.toolMetadata = new Map([
      [
        "cloudflare-workos",
        [
          {
            name: "mcp__cloudflare_workos__list_workers",
            originalName: "list_workers",
            description: "List Cloudflare workers",
          },
        ],
      ],
      [
        "slack",
        [
          {
            name: "mcp__slack__post_message",
            originalName: "post_message",
            description: "Post a Slack message",
          },
        ],
      ],
    ]);

    const callMiss = await executeCall(state, {
      toolName: "post_channel_reply",
      serverOverride: "cloudflare-workos",
    });
    expect(callMiss.details).toMatchObject({
      error: "tool_not_found",
      hintServer: "cloudflare-workos",
      suggestions: [],
    });
    expect(firstText(callMiss)).not.toContain("slack");

    const describeMiss = executeDescribe(state, "post_channel_reply", "cloudflare-workos");
    expect(describeMiss.details).toMatchObject({
      error: "tool_not_found",
      suggestions: [],
    });
    expect(firstText(describeMiss)).not.toContain("slack");

    // Unscoped miss hints configured enabled servers whose catalog has not been discovered yet.
    const unscopedDescribe = executeDescribe(state, "get_issue");
    expect(unscopedDescribe.details).toMatchObject({
      error: "tool_not_found",
      undiscoveredServers: ["linear"],
    });
    expect(firstText(unscopedDescribe)).toContain("Undiscovered servers: linear");
    expect(firstText(unscopedDescribe)).toContain('action: "connect", server: "linear"');

    const unscopedCall = await executeCall(state, { toolName: "get_issue" });
    expect(unscopedCall.details).toMatchObject({
      error: "tool_not_found",
      undiscoveredServers: ["linear"],
    });
    expect(firstText(unscopedCall)).toContain("Undiscovered servers: linear");
  });

  it("resolves canonical and unambiguous bare names and surfaces serverInstructions in describe", () => {
    const state = createState();
    state.config.settings = { toolPrefix: "mcp" };
    state.config.mcpServers = {
      demo: { command: "demo" },
      other: { command: "other" },
    };
    state.toolMetadata = new Map([
      [
        "demo",
        [
          {
            name: "mcp__demo__get_record",
            originalName: "get_record",
            description: "Fetch a demo record",
          },
          {
            name: "mcp__demo__ping",
            originalName: "ping",
            description: "Demo ping",
          },
        ],
      ],
      [
        "other",
        [
          {
            name: "mcp__other__ping",
            originalName: "ping",
            description: "Other ping",
          },
        ],
      ],
    ]);
    state.serverInstructions.set("demo", "Always include workspace_id for demo queries.");

    // Exact canonical name and unambiguous bare name resolve; legacy aliases do not.
    for (const alias of ["mcp__demo__get_record", "get_record"]) {
      const described = executeDescribe(state, alias);
      expect(described.details).toMatchObject({ mode: "describe", server: "demo" });
      expect(parsedRecord(firstText(described))).toMatchObject({
        path: "mcp__demo__get_record",
        name: "get_record",
        serverInstructions: "Always include workspace_id for demo queries.",
      });
    }
    expect(executeDescribe(state, "demo_get_record").details).toMatchObject({
      error: "tool_not_found",
    });
    expect(executeDescribe(state, "mcp__demo_get_record").details).toMatchObject({
      error: "tool_not_found",
    });

    // Ambiguous bare name across two servers fails with ambiguous_tool.
    expect(executeDescribe(state, "ping").details).toMatchObject({ error: "ambiguous_tool" });

    // Compact search default trims long descriptions to ~140 chars without schema JSON.
    const demoTools = state.toolMetadata.get("demo");
    assert.ok(demoTools?.[0]);
    demoTools[0].description = `Summary ${"detail ".repeat(40)}`;
    const compact = firstText(executeSearch(state, { query: "get_record" }));
    expect(compact).toContain("mcp__demo__get_record");
    expect(compact).not.toContain('"inputSchema"');
    const summaryLine = compact
      .split("\n")
      .find((line) => line.startsWith("- mcp__demo__get_record"));
    assert.ok(summaryLine !== undefined);
    expect(summaryLine.length).toBeLessThanOrEqual(175);
  });
});
