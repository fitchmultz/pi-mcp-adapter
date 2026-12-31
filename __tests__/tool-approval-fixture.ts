import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, onTestFinished, vi, type Mock } from "vitest";
import { ensureToolCallApproved, type ToolCallApprovalResult } from "../tool-approval.ts";
import type { ServerDefinition, ToolMetadata } from "../types.ts";
import { createPanelHost } from "./fixtures/panel-host.ts";
import { setTerminalSize } from "./fixtures/terminal-size.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";

export const approvalTool = {
  name: "demo_search-records",
  originalName: "search-records",
  description: "Search records",
};

type ApprovalState = ReturnType<typeof createTestState>;
export type ApprovalUi = NonNullable<ApprovalState["ui"]>;
type Panel = Awaited<ReturnType<typeof createPanelHost>>;

interface ApprovalFixture {
  state: ApprovalState;
  definition: ServerDefinition;
}

interface ApprovalFallback extends ApprovalFixture {
  host: Awaited<ReturnType<typeof createTestExtensionContext>>;
  select: Mock<ApprovalUi["select"]>;
}

export function createApprovalState(ui?: ApprovalUi): ApprovalFixture {
  const definition = {
    command: process.execPath,
    args: [
      fileURLToPath(new URL("./fixtures/strict-resource-runtime-approval.ts", import.meta.url)),
    ],
    approveTools: true,
  };
  const state = createTestState({
    config: { settings: { toolPrefix: "server" }, mcpServers: { demo: definition } },
    toolMetadata: new Map([["demo", [approvalTool]]]),
    ...(ui === undefined ? {} : { ui }),
  });
  onTestFinished(async () => {
    await state.owner.stop();
    await state.manager.closeAll();
  });
  return { state, definition };
}

export function approve(
  state: ApprovalState,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
  toolMeta: ToolMetadata = approvalTool,
): Promise<ToolCallApprovalResult> {
  return ensureToolCallApproved(state, { serverName: "demo", toolMeta, args, signal });
}

export async function openTestPanel(
  size: Parameters<typeof setTerminalSize>[0] = { columns: 80, rows: 24 },
  keys?: Parameters<typeof createPanelHost>[0],
): Promise<Panel> {
  onTestFinished(setTerminalSize(size));
  const panel = await createPanelHost(keys);
  onTestFinished(panel.dispose);
  return panel;
}

export async function waitPanelComponent(
  panel: Panel,
): Promise<NonNullable<ReturnType<Panel["component"]>>> {
  await expect.poll(panel.component).toBeDefined();
  const component = panel.component();
  assert.ok(component);
  return component;
}

export function renderPanel(panel: Panel, width: number): string[] {
  const component = panel.component();
  assert.ok(component, "Custom dialog is not open");
  return component.render(width).map((line) => stripTerminalSequences(line));
}

export function expectFits(lines: readonly string[], width: number, rows: number): void {
  expect(lines.length).toBeLessThanOrEqual(rows);
  for (const line of lines) {
    expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
}

export async function createApprovalFallback(withRpcCustom = false): Promise<ApprovalFallback> {
  const host = await createTestExtensionContext();
  onTestFinished(host.dispose);
  const select = vi.fn<ApprovalUi["select"]>().mockResolvedValue("Allow once");
  if (withRpcCustom) {
    host.runner.setUIContext(undefined, "rpc");
  }
  const ui = { ...host.context.ui, select };
  if (!withRpcCustom) {
    Reflect.deleteProperty(ui, "custom");
  }
  return { ...createApprovalState(ui), select, host };
}
