import { setTerminalSize } from "../fixtures/terminal-size.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { ExtensionSelectorComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import type { ElicitRequest } from "@modelcontextprotocol/client";
import type open from "open";
import type { ElicitationUIContext } from "../../elicitation-handler.ts";
import { createElicitationUi } from "./fixtures/elicitation-ui.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const mocks = vi.hoisted(() => ({
  open: vi.fn<typeof open>(),
}));

vi.mock("open", () => ({ default: mocks.open }));

function request(params: ElicitRequest["params"]): ElicitRequest {
  return { method: "elicitation/create", params };
}

interface RenderedSelectorFrame {
  readonly title: string;
  readonly actions: readonly string[];
  readonly lines: readonly string[];
}

function createRenderedSelectorUi(
  answers: readonly (string | undefined)[] = [],
  inputs: readonly (string | undefined)[] = [],
): {
  ui: ElicitationUIContext;
  frames: RenderedSelectorFrame[];
} {
  initTheme("dark");
  const scripted = createElicitationUi(answers, inputs);
  const frames: RenderedSelectorFrame[] = [];
  const select: ElicitationUIContext["select"] = async (title, options, opts) => {
    const selector = new ExtensionSelectorComponent(
      title,
      options,
      () => {},
      () => {},
    );
    const lines = selector.render(80).map((line) => stripTerminalSequences(line));
    selector.dispose();
    frames.push({ title, actions: [...options], lines });
    return scripted.select(title, options, opts);
  };
  return {
    ui: {
      select,
      input: scripted.input,
      notify: scripted.notify,
    },
    frames,
  };
}

function expectFitsFullscreen(frame: RenderedSelectorFrame, rows = 24): void {
  expect(frame.lines.length + 4).toBeLessThanOrEqual(rows);
  expect(frame.lines.filter((line) => line.includes("────")).length).toBe(2);
  const text = frame.lines.join("\n");
  for (const action of frame.actions) {
    expect(text).toContain(action);
  }
}

