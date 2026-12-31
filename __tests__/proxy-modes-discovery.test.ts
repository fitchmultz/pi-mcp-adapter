import assert from "node:assert/strict";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  executeAuthComplete,
  executeAuthStart,
  executeCall,
  executeConnect,
  executeDescribe,
  executeList,
  executeSearch,
  executeStatus,
} from "../proxy-modes.ts";
import { prepareMcpConnection } from "../proxy-connection.ts";
import { clearFailure, recordFailure } from "../init-status.ts";
import type { McpExtensionState } from "../state.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import {
  firstText,
  parsedRecord,
  proxyRuntimeConnection,
  proxyRuntimeState,
} from "./fixtures/proxy-runtime.ts";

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

describe("proxy discovery and routing", () => {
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

  it("reports partial catalog coverage, lazy state, and excludes resources from tool inventory", () => {
    const state = createState();
    expect(firstText(executeStatus(state))).toContain(
      "MCP: 0/1 connected, 2 tools available (calls connect lazily)",
    );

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

  it("treats unmatched and long pattern-like queries as plain text MCP tool searches", () => {
    const state = createState();
    const unmatched = executeSearch(state, { query: "read" });
    expect(firstText(unmatched)).toBe('No tools matching "read"');
    expect(unmatched.details).toMatchObject({ count: 0, matches: [] });

    const longQuery = executeSearch(state, { query: ".*[unknown](terms)? ".repeat(40) });
    expect(longQuery.details).toMatchObject({ count: 0 });
  });

  it("paginates server listings and explains out-of-range offsets", () => {
    const state = createState();
    const first = executeList(state, "demo", 1, 0);
    expect(firstText(first)).toContain("demo_search");
    expect(firstText(first)).not.toContain("demo_find");
    expect(firstText(first)).toContain(
      '1-1 of 2 — mcp({ action: "list", server: "demo", limit: 1, offset: 1 }) for more',
    );
    expect(first.details).toMatchObject({
      count: 2,
      hasMore: true,
      nextOffset: 1,
      tools: ["demo_search"],
    });

    const outOfRange = executeList(state, "demo", 1, 99);
    expect(firstText(outOfRange)).toBe(
      'No tools at offset 99; "demo" has 2 tools. Retry with mcp({ action: "list", server: "demo", limit: 1, offset: 0 }).',
    );
    expect(outOfRange.details).toMatchObject({
      error: "offset_out_of_range",
      count: 2,
      tools: [],
    });
  });

  it("paginates ranked search results, preserves continuation options, and handles out-of-range offsets", () => {
    const state = createState();
    const page1 = executeSearch(state, {
      query: "demo",
      includeSchemas: false,
      limit: 1,
      offset: 0,
    });
    expect(firstText(page1)).toContain(
      '1-1 of 2 — mcp({ action: "search", query: "demo", limit: 1, offset: 1 }) for more',
    );
    expect(firstText(page1)).not.toContain("includeSchemas");
    expect(page1.details).toMatchObject({
      count: 2,
      hasMore: true,
      nextOffset: 1,
      matches: [{ server: "demo", tool: "demo_find", score: anyNumber }],
    });

    const page2 = executeSearch(state, {
      query: "demo",
      includeSchemas: false,
      limit: 1,
      offset: 1,
    });
    expect(firstText(page2)).toContain("2-2 of 2 — end");
    expect(page2.details).toMatchObject({
      count: 2,
      hasMore: false,
      nextOffset: null,
      matches: [{ server: "demo", tool: "demo_search", score: anyNumber }],
    });

    const expanded = executeSearch(state, {
      query: "demo",
      includeSchemas: true,
      limit: 1,
      offset: 0,
    });
    expect(firstText(expanded)).toContain(
      'mcp({ action: "search", query: "demo", includeSchemas: true, limit: 1, offset: 1 })',
    );

    const scoped = executeSearch(state, {
      query: "demo",
      server: "demo",
      includeSchemas: true,
      limit: 1,
      offset: 0,
    });
    expect(firstText(scoped)).toContain(
      'mcp({ action: "search", query: "demo", server: "demo", includeSchemas: true, limit: 1, offset: 1 })',
    );

    const scopedRetry = executeSearch(state, {
      query: "demo",
      server: "demo",
      includeSchemas: true,
      limit: 1,
      offset: 99,
    });
    expect(firstText(scopedRetry)).toContain("No search results at offset 99; 2 tools match");
    expect(firstText(scopedRetry)).toContain(
      'mcp({ action: "search", query: "demo", server: "demo", includeSchemas: true, limit: 1, offset: 0 })',
    );
    expect(scopedRetry.details).toMatchObject({
      error: "offset_out_of_range",
      count: 2,
      matches: [],
    });
  });

  it("scopes prefix-mangled suggestions to the matching server without connecting on cached typos", async () => {
    const state = createState();
    state.config.mcpServers["noise"] = { command: "npx", args: ["noise"] };
    state.toolMetadata.set("noise", [
      { name: "noise_search", originalName: "search", description: "Search demo records" },
    ]);

    const described = executeDescribe(state, "demo_sear");
    expect(described.details).toMatchObject({ suggestions: ["demo_search"] });
    expect(firstText(described)).toContain(
      'Inspect with mcp({ action: "describe", tool: "demo_search" })',
    );

    const connect = vi.spyOn(state.manager, "connect");
    const typoCall = await executeCall(state, { toolName: "demo_sear" });
    expect(connect).not.toHaveBeenCalled();
    expect(firstText(typoCall)).toContain("Did you mean: demo_search");
    expect(firstText(typoCall)).not.toContain("demo_find");
    expect(firstText(typoCall)).toContain('mcp({ action: "connect", server: "demo" })');
    expect(firstText(typoCall).length).toBeLessThan(300);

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

  it("normalizes, suggests unprefixed tools, and recovers wrong-server explicit calls", async () => {
    const state = createState();
    state.config.mcpServers["noise"] = { command: "noise", toolPrefix: "none" };
    state.toolMetadata.set("demo", [
      { name: "demo_list_issues", originalName: "list_issues", description: "List demo issues" },
    ]);
    state.toolMetadata.set("noise", [
      { name: "list_issues", originalName: "list_issues", description: "List noise issues" },
    ]);

    const normalized = await executeCall(state, {
      toolName: "list-issues",
      serverOverride: "demo",
    });
    expect(normalized.details).toMatchObject({
      hintServer: "demo",
      suggestions: ["demo_list_issues"],
    });
    expect(firstText(normalized)).not.toContain('server "noise"');

    const unprefixedState = createState();
    const demoDef = unprefixedState.config.mcpServers["demo"];
    assert.ok(demoDef);
    demoDef.toolPrefix = "none";
    unprefixedState.toolMetadata.set("demo", [
      { name: "search", originalName: "search", description: "Search" },
    ]);
    expect(
      (await executeCall(unprefixedState, { toolName: "sear", serverOverride: "demo" })).details,
    ).toMatchObject({ hintServer: "demo", suggestions: ["search"] });

    const crossServer = createState();
    crossServer.config.mcpServers = { gh: { command: "gh" }, slack: { command: "slack" } };
    crossServer.toolMetadata = new Map([
      ["gh", [{ name: "gh_list_issues", originalName: "list_issues", description: "List issues" }]],
      [
        "slack",
        [
          { name: "slack_send", originalName: "send", description: "Send" },
          { name: "gh_list_issue", originalName: "gh_list_issue", description: "Near match" },
        ],
      ],
    ]);
    const wrongServer = await executeCall(crossServer, {
      toolName: "gh_list_issues",
      serverOverride: "slack",
    });
    expect(wrongServer.details).toMatchObject({
      hintServer: "slack",
      suggestedServer: "gh",
      suggestions: ["gh_list_issues"],
    });
    expect(firstText(wrongServer)).toBe(
      'Tool "gh_list_issues" is on server "gh", not "slack". Retry the same call with server: "gh" or omit server.',
    );
    expect(
      (await executeCall(crossServer, { toolName: "gh-list-issues", serverOverride: "slack" }))
        .details,
    ).toMatchObject({ suggestedServer: "gh" });
  });

  it.each([
    {
      label: "effective per-server prefix over an unprefixed longer name",
      toolPrefix: "server" as const,
      mcpServers: {
        "github-enterprise": { command: "enterprise", toolPrefix: "none" as const },
        github: { command: "github" },
      },
      metadata: new Map([
        [
          "github-enterprise",
          [{ name: "search", originalName: "search", description: "Search enterprise" }],
        ],
      ]),
      toolName: "github_enterprise_search",
    },
    {
      label: "server prefix override when global prefix is none",
      toolPrefix: "none" as const,
      mcpServers: { github: { command: "github", toolPrefix: "server" as const } },
      metadata: new Map(),
      toolName: "github_search",
    },
  ])("routes lazy calls using $label", async ({ toolPrefix, mcpServers, metadata, toolName }) => {
    const state = createState();
    state.config.settings = { toolPrefix };
    state.config.mcpServers = mcpServers;
    state.toolMetadata = metadata;
    const connect = vi
      .spyOn(state.manager, "connect")
      .mockRejectedValue(new Error("stop after routing"));

    await executeCall(state, { toolName });

    expect(connect).toHaveBeenCalledOnce();
    expect(connect.mock.calls[0]?.[0]).toBe("github");
  });

  it("reports equal-prefix ambiguity and avoids connecting overlapping prefixes after a cached miss", async () => {
    const ambiguous = createState();
    ambiguous.config.mcpServers = {
      "github-enterprise": { command: "enterprise" },
      github_enterprise: { command: "github" },
    };
    ambiguous.toolMetadata.clear();
    const connectAmbiguous = vi.spyOn(ambiguous.manager, "connect");
    const ambiguousResult = await executeCall(ambiguous, { toolName: "github_enterprise_search" });
    expect(connectAmbiguous).not.toHaveBeenCalled();
    expect(ambiguousResult.details).toEqual({
      mode: "call",
      error: "ambiguous_tool",
      requestedTool: "github_enterprise_search",
    });
    expect(firstText(ambiguousResult)).toBe(
      'Tool "github_enterprise_search" is ambiguous. Specify its exact server and tool name; no call was dispatched.',
    );

    const overlap = createState();
    overlap.config.mcpServers = {
      "github-enterprise": { command: "enterprise" },
      github: { command: "github" },
    };
    overlap.toolMetadata = new Map([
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
    const connectOverlap = vi.spyOn(overlap.manager, "connect");
    const typo = await executeCall(overlap, { toolName: "github_enterprise_sear" });
    expect(connectOverlap).not.toHaveBeenCalled();
    expect(typo.details).toMatchObject({
      hintServer: "github-enterprise",
      suggestions: ["github_enterprise_search"],
    });
  });

  it("tells callers to invoke native Pi tools directly", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    assert.ok(host.api.getAllTools().some((tool) => tool.name === "read"));
    const result = await executeCall(createState(), {
      toolName: "read",
      getPiTools: () => host.api.getAllTools(),
    });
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

    const definition = state.config.mcpServers["demo"];
    assert.ok(definition);
    const liveConnection = await proxyRuntimeConnection(definition);
    vi.spyOn(state.manager, "connect").mockResolvedValueOnce(liveConnection);
    const connected = await executeConnect(state, { serverName: "demo" });
    expect(connected.details).not.toHaveProperty("error");
    expect(state.failureMessages.has("demo")).toBe(false);
  });

  it("surfaces failure reasons in status during backoff, after expiry, and drops them on clearFailure", () => {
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

    clearFailure(state, "demo");
    const afterClear = executeStatus(state);
    expect(firstText(afterClear)).toContain("○ demo (2 tools, cached)");
    expect(firstText(afterClear)).not.toContain("last error");
    const servers = afterClear.details["servers"];
    assert.ok(Array.isArray(servers));
    expect(servers[0]).not.toHaveProperty("failureMessage");
  });

  it("drops obsolete non-auth explanations from needs-auth status and falls back to closed stderr", async () => {
    const { state, connection } = await proxyRuntimeState();
    vi.spyOn(state.manager, "getConnection").mockReturnValue({
      ...connection,
      status: "needs-auth",
    });
    state.failureTracker.set("demo", Date.now());
    state.failureMessages.set("demo", "previous DNS failure");
    const auth = executeStatus(state);
    expect(firstText(auth)).toContain("needs auth");
    expect(firstText(auth)).not.toContain("previous DNS failure");
    expect(auth.details["servers"]).toMatchObject([{ name: "demo", status: "needs-auth" }]);

    vi.spyOn(state.manager, "getConnection").mockReturnValue({
      ...connection,
      status: "closed",
      getStderrTail: () => "server process exited",
    });
    state.failureMessages.set("demo", "");
    expect(firstText(executeStatus(state))).toContain("server process exited");
    const prepared = await prepareMcpConnection(state, "demo");
    expect(prepared.error?.details).toMatchObject({
      error: "server_backoff",
      failureMessage: "server process exited",
    });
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
    expect(describeMiss.details).toMatchObject({ error: "tool_not_found", suggestions: [] });
    expect(firstText(describeMiss)).not.toContain("slack");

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
    state.config.mcpServers = { demo: { command: "demo" }, other: { command: "other" } };
    state.toolMetadata = new Map([
      [
        "demo",
        [
          {
            name: "mcp__demo__get_record",
            originalName: "get_record",
            description: "Fetch a demo record",
          },
          { name: "mcp__demo__ping", originalName: "ping", description: "Demo ping" },
        ],
      ],
      ["other", [{ name: "mcp__other__ping", originalName: "ping", description: "Other ping" }]],
    ]);
    state.serverInstructions.set("demo", "Always include workspace_id for demo queries.");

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
    expect(executeDescribe(state, "ping").details).toMatchObject({ error: "ambiguous_tool" });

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

  it.each(["constructor", "toString", "__proto__", "removed"])(
    "never resolves unconfigured or prototype-key server %s as enabled",
    async (name) => {
      const state = createTestState({
        toolMetadata: new Map([
          [name, [{ name: "tool", originalName: "tool", description: "Stale tool" }]],
        ]),
      });
      const connect = vi.spyOn(state.manager, "connect");
      expect(
        (await executeCall(state, { toolName: "tool", serverOverride: name })).details["error"],
      ).toBe("server_not_found");
      expect((await executeCall(state, { toolName: "tool" })).details["error"]).toBe(
        "tool_not_found",
      );
      expect((await prepareMcpConnection(state, name)).error?.details["error"]).toBe(
        "server_not_found",
      );
      expect((await executeConnect(state, { serverName: name })).details["error"]).toBe(
        "not_found",
      );
      expect((await executeAuthStart(state, name)).details["error"]).toBe("not_found");
      expect((await executeAuthComplete(state, name)).details["error"]).toBe("not_found");
      expect(connect).not.toHaveBeenCalled();
    },
  );
});
