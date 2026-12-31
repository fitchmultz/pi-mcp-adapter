import assert from "node:assert/strict";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/client";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, onTestFinished, vi, type Mock } from "vitest";
import type { ElicitationUIContext } from "../../../elicitation-handler.ts";
import { createPanelHost } from "../../fixtures/panel-host.ts";
import { setTerminalSize } from "../../fixtures/terminal-size.ts";

export function formRequest(
  properties: ElicitRequestFormParams["requestedSchema"]["properties"] = {},
  required: string[] = [],
  message = "Provide input",
): { method: "elicitation/create"; params: ElicitRequestFormParams } {
  return {
    method: "elicitation/create",
    params: { mode: "form", message, requestedSchema: { type: "object", properties, required } },
  };
}

/** Script only the dialogs consumed by elicitation; retain their native signatures and history. */
export function createElicitationUi(
  answers: readonly (string | undefined)[] = [],
  inputs: readonly (string | undefined)[] = [],
): {
  select: Mock<ElicitationUIContext["select"]>;
  input: Mock<ElicitationUIContext["input"]>;
  notify: Mock<ElicitationUIContext["notify"]>;
} {
  const selections = answers.values();
  const values = inputs.values();
  return {
    select: vi
      .fn<ElicitationUIContext["select"]>()
      .mockImplementation(async () => selections.next().value),
    input: vi
      .fn<ElicitationUIContext["input"]>()
      .mockImplementation(async () => values.next().value),
    notify: vi.fn<ElicitationUIContext["notify"]>(),
  };
}

type PanelHost = Awaited<ReturnType<typeof createPanelHost>>;
type OpenPanel = NonNullable<ReturnType<PanelHost["component"]>>;

export async function createElicitationPanel({
  width = 80,
  rows = 24,
  scripted = createElicitationUi(),
  bindings,
}: {
  width?: number;
  rows?: number;
  scripted?: ReturnType<typeof createElicitationUi>;
  bindings?: Parameters<typeof createPanelHost>[0];
} = {}): Promise<{
  ui: ElicitationUIContext;
  input: PanelHost["input"];
  blocked: () => NonNullable<ReturnType<PanelHost["options"]>>["blocked"];
  wait: (previous?: OpenPanel) => Promise<OpenPanel>;
  render: () => string;
}> {
  onTestFinished(setTerminalSize({ columns: width, rows }));
  const host = await createPanelHost(bindings);
  onTestFinished(host.dispose);
  const ui = { ...scripted, custom: host.context.ui.custom };

  return {
    ui,
    input: (data: string): void => host.input(data),
    blocked: (): NonNullable<ReturnType<PanelHost["options"]>>["blocked"] =>
      host.options()?.blocked,
    async wait(previous?: OpenPanel): Promise<OpenPanel> {
      return vi.waitFor(() => {
        const component = host.component();
        assert.ok(component !== undefined && component !== previous, "Expected a new dialog");
        return component;
      });
    },
    render(): string {
      const component = host.component();
      assert.ok(component, "Expected an open dialog");
      const lines = component.render(width);
      expect(lines.length).toBeLessThanOrEqual(rows);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      return lines.map((line) => stripTerminalSequences(line)).join("\n");
    },
  };
}
