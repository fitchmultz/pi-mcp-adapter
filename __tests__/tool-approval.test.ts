import { setTerminalSize } from "./fixtures/terminal-size.ts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createPanelHost } from "./fixtures/panel-host.ts";
import { firstText, parsedRecord } from "./fixtures/proxy-runtime.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeCall, executeDescribe, executeSearch } from "../proxy-modes.ts";
import { ensureToolCallApproved, isToolCallApprovalRequired } from "../tool-approval.ts";
import { promptDialogMultiSelect, promptDialogSelect, type DialogUI } from "../dialog-prompt.ts";
import { toolErrorOverride } from "../error-signal.ts";
import { nativeMcpResult } from "../mcp-script-output.ts";
import type { McpConfig, ToolMetadata } from "../types.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

type StateUi = NonNullable<ReturnType<typeof createTestState>["ui"]>;

const tool: ToolMetadata = {
  name: "demo_search-records",
  originalName: "search-records",
  description: "Search records",
};

let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
beforeAll(async () => {
  host = await createTestExtensionContext();
});
afterAll(async () => {
  await host.dispose();
});

async function createState(
  options: {
    approveTools?: boolean | string[];
    decision?: "Allow once" | "Allow for session" | "Deny";
    interactive?: boolean;
    ui?: StateUi;
  } = {},
) {
  const select = vi
    .fn<typeof host.context.ui.select>()
    .mockResolvedValue(options.decision ?? "Allow once");
  const definition = {
    command: process.execPath,
    args: [
      fileURLToPath(new URL("./fixtures/strict-resource-runtime-approval.ts", import.meta.url)),
    ],
    ...(options.approveTools === undefined ? {} : { approveTools: options.approveTools }),
  };
  const fallbackUi: StateUi = { ...host.context.ui, select };
  Reflect.deleteProperty(fallbackUi, "custom");
  const state = createTestState({
    config: { settings: { toolPrefix: "server" }, mcpServers: { demo: definition } },
    toolMetadata: new Map([["demo", [tool]]]),
    ...(options.interactive === false ? {} : { ui: options.ui ?? fallbackUi }),
  });
  onTestFinished(async () => {
    await state.manager.closeAll();
  });
  const connection = await state.manager.connect("demo", definition);
  const callTool = vi.spyOn(connection.client, "callTool");
  return { state, callTool, select };
}

async function createCustomState(
  approveTools = true,
  userBindings?: Parameters<typeof createPanelHost>[0],
) {
  const panel = await createPanelHost(userBindings);
  onTestFinished(panel.dispose);
  const created = await createState({ approveTools, ui: panel.context.ui });
  return { ...created, panel };
}

async function waitPanelComponent(
  panel: Awaited<ReturnType<typeof createPanelHost>>,
  previous?: unknown,
) {
  await vi.waitFor(() => {
    const component = panel.component();
    if (component === undefined || component === previous) {
      throw new Error("Custom dialog did not open");
    }
  });
  const component = panel.component();
  assert.ok(component);
  return component;
}

function renderPanel(panel: Awaited<ReturnType<typeof createPanelHost>>, width: number): string[] {
  const component = panel.component();
  assert.ok(component, "Custom dialog is not open");
  return component.render(width).map((line) => stripTerminalSequences(line));
}

