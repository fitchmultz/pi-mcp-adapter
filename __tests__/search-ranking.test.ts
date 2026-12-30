import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import type MiniSearch from "minisearch";
import { paginate, rankSuggestions, rankToolMatches } from "../search-ranking.ts";
import type { McpExtensionState } from "../state.ts";
import type { ToolMetadata } from "../types.ts";

afterEach(() => vi.restoreAllMocks());

const tool = (name: string, description: string, originalName = name) => ({
  name,
  originalName,
  description,
});

type CatalogState = Pick<McpExtensionState, "config" | "toolMetadata">;

function stateWithTools(tools: ToolMetadata[]): CatalogState {
  return {
    config: { settings: { toolPrefix: "server" }, mcpServers: { demo: {} } },
    toolMetadata: new Map([["demo", tools]]),
  };
}

describe("search ranking", () => {
  it("promotes exact public names above lexical cross-references, preserving the remainder", () => {
    const state = stateWithTools([
      tool("linear_save_diff_comment", "linear_save_comment linear_save_comment"),
      tool("linear_save_comment", "Create a discussion message"),
      tool("linear_list_comments", "List comments"),
    ]);
    // Same MiniSearch tokens without an exact identifier.
    const control = rankToolMatches(state, "linear save comment");
    expect(control[0]?.tool.name).toBe("linear_save_diff_comment");
    const treatment = rankToolMatches(state, "linear_save_comment");
    expect(treatment[0]?.tool.name).toBe("linear_save_comment");
    expect(treatment.slice(1)).toEqual(
      control.filter((match) => match.tool.name !== "linear_save_comment"),
    );
    expect(rankToolMatches(state, "LINEAR_SAVE_COMMENT")).toEqual(control);
    expect(rankToolMatches(state, " linear_save_comment ")).toEqual(treatment);
  });

  it("promotes original names only with server scope and keeps accounts separate", () => {
    const state = stateWithTools([]);
    state.config.mcpServers = { gh: {}, "gh-personal": {} };
    state.toolMetadata = new Map(
      ["gh", "gh-personal"].map((server) => [
        server,
        [
          tool(
            `${server.replace("-", "_")}_list_pull_requests_diff`,
            "list_pull_requests list_pull_requests",
            "list_pull_requests_diff",
          ),
          tool(
            `${server.replace("-", "_")}_list_pull_requests`,
            "Retrieve pull requests",
            "list_pull_requests",
          ),
        ],
      ]),
    );
    const natural = rankToolMatches(state, "list pull requests");
    expect(natural[0]?.tool.originalName).toBe("list_pull_requests_diff");
    expect(rankToolMatches(state, "list_pull_requests")).toEqual(natural);
    expect(rankToolMatches(state, "list_pull_requests", "")).toEqual(natural);
    expect(paginate(rankToolMatches(state, "list_pull_requests", ""), 1, 1)).toEqual(
      paginate(rankToolMatches(state, "list_pull_requests"), 1, 1),
    );
    expect(rankToolMatches(state, "gh_list_pull_requests")[0]?.server).toBe("gh");
    expect(rankToolMatches(state, "gh_personal_list_pull_requests")[0]?.server).toBe("gh-personal");
    for (const server of ["gh", "gh-personal"]) {
      const ranked = rankToolMatches(state, "list_pull_requests", server);
      const lexical = rankToolMatches(state, "list pull requests", server);
      expect(ranked[0]?.tool.originalName).toBe("list_pull_requests");
      expect(ranked.every((match) => match.server === server)).toBe(true);
      expect(ranked.slice(1)).toEqual(
        lexical.filter((match) => match.tool.originalName !== "list_pull_requests"),
      );
    }
    assert.ok(state.config.mcpServers["gh"]);
    state.config.mcpServers["gh"].excludeTools = ["list_pull_requests"];
    expect(
      rankToolMatches(state, "gh_list_pull_requests").some(
        (match) => match.tool.name === "gh_list_pull_requests",
      ),
    ).toBe(false);
    assert.ok(state.config.mcpServers["gh-personal"]);
    state.config.mcpServers["gh-personal"].disabled = true;
    expect(rankToolMatches(state, "list_pull_requests", "gh-personal")).toEqual([]);
  });

  it("retains every account when public names collide instead of choosing one", () => {
    const state = stateWithTools([]);
    state.config.mcpServers = { work: { toolPrefix: "none" }, personal: { toolPrefix: "none" } };
    state.toolMetadata = new Map(
      ["work", "personal"].map((server) => [
        server,
        [
          tool("save_comment", "Write a discussion message"),
          tool("save_diff_comment", "save_comment save_comment"),
        ],
      ]),
    );
    const lexical = rankToolMatches(state, "save comment");
    const exact = lexical.filter((match) => match.tool.name === "save_comment");
    expect(exact).toHaveLength(2);
    expect(rankToolMatches(state, "save_comment")).toEqual([
      ...exact,
      ...lexical.filter((match) => match.tool.name !== "save_comment"),
    ]);
    expect(rankToolMatches(state, "save_comment", "personal")[0]?.server).toBe("personal");
  });

  it("ranks a name match above a description match", () => {
    const state = stateWithTools([
      tool("search_records", "Find records"),
      tool("find_records", "Search records"),
    ]);
    expect(rankToolMatches(state, "search").map((match) => match.tool.name)).toEqual([
      "search_records",
      "find_records",
    ]);
  });

  it("retains partial candidates behind stronger multi-term matches", () => {
    const state = stateWithTools([
      tool("search_records", "Find records"),
      tool("search_missing", "Search missing records"),
    ]);
    expect(rankToolMatches(state, "search missing").map((match) => match.tool.name)).toEqual([
      "search_missing",
      "search_records",
    ]);
  });

  it("uses lexical prefixes without reverse stemming or fuzzy discovery", () => {
    const state = stateWithTools([tool("sync_icon", "Add an icon to your project's icons file.")]);
    expect(rankToolMatches(state, "simulator")).toEqual([]);
    expect(rankToolMatches(state, "synchronize")).toEqual([]);
    expect(rankToolMatches(state, "icno")).toEqual([]);
    expect(rankToolMatches(state, "ico")[0]?.tool.name).toBe("sync_icon");
  });

  it("builds the index on demand and rebuilds after catalog replacement, addition and removal", () => {
    const requireSearch: (name: "minisearch") => typeof MiniSearch = createRequire(import.meta.url);
    const add = vi.spyOn(requireSearch("minisearch").prototype, "add");
    const state = stateWithTools([tool("old_tool", "Old guidance")]);
    expect(add).not.toHaveBeenCalled();
    expect(rankToolMatches(state, "old")).toHaveLength(1);
    expect(add).toHaveBeenCalledOnce();
    expect(rankToolMatches(state, "old")).toHaveLength(1);
    expect(add).toHaveBeenCalledOnce();

    state.toolMetadata.set("demo", [tool("new_tool", "New guidance")]);
    expect(rankToolMatches(state, "old")).toEqual([]);
    expect(rankToolMatches(state, "new")[0]?.tool.name).toBe("new_tool");
    state.config.mcpServers["other"] = {};
    state.toolMetadata.set("other", [tool("other_tool", "Separate guidance")]);
    expect(rankToolMatches(state, "separate")[0]?.server).toBe("other");
    state.toolMetadata.delete("other");
    expect(rankToolMatches(state, "separate")).toEqual([]);
    state.toolMetadata.clear();
    expect(rankToolMatches(state, "new")).toEqual([]);
  });

  it("applies server scope and current config filters even to an already-built index", () => {
    const state = stateWithTools([tool("demo_search", "Search records", "search")]);
    state.config.mcpServers["other"] = {};
    state.toolMetadata.set("other", [tool("other_search", "Search records", "search")]);
    expect(rankToolMatches(state, "search")).toHaveLength(2);
    expect(rankToolMatches(state, "search", "demo").map((match) => match.server)).toEqual(["demo"]);
    expect(rankToolMatches(state, "search", "missing")).toEqual([]);
    expect(rankSuggestions(state, "other_serch", 5)).toEqual(["other_search"]);

    state.config.mcpServers["other"].disabled = true;
    expect(rankToolMatches(state, "search").map((match) => match.server)).toEqual(["demo"]);
    expect(rankSuggestions(state, "other_serch", 5)).toEqual([]);
    assert.ok(state.config.mcpServers["demo"]);
    state.config.mcpServers["demo"].includeTools = ["demo_search"];
    expect(rankToolMatches(state, "search")).toHaveLength(1);
    state.config.mcpServers["demo"].excludeTools = ["search"];
    expect(rankToolMatches(state, "search")).toEqual([]);
    state.config.mcpServers["demo"].excludeTools = [];
    state.config.mcpServers["demo"].includeTools = ["unrelated"];
    expect(rankToolMatches(state, "search")).toEqual([]);
  });

  it("ranks same-server fuzzy suggestions and drops noise", () => {
    const state: CatalogState = {
      config: {
        settings: { toolPrefix: "server" },
        mcpServers: { datadog: { command: "datadog" } },
      },
      toolMetadata: new Map([
        [
          "datadog",
          [
            tool("datadog_get_datadog_incident", "Get an incident", "get_datadog_incident"),
            tool("datadog_get_datadog_metric", "Get a metric", "get_datadog_metric"),
            tool("datadog_get_datadog_dashboard", "Get a dashboard", "get_datadog_dashboard"),
            tool("datadog_aggregate_events", "Aggregate events", "aggregate_events"),
          ],
        ],
      ]),
    };

    expect(rankSuggestions(state, "datadog_get_datadog_metrc", 5)[0]).toBe(
      "datadog_get_datadog_metric",
    );
    expect(rankSuggestions(state, "datadog_aggregate_evnts", 5)).toEqual([
      "datadog_aggregate_events",
    ]);
    expect(rankSuggestions(state, "datadgo_aggregate_evnts", 5)).toEqual([
      "datadog_aggregate_events",
    ]);
    expect(rankSuggestions(state, "datadog_get_datadog_xyzzy", 5)).toEqual([
      "datadog_get_datadog_dashboard",
      "datadog_get_datadog_incident",
      "datadog_get_datadog_metric",
    ]);
    expect(rankSuggestions(state, "datadog_xyzzy", 5)).toEqual([]);
    expect(rankSuggestions(state, `datadog_${"x".repeat(10_000)}`, 5)).toEqual([]);
  });

  it("falls back to token ranking for reordered names", () => {
    const state: CatalogState = {
      config: { settings: { toolPrefix: "server" }, mcpServers: { gh: { command: "gh" } } },
      toolMetadata: new Map([
        [
          "gh",
          [
            tool("gh_list_issues", "List issues", "list_issues"),
            tool("gh_create_issue", "Create an issue", "create_issue"),
          ],
        ],
      ]),
    };

    expect(rankSuggestions(state, "gh_issues_list", 5)[0]).toBe("gh_list_issues");
  });

  it("does not suggest unrelated operations by matching the server prefix", () => {
    const state = stateWithTools([
      tool("demo_publish", "Publish a document", "publish"),
      tool("demo_archive", "Archive a record", "archive"),
    ]);
    expect(rankToolMatches(state, "demo")).toHaveLength(2);
    expect(rankSuggestions(state, "demo_dem", 5)).toEqual([]);
    expect(rankSuggestions(state, "demo_dem", 5, "demo")).toEqual([]);
  });

  it("uses explicit servers and tool suffixes for suggestions", () => {
    const unprefixed: CatalogState = {
      config: { mcpServers: { datadog: { command: "datadog", toolPrefix: "none" } } },
      toolMetadata: new Map([["datadog", [tool("aggregate_events", "Aggregate events")]]]),
    };
    expect(rankSuggestions(unprefixed, "aggregate_evnts", 5, "datadog")).toEqual([
      "aggregate_events",
    ]);

    const server = "very-long-descriptive-server";
    const prefix = "very_long_descriptive_server";
    const longPrefix: CatalogState = {
      config: { settings: { toolPrefix: "server" }, mcpServers: { [server]: { command: "demo" } } },
      toolMetadata: new Map([[server, [tool(`${prefix}_foo`, "Foo", "foo")]]]),
    };
    expect(rankSuggestions(longPrefix, `${prefix}_bar`, 5)).toEqual([]);
  });

  it("paginates including offsets beyond the result set", () => {
    expect(paginate(["a", "b", "c"], 1, 1)).toEqual({
      items: ["b"],
      total: 3,
      hasMore: true,
      nextOffset: 2,
    });
    expect(paginate(["a", "b", "c"], 5, 1)).toEqual({
      items: [],
      total: 3,
      hasMore: false,
      nextOffset: null,
    });
    const page = paginate(
      Array.from({ length: 101 }, (_, index) => index),
      0,
      1_000,
    );
    expect(page.items).toEqual(expect.arrayContaining([0, 99]));
    expect(page).toMatchObject({
      total: 101,
      hasMore: true,
      nextOffset: 100,
    });
  });

  it("applies plural/singular stemming, fuzzy matching, and serverName indexing in search", () => {
    const state: CatalogState = {
      config: {
        mcpServers: {
          "cloudflare-workos": { command: "cf", toolPrefix: "none" },
          github: { command: "gh" },
        },
      },
      toolMetadata: new Map([
        [
          "cloudflare-workos",
          [
            tool("list_worker", "Inspect a deployed worker script", "list_worker"),
            tool("query_log", "Run a log query", "query_log"),
          ],
        ],
        ["github", [tool("mcp__github__get_issue", "Fetch a single issue", "get_issue")]],
      ]),
    };

    // Plural/singular stemming
    expect(rankToolMatches(state, "workers").map((m) => m.tool.originalName)).toEqual([
      "list_worker",
    ]);
    expect(rankToolMatches(state, "issues").map((m) => m.tool.originalName)).toEqual(["get_issue"]);
    expect(rankToolMatches(state, "queries").map((m) => m.tool.originalName)).toEqual([
      "query_log",
    ]);
    // Fuzzy match on typo in rankToolMatches
    expect(rankToolMatches(state, "wrkers").map((m) => m.tool.originalName)).toEqual([
      "list_worker",
    ]);
    // serverName is searchable even with toolPrefix: "none"
    expect(rankToolMatches(state, "cloudflare").map((m) => m.server)).toEqual([
      "cloudflare-workos",
      "cloudflare-workos",
    ]);
  });

  it("keeps rankSuggestions strictly scoped to the requested server even on OR fallback", () => {
    const state: CatalogState = {
      config: {
        mcpServers: {
          "cloudflare-workos": { command: "cf" },
          slack: { command: "slack" },
        },
      },
      toolMetadata: new Map([
        [
          "cloudflare-workos",
          [tool("mcp__cloudflare_workos__list_workers", "List workers", "list_workers")],
        ],
        ["slack", [tool("mcp__slack__post_message", "Post a Slack message", "post_message")]],
      ]),
    };

    expect(rankSuggestions(state, "post_message", 5, "cloudflare-workos")).toEqual([]);
    expect(rankSuggestions(state, "workers_unknown_token", 5, "cloudflare-workos")).toEqual([
      "mcp__cloudflare_workos__list_workers",
    ]);
  });
});
