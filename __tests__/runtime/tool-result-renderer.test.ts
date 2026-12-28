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
} from "../../tool-result-renderer.ts";

type TestDetails = Record<string, unknown> & { error?: unknown };
type TestResult = AgentToolResult<TestDetails>;

// Pi injects keyHint into every render context; this one formats the default expand key.
const keyHint = (_keybinding: string, description: string) => `ctrl+o ${description}`;
// What Pi's terminal card passes when it draws a collapsed call again: the component it got before.
const collapsedCard = { expanded: false, lastComponent: new Text("", 0, 0), keyHint };

const collapsedOptions: ToolRenderResultOptions = { expanded: false, isPartial: false };
const plainTheme: NonNullable<Parameters<typeof renderMcpToolResult>[2]> = {
  fg: (_name, text) => text,
  bold: (text) => text,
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
  it("shows proxy tool calls with parsed JSON arguments", () => {
    const display = formatMcpProxyToolCallLines({
      action: "call",
      tool: "cf-portal_list_worker_tail_events",
      server: "cf-portal",
      args: JSON.stringify({ accountId: "abc", scriptName: "worker" }),
    });

    expect(display).toEqual([
      "mcp call cf-portal_list_worker_tail_events @ cf-portal",
      '{\n  "accountId": "abc",\n  "scriptName": "worker"\n}',
    ]);
  });

  it("shows proxy tool calls with native object arguments", () => {
    const display = formatMcpProxyToolCallLines({
      action: "call",
      tool: "cf-portal_list_worker_tail_events",
      args: { accountId: "abc", limit: 10 },
    });

    expect(display).toEqual([
      "mcp call cf-portal_list_worker_tail_events",
      '{\n  "accountId": "abc",\n  "limit": 10\n}',
    ]);
  });

  it("shows proxy discovery operations", () => {
    expect(
      formatMcpProxyToolCallLines({
        action: "search",
        query: "tail events",
        server: "cf-portal",
      }),
    ).toEqual(["mcp search tail events @ cf-portal"]);
    expect(formatMcpProxyToolCallLines({ action: "connect", server: "cf-portal" })).toEqual([
      "mcp connect cf-portal",
    ]);
    expect(formatMcpProxyToolCallLines({ action: "list", server: "cf-portal" })).toEqual([
      "mcp list cf-portal",
    ]);
    expect(formatMcpProxyToolCallLines({ action: "status" })).toEqual(["mcp status"]);
  });

  it("renders ui-messages with execution precedence", () => {
    expect(formatMcpProxyToolCallLines({ action: "ui-messages", server: "cf-portal" })).toEqual([
      "mcp ui-messages",
    ]);
  });

  it("shows direct tool calls with JSON arguments", () => {
    const display = formatMcpDirectToolCallLines("cf-portal_list_worker_tail_events", {
      accountId: "abc",
      scriptName: "worker",
    });

    expect(display).toEqual([
      "cf-portal_list_worker_tail_events",
      '{\n  "accountId": "abc",\n  "scriptName": "worker"\n}',
    ]);
  });

  it("omits empty direct tool arguments", () => {
    expect(formatMcpDirectToolCallLines("cf-portal_status", {})).toEqual(["cf-portal_status"]);
  });
});