function expectFits(lines: readonly string[], width: number, rows: number): void {
  expect(lines.length).toBeLessThanOrEqual(rows);
  for (const line of lines) {
    expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
}

describe("tool approval", () => {
  it("matches original, prefixed, normalized, and read_* resource tool names", () => {
    const cases: Array<{ config: McpConfig; meta: ToolMetadata }> = [
      {
        config: { mcpServers: { demo: { approveTools: ["search_records"] } } },
        meta: tool,
      },
      {
        config: {
          settings: { toolPrefix: "server" },
          mcpServers: { demo: { approveTools: ["demo_search_records"] } },
        },
        meta: tool,
      },
      {
        config: {
          mcpServers: { "docs-mcp": { toolPrefix: "short" } },
          settings: { approveTools: ["docs_read_*"] },
        },
        meta: {
          name: "docs_read_handbook",
          originalName: "read_handbook",
          description: "Read handbook",
          resourceUri: "docs://handbook",
        },
      },
    ];

    for (const { config, meta } of cases) {
      const serverName = Object.keys(config.mcpServers)[0];
      assert.ok(serverName !== undefined);
      expect(isToolCallApprovalRequired(config, serverName, meta)).toBe(true);
    }
  });

  it("fails closed headlessly with a structured approval_required result", async () => {
    const { state, callTool } = await createState({ approveTools: true, interactive: false });

    const result = await executeCall(state, { toolName: tool.name, args: { query: "private" } });

    expect(result.isError).toBe(true);
    expect(result.details).toEqual({
      mode: "call",
      error: "approval_required",
      server: "demo",
      tool: "search-records",
    });
    expect(toolErrorOverride(result.details)).toEqual({ isError: true });
    expect(firstText(result)).toContain("approval-gated");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("returns approval_denied with isError: true without throwing or invoking proxy or direct tools", async () => {
    const proxy = await createState({ approveTools: true, decision: "Deny" });
    await expect(
      executeCall(proxy.state, { toolName: tool.name, args: {} }),
    ).resolves.toMatchObject({
      isError: true,
      details: { error: "approval_denied", server: "demo", tool: "search-records" },
    });
    expect(proxy.callTool).not.toHaveBeenCalled();

    const direct = await createState({ approveTools: true, decision: "Deny" });
    const execute = createDirectToolExecutor(
      () => direct.state,
      () => null,
      {
        serverName: "demo",
        originalName: "search-records",
        prefixedName: "demo_search-records",
        description: "Search records",
      },
    );
    const directResult = await execute(
      "call-1",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("call-1", direct.state.owner.signal),
    );
    expect(directResult).toMatchObject({
      isError: true,
      details: { error: "approval_denied", server: "demo", tool: "search-records" },
    });
    expect(nativeMcpResult(directResult).isError).toBe(true);
    expect(direct.callTool).not.toHaveBeenCalled();
  });

  it("caches only Allow for session decisions", async () => {
    const session = await createState({ approveTools: true, decision: "Allow for session" });
    await ensureToolCallApproved(session.state, { serverName: "demo", toolMeta: tool, args: {} });
    await ensureToolCallApproved(session.state, { serverName: "demo", toolMeta: tool, args: {} });
    expect(session.select).toHaveBeenCalledTimes(1);
    expect(session.state.approvedToolCalls.has("demo\u0000search-records")).toBe(true);

    const once = await createState({ approveTools: true, decision: "Allow once" });
    await ensureToolCallApproved(once.state, { serverName: "demo", toolMeta: tool, args: {} });
    await ensureToolCallApproved(once.state, { serverName: "demo", toolMeta: tool, args: {} });
    expect(once.select).toHaveBeenCalledTimes(2);
    expect(once.state.approvedToolCalls.size).toBe(0);
  });

  it("propagates aborts while the approval dialog is open", async () => {
    const { state, select } = await createState({ approveTools: true });
    select.mockImplementation(
      () =>
        new Promise(() => {
          // The dialog stays pending until the operation's signal cancels it.
        }),
    );
    const controller = new AbortController();
    const reason = new Error("stopped");
    reason.name = "AbortError";

    const pending = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: {},
      signal: controller.signal,
    });
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it("dismisses the approval dialog when its operation aborts", async () => {
    const { state, select } = await createState({ approveTools: true });
    let dismissed = false;
    const opened = Promise.withResolvers<AbortSignal | undefined>();
    // Mirror Pi's dialog behavior: an aborted dialog signal resolves the dialog as dismissed.
    select.mockImplementation(async (_title, _choices, opts) => {
      const signal = opts?.signal;
      opened.resolve(signal);
      if (signal === undefined) {
        throw new Error("test dialog expected a bound signal");
      }
      if (signal.aborted) {
        dismissed = true;
        return;
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            dismissed = true;
            resolve();
          },
          { once: true },
        );
      });
    });
    const controller = new AbortController();
    const reason = new Error("stopped");
    reason.name = "AbortError";

    const pending = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: {},
      signal: controller.signal,
    });
    expect(await opened.promise).toBeDefined();
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(dismissed).toBe(true);
  });

  it("does not reopen fallback prompts after abort when select ignores the signal", async () => {
    const { state, select } = await createState({ approveTools: true });
    const first = Promise.withResolvers<string | undefined>();
    select.mockReset();
    select.mockImplementation(() => first.promise);
    const controller = new AbortController();
    const reason = new Error("stopped");
    reason.name = "AbortError";
    const pending = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { message: "x".repeat(500), recipient: "ops@example.com" },
      signal: controller.signal,
    });
    await expect.poll(() => select.mock.calls.length).toBe(1);
    expect(select.mock.calls[0]?.[1]).toContain("Inspect full arguments");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    first.resolve("Inspect full arguments");
    await Promise.resolve();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("marks gated tools in describe and search output without hiding them", async () => {
    const { state } = await createState({ approveTools: true });

    expect(parsedRecord(firstText(executeDescribe(state, tool.name)))).toMatchObject({
      name: "search-records",
      approvalRequired: true,
    });
    expect(firstText(executeSearch(state, { query: "search", includeSchemas: false }))).toContain(
      "(requires approval)",
    );
  });

  it("serializes concurrent prompts per server/tool so Allow for session answers waiting calls", async () => {
    const { state, select } = await createState({ approveTools: true });
    let resolveFirst: ((choice: string | undefined) => void) | undefined;
    let openDialogs = 0;
    let maxConcurrent = 0;
    select.mockImplementation(
      () =>
        new Promise<string | undefined>((resolve) => {
          openDialogs += 1;
          maxConcurrent = Math.max(maxConcurrent, openDialogs);
          resolveFirst = (choice) => {
            openDialogs -= 1;
            resolve(choice);
          };
        }),
    );

    const p1 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { a: 1 },
    });
    const p2 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { a: 2 },
    });
    const p3 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { a: 3 },
    });

    await expect.poll(() => select.mock.calls.length).toBe(1);
    assert(resolveFirst !== undefined);
    resolveFirst("Allow for session");

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    expect(select).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);
  });

  it("serializes Allow once dialogs cleanly without overlapping", async () => {
    const { state, select } = await createState({ approveTools: true });
    const waiters: Array<() => void> = [];
    let openDialogs = 0;
    let maxConcurrent = 0;
    select.mockImplementation(
      () =>
        new Promise<string | undefined>((resolve) => {
          openDialogs += 1;
          maxConcurrent = Math.max(maxConcurrent, openDialogs);
          waiters.push(() => {
            openDialogs -= 1;
            resolve("Allow once");
          });
        }),
    );

    const p1 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { n: 1 },
    });
    const p2 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { n: 2 },
    });
    await expect.poll(() => waiters.length).toBe(1);
    expect(maxConcurrent).toBe(1);
    waiters.shift()?.();
    await expect.poll(() => waiters.length).toBe(1);
    waiters.shift()?.();

    await expect(Promise.all([p1, p2])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(select).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);
  });

  it("keeps the approval chain serialized if a waiting caller aborts while the first prompt is open", async () => {
    const { state, select } = await createState({ approveTools: true });
    const waiters: Array<() => void> = [];
    let openDialogs = 0;
    let maxConcurrent = 0;
    select.mockImplementation(
      () =>
        new Promise<string | undefined>((resolve) => {
          openDialogs += 1;
          maxConcurrent = Math.max(maxConcurrent, openDialogs);
          waiters.push(() => {
            openDialogs -= 1;
            resolve("Allow once");
          });
        }),
    );

    const p1 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { n: 1 },
    });
    const controller2 = new AbortController();
    const p2 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { n: 2 },
      signal: controller2.signal,
    });

    await expect.poll(() => waiters.length).toBe(1);
    controller2.abort();
    await expect(p2).rejects.toThrow(/abort/i);

    // Caller #3 starting AFTER p2 aborted must still stay queued behind p1's open prompt.
    const p3 = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { n: 3 },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(select).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);

    waiters.shift()?.();
    await expect.poll(() => waiters.length).toBe(1);
    expect(maxConcurrent).toBe(1);
    waiters.shift()?.();

    await expect(Promise.all([p1, p3])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(select).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);
  });

  it("shows arguments that fill one page without an inspection action", async () => {
    const args = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };
    const json = JSON.stringify(args, null, 2);
    onTestFinished(setTerminalSize({ columns: 80, rows: json.split("\n").length + 17 }));
    const { state, select } = await createState({ approveTools: true });
    await ensureToolCallApproved(state, { serverName: "demo", toolMeta: tool, args });
    expect(select.mock.calls[0]?.[0]).toContain(`Arguments:\n${json}`);
    expect(select.mock.calls[0]?.[1]).toEqual(["Allow once", "Allow for session", "Deny"]);
  });

  it("presents a concise fallback preview with Inspect full arguments and Back to approval", async () => {
    const args = {
      start: "BEGIN_MARKER",
      payload: "x".repeat(500),
      end: "END_MARKER",
    };
    const json = JSON.stringify(args, null, 2);
    const { state, select } = await createState({ approveTools: true });
    select.mockReset();
    select
      .mockResolvedValueOnce("Inspect full arguments")
      .mockResolvedValueOnce("Back to approval")
      .mockResolvedValueOnce("Allow once");

    await expect(
      ensureToolCallApproved(state, { serverName: "demo", toolMeta: tool, args }),
    ).resolves.toEqual({ ok: true });

    expect(select).toHaveBeenCalledTimes(3);
    const preview = select.mock.calls[0];
    expect(preview?.[0]).toContain("MCP: demo wants to run search-records");
    expect(preview?.[0]).toContain("Arguments:\n");
    expect(preview?.[0]).not.toContain(`Arguments:\n${json}`);
    expect(preview?.[1]).toEqual([
      "Allow once",
      "Allow for session",
      "Inspect full arguments",
      "Deny",
    ]);
    const details = select.mock.calls[1];
    expect(details?.[0]).toContain(`Arguments:\n${json}`);
    expect(details?.[1]).toEqual(["Back to approval", "Allow once", "Allow for session", "Deny"]);
    expect(select.mock.calls[2]?.[0]).toBe(preview?.[0]);
  });

  it("uses the concise inspection fallback when ui.custom resolves without opening", async () => {
    const args = {
      start: "BEGIN_MARKER",
      payload: "x".repeat(500),
      end: "END_MARKER",
    };
    const json = JSON.stringify(args, null, 2);
    const rpcContext = await createTestExtensionContext();
    onTestFinished(rpcContext.dispose);
    rpcContext.runner.setUIContext(undefined, "rpc");
    const select = vi
      .fn<typeof rpcContext.context.ui.select>()
      .mockResolvedValueOnce("Inspect full arguments")
      .mockResolvedValueOnce("Back to approval")
      .mockResolvedValueOnce("Allow once");
    const rpcUi: StateUi = { ...rpcContext.context.ui, select };
    const { state } = await createState({ approveTools: true, ui: rpcUi });

    await expect(
      ensureToolCallApproved(state, { serverName: "demo", toolMeta: tool, args }),
    ).resolves.toEqual({ ok: true });

    expect(select).toHaveBeenCalledTimes(3);
    const preview = select.mock.calls[0];
    expect(preview?.[0]).toContain("Arguments:\n");
    expect(preview?.[0]).not.toContain(`Arguments:\n${json}`);
    expect(preview?.[1]).toEqual([
      "Allow once",
      "Allow for session",
      "Inspect full arguments",
      "Deny",
    ]);
    const details = select.mock.calls[1];
    expect(details?.[0]).toContain(`Arguments:\n${json}`);
    expect(details?.[1]).toEqual(["Back to approval", "Allow once", "Allow for session", "Deny"]);
    expect(select.mock.calls[2]?.[0]).toBe(preview?.[0]);
  });

  it("returns to the approval prompt when the inspect dialog is dismissed", async () => {
    const args = {
      start: "BEGIN_MARKER",
      payload: "x".repeat(500),
      end: "END_MARKER",
    };
    const { state, select } = await createState({ approveTools: true });
    select.mockReset();
    select
      .mockResolvedValueOnce("Inspect full arguments")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("Deny");

    await expect(
      ensureToolCallApproved(state, { serverName: "demo", toolMeta: tool, args }),
    ).resolves.toEqual({ ok: false, reason: "denied" });

    expect(select).toHaveBeenCalledTimes(3);
    expect(select.mock.calls[2]?.[0]).toBe(select.mock.calls[0]?.[0]);
    expect(select.mock.calls[2]?.[1]).toEqual(select.mock.calls[0]?.[1]);
  });

  it("keeps long server and tool identity untruncated in the plain fallback", async () => {
    const longTool = `search-records-${"x".repeat(65)}`;
    const { state, select } = await createState({ approveTools: true });

    await ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: { ...tool, originalName: longTool },
      args: { q: "x" },
    });

    const [title, actions] = select.mock.calls[0] ?? [];
    expect(title).toContain(`MCP: demo wants to run ${longTool}`);
    expect(title).not.toContain("…");
    expect(actions).toEqual(["Allow once", "Allow for session", "Deny"]);
  });

  it.each([
    { width: 80, rows: 24 },
    { width: 80, rows: 16 },
    { width: 80, rows: 14 },
    { width: 40, rows: 10 },
  ])(
    "renders a scrollable custom approval dialog without overflow at $width x $rows",
    async ({ width, rows }) => {
      const restore = setTerminalSize({ columns: width, rows });
      onTestFinished(restore);
      const { state, panel } = await createCustomState();
      const args = {
        start: "BEGIN_MARKER",
        payload: "x".repeat(300),
        end: "END_MARKER",
      };
      const pending = ensureToolCallApproved(state, {
        serverName: "demo",
        toolMeta: tool,
        args,
      });
      await waitPanelComponent(panel);
      let lines = renderPanel(panel, width);
      expectFits(lines, width, rows);
      expect(panel.options()).toMatchObject({
        overlay: true,
        overlayOptions: { anchor: "center", width: 84 },
        blocked: {
          kind: "permission",
          message: "MCP: demo wants to run search-records",
        },
      });
      expect(lines.join("\n")).toContain("Allow once");
      expect(lines.join("\n")).toContain("Allow for session");
      expect(lines.join("\n")).toContain("Deny");
      let sawEnd = lines.join("\n").includes("END_MARKER");
      for (let step = 0; step < 60 && !sawEnd; step++) {
        panel.input("\x1b[6~");
        lines = renderPanel(panel, width);
        expectFits(lines, width, rows);
        sawEnd = lines.join("\n").includes("END_MARKER");
      }
      expect(sawEnd).toBe(true);
      for (let step = 0; step < 2; step++) {
        panel.input("\x1b[B");
        lines = renderPanel(panel, width);
        expectFits(lines, width, rows);
      }
      expect(lines.join("\n")).toContain("Deny");
      panel.input("\r");
      await expect(pending).resolves.toEqual({ ok: false, reason: "denied" });
    },
  );

  it("keeps the full approval header scrollable on a 40x10 viewport", async () => {
    const restore = setTerminalSize({ columns: 40, rows: 10 });
    onTestFinished(restore);
    const longTool = `search-records-${"x".repeat(65)}`;
    const { state, panel } = await createCustomState();
    const pending = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: { ...tool, originalName: longTool },
      args: { q: "x" },
    });
    await waitPanelComponent(panel);
    const lines = renderPanel(panel, 40);
    expectFits(lines, 40, 10);
    const rendered = lines.join("\n");
    expect(rendered).toContain("MCP: demo wants to run");
    expect(rendered).toContain("search-records-");
    panel.input("\r");
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it("closes a custom approval dialog immediately when aborted", async () => {
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const doneResults: unknown[] = [];
    const originalCustom: StateUi["custom"] = panel.context.ui.custom;
    const custom: StateUi["custom"] = (factory, options) =>
      originalCustom(
        (tui, theme, keybindings, done) =>
          factory(tui, theme, keybindings, (result) => {
            doneResults.push(result);
            done(result);
          }),
        options,
      );
    const { state } = await createState({
      approveTools: true,
      ui: { ...panel.context.ui, custom },
    });
    const controller = new AbortController();
    const reason = new Error("stopped");
    const pending = ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: {},
      signal: controller.signal,
    });
    await waitPanelComponent(panel);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(doneResults).toEqual([undefined]);
  });

  it("clamps approval navigation at Deny and supports j/k navigation", async () => {
    const down = await createCustomState();
    const downPending = ensureToolCallApproved(down.state, {
      serverName: "demo",
      toolMeta: tool,
      args: {},
    });
    await waitPanelComponent(down.panel);
    for (let step = 0; step < 3; step++) {
      down.panel.input("\x1b[B");
    }
    expect(renderPanel(down.panel, 80).join("\n")).toContain("> Deny");
    down.panel.input("\r");
    await expect(downPending).resolves.toEqual({ ok: false, reason: "denied" });

    const j = await createCustomState();
    const jPending = ensureToolCallApproved(j.state, {
      serverName: "demo",
      toolMeta: tool,
      args: {},
    });
    await waitPanelComponent(j.panel);
    j.panel.input("j");
    j.panel.input("j");
    expect(renderPanel(j.panel, 80).join("\n")).toContain("> Deny");
    j.panel.input("\r");
    await expect(jPending).resolves.toEqual({ ok: false, reason: "denied" });
  });

  it.each([
    { label: "Enter", binding: "enter", key: "\r" },
    { label: "j", binding: "j", key: "j" },
  ] as const)(
    "gives a configured select cancel binding on $label precedence over confirmation",
    async ({ binding, key }) => {
      const { state, panel } = await createCustomState(true, {
        "tui.select.cancel": binding,
      });
      const pending = ensureToolCallApproved(state, {
        serverName: "demo",
        toolMeta: tool,
        args: {},
      });
      await waitPanelComponent(panel);
      panel.input(key);
      await expect(pending).resolves.toEqual({ ok: false, reason: "dismissed" });
    },
  );

  it("maps dialog dismissal to a dismissed result", async () => {
    const { state, select } = await createState({ approveTools: true });
    select.mockReset();
    select.mockResolvedValueOnce(undefined);

    const result = await ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: {},
    });

    expect(result).toEqual({ ok: false, reason: "dismissed" });
  });
});

