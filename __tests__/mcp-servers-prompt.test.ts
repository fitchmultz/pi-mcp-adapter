import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  MAX_CODEMODE_SUMMARY_CHARS,
  MAX_SERVERS_SECTION_CHARS,
  mcpCodemodeSummary,
  renderMcpServersSection,
} from "../mcp-servers-prompt.ts";
import { computeServerHash } from "../metadata-cache.ts";
import type { McpConfig } from "../types.ts";

describe("<mcp_servers> and codemode summaries", () => {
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
});
