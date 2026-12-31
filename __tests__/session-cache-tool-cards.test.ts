import { z } from "zod";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { assistantMessage, harness } from "./session-cache-fixture.ts";

const cardArguments = {
  title: "Collapsed call cards",
  team: "Pi",
  priority: 2,
  state: "Todo",
  assignee: "me",
  tail: "tail-marker",
};
const cardArgumentRows = [
  "{",
  '  "title": "Collapsed call cards",',
  '  "team": "Pi",',
  '  "priority": 2,',
  '  "state": "Todo",',
  '  "assignee": "me",',
  '  "tail": "tail-marker"',
  "}",
];
const cardResult = {
  content: [
    {
      type: "text" as const,
      text: Array.from({ length: 8 }, (_, index) => `result line ${index + 1}`).join("\n"),
    },
  ],
  details: { mode: "call", server: "demo", tool: "pinned" },
  isError: false,
};

const exportedSessionSchema = z.object({
  renderedTools: z.record(
    z.string(),
    z.object({
      callHtml: z.string(),
      resultHtmlCollapsed: z.string().optional(),
      resultHtmlExpanded: z.string().optional(),
    }),
  ),
});

/** The cards Pi pre-rendered into an exported page, by tool call id. */
async function exportedCards(path: string) {
  const page = new JSDOM(await readFile(path, "utf8"));
  const dataEl = page.window.document.querySelector("#session-data");
  const rawBytes = Buffer.from(dataEl?.textContent ?? "", "base64");
  const jsonBytes =
    dataEl?.getAttribute("data-encoding") === "gzip" ? gunzipSync(rawBytes) : rawBytes;
  return exportedSessionSchema.parse(JSON.parse(jsonBytes.toString("utf8"))).renderedTools;
}

function htmlRows(html: string | undefined): string[] {
  return [...JSDOM.fragment(html ?? "").querySelectorAll(".ansi-line")].map((row) =>
    row.textContent.trimEnd(),
  );
}

describe("MCP tool cards through Pi's HTML export and terminal card", () => {
  it("exports the complete arguments of typed and gateway calls and both result forms", async () => {
    const h = await harness();
    initTheme("dark"); // Pi's CLI does this at startup in every mode.
    h.session.sessionManager.appendMessage(
      assistantMessage(
        [
          { type: "toolCall", id: "typed", name: "mcp__demo__pinned", arguments: cardArguments },
          {
            type: "toolCall",
            id: "gateway",
            name: "mcp",
            arguments: { action: "call", tool: "pinned", server: "demo", args: cardArguments },
          },
        ],
        "toolUse",
      ),
    );
    h.session.sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "typed",
      toolName: "mcp__demo__pinned",
      timestamp: Date.now(),
      ...cardResult,
    });

    const cards = await exportedCards(await h.session.exportToHtml(join(h.root, "export.html")));

    // An exported call has no expanded form, so it must hold every argument.
    expect(htmlRows(cards["typed"]?.callHtml)).toEqual(["mcp__demo__pinned", ...cardArgumentRows]);
    expect(htmlRows(cards["gateway"]?.callHtml)).toEqual([
      "mcp call pinned @ demo",
      ...cardArgumentRows,
    ]);
    expect(htmlRows(cards["typed"]?.resultHtmlCollapsed).at(-1)).toContain("to expand");
    expect(htmlRows(cards["typed"]?.resultHtmlExpanded).at(-1)).toBe("result line 8");
    expect(h.errors).toEqual([]);
  });

  it("keeps the collapsed call preview in Pi's terminal card until the card is expanded", async () => {
    const h = await harness();
    initTheme("dark");
    const tui = new TuiMainScreen(new ProcessTerminal());
    vi.spyOn(tui, "requestRender").mockImplementation(() => {
      // Exercise the card without drawing to the user's terminal.
    });
    const card = new ToolExecutionComponent(
      "mcp__demo__pinned",
      "typed",
      cardArguments,
      {},
      h.session.getToolDefinition("mcp__demo__pinned"),
      tui,
      h.root,
    );
    const shown = () => stripVTControlCharacters(card.render(100).join("\n"));
    const expectCollapsedCall = () => {
      const text = shown();
      expect(text).toContain('"team": "Pi",');
      expect(text).not.toContain("tail-marker");
    };

    card.setExpanded(false); // Pi sets the expanded state on every card before it first shows it.
    expectCollapsedCall();
    card.setArgsComplete();
    card.markExecutionStarted();
    expectCollapsedCall();
    card.updateResult(cardResult);
    expectCollapsedCall();
    card.setExpanded(true);
    expect(shown()).toContain('"tail": "tail-marker"');
    expect(h.errors).toEqual([]);
  });
});