describe("custom dialog prompt", () => {
  it("shows the active confirm and cancel keybindings in the footer", async () => {
    const panel = await createPanelHost({
      "tui.select.confirm": "ctrl+y",
      "tui.select.cancel": "q",
    });
    onTestFinished(panel.dispose);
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
    const panel = await createPanelHost({ "tui.select.down": "n", "tui.select.confirm": "/" });
    onTestFinished(panel.dispose);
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
    const restore = setTerminalSize({ columns: 80, rows: 10 });
    onTestFinished(restore);
    const panel = await createPanelHost({
      "tui.select.up": "p",
      "tui.select.down": "n",
      "tui.select.pageUp": "ctrl+u",
      "tui.select.pageDown": "ctrl+d",
    });
    onTestFinished(panel.dispose);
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
    const panel = await createPanelHost({ "tui.select.cancel": "enter" });
    onTestFinished(panel.dispose);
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
      const panel = await createPanelHost(bindings);
      onTestFinished(panel.dispose);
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
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      actions: ["a", "b"],
    });
    const component = await waitPanelComponent(panel);
    component.dispose?.();
    await expect(pending).resolves.toBeUndefined();
  });

  it("settles a custom dialog when the signal aborts before the host invokes its factory", async () => {
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const controller = new AbortController();
    const factoryCalled = Promise.withResolvers<undefined>();
    const completed = vi.fn<(result: unknown) => void>();
    const custom: StateUi["custom"] = (factory, options) =>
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

  it("fits 1 to 4 columns and skips hidden body ranges and scrolling", async () => {
    const restore = setTerminalSize({ columns: 60, rows: 4 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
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
    const restoreTaller = setTerminalSize({ columns: 60, rows: 7 });
    onTestFinished(restoreTaller);
    const taller = renderPanel(panel, 60);
    expect(taller[0]).toMatch(/ 1-\d+\/5 /);
    expect(taller.join("\n")).toContain("body-first");
    panel.input("\r");
    await expect(pending).resolves.toBe("yes");
    restoreTaller();
  });

  it("renders all short options from index 0 in a 24-row viewport", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 24 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick one",
      actions: ["alpha", "beta", "gamma"],
    });
    await waitPanelComponent(panel);
    const lines = renderPanel(panel, 80);
    expectFits(lines, 80, 24);
    const rendered = lines.join("\n");
    expect(rendered).toContain("> alpha");
    expect(rendered).toContain("beta");
    expect(rendered).toContain("gamma");
    expect(rendered).not.toContain("PgUp/Dn");
    panel.input("\r");
    await expect(pending).resolves.toBe("alpha");
  });

  it("moves initialIndex to the front of the plain ui.select fallback options", async () => {
    const select = vi.fn<DialogUI["select"]>(async () => "no");
    await expect(
      promptDialogSelect({ select }, { title: "Pick", actions: ["yes", "no"], initialIndex: 1 }),
    ).resolves.toBe("no");
    expect(select).toHaveBeenCalledWith("Pick", ["no", "yes"]);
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

  it("calls onFallback when custom is absent or resolves without opening", async () => {
    const select = vi.fn<DialogUI["select"]>(async () => "plain");
    const onFallback = vi.fn<() => Promise<string>>(async () => "fallback");
    await expect(
      promptDialogSelect({ select }, { title: "Pick", actions: ["a"] }, onFallback),
    ).resolves.toBe("fallback");
    const rpcContext = await createTestExtensionContext();
    onTestFinished(rpcContext.dispose);
    rpcContext.runner.setUIContext(undefined, "rpc");
    const rpcUi: DialogUI = { ...rpcContext.context.ui, select };
    await expect(
      promptDialogSelect(rpcUi, { title: "Pick", actions: ["a"] }, onFallback),
    ).resolves.toBe("fallback");
    expect(onFallback).toHaveBeenCalledTimes(2);
    expect(select).not.toHaveBeenCalled();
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
    await Promise.resolve();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("keeps PgUp/Dn cursor movement on a visible option and shows the scroll hint", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 10 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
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
    { width: 80, rows: 16, optionWidth: 74, optView: 12 },
    { width: 40, rows: 10, optionWidth: 34, optView: 6 },
    { width: 30, rows: 10, optionWidth: 24, optView: 5 },
  ])(
    "advances past a first choice that fills optView exactly at $width x $rows",
    async ({ width, rows, optionWidth, optView }) => {
      const restore = setTerminalSize({ columns: width, rows });
      onTestFinished(restore);
      const panel = await createPanelHost();
      onTestFinished(panel.dispose);
      const pending = promptDialogSelect(panel.context.ui, {
        title: "Pick",
        actions: ["x".repeat(optionWidth * optView), "choice-1", "choice-2"],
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
    const restore = setTerminalSize({ columns: 80, rows: 10 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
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

  it("keeps a wrapped two-line active choice fully visible at the bottom edge", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 10 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const actions = [
      ...Array.from({ length: 5 }, (_, index) => `option-${index}`),
      `option-5 ${"x".repeat(60)} TAIL_MARKER`,
    ];
    const pending = promptDialogSelect(panel.context.ui, { title: "Pick", actions });
    await waitPanelComponent(panel);
    for (let step = 0; step < 5; step++) {
      panel.input("\x1b[B");
      expectFits(renderPanel(panel, 80), 80, 10);
    }
    const lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> option-5");
    expect(lines.join("\n")).toContain("TAIL_MARKER");
    panel.input("\r");
    await expect(pending).resolves.toBe(actions[5]);
  });

  it("keeps a wrapped active choice fully visible after the viewport shrinks", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 24 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const actions = [
      ...Array.from({ length: 5 }, (_, index) => `option-${index}`),
      `option-5 ${"x".repeat(60)} TAIL_MARKER`,
    ];
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      actions,
      initialIndex: 5,
    });
    await waitPanelComponent(panel);
    expectFits(renderPanel(panel, 80), 80, 24);
    setTerminalSize({ columns: 80, rows: 10 });
    const lines = renderPanel(panel, 80);
    expectFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> option-5");
    expect(lines.join("\n")).toContain("TAIL_MARKER");
    panel.input("\r");
    await expect(pending).resolves.toBe(actions[5]);
  });

  it("reuses wrapped layout across cursor moves at the same width and rewraps on resize", async () => {
    const restore = setTerminalSize({ columns: 40, rows: 12 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const pending = promptDialogSelect(panel.context.ui, {
      title: "Pick",
      body: `Body ${"b".repeat(40)}`,
      actions: ["alpha", "beta", `gamma-${"y".repeat(60)}`],
    });
    await waitPanelComponent(panel);
    const initial = renderPanel(panel, 40);
    expectFits(initial, 40, 12);
    expect(renderPanel(panel, 40)).toEqual(initial);
    for (const [input, marker] of [
      ["\x1b[B", "> beta"],
      ["\x1b[B", "> gamma-"],
      ["\x1b[A", "> beta"],
      ["\x1b[A", "> alpha"],
    ] as const) {
      panel.input(input);
      const lines = renderPanel(panel, 40);
      expectFits(lines, 40, 12);
      expect(lines.join("\n")).toContain(marker);
      expect(renderPanel(panel, 40)).toEqual(lines);
    }
    expect(renderPanel(panel, 40)).toEqual(initial);
    const component = panel.component();
    assert.ok(component);
    component.invalidate();
    expect(renderPanel(panel, 40)).toEqual(initial);
    const narrow = renderPanel(panel, 24);
    expectFits(narrow, 24, 12);
    expect(narrow.join("\n")).toContain("gamma-");
    expect(narrow.join("\n")).not.toContain("…");
    expect(renderPanel(panel, 40)).toEqual(initial);
    panel.input("\r");
    await expect(pending).resolves.toBe("alpha");
  });

  it("uses unused body rows to show all ten choices at 80x24", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 24 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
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
    for (const action of actions) {
      expect(rendered).toContain(action);
    }
    expect(rendered).not.toContain("PgUp/Dn");
    panel.input("\r");
    await expect(pending).resolves.toBe("option-0");
  });

  it("wraps descriptive footer hints on tall narrow panes", async () => {
    const restore = setTerminalSize({ columns: 40, rows: 24 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
    const pending = promptDialogMultiSelect(panel.context.ui, {
      title: "Pick many",
      body: `BODY ${"body ".repeat(200)}`,
      choices: Array.from({ length: 14 }, (_, index) => ({
        value: `choice-${index}`,
        label: `choice-${index} ${"y".repeat(60)}`,
      })),
    });
    await waitPanelComponent(panel);
    const lines = renderPanel(panel, 40);
    expectFits(lines, 40, 24);
    const rendered = lines.join("\n");
    expect(rendered).toContain("[/] Text");
    expect(rendered).toContain("PgUp/Dn");
    expect(rendered).toContain("Choices");
    expect(rendered).toContain("Space");
    expect(rendered).toContain("Enter");
    expect(rendered).toContain("Esc");
    expect(rendered).not.toContain("Txt");
    panel.input("\r");
    await expect(pending).resolves.toEqual([]);
  });

  it.each([
    { width: 40, footerLines: 2 },
    { width: 30, footerLines: 3 },
    { width: 24, footerLines: 3 },
  ])(
    "wraps all active controls for overflowing body and options at $width x 10 in multiselect",
    async ({ width, footerLines }) => {
      const restore = setTerminalSize({ columns: width, rows: 10 });
      onTestFinished(restore);
      const panel = await createPanelHost();
      onTestFinished(panel.dispose);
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
      const footer = lines.filter((line) =>
        ["↑↓", "PgUp/Dn", "Space", "Enter", "Esc"].some((token) => line.includes(token)),
      );
      expect(footer).toHaveLength(footerLines);
      panel.input(" ");
      lines = renderPanel(panel, width);
      expectFits(lines, width, 10);
      expect(lines.join("\n")).toContain("✓ choice-0");
      panel.input("\r");
      await expect(pending).resolves.toEqual(["choice-0"]);
    },
  );

  it("recomputes wrapped footer hints when footer growth reduces body rows", async () => {
    const restore = setTerminalSize({ columns: 30, rows: 10 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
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
    { rows: 7, footer: true, ellipsis: false, controls: true },
    { rows: 6, footer: true, ellipsis: false, controls: true },
    { rows: 5, footer: false, ellipsis: false, controls: false },
  ])(
    "keeps the active choice and action controls visible at 24x$rows",
    async ({ rows, footer, ellipsis, controls }) => {
      const restore = setTerminalSize({ columns: 24, rows });
      onTestFinished(restore);
      const panel = await createPanelHost();
      onTestFinished(panel.dispose);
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
      expect(rendered.includes("Space")).toBe(controls);
      expect(rendered.includes("Enter")).toBe(controls);
      expect(rendered.includes("Esc")).toBe(controls);
      expect(lines.some((line) => line.includes("↑↓"))).toBe(footer);
      expect(rendered.includes("…")).toBe(ellipsis);
      controller.abort();
      await expect(pending).resolves.toBeUndefined();
    },
  );

  it("keeps Space Enter Esc intact in the single-row footer at 19x6", async () => {
    const restore = setTerminalSize({ columns: 19, rows: 6 });
    onTestFinished(restore);
    const panel = await createPanelHost();
    onTestFinished(panel.dispose);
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
