import { initTheme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { handleElicitationRequest } from "../../elicitation-handler.ts";
import {
  createElicitationPanel,
  createElicitationUi,
  formRequest,
} from "./fixtures/elicitation-ui.ts";

describe("MCP elicitation form dialogs", () => {
  it.each([
    { width: 80, rows: 24 },
    { width: 80, rows: 16 },
    { width: 40, rows: 10 },
  ])("keeps long consent readable and Decline reachable at $width x $rows", async (size) => {
    const panel = await createElicitationPanel(size);
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: panel.ui, allowUrl: false },
      formRequest({}, [], `BEGIN_MESSAGE ${"Review ".repeat(80)}END_MESSAGE`),
    );

    await panel.wait();
    expect(panel.blocked()).toMatchObject({ kind: "question" });
    let rendered = panel.render();
    expect(rendered).toContain("MCP Input Request");
    expect(rendered).toContain("Continue");
    for (let page = 0; page < 60 && !rendered.includes("END_MESSAGE"); page++) {
      panel.input("\x1b[6~");
      rendered = panel.render();
    }
    expect(rendered).toContain("END_MESSAGE");
    panel.input("\x1b[B");
    expect(panel.render()).toContain("> Decline");
    panel.input("\r");
    await expect(pending).resolves.toEqual({ action: "decline" });
  });

  it("scrolls through a long reviewed value without changing the submitted text", async () => {
    const note = `REVIEW_START ${"界".repeat(320)} REVIEW_END`;
    const panel = await createElicitationPanel({
      rows: 16,
      scripted: createElicitationUi([], [note]),
    });
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: panel.ui, allowUrl: false },
      formRequest({ note: { type: "string", title: "Deployment note" } }, ["note"]),
    );
    const consent = await panel.wait();
    panel.input("\r");
    await panel.wait(consent);
    expect(panel.blocked()).toMatchObject({ kind: "question", message: "Review input for demo" });
    let rendered = panel.render();
    expect(rendered).toContain("REVIEW_START");
    expect(rendered).toContain("Submit");
    for (let page = 0; page < 60 && !rendered.includes("REVIEW_END"); page++) {
      panel.input("\x1b[6~");
      rendered = panel.render();
    }
    expect(rendered).toContain("REVIEW_END");
    panel.input("\r");
    await expect(pending).resolves.toEqual({ action: "accept", content: { note } });
  });

  it("pages a narrow enum and scrolls to the current choice when editing", async () => {
    const panel = await createElicitationPanel({ rows: 10 });
    const regions = Array.from({ length: 10 }, (_, index) => `region-${index}`);
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: panel.ui, allowUrl: false },
      formRequest({ region: { type: "string", title: "Region", enum: regions } }, ["region"]),
    );
    const consent = await panel.wait();
    panel.input("\r");
    const choices = await panel.wait(consent);
    expect(panel.render()).toContain("> region-0");
    panel.input("\x1b[6~");
    expect(panel.render()).toContain("> region-4");
    panel.input("\x1b[5~");
    expect(panel.render()).toContain("> region-0");
    for (let index = 0; index < 9; index++) {
      panel.input("\x1b[B");
      panel.render();
    }
    expect(panel.render()).toContain("> region-9");
    panel.input("\r");
    const review = await panel.wait(choices);
    panel.input("\x1b[B");
    panel.input("\r");
    const edit = await panel.wait(review);
    expect(panel.blocked()).toMatchObject({ kind: "question", message: "Choose a field to edit" });
    panel.input("\r");
    const current = await panel.wait(edit);
    expect(panel.render()).toContain("> ✓ region-9");
    panel.input("\r");
    await panel.wait(current);
    panel.input("\r");
    await expect(pending).resolves.toEqual({ action: "accept", content: { region: "region-9" } });
  });

  it("keeps long choices with different middles readable before submission", async () => {
    const panel = await createElicitationPanel({ rows: 14 });
    const prefix = "deployments/platform/very-long-organization-name/".repeat(4);
    const suffix = "/services/checkout-api/us-east-1/namespace".repeat(4);
    const production = `${prefix}production-middle${suffix}-production-end`;
    const staging = `${prefix}staging-middle${suffix}-staging-end`;
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: panel.ui, allowUrl: false },
      formRequest({ target: { type: "string", enum: [production, staging] } }, ["target"]),
    );
    const consent = await panel.wait();
    panel.input("\r");
    const choices = await panel.wait(consent);
    expect(panel.render()).toContain("production-middle");
    panel.input("\x1b[B");
    let rendered = panel.render();
    let sawMiddle = rendered.includes("staging-middle");
    for (let page = 0; page < 20 && !rendered.includes("staging-end"); page++) {
      panel.input("\x1b[6~");
      rendered = panel.render();
      sawMiddle ||= rendered.includes("staging-middle");
    }
    expect(sawMiddle).toBe(true);
    expect(rendered).toContain("staging-end");
    panel.input("\r");
    await panel.wait(choices);
    panel.input("\r");
    await expect(pending).resolves.toEqual({ action: "accept", content: { target: staging } });
  });

  function regionsRequest() {
    return formRequest(
      {
        regions: { type: "array", items: { type: "string", enum: ["Region\u001b[31m", "Region"] } },
      },
      ["regions"],
    );
  }

  it("uses Space to select both values when multiselect labels look the same", async () => {
    const panel = await createElicitationPanel({ rows: 14 });
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: panel.ui, allowUrl: false },
      regionsRequest(),
    );
    const consent = await panel.wait();
    panel.input("\r");
    const choices = await panel.wait(consent);
    expect(panel.render()).toContain("Region…");
    panel.input(" ");
    panel.input("\x1b[B");
    panel.input(" ");
    expect(panel.render()).toContain("> ✓ Region…");
    panel.input("\r");
    await panel.wait(choices);
    panel.input("\r");
    await expect(pending).resolves.toEqual({
      action: "accept",
      content: { regions: ["Region\u001b[31m", "Region"] },
    });
  });

  it("falls back to unambiguous plain multiselect labels when all toggle keys are bound", async () => {
    const scripted = createElicitationUi(["Region…", "Done"]);
    const panel = await createElicitationPanel({
      rows: 14,
      scripted,
      bindings: {
        "tui.select.confirm": "space",
        "tui.select.cancel": "x",
        "tui.select.down": "tab",
      },
    });
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: panel.ui, allowUrl: false },
      regionsRequest(),
    );

    const consent = await panel.wait();
    panel.input(" ");
    await panel.wait(consent);
    expect(scripted.select.mock.calls[0]?.[1]).toEqual(["Done", "Region", "Region…"]);
    expect(scripted.select.mock.calls[1]?.[1]).toContain("✓ Region…");
    panel.input(" ");
    await expect(pending).resolves.toEqual({
      action: "accept",
      content: { regions: ["Region"] },
    });
  });

  it("keeps a checked fallback label distinct from a literal label with a checkmark", async () => {
    const ui = createElicitationUi(["Continue", "Production", "Done", "Submit"]);
    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      formRequest(
        {
          targets: {
            type: "array",
            items: { type: "string", enum: ["✓ Production", "Production"] },
          },
        },
        ["targets"],
      ),
    );

    const checked = ui.select.mock.calls[2]?.[1].filter((label) =>
      label.startsWith("✓ Production"),
    );
    expect(new Set(checked).size).toBe(2);
    expect(result).toEqual({ action: "accept", content: { targets: ["Production"] } });
  });

  it.each(["submit", "abort", "dispose"] as const)(
    "can %s a prefilled custom retry",
    async (action) => {
      initTheme("dark");
      const scripted = createElicitationUi([], ["a"]);
      const panel = await createElicitationPanel({ scripted });
      const controller = new AbortController();
      const pending = handleElicitationRequest(
        { serverName: "demo", ui: panel.ui, allowUrl: false, signal: controller.signal },
        formRequest({ name: { type: "string", minLength: 2 } }, ["name"]),
      );
      const consent = await panel.wait();
      panel.input("\r");
      const retry = await panel.wait(consent);
      expect(panel.blocked()?.kind).toBe("question");
      expect(panel.blocked()?.message).toContain("Name");

      if (action === "abort") {
        controller.abort(new Error("session ended"));
      } else if (action === "dispose") {
        retry.dispose?.();
      } else {
        panel.input("b");
        panel.input("\r");
        await panel.wait(retry);
        panel.input("\r");
      }
      await expect(pending).resolves.toEqual(
        action === "submit" ? { action: "accept", content: { name: "ab" } } : { action: "cancel" },
      );
    },
  );
});