describe("MCP collapsed tool call arguments", () => {
  it.each([
    {
      renderer: "gateway",
      title: "mcp call linear_save_issue @ linear",
      render: () =>
        renderMcpProxyToolCall(
          { action: "call", tool: "linear_save_issue", server: "linear", args: longCallArguments },
          plainTheme,
          collapsedCard,
        ),
    },
    {
      renderer: "direct tool",
      title: "linear_save_issue",
      render: () =>
        createMcpDirectToolCallRenderer("linear_save_issue")(
          longCallArguments,
          plainTheme,
          collapsedCard,
        ),
    },
  ])(
    "shows three argument rows, an ellipsis and the expand hint for a collapsed $renderer call",
    ({ title, render }) => {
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
        {
          action: "call",
          tool: "check_task",
          args: { taskId: "task-1", wait: true, timeout: 30 },
        },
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
  it("shows the first three lines and an ellipsis for collapsed long text", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "one\ntwo\nthree\nfour" }]),
      false,
    );

    expect(display).toEqual({
      lines: ["one", "two", "three", "…"],
      truncated: true,
    });
  });

  it("does not add an ellipsis when collapsed text is three lines or fewer", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "one\ntwo\nthree" }]),
      false,
    );

    expect(display).toEqual({
      lines: ["one", "two", "three"],
      truncated: false,
    });
  });

  it("ignores one trailing newline without showing a false ellipsis", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "one\ntwo\nthree\n" }]),
      false,
    );

    expect(display).toEqual({
      lines: ["one", "two", "three"],
      truncated: false,
    });
  });

  it("shows the empty-result placeholder for whitespace-only text", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "   \n\t  \n" }]),
      false,
    );

    expect(display).toEqual({ lines: ["(empty result)"], truncated: false });
  });

  it("preserves indentation, tabs and newlines while stripping terminal escapes", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "  indented\n\tTAB\x1b[31mred\x1b[0m\nnext" }]),
      false,
    );

    expect(display).toEqual({
      lines: ["  indented", "\tTABred", "next"],
      truncated: false,
    });
  });

  it("keeps leading blank lines when later lines contain visible content", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "\n\n\nvisible" }]),
      false,
    );

    expect(display).toEqual({
      lines: ["", "", "", "…"],
      truncated: true,
    });
  });

  it("shows full text when expanded", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "one\ntwo\nthree\nfour" }]),
      true,
    );

    expect(display).toEqual({
      lines: ["one", "two", "three", "four"],
      truncated: false,
    });
  });

  it("uses the empty-result placeholder for empty and whitespace-only text when expanded", () => {
    expect(formatMcpToolResultLines(result([{ type: "text", text: "   \n\t  \n" }]), true)).toEqual(
      { lines: ["(empty result)"], truncated: false },
    );
    expect(formatMcpToolResultLines(result([]), true)).toEqual({
      lines: ["(empty result)"],
      truncated: false,
    });
    expect(
      formatMcpToolResultLines(
        result([
          { type: "text", text: "  \n" },
          { type: "text", text: "visible" },
        ]),
        true,
      ),
    ).toEqual({ lines: ["  ", "visible"], truncated: false });
  });

  it("uses placeholders for images", () => {
    const display = formatMcpToolResultLines(
      result([
        { type: "text", text: "before" },
        { type: "image", mimeType: "image/png", data: "abc" },
      ]),
      true,
    );

    expect(display.lines).toEqual(["before", "[image: image/png]"]);
  });

  it("sanitizes image MIME labels and result identity", () => {
    const display = formatMcpToolResultLines(
      result([
        {
          type: "image",
          mimeType: "image/\x1b[31mpng",
          data: "abc",
        },
      ]),
      true,
    );

    expect(display.lines).toEqual(["[image: image/png]"]);
    expect(
      formatMcpToolResultIdentity({
        mode: "call",
        server: "\x1b[31mfigma\nteam",
        tool: "get_nodes\tlist\x1b[0m",
      }),
    ).toBe("MCP figma team/get_nodes list");
  });

  it("uses an empty-result placeholder when content is empty", () => {
    const display = formatMcpToolResultLines(result([]), false);

    expect(display).toEqual({ lines: ["(empty result)"], truncated: false });
  });

  it("keeps error text visible", () => {
    const display = formatMcpToolResultLines(
      result([{ type: "text", text: "Error: server failed\nExpected parameters:\n{}" }]),
      false,
    );

    expect(display.lines).toEqual(["Error: server failed", "Expected parameters:", "{}"]);
    expect(display.truncated).toBe(false);
  });

  it("formats proxy call result identity from details", () => {
    expect(formatMcpToolResultIdentity({ mode: "call", server: "figma", tool: "get_nodes" })).toBe(
      "MCP figma/get_nodes",
    );
    expect(
      formatMcpToolResultIdentity({ mode: "call", server: "files", resourceUri: "file://demo" }),
    ).toBe("MCP files resource file://demo");
    expect(
      formatMcpToolResultIdentity({
        mode: "call",
        server: "figma",
        requestedTool: "figma_get_nodes",
      }),
    ).toBe("MCP figma/figma_get_nodes");
    expect(
      formatMcpToolResultIdentity({
        mode: "call",
        hintServer: "figma",
        requestedTool: "figma_get_nodes",
      }),
    ).toBe("MCP figma/figma_get_nodes");
    expect(
      formatMcpToolResultIdentity({ mode: "list", server: "figma", tool: "get_nodes" }),
    ).toBeNull();
  });

  it("collapses a single line that wraps beyond the compact viewport height", () => {
    const output = renderMcpToolResult(
      result([
        {
          type: "text",
          text: "segment-1 segment-2 segment-3 segment-4 segment-5 segment-6 segment-7 segment-8",
        },
      ]),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint },
    )
      .render(20)
      .join("\n");

    expect(output).toContain("segment-1");
    expect(output).toContain("…");
    expect(output).toContain("ctrl+o to expand");
    expect(output).not.toContain("segment-8");
  });

  it("bounds a huge single-line collapsed result and shows the expand hint", () => {
    const huge = `head ${"x".repeat(50_000)} tail-marker`;
    const output = renderMcpToolResult(
      result([{ type: "text", text: huge }]),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint },
    )
      .render(80)
      .join("\n");

    expect(output).toContain("head");
    expect(output).toContain("ctrl+o to expand");
    expect(output).not.toContain("tail-marker");
  });

  it("shows proxy call result identity without hiding the third content line", () => {
    const output = renderMcpToolResult(
      result([{ type: "text", text: "one\ntwo\nthree\nfour" }], {
        mode: "call",
        server: "figma",
        tool: "get_nodes",
      }),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint },
    )
      .render(80)
      .join("\n");

    expect(output).toContain("MCP figma/get_nodes");
    expect(output).toContain("one");
    expect(output).toContain("two");
    expect(output).toContain("three");
    expect(output).not.toContain("four");
    expect(output).toContain("ctrl+o to expand");
  });

  it("shows the full wrapped single line when expanded", () => {
    const output = renderMcpToolResult(
      result([
        {
          type: "text",
          text: "segment-1 segment-2 segment-3 segment-4 segment-5 segment-6 segment-7 segment-8",
        },
      ]),
      { expanded: true, isPartial: false },
      plainTheme,
      { isError: false, keyHint },
    )
      .render(20)
      .join("\n");

    expect(output).toContain("segment-8");
    expect(output).not.toContain("ctrl+o to expand");
  });

  it("renders long error results expanded even when the row is collapsed", () => {
    const output = renderMcpToolResult(
      result([{ type: "text", text: "Error: failed\nline 2\nline 3\nline 4" }]),
      collapsedOptions,
      plainTheme,
      { isError: true, keyHint },
    )
      .render(80)
      .join("\n");

    expect(output).toContain("line 4");
    expect(output).not.toContain("ctrl+o to expand");
    expect(output).not.toContain("…");
  });

  it("does not collapse a long single-line error", () => {
    const output = renderMcpToolResult(
      result([
        {
          type: "text",
          text: "Error: segment-1 segment-2 segment-3 segment-4 segment-5 segment-6 segment-7 segment-8",
        },
      ]),
      collapsedOptions,
      plainTheme,
      { isError: true, keyHint },
    )
      .render(20)
      .join("\n");

    expect(output).toContain("segment-8");
    expect(output).not.toContain("ctrl+o to expand");
  });

  it("renders adapter error details expanded even when Pi context is not marked as an error", () => {
    const output = renderMcpToolResult(
      result([{ type: "text", text: "Error: failed\nline 2\nline 3\nline 4" }], {
        error: "tool_error",
      }),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint },
    )
      .render(80)
      .join("\n");

    expect(output).toContain("line 4");
    expect(output).not.toContain("ctrl+o to expand");
    expect(output).not.toContain("…");
  });

  it("renders results without a theme", () => {
    const output = renderMcpToolResult(
      result([{ type: "text", text: "hello world" }]),
      collapsedOptions,
    )
      .render(80)
      .join("\n");

    expect(output).toContain("hello world");
  });

  it("renders partial results without a theme", () => {
    const output = renderMcpToolResult(result([]), { expanded: false, isPartial: true })
      .render(80)
      .join("\n");

    expect(output).toContain("Running MCP tool...");
  });

  it("renders live partial progress updates in warning color and sanitizes control characters", () => {
    const styledTheme: NonNullable<Parameters<typeof renderMcpToolResult>[2]> = {
      fg: (name, text) => `<${name}>${text}</${name}>`,
      bold: (text) => `**${text}**`,
    };
    const progress = renderMcpToolResult(
      result([{ type: "text", text: "Indexing 3/10" }], { server: "docs", tool: "index" }),
      { expanded: false, isPartial: true },
      styledTheme,
    )
      .render(80)
      .join("\n")
      .trim();
    expect(progress).toBe("<warning>Indexing 3/10</warning>");

    const sanitized = renderMcpToolResult(
      result([{ type: "text", text: "Step 1\n\x1b[31mred\x1b[0m\r\nStep 2" }]),
      { expanded: false, isPartial: true },
      styledTheme,
    )
      .render(80)
      .join("\n")
      .trim();
    expect(sanitized).toBe("<warning>Step 1 red Step 2</warning>");

    const blankFallback = renderMcpToolResult(
      result([{ type: "text", text: "   \n\t  " }]),
      { expanded: false, isPartial: true },
      styledTheme,
    )
      .render(80)
      .join("\n")
      .trim();
    expect(blankFallback).toBe("<warning>Running MCP tool...</warning>");
  });
});

describe("MCP tool call renderers without a theme", () => {
  it("renders proxy calls without a theme", () => {
    const output = renderMcpProxyToolCall({ action: "call", tool: "test_tool", server: "demo" })
      .render(80)
      .join("\n");
    expect(output).toContain("mcp call test_tool @ demo");
  });

  it("renders direct calls without a theme", () => {
    const output = createMcpDirectToolCallRenderer("test_tool")({ key: "value" })
      .render(80)
      .join("\n");
    expect(output).toContain("test_tool");
  });
});

describe("MCP expand hints", () => {
  it("format the expand binding with the keyHint Pi injects", () => {
    const output = renderMcpToolResult(
      result([{ type: "text", text: "one\ntwo\nthree\nfour" }]),
      collapsedOptions,
      plainTheme,
      { isError: false, keyHint: (keybinding, description) => `<${keybinding}> ${description}` },
    )
      .render(100)
      .join("\n");

    expect(output).toContain("(<app.tools.expand> to expand)");
  });
});
