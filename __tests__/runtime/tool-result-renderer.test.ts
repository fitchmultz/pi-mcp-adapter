import type { AgentToolResult, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  createMcpDirectToolCallRenderer,
  formatMcpDirectToolCallLines,
  formatMcpProxyToolCallLines,
  formatMcpToolResultIdentity,
  formatMcpToolResultLines,
  renderMcpProxyToolCall,
  renderMcpToolResult,
  type McpProxyToolCallInput,
} from "../../tool-result-renderer.ts";

type TestDetails = Record<string, unknown> & { error?: unknown };
type TestResult = AgentToolResult<TestDetails>;

const keyHint = (_keybinding: string, description: string) => `ctrl+o ${description}`;
const collapsedCard = { expanded: false, lastComponent: new Text("", 0, 0), keyHint };
const collapsedOptions: ToolRenderResultOptions = { expanded: false, isPartial: false };
const plainTheme: NonNullable<Parameters<typeof renderMcpToolResult>[2]> = {
  fg: (_name, text) => text,
  bold: (text) => text,
};
const styledTheme: NonNullable<Parameters<typeof renderMcpToolResult>[2]> = {
  fg: (name, value) => `<${name}>${value}</${name}>`,
  bold: (value) => `**${value}**`,
};

function result(content: TestResult["content"], details: TestDetails = {}): TestResult {
  return { content, details };
}

function rows(component: Component, width: number): string[] {
  return component.render(width).map((row) => row.trimEnd());
}

const longCallArguments = {
  title: "Collapsed call cards",
  team: "Pi",
  priority: 2,
  state: "Todo",
  assignee: "me",
  tail: "tail-marker",
};

describe("MCP tool call renderer", () => {
  it.each<readonly [string, McpProxyToolCallInput, string[]]>([
    [
      "call with parsed JSON arguments",
      {
        action: "call",
        tool: "cf-portal_list_worker_tail_events",
        server: "cf-portal",
        args: JSON.stringify({ accountId: "abc", scriptName: "worker" }),
      },
      [
        "mcp call cf-portal_list_worker_tail_events @ cf-portal",
        '{\n  "accountId": "abc",\n  "scriptName": "worker"\n}',
      ],
    ],
    [
      "call with native object arguments",
      {
        action: "call",
        tool: "cf-portal_list_worker_tail_events",
        args: { accountId: "abc", limit: 10 },
      },
      ["mcp call cf-portal_list_worker_tail_events", '{\n  "accountId": "abc",\n  "limit": 10\n}'],
    ],
    [
      "search discovery operation",
      { action: "search", query: "tail events", server: "cf-portal" },
      ["mcp search tail events @ cf-portal"],
    ],
    ["connect operation", { action: "connect", server: "cf-portal" }, ["mcp connect cf-portal"]],
    ["list operation", { action: "list", server: "cf-portal" }, ["mcp list cf-portal"]],
    ["status operation", { action: "status" }, ["mcp status"]],
    [
      "ui-messages with execution precedence",
      { action: "ui-messages", server: "cf-portal" },
      ["mcp ui-messages"],
    ],
  ])("formats proxy %s", (_label, input, expected) => {
    expect(formatMcpProxyToolCallLines(input)).toEqual(expected);
  });

  it.each<readonly [string, string, Record<string, unknown>, string[]]>([
    [
      "formats direct calls with JSON arguments",
      "cf-portal_list_worker_tail_events",
      { accountId: "abc", scriptName: "worker" },
      [
        "cf-portal_list_worker_tail_events",
        '{\n  "accountId": "abc",\n  "scriptName": "worker"\n}',
      ],
    ],
    ["omits empty direct tool arguments", "cf-portal_status", {}, ["cf-portal_status"]],
  ])("%s", (_label, name, args, expected) => {
    expect(formatMcpDirectToolCallLines(name, args)).toEqual(expected);
  });
});

