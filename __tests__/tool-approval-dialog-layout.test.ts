import { describe, expect, it } from "vitest";
import { promptDialogMultiSelect, promptDialogSelect } from "../dialog-prompt.ts";
import { setTerminalSize } from "./fixtures/terminal-size.ts";
import {
  expectFits,
  openTestPanel,
  renderPanel,
  waitPanelComponent,
} from "./tool-approval-fixture.ts";

describe("dialog viewport layout", () => {
  it("fits 1 to 4 columns and skips hidden body ranges and scrolling", async () => {
    const panel = await openTestPanel({ columns: 60, rows: 4 });
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      body: "body-first\nbody-second\nbody-third\nbody-fourth\nbody-fifth",
      actions: ["yes"],
    });
    await waitPanelComponent(panel);
    for (const width of [1, 2, 3, 4]) {
      expectFits(renderPanel(panel, width), width, 4);
    }
    const short = renderPanel(panel, 60);
    expect(short.join("\n")).toContain("> yes");
    expect(short.join("\n")).not.toMatch(/\d+-\d+\/\d+|body-first/);
    panel.input("]");
    panel.input("]");
    const restore = setTerminalSize({ columns: 60, rows: 7 });
    try {
      const taller = renderPanel(panel, 60);
      expect(taller[0]).toMatch(/ 1-\d+\/5 /);
      expect(taller.join("\n")).toContain("body-first");
      panel.input("\r");
      await expect(pending).resolves.toBe("yes");
    } finally {
      restore();
    }
  });

  it("keeps PgUp/Dn cursor movement on a visible option and shows the scroll hint", async () => {
    const panel = await openTestPanel({ columns: 80, rows: 10 });
    const actions = Array.from({ length: 10 }, (_, index) => `option-${index}`);
    const pending = promptDialogSelect(panel.context.ui, { title: "Pick", actions });
    await waitPanelComponent(panel);
    let lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("PgUp/Dn");
    expect(lines.join("\n")).toContain("> option-0");
    panel.input("\x1b[6~");
    lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> option-4");
    panel.input("\x1b[5~");
    lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> option-0");
    expect(lines.join("\n")).not.toContain("> option-5");
    panel.input("\r");
    await expect(pending).resolves.toBe("option-0");
  });

  it.each([
    { width: 80, rows: 16, optionWidth: 74, optionRows: 12 },
    { width: 40, rows: 10, optionWidth: 34, optionRows: 6 },
    { width: 30, rows: 10, optionWidth: 24, optionRows: 5 },
  ])(
    "pages past a first choice that fills the option viewport at $width x $rows",
    async ({ width, rows, optionWidth, optionRows }) => {
      const panel = await openTestPanel({ columns: width, rows });
      const pending = promptDialogSelect(panel.context.ui, {
        title: "Pick",
        actions: ["x".repeat(optionWidth * optionRows), "choice-1", "choice-2"],
      });
      await waitPanelComponent(panel);
      expectFits(renderPanel(panel, width), width, rows);
      panel.input("\x1b[6~");
      const lines = renderPanel(panel, width);
      expectFits(lines, width, rows);
      expect(lines.join("\n")).toContain("> choice-1");
      panel.input("\r");
      await expect(pending).resolves.toBe("choice-1");
    },
  );

  it("keeps the multiselect checkmark visible on scrolled continuation lines", async () => {
    const panel = await openTestPanel({ columns: 80, rows: 10 });
    const value = `long-choice-${"x".repeat(800)}`;
    const pending = promptDialogMultiSelect(panel.context.ui, {
      title: "Pick",
      choices: [{ value, label: value }],
      initialSelected: [value],
    });
    await waitPanelComponent(panel);
    let lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("PgUp/Dn");
    const optionRows = (rendered: string[]) => rendered.filter((line) => line.includes("x"));
    expect(optionRows(lines).length).toBeGreaterThan(0);
    for (const row of optionRows(lines)) {
      expect(row).toContain("✓");
    }
    panel.input("\x1b[6~");
    lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    for (const row of optionRows(lines)) {
      expect(row).toContain("✓");
    }
    panel.input("\r");
    await expect(pending).resolves.toEqual([value]);
  });

  it.each(["keyboard navigation", "viewport resize"])(
    "keeps a wrapped active choice visible after %s",
    async (interaction) => {
      const startRows = interaction === "viewport resize" ? 24 : 10;
      const panel = await openTestPanel({ columns: 80, rows: startRows });
      const tail = `option-5 ${"x".repeat(60)} TAIL_MARKER`;
      const pending = promptDialogSelect(panel.context.ui, {
        title: "Pick",
        actions: ["option-0", "option-1", "option-2", "option-3", "option-4", tail],
        initialIndex: interaction === "viewport resize" ? 5 : 0,
      });
      await waitPanelComponent(panel);
      expectFits(renderPanel(panel, 80), 80, startRows);
      if (interaction === "keyboard navigation") {
        for (let step = 0; step < 5; step++) {
          panel.input("\x1b[B");
        }
      }
      const restore = setTerminalSize({ columns: 80, rows: 10 });
      try {
        const lines = renderPanel(panel, 80);
        expectFits(lines, 80, 10);
        expect(lines.join("\n")).toContain("TAIL_MARKER");
        expect(lines.join("\n")).toContain("> option-5");
        panel.input("\r");
        await expect(pending).resolves.toBe(tail);
      } finally {
        restore();
      }
    },
  );

  it("uses unused body rows to show all ten choices at 80x24", async () => {
    const panel = await openTestPanel({ columns: 80, rows: 24 });
    const actions = Array.from({ length: 10 }, (_, index) => `option-${index}`);
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      body: "One-line description",
      actions,
    });
    await waitPanelComponent(panel);
    const lines = renderPanel(panel, 80);
    expectFits(lines, 80, 24);
    const rendered = lines.join("\n");
    expect(rendered).toContain("> option-0");
    for (const action of actions) {
      expect(rendered).toContain(action);
    }
    expect(rendered).not.toContain("PgUp/Dn");
    panel.input("\r");
    await expect(pending).resolves.toBe("option-0");
  });

  it.each([40, 30, 24])(
    "keeps all controls visible for overflowing body and choices at %sx10",
    async (width) => {
      const panel = await openTestPanel({ columns: width, rows: 10 });
      const body = `BODY_START ${"body ".repeat(200)} BODY_END`;
      const choices = Array.from({ length: 14 }, (_, index) => ({
        value: `choice-${index}`,
        label: `choice-${index} ${"y".repeat(60)}`,
      }));
      const pending = promptDialogMultiSelect(panel.context.ui, {
        title: "Pick many",
        body,
        choices,
      });
      await waitPanelComponent(panel);
      let lines = renderPanel(panel, width);
      expectFits(lines, width, 10);
      expect(lines[0]).toMatch(/\b\d+-\d+\/\d+\b/);
      const rendered = lines.join("\n");
      for (const control of ["↑↓", "[/] Text", "PgUp/Dn Choices", "Space", "Enter", "Esc"]) {
        expect(rendered).toContain(control);
      }
      panel.input(" ");
      lines = renderPanel(panel, width);
      expectFits(lines, width, 10);
      expect(lines.join("\n")).toContain("✓ choice-0");
      panel.input("\r");
      await expect(pending).resolves.toEqual(["choice-0"]);
    },
  );

  it("recomputes wrapped footer hints when footer growth reduces body rows", async () => {
    const panel = await openTestPanel({ columns: 30, rows: 10 });
    const controller = new AbortController();
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      body: "b".repeat(60),
      actions: ["one", "two", "three", "four", "five"],
      signal: controller.signal,
    });
    await waitPanelComponent(panel);
    const lines = renderPanel(panel, 30);
    expectFits(lines, 30, 10);
    const rendered = lines.join("\n");
    expect(rendered).toContain("[/] Text");
    expect(rendered).toContain("PgUp/Dn Choices");
    expect(rendered).toContain("Enter");
    expect(rendered).toContain("Esc");
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
  });

  it.each([
    { rows: 7, footer: true },
    { rows: 6, footer: true },
    { rows: 5, footer: false },
  ])(
    "keeps the active choice and action controls visible at 24x$rows",
    async ({ rows, footer }) => {
      const panel = await openTestPanel({ columns: 24, rows });
      const controller = new AbortController();
      const pending = promptDialogMultiSelect(panel.context.ui, {
        title: "Pick",
        body: "b".repeat(80),
        choices: Array.from({ length: 8 }, (_, index) => ({
          value: `choice-${index}`,
          label: `choice-${index} ${"y".repeat(40)}`,
        })),
        signal: controller.signal,
      });
      await waitPanelComponent(panel);
      const lines = renderPanel(panel, 24);
      expectFits(lines, 24, rows);
      const rendered = lines.join("\n");
      expect(rendered).toContain("b".repeat(20));
      expect(rendered).toMatch(/>\s+choice-0/);
      expect(rendered.includes("Space")).toBe(footer);
      expect(rendered.includes("Enter")).toBe(footer);
      expect(rendered.includes("Esc")).toBe(footer);
      expect(lines.some((line) => line.includes("↑↓"))).toBe(footer);
      expect(rendered).not.toContain("…");
      controller.abort();
      await expect(pending).resolves.toBeUndefined();
    },
  );

  it("keeps Space Enter Esc intact in the single-row footer at 19x6", async () => {
    const panel = await openTestPanel({ columns: 19, rows: 6 });
    const controller = new AbortController();
    const pending = promptDialogMultiSelect(panel.context.ui, {
      title: "Pick",
      body: "b".repeat(80),
      choices: Array.from({ length: 8 }, (_, index) => ({
        value: `choice-${index}`,
        label: `choice-${index} ${"y".repeat(40)}`,
      })),
      signal: controller.signal,
    });
    await waitPanelComponent(panel);
    const lines = renderPanel(panel, 19);
    expectFits(lines, 19, 6);
    const rendered = lines.join("\n");
    expect(rendered).toContain("Space Enter Esc");
    expect(rendered).not.toContain("…");
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
  });
});
