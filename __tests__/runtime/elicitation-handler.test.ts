import { setTerminalSize } from "../fixtures/terminal-size.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { ExtensionSelectorComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import type { ElicitRequest, ElicitRequestFormParams } from "@modelcontextprotocol/client";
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

function createDrivenSelectorUi(
  respond: (title: string, actions: readonly string[]) => string | undefined,
): {
  ui: ElicitationUIContext;
  frames: RenderedSelectorFrame[];
} {
  initTheme("dark");
  const frames: RenderedSelectorFrame[] = [];
  const select: ElicitationUIContext["select"] = async (title, options) => {
    const selector = new ExtensionSelectorComponent(
      title,
      options,
      () => {},
      () => {},
    );
    const lines = selector.render(80).map((line) => stripTerminalSequences(line));
    selector.dispose();
    frames.push({ title, actions: [...options], lines });
    return respond(title, options);
  };
  return {
    ui: {
      select,
      input: vi.fn<ElicitationUIContext["input"]>(async () => undefined),
      notify: vi.fn<ElicitationUIContext["notify"]>(),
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

  it("paginates long enum field choices and preserves the current selection at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const regions = Array.from({ length: 10 }, (_, index) => `region-${index}`);
    let pickedInitial = false;
    let editEnumChecked = false;
    let reviewAction = "Edit";
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (actions.includes("Continue")) {
        return "Continue";
      }
      if (title === "Choose a field to edit") {
        return "Region (region)";
      }
      if (title.startsWith("Region (required)")) {
        if (!pickedInitial) {
          if (actions.includes("region-9")) {
            pickedInitial = true;
            return "region-9";
          }
          return actions.includes("Next page") ? "Next page" : actions[0];
        }
        if (!editEnumChecked && actions.includes("✓ region-9")) {
          editEnumChecked = true;
          return "✓ region-9";
        }
      }
      if (title.includes("Review input")) {
        const action = reviewAction;
        reviewAction = "Submit";
        return action;
      }
      return actions[0];
    });

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Choose a region",
        requestedSchema: {
          type: "object",
          properties: {
            region: { type: "string", title: "Region", enum: regions },
          },
          required: ["region"],
        },
      }),
    );

    expect(result).toEqual({ action: "accept", content: { region: "region-9" } });
    const fieldFrames = frames.filter((frame) => frame.title.startsWith("Region (required)"));
    expect(fieldFrames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
    const renderedChoices = fieldFrames.flatMap((frame) => frame.actions);
    for (const region of regions) {
      expect(renderedChoices).toContain(region);
    }
    expect(fieldFrames.some((frame) => frame.actions.includes("Next page"))).toBe(true);
    const editEnumFrame = fieldFrames.find((frame) => frame.actions.includes("✓ region-9"));
    assert.ok(editEnumFrame !== undefined);
    expect(editEnumFrame.actions[0]).toBe("✓ region-9");
    expect(editEnumChecked).toBe(true);
  });

  it("keeps 12 short enum options on one unpaginated selector at 80x24 while paginating 10 at 80x16", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const renderEnum = async (
      rows: number,
      regions: string[],
      target: string,
    ): Promise<{
      result: Awaited<ReturnType<typeof collectValidField>>;
      frames: RenderedSelectorFrame[];
    }> => {
      const restore = setTerminalSize({ columns: 80, rows });
      try {
        const { ui, frames } = createDrivenSelectorUi((title, actions) => {
          if (title.startsWith("Region (required)")) {
            if (actions.includes(target)) {
              return target;
            }
            return actions.includes("Next page") ? "Next page" : actions[0];
          }
          return actions[0];
        });
        const formParams: ElicitRequestFormParams = {
          mode: "form",
          message: "Choose a region",
          requestedSchema: {
            type: "object",
            properties: {
              region: { type: "string", title: "Region", enum: regions },
            },
            required: ["region"],
          },
        };
        const schema = formParams.requestedSchema.properties.region;
        assert.ok(schema !== undefined);
        const result = await collectValidField(ui, formParams, { name: "region", schema });
        return { result, frames };
      } finally {
        restore();
      }
    };
    const twelveRegions = Array.from({ length: 12 }, (_, index) => `region-${index}`);
    const tenRegions = Array.from({ length: 10 }, (_, index) => `region-${index}`);

    const wide = await renderEnum(24, twelveRegions, "region-11");
    expect(wide.result).toEqual({ cancelled: false, value: "region-11" });
    expect(wide.frames).toHaveLength(1);
    const wideFrame = wide.frames[0];
    assert.ok(wideFrame !== undefined);
    expect(wideFrame.title).toBe("Region (required)");
    expect(wideFrame.actions).toEqual(twelveRegions);
    expect(wideFrame.lines.length + 4).toBeLessThanOrEqual(24);
    expect(wideFrame.lines.join("\n")).toContain("(1/12)");

    const narrow = await renderEnum(16, tenRegions, "region-9");
    expect(narrow.result).toEqual({ cancelled: false, value: "region-9" });
    const narrowFrames = narrow.frames.filter((frame) =>
      frame.title.startsWith("Region (required)"),
    );
    expect(narrowFrames.length).toBeGreaterThan(1);
    expect(narrowFrames.some((frame) => frame.actions.includes("Next page"))).toBe(true);
    for (const frame of narrow.frames) {
      expectFitsFullscreen(frame, 16);
    }
  });

  it("preserves multiselect checked state across pages at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    let toggledAlpha = false;
    let toggledGamma = false;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (actions.includes("Continue")) {
        return "Continue";
      }
      if (title.startsWith("Tags")) {
        if (!toggledAlpha && actions.includes("alpha")) {
          toggledAlpha = true;
          return "alpha";
        }
        if (toggledAlpha && !toggledGamma) {
          if (actions.includes("gamma")) {
            toggledGamma = true;
            return "gamma";
          }
          if (actions.includes("Next page")) {
            return "Next page";
          }
        }
        if (toggledGamma && !actions.includes("✓ alpha") && actions.includes("Previous page")) {
          return "Previous page";
        }
        if (toggledGamma && actions.includes("✓ alpha")) {
          return "Done";
        }
      }
      if (title.includes("Review input")) {
        return "Submit";
      }
      return actions[0];
    });

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Choose tags",
        requestedSchema: {
          type: "object",
          properties: {
            tags: {
              type: "array",
              title: "Tags",
              items: {
                type: "string",
                enum: ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"],
              },
            },
          },
          required: ["tags"],
        },
      }),
    );

    expect(result).toEqual({ action: "accept", content: { tags: ["alpha", "gamma"] } });
    const multiFrames = frames.filter((frame) => frame.title.startsWith("Tags"));
    expect(multiFrames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
    expect(multiFrames.some((frame) => frame.actions.includes("Next page"))).toBe(true);
    expect(multiFrames.some((frame) => frame.actions.includes("✓ gamma"))).toBe(true);
    expect(multiFrames.some((frame) => frame.actions.includes("✓ alpha"))).toBe(true);
  });

  it("keeps choices and Next page visible on a short viewport with pinned actions", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const choiceValues = ["alpha", "beta", "gamma", "delta"];
    let checked = 0;
    let wrapped = false;
    let returnedToBeta = false;
    let sawDone = false;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (title.startsWith("Tags")) {
        const unchecked = choiceValues.find((choice) => actions.includes(choice));
        if (unchecked !== undefined) {
          checked += 1;
          return unchecked;
        }
        if (actions.includes("Done")) {
          sawDone = true;
          if (!wrapped) {
            wrapped = true;
            return "Next page";
          }
          if (returnedToBeta) {
            return "Done";
          }
        }
        if (checked === choiceValues.length && actions.includes("✓ beta")) {
          returnedToBeta = true;
        }
        if (actions.includes("Next page")) {
          return "Next page";
        }
      }
      return actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose tags",
      requestedSchema: {
        type: "object",
        properties: {
          tags: {
            type: "array",
            title: "Tags",
            items: {
              type: "string",
              enum: choiceValues,
            },
          },
        },
        required: ["tags"],
      },
    };
    const schema = formParams.requestedSchema.properties.tags;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "tags", schema });

    expect(result).toEqual({ cancelled: false, value: choiceValues });
    const multiFrames = frames.filter((frame) => frame.title.startsWith("Tags"));
    expect(multiFrames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 14);
    }
    expect(multiFrames.every((frame) => frame.actions.length <= 2)).toBe(true);
    for (const choice of choiceValues) {
      expect(multiFrames.some((frame) => frame.actions.includes(`✓ ${choice}`))).toBe(true);
    }
    expect(multiFrames.some((frame) => frame.actions.includes("Done"))).toBe(true);
    expect(wrapped).toBe(true);
    expect(returnedToBeta).toBe(true);
    expect(sawDone).toBe(true);
  });

  it("cycles from the last page back to the first on a two-action viewport", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const titles: string[] = [];
    let wrapped = false;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      titles.push(title);
      if (title.includes("(Page 1 of 3)") && titles.length > 1) {
        wrapped = true;
        return "one";
      }
      return actions.includes("Next page") ? "Next page" : actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a region",
      requestedSchema: {
        type: "object",
        properties: {
          region: { type: "string", title: "Region", enum: ["one", "two", "three"] },
        },
        required: ["region"],
      },
    };
    const schema = formParams.requestedSchema.properties.region;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "region", schema });

    expect(result).toEqual({ cancelled: false, value: "one" });
    expect(wrapped).toBe(true);
    expect(frames.map((frame) => frame.title)).toEqual([
      "Region (required) (Page 1 of 3)",
      "Region (required) (Page 2 of 3)",
      "Region (required) (Page 3 of 3)",
      "Region (required) (Page 1 of 3)",
    ]);
    expect(frames[2]?.actions).toEqual(["three", "Next page"]);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 14);
      expect(frame.actions.length).toBeLessThanOrEqual(2);
    }
  });

  it("keeps a multi-line field description intact in paginated selector titles at 80x24", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 24 }));
    const regions = Array.from({ length: 11 }, (_, index) => `region-${index}`);
    const description = "Select the deployment region used for production traffic. "
      .repeat(4)
      .trim();
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (title.startsWith("Region (required)")) {
        if (actions.includes("region-10")) {
          return "region-10";
        }
        return actions.includes("Next page") ? "Next page" : actions[0];
      }
      return actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a region",
      requestedSchema: {
        type: "object",
        properties: {
          region: { type: "string", title: "Region", description, enum: regions },
        },
        required: ["region"],
      },
    };
    const schema = formParams.requestedSchema.properties.region;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "region", schema });

    expect(result).toEqual({ cancelled: false, value: "region-10" });
    const fieldFrames = frames.filter((frame) => frame.title.startsWith("Region (required)"));
    expect(fieldFrames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 24);
    }
    for (const frame of fieldFrames) {
      expect(frame.title).toContain(description);
      expect(frame.title).toMatch(/\(Page \d+ of \d+\)$/);
    }
  });

  it("drops the page suffix when a shortened title fits every choice on one page", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const regions = ["region-0", "region-1"];
    const description = "Select the deployment region used for production traffic. "
      .repeat(12)
      .trim();
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (title.startsWith("Region (required)") && actions.includes("region-1")) {
        return "region-1";
      }
      return actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a region",
      requestedSchema: {
        type: "object",
        properties: {
          region: { type: "string", title: "Region", description, enum: regions },
        },
        required: ["region"],
      },
    };
    const schema = formParams.requestedSchema.properties.region;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "region", schema });

    expect(result).toEqual({ cancelled: false, value: "region-1" });
    expect(frames).toHaveLength(1);
    const frame = frames[0];
    assert.ok(frame !== undefined);
    expect(frame.title.startsWith("Region (required)")).toBe(true);
    expect(frame.title).not.toContain("(Page ");
    expect(frame.title.length).toBeGreaterThan(80);
    expect(frame.actions).toEqual(regions);
    expectFitsFullscreen(frame, 16);
  });

  it("bounds wrapped field titles so choices and navigation stay visible at 80x14", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const regions = Array.from({ length: 6 }, (_, index) => `region-${index}`);
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (title.startsWith("Region (required)")) {
        if (actions.includes("region-5")) {
          return "region-5";
        }
        return actions.includes("Next page") ? "Next page" : actions[0];
      }
      return actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a region",
      requestedSchema: {
        type: "object",
        properties: {
          region: {
            type: "string",
            title: "Region",
            description: Array.from({ length: 12 }, () => "deployment zone").join(" "),
            enum: regions,
          },
        },
        required: ["region"],
      },
    };
    const schema = formParams.requestedSchema.properties.region;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "region", schema });

    expect(result).toEqual({ cancelled: false, value: "region-5" });
    const fieldFrames = frames.filter((frame) => frame.title.startsWith("Region (required)"));
    expect(fieldFrames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 14);
    }
    expect(fieldFrames.every((frame) => frame.title.split("\n").length === 1)).toBe(true);
    expect(fieldFrames.every((frame) => frame.actions.length <= 2)).toBe(true);
  });

  it("fits an oversized enum choice beside Next page and returns the original value at 80x14", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const longChoice = `long-region-${"east-".repeat(40)}end`;
    const regions = [longChoice, "short-region"];
    const { ui, frames } = createDrivenSelectorUi((_title, actions) =>
      actions.find((action) => action !== "Next page" && action !== "Previous page"),
    );
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a region",
      requestedSchema: {
        type: "object",
        properties: {
          region: { type: "string", title: "Region", enum: regions },
        },
        required: ["region"],
      },
    };
    const schema = formParams.requestedSchema.properties.region;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "region", schema });

    expect(result).toEqual({ cancelled: false, value: longChoice });
    const fallbackFrame = frames.find((frame) => frame.actions.includes("Next page"));
    assert.ok(fallbackFrame !== undefined);
    expect(fallbackFrame.title).toContain("Region (required)");
    expect(fallbackFrame.title).not.toBe("(Page 1 of 2)");
    const displayedChoice = fallbackFrame.actions.find((action) => action !== "Next page");
    assert.ok(displayedChoice !== undefined);
    expect(displayedChoice).not.toBe(longChoice);
    expect(displayedChoice).toContain("…");
    expect(displayedChoice.startsWith("long-region-")).toBe(true);
    expect(displayedChoice.endsWith("end")).toBe(true);
    expect(fallbackFrame.lines.join("\n")).toContain("Next page");
    expectFitsFullscreen(fallbackFrame, 14);
  });

  it("keeps middle-differing enum paths distinguishable on fallback pages at 80x14", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const prefix = "deployments/platform/very-long-organization-name/";
    const middle = "shared-cluster-segment-".repeat(8);
    const suffix = "/services/checkout-api/namespace";
    const pathFor = (environment: string, region: string) =>
      `${prefix}${environment}/${middle}${region}${suffix}`;
    const productionEast = pathFor("production", "us-east-1");
    const productionWest = pathFor("production", "us-west-2");
    const stagingEast = pathFor("staging", "us-east-1");
    const stagingWest = pathFor("staging", "us-west-2");
    const targets = [
      { environment: "production", region: "us-east-1" },
      { environment: "production", region: "us-west-2" },
      { environment: "staging", region: "us-east-1" },
      { environment: "staging", region: "us-west-2" },
    ];
    const seenTargets = new Set<string>();
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (!title.startsWith("Deployment")) {
        return actions[0];
      }
      for (const target of targets) {
        const visible = actions.some(
          (action) => action.includes(target.environment) && action.includes(target.region),
        );
        if (visible) {
          seenTargets.add(`${target.environment}/${target.region}`);
        }
      }
      const stagingWestLabel = actions.find(
        (action) => action.includes("staging") && action.includes("us-west-2"),
      );
      if (seenTargets.size === targets.length && stagingWestLabel !== undefined) {
        return stagingWestLabel;
      }
      return actions.includes("Next page") ? "Next page" : actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a deployment",
      requestedSchema: {
        type: "object",
        properties: {
          deployment: {
            type: "string",
            title: "Deployment",
            enum: [
              productionEast,
              productionWest,
              stagingEast,
              stagingWest,
              "other/custom-service",
            ],
          },
        },
        required: ["deployment"],
      },
    };
    const schema = formParams.requestedSchema.properties.deployment;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "deployment", schema });

    expect(result).toEqual({ cancelled: false, value: stagingWest });
    const fieldFrames = frames.filter((frame) => frame.title.startsWith("Deployment"));
    for (const frame of frames) {
      expectFitsFullscreen(frame, 14);
    }
    const matrixLabels = [
      ...new Set(
        fieldFrames
          .flatMap((frame) => frame.actions)
          .filter(
            (action) =>
              (action.includes("production") || action.includes("staging")) &&
              (action.includes("us-east-1") || action.includes("us-west-2")),
          ),
      ),
    ];
    expect(matrixLabels).toHaveLength(4);
    for (const target of targets) {
      expect(
        matrixLabels.some(
          (label) => label.includes(target.environment) && label.includes(target.region),
        ),
      ).toBe(true);
    }
    for (const label of matrixLabels) {
      expect(label).toContain("…");
    }
  });

  it("keeps both ends of an oversized distinguishing span visible at 80x14", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 14 }));
    const prefix = "deployments/platform/very-long-organization-name/";
    const middle = "shared-middle-segment-".repeat(12);
    const suffix = "/services/checkout-api/namespace";
    const production = `${prefix}production/${middle}us-east-1${suffix}`;
    const staging = `${prefix}staging/${middle}us-west-2${suffix}`;
    let advanced = false;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (!title.startsWith("Deployment")) {
        return actions[0];
      }
      if (!advanced) {
        advanced = true;
        return "Next page";
      }
      const stagingLabel = actions.find(
        (action) => action.includes("staging") && action.includes("us-west-2"),
      );
      return stagingLabel ?? actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a deployment",
      requestedSchema: {
        type: "object",
        properties: {
          deployment: {
            type: "string",
            title: "Deployment",
            enum: [production, staging],
          },
        },
        required: ["deployment"],
      },
    };
    const schema = formParams.requestedSchema.properties.deployment;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "deployment", schema });

    expect(result).toEqual({ cancelled: false, value: staging });
    const fieldFrames = frames.filter((frame) => frame.title.startsWith("Deployment"));
    for (const frame of frames) {
      expectFitsFullscreen(frame, 14);
    }
    const labels = fieldFrames.flatMap((frame) => frame.actions);
    expect(
      labels.some((label) => label.includes("production") && label.includes("us-east-1")),
    ).toBe(true);
    expect(labels.some((label) => label.includes("staging") && label.includes("us-west-2"))).toBe(
      true,
    );
  });

  it("keeps Done on a multiselect fallback page at 80x16", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const longChoice = `long-option-${"segment-".repeat(30)}end`;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (title.startsWith("Tags") && actions.includes("Done")) {
        return "Done";
      }
      return actions[0];
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose tags",
      requestedSchema: {
        type: "object",
        properties: {
          tags: {
            type: "array",
            title: "Tags",
            items: { type: "string", enum: [longChoice] },
          },
        },
        required: ["tags"],
      },
    };
    const schema = formParams.requestedSchema.properties.tags;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "tags", schema });

    expect(result).toEqual({ cancelled: false, value: [] });
    const multiFrames = frames.filter((frame) => frame.title.startsWith("Tags"));
    const fallbackFrame = multiFrames.find((frame) =>
      frame.actions.some((action) => action.includes("…")),
    );
    assert.ok(fallbackFrame !== undefined);
    expect(fallbackFrame.actions).toContain("Done");
    expect(fallbackFrame.actions).not.toContain("Next page");
    expect(fallbackFrame.lines.length + 4).toBeLessThanOrEqual(16);
  });

  it("paginates the field edit selector in the real selector at 80x16", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const names = Array.from({ length: 10 }, (_, index) => `field${index}`);
    const properties = Object.fromEntries(
      names.map((name) => [name, { type: "string" as const, enum: [`${name}-value`] }]),
    );
    let edited = false;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (actions.includes("Continue")) {
        return "Continue";
      }
      if (title.startsWith("Choose a field to edit")) {
        if (actions.includes("Field9 (field9)")) {
          return "Field9 (field9)";
        }
        return actions.includes("Next page") ? "Next page" : actions[0];
      }
      if (title.includes("Review input")) {
        if (!edited) {
          edited = true;
          return "Edit";
        }
        return "Submit";
      }
      return actions[0];
    });

    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request({
        mode: "form",
        message: "Edit a field",
        requestedSchema: { type: "object", properties, required: names },
      }),
    );

    expect(result).toEqual({
      action: "accept",
      content: Object.fromEntries(names.map((name) => [name, `${name}-value`])),
    });
    const editFrames = frames.filter((frame) => frame.title.startsWith("Choose a field to edit"));
    expect(editFrames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
    const labels = editFrames.flatMap((frame) => frame.actions);
    for (const name of names) {
      expect(labels).toContain(`${name.charAt(0).toUpperCase()}${name.slice(1)} (${name})`);
    }
    expect(editFrames.some((frame) => frame.actions.includes("Next page"))).toBe(true);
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

  it("preserves the multiselect checkmark on middle-truncated fallback choices at 80x16", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    onTestFinished(setTerminalSize({ columns: 80, rows: 16 }));
    const prefix = "deployments/platform/very-long-organization-name/".repeat(4);
    const suffix = "/services/checkout-api/us-east-1/namespace".repeat(4);
    const production = `${prefix}production${suffix}`;
    const staging = `${prefix}staging${suffix}`;
    const checkedLabels: string[] = [];
    let step = 0;
    const { ui, frames } = createDrivenSelectorUi((title, actions) => {
      if (!title.startsWith("Targets")) {
        return actions[0];
      }
      const prod = actions.find((action) => action.includes("production"));
      const stage = actions.find((action) => action.includes("staging"));
      step += 1;
      if (step === 1 && prod !== undefined) {
        return prod;
      }
      if (step === 2) {
        if (prod !== undefined) {
          checkedLabels.push(prod);
        }
        return "Next page";
      }
      if (step === 3 && stage !== undefined) {
        return stage;
      }
      if (stage !== undefined) {
        checkedLabels.push(stage);
      }
      return actions.includes("Done") ? "Done" : "Next page";
    });
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Select targets",
      requestedSchema: {
        type: "object",
        properties: {
          targets: {
            type: "array",
            title: "Targets",
            items: { type: "string", enum: [production, staging] },
          },
        },
        required: ["targets"],
      },
    };
    const schema = formParams.requestedSchema.properties.targets;
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "targets", schema });

    expect(result).toEqual({ cancelled: false, value: [production, staging] });
    expect(checkedLabels).toHaveLength(2);
    expect(checkedLabels[0]?.startsWith("✓ ")).toBe(true);
    expect(checkedLabels[1]?.startsWith("✓ ")).toBe(true);
    for (const frame of frames) {
      expectFitsFullscreen(frame, 16);
    }
  });
});
