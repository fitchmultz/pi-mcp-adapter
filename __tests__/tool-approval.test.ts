import { setTerminalSize } from "./fixtures/terminal-size.ts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { firstText, parsedRecord } from "./fixtures/proxy-runtime.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeCall, executeDescribe, executeSearch } from "../proxy-modes.ts";
import { ensureToolCallApproved, isToolCallApprovalRequired } from "../tool-approval.ts";
import { toolErrorOverride } from "../error-signal.ts";
import { nativeMcpResult } from "../mcp-script-output.ts";
import type { McpConfig, ToolMetadata } from "../types.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { ExtensionSelectorComponent, initTheme } from "@earendil-works/pi-coding-agent";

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
  const state = createTestState({
    config: { settings: { toolPrefix: "server" }, mcpServers: { demo: definition } },
    toolMetadata: new Map([["demo", [tool]]]),
    ...(options.interactive === false ? {} : { ui: { ...host.context.ui, select } }),
  });
  onTestFinished(async () => {
    await state.manager.closeAll();
  });
  const connection = await state.manager.connect("demo", definition);
  const callTool = vi.spyOn(connection.client, "callTool");
  return { state, callTool, select };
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

  it.each([
    { columns: 40, rows: 14, hasArgumentsPreview: false, minPageLines: 1 },
    { columns: 144, rows: 30, hasArgumentsPreview: true, minPageLines: 2 },
  ])(
    "sizes full approval pages to $columns by $rows",
    async ({ columns, rows, hasArgumentsPreview, minPageLines }) => {
      const restore = setTerminalSize({ columns, rows });
      try {
        const { state, select } = await createState({ approveTools: true });
        select.mockReset();
        select
          .mockResolvedValueOnce("Show full arguments")
          .mockResolvedValueOnce("Next page")
          .mockResolvedValueOnce("Back")
          .mockResolvedValueOnce("Allow once");
        const args: Record<string, string> = {};
        for (let index = 0; index < rows; index++) {
          args[`field-${index}`] = `value-${index}-${"界".repeat(55)}`;
        }

        const result = await ensureToolCallApproved(state, {
          serverName: "demo",
          toolMeta: tool,
          args,
        });

        expect(result).toEqual({ ok: true });
        expect(select).toHaveBeenCalledTimes(4);
        const previewCall = select.mock.calls[0];
        expect(previewCall?.[1]).toContain("Show full arguments");
        const previewText = previewCall?.[0] ?? "";
        const previewLines = previewText.includes("Arguments:\n")
          ? (previewText.split("Arguments:\n")[1]?.split("\n") ?? [])
          : [];
        expect(previewText.includes("Arguments:\n")).toBe(hasArgumentsPreview);
        expect(previewLines.at(-1) ?? "").toBe(hasArgumentsPreview ? "…" : "");
        for (const line of previewLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(columns - 2);
        }
        const pageCall = select.mock.calls[1];
        expect(pageCall?.[0]).toContain("All arguments (page 1/");
        expect(pageCall?.[1]).toEqual(["Next page", "Back"]);
        const pageText = pageCall?.[0] ?? "";
        const pageLines = pageText.includes("):\n")
          ? (pageText.split("):\n")[1]?.split("\n") ?? [])
          : pageText.split("\n").slice(1);
        expect(pageLines.length).toBeGreaterThanOrEqual(minPageLines);
        for (const line of pageLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(columns - 2);
        }
      } finally {
        restore();
      }
    },
  );

  it("keeps approval and argument-inspection actions in the real selector at 80x24", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 24 });
    onTestFinished(restore);
    initTheme("dark");
    const answers = ["Show full arguments", "Next page", "Back", "Deny"].values();
    const frames: Array<{ title: string; actions: string[]; lines: string[] }> = [];
    const select: typeof host.context.ui.select = async (title, options) => {
      const selector = new ExtensionSelectorComponent(
        title,
        options,
        () => {},
        () => {},
      );
      const lines = selector.render(80).map((line) => stripTerminalSequences(line));
      selector.dispose();
      frames.push({ title, actions: [...options], lines });
      return answers.next().value;
    };
    const definition = {
      command: process.execPath,
      args: [
        fileURLToPath(new URL("./fixtures/strict-resource-runtime-approval.ts", import.meta.url)),
      ],
      approveTools: true,
    };
    const state = createTestState({
      config: { settings: { toolPrefix: "server" }, mcpServers: { demo: definition } },
      toolMetadata: new Map([["demo", [tool]]]),
      ui: { ...host.context.ui, select },
    });
    onTestFinished(async () => {
      await state.manager.closeAll();
    });

    const result = await ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { payload: "x".repeat(1000) },
    });

    expect(result).toEqual({ ok: false, reason: "denied" });
    expect(frames).toHaveLength(4);
    for (const frame of frames) {
      expect(frame.lines.length + 4).toBeLessThanOrEqual(24);
      expect(frame.lines.filter((line) => line.includes("────")).length).toBe(2);
      const rendered = frame.lines.join("\n");
      for (const action of frame.actions) {
        expect(rendered).toContain(action);
      }
    }
    expect(frames[0]?.actions).toContain("Show full arguments");
    expect(frames[0]?.actions).toContain("Deny");
    expect(frames[0]?.title).toContain("MCP: demo wants to run search-records");
    expect(frames[1]?.actions).toEqual(["Next page", "Back"]);
    expect(frames[1]?.title).toContain("MCP: demo wants to run search-records");
    expect(frames[2]?.actions).toContain("Previous page");
    expect(frames[2]?.actions).toContain("Back");
    expect(frames[3]?.actions).toContain("Deny");
  });

  it("keeps approval and argument-inspection actions in the real selector at 80x16", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 16 });
    onTestFinished(restore);
    initTheme("dark");
    const answers = ["Show full arguments", "Next page", "Back", "Deny"].values();
    const frames: Array<{ title: string; actions: string[]; lines: string[] }> = [];
    const select: typeof host.context.ui.select = async (title, options) => {
      const selector = new ExtensionSelectorComponent(
        title,
        options,
        () => {},
        () => {},
      );
      const lines = selector.render(80).map((line) => stripTerminalSequences(line));
      selector.dispose();
      frames.push({ title, actions: [...options], lines });
      return answers.next().value;
    };
    const definition = {
      command: process.execPath,
      args: [
        fileURLToPath(new URL("./fixtures/strict-resource-runtime-approval.ts", import.meta.url)),
      ],
      approveTools: true,
    };
    const state = createTestState({
      config: { settings: { toolPrefix: "server" }, mcpServers: { demo: definition } },
      toolMetadata: new Map([["demo", [tool]]]),
      ui: { ...host.context.ui, select },
    });
    onTestFinished(async () => {
      await state.manager.closeAll();
    });

    const result = await ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: tool,
      args: { payload: "x".repeat(1000) },
    });

    expect(result).toEqual({ ok: false, reason: "denied" });
    expect(frames).toHaveLength(4);
    for (const frame of frames) {
      expect(frame.lines.length + 4).toBeLessThanOrEqual(16);
      expect(frame.lines.filter((line) => line.includes("────")).length).toBe(2);
      const rendered = frame.lines.join("\n");
      for (const action of frame.actions) {
        expect(rendered).toContain(action);
      }
    }
    expect(frames[0]?.actions).toEqual([
      "Allow once",
      "Allow for session",
      "Show full arguments",
      "Deny",
    ]);
    expect(frames[0]?.title).toBe("Server: demo - Tool: search-records");
    expect(frames[1]?.title).toContain("All arguments (page 1/");
    expect(frames[1]?.title).toContain("MCP: demo wants to run search-records");
    expect(frames[1]?.actions).toEqual(["Next page", "Back"]);
    expect(frames[2]?.title).toContain("All arguments (page 2/");
    expect(frames[2]?.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(frames[3]?.actions).toContain("Deny");
  });

  it("keeps server and tool identity in compact approval titles and argument pages", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 16 });
    onTestFinished(restore);
    const longTool = `search-records-${"x".repeat(65)}`;
    const longMeta = { ...tool, originalName: longTool };
    const { state, select } = await createState({ approveTools: true });
    select.mockReset();
    let inspected = false;
    select.mockImplementation(async (_title, options) => {
      if (!inspected && options.includes("Show full arguments")) {
        inspected = true;
        return "Show full arguments";
      }
      if (options.includes("Next page")) {
        return "Next page";
      }
      if (options.includes("Back")) {
        return "Back";
      }
      if (options.includes("Deny")) {
        return "Deny";
      }
      return;
    });

    const result = await ensureToolCallApproved(state, {
      serverName: "demo",
      toolMeta: longMeta,
      args: { q: "x" },
    });

    expect(result).toEqual({ ok: false, reason: "denied" });
    const calls = select.mock.calls;
    const mainCall = calls[0];
    const mainTitle = mainCall?.[0] ?? "";
    expect(mainTitle).not.toContain("MCP tool approval");
    expect(mainTitle.startsWith("Server: demo - Tool: search-records-")).toBe(true);
    expect(mainTitle).toContain("Server: demo");
    expect(mainTitle).toContain("Tool: search-records-");
    expect(mainTitle.endsWith("…")).toBe(true);
    expect(mainTitle.split("\n")).toHaveLength(1);
    expect(mainCall?.[1]).toContain("Show full arguments");
    const detailPages = calls.slice(1, -1).map(([detailTitle]) => detailTitle);
    expect(detailPages.length).toBeGreaterThan(1);
    expect(detailPages[0]?.split("\n")[0]).toContain("All arguments (page 1/");
    expect(detailPages[0]?.split("\n")[0]?.endsWith("…")).toBe(true);
    for (const page of detailPages) {
      expect(page.split("\n")[0]?.endsWith("…")).toBe(true);
    }
    const bodyLines = detailPages.map((page) => page.split("\n").at(-1) ?? "");
    expect(bodyLines[0]).toBe("Server: demo");
    const toolIndex = bodyLines.indexOf("Tool:");
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(
      bodyLines
        .slice(toolIndex + 1)
        .join("")
        .startsWith(longTool),
    ).toBe(true);
    expect(calls.at(-1)?.[1]).toContain("Deny");
  });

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