describe("MCP elicitation", () => {
  beforeEach(() => {
    mocks.open.mockReset();
    mocks.open.mockResolvedValue(new ChildProcess());
  });

  it("skips the single-option Enter value select prompt for required primitive fields", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi(["Continue", "Submit"], ["octocat"]);

    const result = await handleElicitationRequest(
      { serverName: "github", ui, allowUrl: true },
      request({
        mode: "form",
        message: "Please provide your GitHub username",
        requestedSchema: {
          type: "object",
          properties: {
            username: { type: "string", title: "GitHub username", minLength: 1 },
          },
          required: ["username"],
        },
      }),
    );

    expect(ui.select).toHaveBeenCalledTimes(2);
    expect(ui.select.mock.calls[0]).toEqual([
      "MCP Input Request\nServer: github\n\nPlease provide your GitHub username",
      ["Continue", "Decline"],
    ]);
    expect(ui.input).toHaveBeenCalledWith("GitHub username (required, min 1 char)", undefined);
    expect(ui.select.mock.calls[1]?.[0]).toContain("GitHub username: octocat");
    expect(result).toEqual({ action: "accept", content: { username: "octocat" } });
  });

  it("lets the user edit a value from the review screen", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi(
      ["Continue", "Enter value", "Edit", "Name (name)", "Enter value", "Submit"],
      ["Old", "New"],
    );

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: true },
      request({
        mode: "form",
        message: "Choose a name",
        requestedSchema: {
          type: "object",
          properties: { name: { type: "string", title: "Name" } },
        },
      }),
    );

    expect(ui.input.mock.calls[1]).toEqual(["Name", "Old"]);
    expect(result).toEqual({ action: "accept", content: { name: "New" } });
  });

  it.each([
    ["prefilled custom TUI", true, true, "custom", undefined],
    ["prefilled custom TUI without signal", false, true, "custom", undefined],
    ["editor fallback without signal", false, false, "editor", undefined],
    ["signal-bound input fallback", true, false, "none", "a"],
  ] as const)(
    "prefills rejected input in the %s dialog",
    async (_label, hasSignal, withCustom, usedDialog, retryPlaceholder) => {
      const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
      initTheme("dark");
      const host = await createPanelHost();
      onTestFinished(host.dispose);
      const controller = new AbortController();
      const ui = createElicitationUi(["Continue", "Submit"], ["a", "ab"]);
      const editor = vi.fn<NonNullable<ElicitationUIContext["editor"]>>(
        async (_title, prefill) => `${prefill ?? ""}b`,
      );
      const custom = vi.spyOn(host.context.ui, "custom");
      const dialogs = {
        ...ui,
        editor,
        ...(withCustom ? { custom: host.context.ui.custom } : {}),
      };
      const pending = handleElicitationRequest(
        {
          serverName: "demo",
          ui: dialogs,
          allowUrl: false,
          ...(hasSignal ? { signal: controller.signal } : {}),
        },
        request({
          message: "Name",
          requestedSchema: {
            type: "object",
            properties: { raw_key: { type: "string", title: "Team name", minLength: 2 } },
            required: ["raw_key"],
          },
        }),
      );
      if (usedDialog === "custom") {
        await vi.waitFor(() => {
          if (!host.component()) {
            throw new Error("Input did not open");
          }
        });
        host.input("b");
        host.input("\r");
      }
      expect(await pending).toEqual({ action: "accept", content: { raw_key: "ab" } });
      expect(ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Team name is shorter"),
        "error",
      );
      expect(editor).toHaveBeenCalledTimes(usedDialog === "editor" ? 1 : 0);
      expect(custom).toHaveBeenCalledTimes(usedDialog === "custom" ? 1 : 0);
      const dialogContexts = {
        custom: custom.mock.contexts,
        editor: editor.mock.contexts,
        none: undefined,
      }[usedDialog];
      expect(dialogContexts?.[0]).toBe(usedDialog === "none" ? undefined : dialogs);
      const lastInput = ui.input.mock.calls.at(-1);
      const expectedInput = ["Team name (required, min 2 chars)", retryPlaceholder];
      expect(lastInput?.slice(0, 2)).toEqual(expectedInput);
      expect(lastInput?.[2]).toEqual(hasSignal ? { signal: controller.signal } : undefined);
    },
  );

  it("validates form values and lets the user correct invalid input", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi(["Continue", "Submit"], ["not-an-email", "octocat@example.com"]);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: true },
      request({
        mode: "form",
        message: "Contact details",
        requestedSchema: {
          type: "object",
          properties: {
            email: { type: "string", format: "email" },
          },
          required: ["email"],
        },
      }),
    );

    expect(ui.select).toHaveBeenCalledTimes(2);
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("email"), "error");
    expect(result).toEqual({ action: "accept", content: { email: "octocat@example.com" } });
  });

  it.each([
    ["number", false],
    ["number", true],
    ["integer", false],
    ["integer", true],
  ] as const)("rejects blank %s input and reprompts when required=%s", async (type, required) => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi(
      required ? ["Continue", "Submit"] : ["Continue", "Enter value", "Enter value", "Submit"],
      ["   ", "7"],
    );

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Choose a quantity",
        requestedSchema: {
          type: "object",
          properties: { quantity: { type } },
          ...(required ? { required: ["quantity"] } : {}),
        },
      }),
    );

    expect(ui.notify).toHaveBeenCalledWith("Elicitation field Quantity must be a number", "error");
    expect(ui.input).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ action: "accept", content: { quantity: 7 } });
  });

  it("maps explicit refusal and dialog dismissal to decline and cancel", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const params = request({
      mode: "form",
      message: "Provide a value",
      requestedSchema: { type: "object", properties: {} },
    });

    await expect(
      handleElicitationRequest(
        {
          serverName: "demo",
          ui: createElicitationUi(["Decline"]),
          allowUrl: true,
        },
        params,
      ),
    ).resolves.toEqual({ action: "decline" });
    await expect(
      handleElicitationRequest(
        {
          serverName: "demo",
          ui: createElicitationUi(),
          allowUrl: true,
        },
        params,
      ),
    ).resolves.toEqual({ action: "cancel" });
  });

  it("dismisses open dialogs when the owning runtime signal aborts", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const controller = new AbortController();
    let dismissed = false;
    // Mirror Pi's dialog behavior: an aborted dialog signal resolves the dialog as dismissed.
    const awaitDismissal = async (signal: AbortSignal | undefined): Promise<void> => {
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
    };
    const ui = {
      select: vi.fn<ElicitationUIContext["select"]>(async (_title, _choices, opts) => {
        await awaitDismissal(opts?.signal);
      }),
      input: vi.fn<ElicitationUIContext["input"]>(async () => "unused"),
      notify: vi.fn<ElicitationUIContext["notify"]>(),
    };

    const pending = handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false, signal: controller.signal },
      request({
        mode: "form",
        message: "Choose",
        requestedSchema: { type: "object", properties: {} },
      }),
    );
    await expect.poll(() => ui.select.mock.calls.length).toBeGreaterThan(0);
    expect(ui.select.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
    controller.abort(new Error("session ended"));
    await expect(pending).resolves.toEqual({ action: "cancel" });
    expect(dismissed).toBe(true);
  });

  it("does not open URL elicitations that are declined or dismissed", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const params = request({
      mode: "url",
      message: "Authorize",
      elicitationId: "auth-1",
      url: "https://example.com/authorize",
    });

    await expect(
      handleElicitationRequest(
        {
          serverName: "demo",
          ui: createElicitationUi(["Decline"]),
          allowUrl: true,
        },
        params,
      ),
    ).resolves.toEqual({ action: "decline" });
    await expect(
      handleElicitationRequest(
        {
          serverName: "demo",
          ui: createElicitationUi(),
          allowUrl: true,
        },
        params,
      ),
    ).resolves.toEqual({ action: "cancel" });
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("shows the server, host, and full URL before opening an accepted URL elicitation", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const onUrlAccepted = vi.fn<(elicitationId: string) => void>();
    const ui = createElicitationUi(["Open"]);
    const url = "https://checkout.example.com/authorize?state=a%2Fb";

    const result = await handleElicitationRequest(
      { serverName: "payments", ui, allowUrl: true, onUrlAccepted },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-1",
        url,
      }),
    );

    expect(ui.select).toHaveBeenCalledWith(
      [
        "MCP Browser Request",
        "Server: payments",
        "",
        "Authorize the payment provider",
        "",
        "Host: checkout.example.com",
        `Full URL: ${url}`,
        "",
        "Open this URL in your browser?",
      ].join("\n"),
      ["Open", "Decline"],
    );
    expect(mocks.open).toHaveBeenCalledWith(url);
    expect(onUrlAccepted).toHaveBeenCalledWith("payment-1");
    expect(result).toEqual({ action: "accept" });
  });

  it("rejects URL mode when the client advertised form-only support", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi();

    await expect(
      handleElicitationRequest(
        { serverName: "demo", ui, allowUrl: false },
        request({
          mode: "url",
          message: "Authorize",
          elicitationId: "auth-1",
          url: "https://example.com/authorize",
        }),
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(ui.select).not.toHaveBeenCalled();
  });

  it("rejects URL schemes that cannot be opened safely in a browser", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi();

    await expect(
      handleElicitationRequest(
        { serverName: "demo", ui, allowUrl: true },
        request({
          mode: "url",
          message: "Open a file",
          elicitationId: "file-1",
          url: "file:///etc/passwd",
        }),
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(ui.select).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("cancels URL elicitation when the browser cannot be opened", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    mocks.open.mockRejectedValueOnce(new Error("no browser"));
    const ui = createElicitationUi(["Open"]);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: true },
      request({
        mode: "url",
        message: "Authorize",
        elicitationId: "auth-1",
        url: "https://example.com/authorize",
      }),
    );

    expect(result).toEqual({ action: "cancel" });
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("no browser"), "error");
  });

  it("supports every primitive form field, defaults, and omission", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi(
      [
        "Continue",
        "Use default (Untitled)",
        "Medium (medium)",
        "No",
        "Red",
        "Done",
        "Omit",
        "Submit",
      ],
      ["42"],
    );

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: true },
      request({
        mode: "form",
        message: "Configure the operation",
        requestedSchema: {
          type: "object",
          properties: {
            title: { type: "string", default: "Untitled" },
            priority: {
              type: "string",
              oneOf: [
                { const: "low", title: "Low" },
                { const: "medium", title: "Medium" },
              ],
            },
            enabled: { type: "boolean" },
            count: { type: "integer", minimum: 1, maximum: 100 },
            colors: {
              type: "array",
              items: { type: "string", enum: ["Red", "Blue"] },
              minItems: 1,
            },
            note: { type: "string" },
          },
          required: ["priority", "enabled", "count", "colors"],
        },
      }),
    );

    expect(result).toEqual({
      action: "accept",
      content: {
        title: "Untitled",
        priority: "medium",
        enabled: false,
        count: 42,
        colors: ["Red"],
      },
    });
  });

  it("memoizes AjvJsonSchemaValidator across field and form validations", async () => {
    const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/client/validators/ajv");
    const { coerceAndValidateFormValues } = await import("../../elicitation-form-values.ts");
    const getValidator = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");

    try {
      coerceAndValidateFormValues(
        {
          mode: "form",
          message: "One",
          requestedSchema: {
            type: "object",
            properties: { a: { type: "string" } },
            required: ["a"],
          },
        },
        { a: "first" },
      );
      coerceAndValidateFormValues(
        {
          mode: "form",
          message: "Two",
          requestedSchema: {
            type: "object",
            properties: { b: { type: "integer" } },
            required: ["b"],
          },
        },
        { b: "12" },
      );

      expect(getValidator).toHaveBeenCalledTimes(2);
      expect(getValidator.mock.contexts[0]).toBe(getValidator.mock.contexts[1]);
    } finally {
      getValidator.mockRestore();
    }
  });

  it("routes browser opens through custom openBrowser when supplied", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => Promise.resolve());
    const ui = createElicitationUi(["Open"]);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: true, openBrowser },
      request({
        mode: "url",
        message: "Authorize",
        elicitationId: "auth-custom-browser",
        url: "https://example.com/custom",
      }),
    );

    expect(result).toEqual({ action: "accept" });
    expect(openBrowser).toHaveBeenCalledWith("https://example.com/custom");
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("wraps paged form consent by terminal display width and pages the message", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const ui = createElicitationUi(["Continue", "Submit"]);
    onTestFinished(setTerminalSize({ columns: 132, rows: 22 }));
    const message = "\x1b[31m" + "界".repeat(64 * 13) + "\x1b[0m";

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message,
        requestedSchema: { type: "object", properties: {} },
      }),
    );

    expect(result).toEqual({ action: "accept", content: {} });
    expect(ui.select).toHaveBeenCalledTimes(2);
    const consentCall = ui.select.mock.calls[0];
    expect(consentCall?.[0]).toContain("(Page 1 of ");
    expect(consentCall?.[1]).toContain("Next page");
    const text = consentCall?.[0] ?? "";
    expect(text).not.toContain("\x1b");
    expect(
      text
        .split("\n")
        .filter((line) => line.includes("界"))
        .map(visibleWidth),
    ).toEqual(Array<number>(2).fill(130));
  });

  it("fits a long URL elicitation's controls in the real selector at 80x24", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 24 }));
    const { ui, frames } = createRenderedSelectorUi(["Open"]);
    const url = `https://authorize.example.com/callback?${"x".repeat(1450)}`;

    const result = await handleElicitationRequest(
      {
        serverName: "payments",
        ui,
        allowUrl: true,
        openBrowser: () => Promise.resolve(),
      },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-long",
        url,
      }),
    );

    expect(result).toEqual({ action: "accept" });
    expect(frames).toHaveLength(1);
    const frame = frames[0];
    assert.ok(frame !== undefined);
    expect(frame.actions).toEqual(["Open", "Next page", "Decline"]);
    expect(frame.title).toContain("(Page 1 of ");
    expectFitsFullscreen(frame);
  });

  it("keeps long form consent controls reachable across pages at 80x24", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 24 }));
    const { ui, frames } = createRenderedSelectorUi(["Next page", "Continue", "Submit"]);
    const message = "Review ".repeat(100);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message,
        requestedSchema: { type: "object", properties: {} },
      }),
    );

    expect(result).toEqual({ action: "accept", content: {} });
    expect(frames).toHaveLength(3);
    const first = frames[0];
    const second = frames[1];
    assert.ok(first !== undefined);
    assert.ok(second !== undefined);
    expect(first.actions).toEqual(["Continue", "Next page", "Decline"]);
    expectFitsFullscreen(first);
    expect(second.actions).toEqual(["Continue", "Previous page", "Decline"]);
    expectFitsFullscreen(second);
  });

  it("paginates long reviewed field values without hiding review actions at 80x24", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 24 }));
    const longValue = "界".repeat(320);
    const { ui, frames } = createRenderedSelectorUi(
      ["Continue", "Next page", "Submit"],
      [longValue],
    );

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Enter the deployment note",
        requestedSchema: {
          type: "object",
          properties: { note: { type: "string", title: "Deployment note" } },
          required: ["note"],
        },
      }),
    );

    expect(result).toEqual({ action: "accept", content: { note: longValue } });
    expect(frames).toHaveLength(3);
    const firstReview = frames[1];
    const secondReview = frames[2];
    assert.ok(firstReview !== undefined);
    assert.ok(secondReview !== undefined);
    expect(firstReview.actions).toEqual(["Submit", "Edit", "Next page", "Decline"]);
    expectFitsFullscreen(firstReview);
    expect(secondReview.actions).toEqual(["Submit", "Edit", "Previous page", "Decline"]);
    expectFitsFullscreen(secondReview);
  });

  it("keeps long form consent reviewable in the real selector at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const message = "Review ".repeat(100);
    const { ui, frames } = createRenderedSelectorUi([
      "Review message",
      "Next page",
      "Back",
      "Continue",
      "Submit",
    ]);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message,
        requestedSchema: { type: "object", properties: {} },
      }),
    );

    expect(result).toEqual({ action: "accept", content: {} });
    expect(frames).toHaveLength(5);
    const main = frames[0];
    const pagerFirst = frames[1];
    const pagerSecond = frames[2];
    assert.ok(main !== undefined);
    assert.ok(pagerFirst !== undefined);
    assert.ok(pagerSecond !== undefined);
    expect(main.actions).toEqual(["Continue", "Review message", "Decline"]);
    expect(pagerFirst.title).toContain("Message (Page 1 of ");
    expect(pagerFirst.actions).toEqual(["Next page", "Back"]);
    expect(pagerSecond.title).toContain("Message (Page 2 of ");
    expect(pagerSecond.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(frames[3]?.actions).toEqual(["Continue", "Review message", "Decline"]);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
  });

  it("keeps a long URL reviewable in the real selector at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const { ui, frames } = createRenderedSelectorUi([
      "Show full details",
      "Next page",
      "Next page",
      "Next page",
      "Back",
      "Open",
    ]);
    const url = `https://authorize.example.com/callback?${"x".repeat(1450)}`;

    const result = await handleElicitationRequest(
      {
        serverName: "payments",
        ui,
        allowUrl: true,
        openBrowser: () => Promise.resolve(),
      },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-16",
        url,
      }),
    );

    expect(result).toEqual({ action: "accept" });
    expect(frames).toHaveLength(6);
    const main = frames[0];
    const pagerFirst = frames[1];
    const pagerSecond = frames[2];
    const pagerThird = frames[3];
    const pagerFourth = frames[4];
    assert.ok(main !== undefined);
    assert.ok(pagerFirst !== undefined);
    assert.ok(pagerSecond !== undefined);
    assert.ok(pagerThird !== undefined);
    assert.ok(pagerFourth !== undefined);
    expect(main.title).toContain("Server: payments");
    expect(main.title).toContain("authorize.example.com");
    expect(main.actions).toEqual(["Open", "Show full details", "Decline"]);
    expect(pagerFirst.title).toContain("Full details (Page 1 of ");
    expect(pagerFirst.title).toContain("Server: payments");
    expect(pagerFirst.title).toContain("Host: authorize.example.com");
    expect(pagerFirst.title.split("\n").at(-1)).toBe("Server: payments");
    expect(pagerFirst.actions).toEqual(["Next page", "Back"]);
    expect(pagerSecond.title).toContain("Full details (Page 2 of ");
    expect(pagerSecond.title.split("\n").at(-1)).toBe("Host: authorize.example.com");
    expect(pagerSecond.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(pagerThird.title).toContain("Full details (Page 3 of ");
    expect(pagerThird.title.split("\n").at(-1)).toBe("Full URL:");
    expect(pagerThird.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(pagerFourth.title).toContain("Full details (Page 4 of ");
    expect(pagerFourth.title).toContain("https://authorize.example.com/callback?");
    expect(pagerFourth.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(frames[5]?.actions).toEqual(["Open", "Show full details", "Decline"]);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
  });

  it("shows the browser-open failure notice in compact URL actions at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const { ui, frames } = createRenderedSelectorUi(["Open", "Cancel"]);
    const url = `https://authorize.example.com/callback?${"x".repeat(1450)}`;

    const result = await handleElicitationRequest(
      {
        serverName: "payments",
        ui,
        allowUrl: true,
        openBrowser: () => Promise.reject(new Error("browser launch failed")),
      },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-fail-16",
        url,
      }),
    );

    expect(result).toEqual({ action: "cancel" });
    expect(frames).toHaveLength(2);
    const failed = frames[1];
    assert.ok(failed !== undefined);
    expect(frames[0]?.title).toContain("payments");
    expect(frames[0]?.title).toContain("authorize.example.com");
    expect(failed.title).toContain("Could not open browser");
    expect(failed.title).toContain("payments");
    expect(failed.title).toContain("authorize.example.com");
    expect(failed.actions).toEqual(["Retry", "Show full details", "Cancel"]);
    expect(failed.lines.join("\n")).toContain("Could not open browser");
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
  });

  it("fits long URL identity and pager headers while keeping full details in the body", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const serverName = "payments-production-us-east-very-long-name";
    const host = "authorize-with-a-very-long-hostname.example.com";
    const url = `https://${host}/callback?${"x".repeat(1450)}`;
    const { ui, frames } = createRenderedSelectorUi([
      "Open",
      "Show full details",
      "Next page",
      "Back",
      "Cancel",
    ]);

    const result = await handleElicitationRequest(
      {
        serverName,
        ui,
        allowUrl: true,
        openBrowser: () => Promise.reject(new Error("browser launch failed")),
      },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-long-identity-16",
        url,
      }),
    );

    expect(result).toEqual({ action: "cancel" });
    expect(frames).toHaveLength(5);
    const main = frames[0];
    const failed = frames[1];
    const pagerFirst = frames[2];
    const pagerSecond = frames[3];
    assert.ok(main !== undefined);
    assert.ok(failed !== undefined);
    assert.ok(pagerFirst !== undefined);
    assert.ok(pagerSecond !== undefined);
    expect(main.title.split("\n")).toHaveLength(1);
    expect(main.title.endsWith("…")).toBe(true);
    expect(main.title).toContain("Server: payments-production-us-east");
    expect(failed.title).toContain("Could not open browser");
    expect(failed.title.split("\n")[0]?.endsWith("…")).toBe(true);
    expect(failed.actions).toEqual(["Retry", "Show full details", "Cancel"]);
    expect(pagerFirst.title.split("\n")[0]?.endsWith("…")).toBe(true);
    expect(pagerFirst.title.split("\n").at(-1)).toBe(`Server: ${serverName}`);
    expect(pagerSecond.title.split("\n").at(-1)).toBe(`Host: ${host}`);
    expect(frames[4]?.actions).toEqual(["Retry", "Show full details", "Cancel"]);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
  });

  it("keeps long reviewed field values reviewable in the real selector at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const longValue = "界".repeat(320);
    const { ui, frames } = createRenderedSelectorUi(
      ["Continue", "Review fields", "Next page", "Back", "Submit"],
      [longValue],
    );

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Enter the deployment note",
        requestedSchema: {
          type: "object",
          properties: { note: { type: "string", title: "Deployment note" } },
          required: ["note"],
        },
      }),
    );

    expect(result).toEqual({ action: "accept", content: { note: longValue } });
    expect(frames).toHaveLength(5);
    const reviewMain = frames[1];
    const pagerFirst = frames[2];
    const pagerSecond = frames[3];
    assert.ok(reviewMain !== undefined);
    assert.ok(pagerFirst !== undefined);
    assert.ok(pagerSecond !== undefined);
    expect(reviewMain.actions).toEqual(["Submit", "Edit", "Review fields", "Decline"]);
    expect(pagerFirst.title).toContain("Review fields (Page 1 of ");
    expect(pagerFirst.actions).toEqual(["Next page", "Back"]);
    expect(pagerSecond.title).toContain("Review fields (Page 2 of ");
    expect(pagerSecond.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(`${pagerFirst.title}\n${pagerSecond.title}`).toContain("界");
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
  });

  it("lets Review fields accept Escape and return to Submit on a 14-row viewport", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const longValue = "界".repeat(320);
    const { ui, frames } = createRenderedSelectorUi(
      ["Continue", "Review fields", "Next page", undefined, "Submit"],
      [longValue],
    );

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Enter the deployment note",
        requestedSchema: {
          type: "object",
          properties: { note: { type: "string", title: "Deployment note" } },
          required: ["note"],
        },
      }),
    );

    expect(result).toEqual({ action: "accept", content: { note: longValue } });
    expect(frames).toHaveLength(5);
    const pager = frames[2];
    const pagerField = frames[3];
    assert.ok(pager !== undefined);
    assert.ok(pagerField !== undefined);
    expect(pager.title).toContain("Review fields (Page 1 of ");
    expect(pager.title.split("\n").at(-1)).toBe("Server: demo");
    expect(pager.actions).toEqual(["Next page", "Back"]);
    expect(pagerField.title).toContain("Review fields (Page 2 of ");
    expect(pagerField.title).toContain("界");
    expect(pagerField.actions).toEqual(["Previous page", "Next page", "Back"]);
    expect(frames[4]?.actions).toEqual(["Submit", "Edit", "Review fields", "Decline"]);
  });

  it("returns from Review message on Escape without cancelling consent", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const { ui, frames } = createRenderedSelectorUi(["Review message", undefined, "Decline"]);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Review ".repeat(100),
        requestedSchema: { type: "object", properties: {} },
      }),
    );

    expect(result).toEqual({ action: "decline" });
    expect(frames).toHaveLength(3);
    const pager = frames[1];
    assert.ok(pager !== undefined);
    expect(pager.title).toContain("Message (Page 1 of ");
    expect(pager.title).toContain("Server: demo");
    expect(pager.actions).toEqual(["Next page", "Back"]);
    expect(frames[2]?.actions).toEqual(["Continue", "Review message", "Decline"]);
  });

  it("returns from Show full details on Escape without cancelling the URL prompt", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const { ui, frames } = createRenderedSelectorUi(["Show full details", undefined, "Open"]);
    const url = `https://authorize.example.com/callback?${"x".repeat(1450)}`;

    const result = await handleElicitationRequest(
      {
        serverName: "payments",
        ui,
        allowUrl: true,
        openBrowser: () => Promise.resolve(),
      },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-escape-16",
        url,
      }),
    );

    expect(result).toEqual({ action: "accept" });
    expect(frames).toHaveLength(3);
    const pager = frames[1];
    assert.ok(pager !== undefined);
    expect(pager.title).toContain("Full details (Page 1 of ");
    expect(pager.title).toContain("Server: payments");
    expect(pager.title).toContain("Host: authorize.example.com");
    expect(pager.title.split("\n").at(-1)).toBe("Server: payments");
    expect(pager.actions).toEqual(["Next page", "Back"]);
    expect(frames[2]?.actions).toEqual(["Open", "Show full details", "Decline"]);
  });

  it("cancels a nested detail pager only when the signal is aborted", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const controller = new AbortController();
    const scripted = createElicitationUi(["Continue", "Review fields", "Submit"], ["value"]);
    const select: ElicitationUIContext["select"] = async (title, options, dialogOptions) => {
      if (title.includes("Review fields (Page")) {
        controller.abort();
        return;
      }
      return scripted.select(title, options, dialogOptions);
    };
    const ui: ElicitationUIContext = {
      select,
      input: scripted.input,
      notify: scripted.notify,
    };

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false, signal: controller.signal },
      request({
        mode: "form",
        message: "Enter the deployment note",
        requestedSchema: {
          type: "object",
          properties: { note: { type: "string", title: "Deployment note" } },
          required: ["note"],
        },
      }),
    );

    expect(result).toEqual({ action: "cancel" });
  });

  it("paginates multiline browser-launch failures and keeps retry controls available", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 130, rows: 24 }));
    const details = Array.from({ length: 20 }, (_, index) => `detail-${index}`).join("\n");
    mocks.open.mockRejectedValueOnce(new Error(`first line\n${details}`));
    const ui = createElicitationUi(["Open", "Cancel"]);

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: true },
      request({
        mode: "url",
        message: "Authorize",
        elicitationId: "auth-fail",
        url: "https://example.com/authorize",
      }),
    );

    expect(result).toEqual({ action: "cancel" });
    expect(ui.notify).toHaveBeenCalledWith(
      "Could not open MCP elicitation URL: first line",
      "error",
    );
    expect(ui.select.mock.calls[0]?.[0]).not.toContain("Could not open browser:");
    const retryCall = ui.select.mock.calls[1];
    expect(retryCall?.[0]).toContain("Full URL: https://example.com/authorize");
    expect(retryCall?.[0]).toContain("Could not open browser:");
    expect((retryCall?.[0] ?? "").indexOf("Full URL:")).toBeLessThan(
      (retryCall?.[0] ?? "").indexOf("Could not open browser:"),
    );
    expect(retryCall?.[0]).toContain("(Page 1 of ");
    expect(retryCall?.[1]).toContain("Retry");
    expect(retryCall?.[1]).toContain("Cancel");
    expect(retryCall?.[1]).toContain("Next page");
  });

  it("does not accept when the runtime signal aborts while the browser opens", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const controller = new AbortController();
    const onUrlAccepted = vi.fn<(elicitationId: string) => void>();
    const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => {
      queueMicrotask(() => controller.abort(new Error("session ended")));
    });
    const ui = createElicitationUi(["Open"]);

    const result = await handleElicitationRequest(
      {
        serverName: "demo",
        ui,
        allowUrl: true,
        signal: controller.signal,
        onUrlAccepted,
        openBrowser,
      },
      request({
        mode: "url",
        message: "Authorize",
        elicitationId: "auth-abort",
        url: "https://example.com/authorize",
      }),
    );

    expect(result).toEqual({ action: "cancel" });
    expect(onUrlAccepted).not.toHaveBeenCalled();
    expect(ui.notify).not.toHaveBeenCalled();
  });
});
