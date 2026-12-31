import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { setTerminalSize } from "./fixtures/terminal-size.ts";
import {
  approvalTool,
  approve,
  createApprovalFallback,
  createApprovalState,
  expectFits,
  openTestPanel,
  renderPanel,
  waitPanelComponent,
  type ApprovalUi,
} from "./tool-approval-fixture.ts";

it("shows short arguments and the full tool identity even in the plain dialog", async () => {
  const args = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };
  const json = JSON.stringify(args, null, 2);
  onTestFinished(setTerminalSize({ columns: 80, rows: 24 }));
  const originalName = `search-records-${"x".repeat(65)}`;
  const { state, select } = await createApprovalFallback();
  select.mockResolvedValue(undefined);

  await expect(approve(state, args, undefined, { ...approvalTool, originalName })).resolves.toEqual(
    {
      ok: false,
      reason: "dismissed",
    },
  );
  const [title, actions] = select.mock.calls[0] ?? [];
  expect(title).toContain(`MCP: demo wants to run ${originalName}`);
  expect(title).toContain(`Arguments:\n${json}`);
  expect(actions).toEqual(["Allow once", "Allow for session", "Deny"]);
});

it.each([
  { host: "plain", rpc: false, leaveInspection: "Back to approval" },
  { host: "RPC without a custom overlay", rpc: true, leaveInspection: "Back to approval" },
  { host: "plain with inspection dismissed", rpc: false, leaveInspection: undefined },
])(
  "returns from full argument inspection to approval on $host",
  async ({ rpc, leaveInspection }) => {
    const args = { start: "BEGIN_MARKER", payload: "x".repeat(500), end: "END_MARKER" };
    const json = JSON.stringify(args, null, 2);
    const { state, select } = await createApprovalFallback(rpc);
    select
      .mockResolvedValueOnce("Inspect full arguments")
      .mockResolvedValueOnce(leaveInspection)
      .mockResolvedValueOnce("Deny");

    await expect(approve(state, args)).resolves.toEqual({ ok: false, reason: "denied" });
    expect(select).toHaveBeenCalledTimes(3);
    const [preview, details, returnToApproval] = select.mock.calls;
    expect(preview?.[0]).toContain("MCP: demo wants to run search-records\n\nArguments:\n");
    expect(preview?.[0]).toContain("BEGIN_MARKER");
    expect(preview?.[0]).not.toContain("END_MARKER");
    expect(preview?.[1]).toEqual([
      "Allow once",
      "Allow for session",
      "Inspect full arguments",
      "Deny",
    ]);
    expect(details?.[0]).toContain(`Arguments:\n${json}`);
    expect(details?.[1]).toEqual(["Back to approval", "Allow once", "Allow for session", "Deny"]);
    expect(returnToApproval).toEqual(preview);
  },
);

it("does not open full argument inspection from a late reply after abort", async () => {
  const { state, select } = await createApprovalFallback();
  const first = Promise.withResolvers<string>();
  select.mockReturnValueOnce(first.promise);
  const controller = new AbortController();
  const reason = new Error("stopped");
  const pending = approve(state, { message: "x".repeat(500) }, controller.signal);
  await expect.poll(() => select.mock.calls[0]?.[1]).toContain("Inspect full arguments");
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  first.resolve("Inspect full arguments");
  await setImmediate();
  expect(select).toHaveBeenCalledOnce();
});

it.each([
  { width: 80, rows: 24 },
  { width: 80, rows: 16 },
  { width: 80, rows: 14 },
  { width: 40, rows: 10 },
])(
  "shows and scrolls approval arguments without overflow at $width x $rows",
  async ({ width, rows }) => {
    const panel = await openTestPanel({ columns: width, rows });
    const { state } = createApprovalState(panel.context.ui);
    const pending = approve(state, {
      start: "BEGIN_MARKER",
      payload: "x".repeat(300),
      end: "END_MARKER",
    });
    await waitPanelComponent(panel);
    expect(panel.options()).toMatchObject({
      overlay: true,
      blocked: { kind: "permission", message: "MCP: demo wants to run search-records" },
    });
    let lines = renderPanel(panel, width);
    expectFits(lines, width, rows);
    for (const action of ["Allow once", "Allow for session", "Deny"]) {
      expect(lines.join("\n")).toContain(action);
    }
    for (let step = 0; step < 60 && !lines.join("\n").includes("END_MARKER"); step++) {
      panel.input("\x1b[6~");
      lines = renderPanel(panel, width);
      expectFits(lines, width, rows);
    }
    expect(lines.join("\n")).toContain("END_MARKER");
    panel.input("\x1b[B");
    panel.input("\x1b[B");
    expect(renderPanel(panel, width).join("\n")).toContain("> Deny");
    panel.input("\r");
    await expect(pending).resolves.toEqual({ ok: false, reason: "denied" });
  },
);

it("keeps the server and tool visible in the approval header on a 40x10 viewport", async () => {
  const panel = await openTestPanel({ columns: 40, rows: 10 });
  const { state } = createApprovalState(panel.context.ui);
  const originalName = `search-records-${"x".repeat(65)}`;
  const pending = approve(state, { q: "x" }, undefined, { ...approvalTool, originalName });
  await waitPanelComponent(panel);
  const lines = renderPanel(panel, 40);
  expectFits(lines, 40, 10);
  expect(lines.join("\n")).toContain("MCP: demo wants to run");
  expect(lines.join("\n")).toContain("search-records-");
  panel.input("\r");
  await expect(pending).resolves.toEqual({ ok: true });
});

it("dismisses the open custom approval overlay when its operation aborts", async () => {
  const panel = await openTestPanel();
  const completed = vi.fn<(result: unknown) => void>();
  const custom: ApprovalUi["custom"] = (factory, options) =>
    panel.context.ui.custom(
      (tui, theme, keybindings, done) =>
        factory(tui, theme, keybindings, (result) => {
          completed(result);
          done(result);
        }),
      options,
    );
  const { state } = createApprovalState({ ...panel.context.ui, custom });
  const controller = new AbortController();
  const reason = new Error("stopped");
  const pending = approve(state, {}, controller.signal);
  await waitPanelComponent(panel);
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(completed).toHaveBeenCalledExactlyOnceWith(undefined);
});

it.each([
  { navigation: "Down", inputs: ["\x1b[B", "\x1b[B", "\x1b[B"] },
  { navigation: "j/k", inputs: ["j", "j", "k", "j"] },
])("selects Deny using $navigation navigation without wrapping", async ({ inputs }) => {
  const panel = await openTestPanel();
  const { state } = createApprovalState(panel.context.ui);
  const pending = approve(state);
  await waitPanelComponent(panel);
  for (const input of inputs) {
    panel.input(input);
  }
  expect(renderPanel(panel, 80).join("\n")).toContain("> Deny");
  panel.input("\r");
  await expect(pending).resolves.toEqual({ ok: false, reason: "denied" });
});

it("gives a configured cancel binding on j precedence over navigation", async () => {
  const panel = await openTestPanel(undefined, { "tui.select.cancel": "j" });
  const { state } = createApprovalState(panel.context.ui);
  const pending = approve(state);
  await waitPanelComponent(panel);
  panel.input("j");
  await expect(pending).resolves.toEqual({ ok: false, reason: "dismissed" });
});
