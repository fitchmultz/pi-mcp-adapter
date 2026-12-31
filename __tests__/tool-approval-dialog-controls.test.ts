import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { promptDialogMultiSelect, promptDialogSelect, type DialogUI } from "../dialog-prompt.ts";
import {
  openTestPanel,
  renderPanel,
  waitPanelComponent,
  type ApprovalUi,
} from "./tool-approval-fixture.ts";

describe("dialog keyboard and fallback controls", () => {
  it("shows the active confirm and cancel keybindings in the footer", async () => {
    const panel = await openTestPanel(undefined, {
      "tui.select.confirm": "ctrl+y",
      "tui.select.cancel": "q",
    });
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      actions: ["yes", "no"],
    });
    await waitPanelComponent(panel);
    const rendered = renderPanel(panel, 80).join("\n");
    expect(rendered).toContain("ctrl+y");
    expect(rendered).toContain("q");
    expect(rendered).not.toContain("Enter");
    expect(rendered).not.toContain("Esc");
    panel.input("q");
    await expect(pending).resolves.toBeUndefined();
  });

  it("honors configured Pi select keybindings instead of hardcoded defaults", async () => {
    const panel = await openTestPanel(undefined, {
      "tui.select.down": "n",
      "tui.select.confirm": "/",
    });
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      actions: ["first", "second"],
    });
    await waitPanelComponent(panel);
    const initial = renderPanel(panel, 80).join("\n");
    expect(initial).toContain("↑/n");
    expect(initial).toContain("/");
    expect(initial).toContain("Esc");
    expect(initial).not.toContain("↑↓");
    expect(initial).not.toContain("Enter");
    panel.input("\x1b[B");
    panel.input("\r");
    expect(renderPanel(panel, 80).join("\n")).toContain("> first");
    panel.input("n");
    expect(renderPanel(panel, 80).join("\n")).toContain("> second");
    panel.input("/");
    await expect(pending).resolves.toBe("second");
  });

  it("shows remapped navigation and paging bindings in the footer", async () => {
    const panel = await openTestPanel(
      { columns: 80, rows: 10 },
      {
        "tui.select.up": "p",
        "tui.select.down": "n",
        "tui.select.pageUp": "ctrl+u",
        "tui.select.pageDown": "ctrl+d",
      },
    );
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      body: "body ".repeat(60),
      actions: Array.from({ length: 12 }, (_, index) => `option-${index}`),
    });
    await waitPanelComponent(panel);
    const rendered = renderPanel(panel, 80).join("\n");
    expect(rendered).toContain("p/n");
    expect(rendered).toContain("ctrl+u/ctrl+d");
    expect(rendered).not.toContain("↑↓");
    expect(rendered).not.toContain("PgUp/Dn");
    panel.input("n");
    expect(renderPanel(panel, 80).join("\n")).toContain("> option-1");
    panel.input("\r");
    await expect(pending).resolves.toBe("option-1");
  });

  it("omits a confirm label shadowed by a higher-precedence cancel binding", async () => {
    const panel = await openTestPanel(undefined, { "tui.select.cancel": "enter" });
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      actions: ["yes", "no"],
    });
    await waitPanelComponent(panel);
    const rendered = renderPanel(panel, 80).join("\n");
    expect(rendered.match(/Enter/g)).toHaveLength(1);
    expect(rendered).not.toContain("Esc");
    panel.input("\r");
    await expect(pending).resolves.toBeUndefined();
  });

  it.each([
    {
      bindings: { "tui.select.pageDown": "space" },
      label: "x",
      input: "x",
    },
    {
      bindings: { "tui.select.pageDown": "space", "tui.select.pageUp": "x" },
      label: "Tab",
      input: "\t",
    },
  ] as const)(
    "uses $label as the multiselect toggle when space is claimed by a select binding",
    async ({ bindings, label, input }) => {
      const panel = await openTestPanel(undefined, bindings);
      const pending = promptDialogMultiSelect(panel.context.ui, {
        title: "Pick",
        choices: [
          { value: "a", label: "alpha" },
          { value: "b", label: "beta" },
        ],
      });
      await waitPanelComponent(panel);
      const initial = renderPanel(panel, 80).join("\n");
      expect(initial).toContain(label);
      expect(initial).not.toContain("Space");
      panel.input(" ");
      expect(renderPanel(panel, 80).join("\n")).not.toContain("✓");
      panel.input(input);
      expect(renderPanel(panel, 80).join("\n")).toContain("✓ alpha");
      panel.input("\r");
      await expect(pending).resolves.toEqual(["a"]);
    },
  );

  it("settles the prompt when the host disposes the custom overlay", async () => {
    const panel = await openTestPanel();
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      actions: ["a", "b"],
    });
    const component = await waitPanelComponent(panel);
    component.dispose?.();
    await expect(pending).resolves.toBeUndefined();
  });

  it("settles a custom dialog when the signal aborts before the host invokes its factory", async () => {
    const panel = await openTestPanel();
    const controller = new AbortController();
    const factoryCalled = Promise.withResolvers<undefined>();
    const completed = vi.fn<(result: unknown) => void>();
    const custom: ApprovalUi["custom"] = (factory, options) =>
      panel.context.ui.custom((tui, theme, keybindings, done) => {
        controller.abort();
        const component = factory(tui, theme, keybindings, (result) => {
          completed(result);
          done(result);
        });
        factoryCalled.resolve(undefined);
        return component;
      }, options);
    const pending = promptDialogSelect(
      { ...panel.context.ui, custom },
      {
        title: "Pick",
        actions: ["yes", "no"],
        signal: controller.signal,
      },
    );
    await factoryCalled.promise;
    expect(completed).toHaveBeenCalledExactlyOnceWith(undefined);
    await expect(pending).resolves.toBeUndefined();
  });

  it.each([
    ["Same", "Same"],
    ["Same…", " \x1b[31mSame\x1b[0m "],
    ["Same again", "Same\nagain"],
  ])("maps the fallback label %s back to its original action", async (chosen, original) => {
    const select = vi.fn<DialogUI["select"]>(async () => chosen);
    await expect(
      promptDialogSelect(
        { select },
        {
          title: "Pick",
          actions: [" \x1b[31mSame\x1b[0m ", "Same", "Same\nagain"],
          initialIndex: 1,
        },
      ),
    ).resolves.toBe(original);
    expect(select).toHaveBeenCalledExactlyOnceWith("Pick", ["Same", "Same…", "Same again"]);
  });

  it("sanitizes terminal control sequences before the plain ui.select fallback", async () => {
    const select = vi.fn<DialogUI["select"]>(async () => undefined);
    await promptDialogSelect(
      { select },
      {
        title: "Title \u001b[31mred\u001b[0m",
        body: "Body \u001b]8;;https://example.com\u0007link",
        actions: ["Good", "Bad \u001b[31mred"],
      },
    );
    expect(select).toHaveBeenCalledTimes(1);
    const [title, actions] = select.mock.calls[0] ?? [];
    expect(title).not.toContain("\u001b");
    expect(title).not.toContain("\u0007");
    expect(title).toContain("Title");
    expect(title).toContain("Body");
    expect(actions).toHaveLength(2);
    for (const action of actions ?? []) {
      expect(action).not.toContain("\u001b");
    }
  });

  it("does not reopen the multiselect fallback when a late select reply follows abort", async () => {
    const controller = new AbortController();
    const first = Promise.withResolvers<string | undefined>();
    const select = vi.fn<DialogUI["select"]>(() => first.promise);
    const pending = promptDialogMultiSelect(
      { select },
      {
        title: "Pick",
        choices: [{ value: "a", label: "A" }],
        signal: controller.signal,
      },
    );
    await expect.poll(() => select.mock.calls.length).toBe(1);
    const reason = new Error("stopped");
    reason.name = "AbortError";
    controller.abort(reason);
    await expect(pending).resolves.toBeUndefined();
    first.resolve("a");
    await setImmediate();
    expect(select).toHaveBeenCalledOnce();
  });
});