describe("MCP collapsed tool call arguments", () => {
  it.each([
    [
      "gateway",
      "mcp call linear_save_issue @ linear",
      () =>
        renderMcpProxyToolCall(
          { action: "call", tool: "linear_save_issue", server: "linear", args: longCallArguments },
          plainTheme,
          collapsedCard,
        ),
    ],
    [
      "direct tool",
      "linear_save_issue",
      () =>
        createMcpDirectToolCallRenderer("linear_save_issue")(
          longCallArguments,
          plainTheme,
          collapsedCard,
        ),
    ],
  ] as const)(
    "shows three argument rows, an ellipsis and the expand hint for a collapsed %s call",
    (_renderer, title, render) => {
      expect(rows(render(), 80)).toEqual([
        title,
        "{",
        '  "title": "Collapsed call cards",',
        '  "team": "Pi",',
        "…",
        "(ctrl+o to expand)",
      ]);
    },
  );

  it("limits wrapped rows, not JSON lines", () => {
    const output = rows(
      createMcpDirectToolCallRenderer("linear_save_comment")(
        { body: `${"word ".repeat(60)}tail-marker` },
        plainTheme,
        collapsedCard,
      ),
      40,
    );
    expect(output).toHaveLength(6);
    expect(output.slice(0, 2)).toEqual(["linear_save_comment", "{"]);
    expect(output.slice(-2)).toEqual(["…", "(ctrl+o to expand)"]);
    expect(output.join("\n")).not.toContain("tail-marker");
  });

  it("shows collapsed arguments whole when they fit in the rows of a collapsed preview", () => {
    const output = rows(
      renderMcpProxyToolCall(
        { action: "call", tool: "check_task", args: { taskId: "task-1", wait: true, timeout: 30 } },
        plainTheme,
        collapsedCard,
      ),
      80,
    );
    expect(output).toEqual([
      "mcp call check_task",
      "{",
      '  "taskId": "task-1",',
      '  "wait": true,',
      '  "timeout": 30',
      "}",
    ]);
  });

  it("shows every argument row when expanded", () => {
    const output = rows(
      createMcpDirectToolCallRenderer("linear_save_issue")(longCallArguments, plainTheme, {
        ...collapsedCard,
        expanded: true,
      }),
      80,
    );
    expect(output).toEqual([
      "linear_save_issue",
      "{",
      '  "title": "Collapsed call cards",',
      '  "team": "Pi",',
      '  "priority": 2,',
      '  "state": "Todo",',
      '  "assignee": "me",',
      '  "tail": "tail-marker"',
      "}",
    ]);
  });
});

describe("MCP tool result renderer", () => {
  it.each<
    readonly [string, TestResult["content"], boolean, { lines: string[]; truncated: boolean }]
  >([
    [
      "truncates collapsed text over three lines",
      [{ type: "text", text: "one\ntwo\nthree\nfour" }],
      false,
      { lines: ["one", "two", "three", "…"], truncated: true },
    ],
    [
      "does not truncate collapsed text of three lines or fewer",
      [{ type: "text", text: "one\ntwo\nthree" }],
      false,
      { lines: ["one", "two", "three"], truncated: false },
    ],
    [
      "ignores one trailing newline without false ellipsis",
      [{ type: "text", text: "one\ntwo\nthree\n" }],
      false,
      { lines: ["one", "two", "three"], truncated: false },
    ],
    [
      "uses placeholder for collapsed whitespace-only text",
      [{ type: "text", text: "   \n\t  \n" }],
      false,
      { lines: ["(empty result)"], truncated: false },
    ],
    [
      "uses placeholder for collapsed empty content",
      [],
      false,
      { lines: ["(empty result)"], truncated: false },
    ],
    [
      "preserves indentation/tabs and strips terminal escapes",
      [{ type: "text", text: "  indented\n\tTAB\x1b[31mred\x1b[0m\nnext" }],
      false,
      { lines: ["  indented", "\tTABred", "next"], truncated: false },
    ],
    [
      "keeps leading blank lines when later lines contain visible content",
      [{ type: "text", text: "\n\n\nvisible" }],
      false,
      { lines: ["", "", "", "…"], truncated: true },
    ],
    [
      "shows full text when expanded",
      [{ type: "text", text: "one\ntwo\nthree\nfour" }],
      true,
      { lines: ["one", "two", "three", "four"], truncated: false },
    ],
    [
      "uses placeholder for expanded whitespace-only text",
      [{ type: "text", text: "   \n\t  \n" }],
      true,
      { lines: ["(empty result)"], truncated: false },
    ],
    [
      "uses placeholder for expanded empty content",
      [],
      true,
      { lines: ["(empty result)"], truncated: false },
    ],
    [
      "preserves blank leading block beside visible block when expanded",
      [
        { type: "text", text: "  \n" },
        { type: "text", text: "visible" },
      ],
      true,
      { lines: ["  ", "visible"], truncated: false },
    ],
    [
      "uses placeholders for images",
      [
        { type: "text", text: "before" },
        { type: "image", mimeType: "image/png", data: "abc" },
      ],
      true,
      { lines: ["before", "[image: image/png]"], truncated: false },
    ],
    [
      "sanitizes image MIME labels",
      [{ type: "image", mimeType: "image/\x1b[31mpng", data: "abc" }],
      true,
      { lines: ["[image: image/png]"], truncated: false },
    ],
  ])("%s", (_label, content, expanded, expected) => {
    expect(formatMcpToolResultLines(result(content), expanded)).toEqual(expected);
  });

  it.each<readonly [string, TestDetails, string | null]>([
    [
      "server and tool",
      { mode: "call", server: "figma", tool: "get_nodes" },
      "MCP figma/get_nodes",
    ],
    [
      "resource URI",
      { mode: "call", server: "files", resourceUri: "file://demo" },
      "MCP files resource file://demo",
    ],
    [
      "requestedTool on server",
      { mode: "call", server: "figma", requestedTool: "figma_get_nodes" },
      "MCP figma/figma_get_nodes",
    ],
    [
      "hintServer and requestedTool",
      { mode: "call", hintServer: "figma", requestedTool: "figma_get_nodes" },
      "MCP figma/figma_get_nodes",
    ],
    [
      "sanitized control sequences",
      { mode: "call", server: "\x1b[31mfigma\nteam", tool: "get_nodes\tlist\x1b[0m" },
      "MCP figma team/get_nodes list",
    ],
    ["non-call mode", { mode: "list", server: "figma", tool: "get_nodes" }, null],
  ])("formats proxy call result identity for %s", (_label, details, expected) => {
    expect(formatMcpToolResultIdentity(details)).toBe(expected);
  });

  it("collapses wrapped and huge single-line results while expanding when requested", () => {
    const wrapped =
      "segment-1 segment-2 segment-3 segment-4 segment-5 segment-6 segment-7 segment-8";
    const collapsed = renderMcpToolResult(
      result([{ type: "text", text: wrapped }]),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint },
    )
      .render(20)
      .join("\n");
    expect(collapsed).toContain("segment-1");
    expect(collapsed).toContain("…");
    expect(collapsed).toContain("ctrl+o to expand");
    expect(collapsed).not.toContain("segment-8");

    const expanded = renderMcpToolResult(
      result([{ type: "text", text: wrapped }]),
      { expanded: true, isPartial: false },
      plainTheme,
      { isError: false, keyHint },
    )
      .render(20)
      .join("\n");
    expect(expanded).toContain("segment-8");
    expect(expanded).not.toContain("ctrl+o to expand");

    const huge = `head ${"x".repeat(50_000)} tail-marker`;
    const bounded = renderMcpToolResult(
      result([{ type: "text", text: huge }]),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint },
    )
      .render(80)
      .join("\n");
    expect(bounded).toContain("head");
    expect(bounded).toContain("ctrl+o to expand");
    expect(bounded).not.toContain("tail-marker");
  });

  it("shows proxy call result identity without hiding the third content line and formats injected keyHint", () => {
    const output = renderMcpToolResult(
      result([{ type: "text", text: "one\ntwo\nthree\nfour" }], {
        mode: "call",
        server: "figma",
        tool: "get_nodes",
      }),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint: (keybinding, description) => `<${keybinding}> ${description}` },
    )
      .render(100)
      .join("\n");
    expect(output).toContain("MCP figma/get_nodes");
    expect(output).toContain("one");
    expect(output).toContain("two");
    expect(output).toContain("three");
    expect(output).not.toContain("four");
    expect(output).toContain("(<app.tools.expand> to expand)");
  });

  it.each<readonly [string, string, TestDetails, boolean, number, string]>([
    ["multiline isError context", "Error: failed\nline 2\nline 3\nline 4", {}, true, 80, "line 4"],
    [
      "wrapped single-line isError context",
      "Error: segment-1 segment-2 segment-3 segment-4 segment-5 segment-6 segment-7 segment-8",
      {},
      true,
      20,
      "segment-8",
    ],
    [
      "adapter details.error with non-error context",
      "Error: failed\nline 2\nline 3\nline 4",
      { error: "tool_error" },
      false,
      80,
      "line 4",
    ],
  ])(
    "renders error results expanded when collapsed (%s)",
    (_label, text, details, isError, width, tail) => {
      const output = renderMcpToolResult(
        result([{ type: "text", text }], details),
        collapsedOptions,
        plainTheme,
        { isError, keyHint },
      )
        .render(width)
        .join("\n");
      expect(output).toContain(tail);
      expect(output).not.toContain("ctrl+o to expand");
      expect(output).not.toContain("…");
    },
  );

  it.each<readonly [string, () => Component, string]>([
    [
      "completed result",
      () => renderMcpToolResult(result([{ type: "text", text: "hello world" }]), collapsedOptions),
      "hello world",
    ],
    [
      "partial result",
      () => renderMcpToolResult(result([]), { expanded: false, isPartial: true }),
      "Running MCP tool...",
    ],
    [
      "proxy call",
      () => renderMcpProxyToolCall({ action: "call", tool: "test_tool", server: "demo" }),
      "mcp call test_tool @ demo",
    ],
    [
      "direct call",
      () => createMcpDirectToolCallRenderer("test_tool")({ key: "value" }),
      "test_tool",
    ],
  ])("renders %s without a theme", (_label, render, expected) => {
    expect(render().render(80).join("\n")).toContain(expected);
  });

  it.each<readonly [string, string, string]>([
    ["live progress text", "Indexing 3/10", "<warning>Indexing 3/10</warning>"],
    [
      "sanitized control characters",
      "Step 1\n\x1b[31mred\x1b[0m\r\nStep 2",
      "<warning>Step 1 red Step 2</warning>",
    ],
    ["blank fallback", "   \n\t  ", "<warning>Running MCP tool...</warning>"],
  ])("renders partial progress in warning color (%s)", (_label, text, expected) => {
    const rendered = renderMcpToolResult(
      result([{ type: "text", text }], { server: "docs", tool: "index" }),
      { expanded: false, isPartial: true },
      styledTheme,
    )
      .render(80)
      .join("\n")
      .trim();
    expect(rendered).toBe(expected);
  });
});
