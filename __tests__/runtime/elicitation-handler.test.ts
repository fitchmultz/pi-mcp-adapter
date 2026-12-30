import { setTerminalSize } from "../fixtures/terminal-size.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import type { ElicitRequest, ElicitRequestFormParams } from "@modelcontextprotocol/client";
import type open from "open";
import type { ElicitationUIContext } from "../../elicitation-handler.ts";
import type { DialogBlockedStatus } from "../../dialog-prompt.ts";
import { createElicitationUi } from "./fixtures/elicitation-ui.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const mocks = vi.hoisted(() => ({
  open: vi.fn<typeof open>(),
}));

vi.mock("open", () => ({ default: mocks.open }));

function request(params: ElicitRequest["params"]): ElicitRequest {
  return { method: "elicitation/create", params };
}

type DialogHost = Awaited<ReturnType<typeof createPanelHost>>;

async function waitDialog(host: DialogHost, previous?: unknown) {
  await vi.waitFor(() => {
    const component = host.component();
    if (component === undefined || component === previous) {
      throw new Error("Custom dialog did not open");
    }
  });
  const component = host.component();
  assert.ok(component);
  return component;
}

function renderDialog(host: DialogHost, width: number): string[] {
  const component = host.component();
  assert.ok(component, "Custom dialog is not open");
  return component.render(width).map((line) => stripTerminalSequences(line));
}

function expectDialogFits(lines: readonly string[], width: number, rows: number): void {
  expect(lines.length).toBeLessThanOrEqual(rows);
  for (const line of lines) {
    expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
}

function customUi(host: DialogHost, scripted = createElicitationUi()): ElicitationUIContext {
  return {
    select: scripted.select,
    input: scripted.input,
    notify: scripted.notify,
    custom: host.context.ui.custom,
  };
}

function expectBlockedStatus(
  host: DialogHost,
  kind: DialogBlockedStatus["kind"],
  message: string,
): void {
  const blocked = host.options()?.blocked;
  assert.ok(blocked !== undefined, "Expected custom dialog blocked status");
  expect(blocked.kind).toBe(kind);
  expect(blocked.message).toContain(message);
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
            throw new Error("Consent did not open");
          }
        });
        host.input("\r");
        const consent = host.component();
        await vi.waitFor(() => {
          if (!host.component() || host.component() === consent) {
            throw new Error("Input did not open");
          }
        });
        host.input("b");
        host.input("\r");
        const input = host.component();
        await vi.waitFor(() => {
          if (!host.component() || host.component() === input) {
            throw new Error("Review did not open");
          }
        });
        host.input("\r");
      }
      expect(await pending).toEqual({ action: "accept", content: { raw_key: "ab" } });
      expect(ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Team name is shorter"),
        "error",
      );
      expect(editor).toHaveBeenCalledTimes(usedDialog === "editor" ? 1 : 0);
      expect(custom).toHaveBeenCalledTimes(usedDialog === "custom" ? 3 : 0);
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

  it("shows the failed URL details and retries opening the browser after a launch failure", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    mocks.open.mockRejectedValueOnce(new Error("no browser"));
    const ui = createElicitationUi(["Open", "Retry"]);
    const onUrlAccepted = vi.fn<(elicitationId: string) => void>();
    const url = "https://checkout.example.com/authorize?state=retry";

    const result = await handleElicitationRequest(
      { serverName: "payments", ui, allowUrl: true, onUrlAccepted },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-retry",
        url,
      }),
    );

    expect(ui.select).toHaveBeenCalledTimes(2);
    expect(ui.select.mock.calls[0]?.[1]).toEqual(["Open", "Decline"]);
    const failureTitle = ui.select.mock.calls[1]?.[0] ?? "";
    expect(ui.select.mock.calls[1]?.[1]).toEqual(["Retry", "Cancel"]);
    expect(failureTitle).toContain("Could not open browser:");
    expect(failureTitle).toContain("no browser");
    expect(failureTitle).toContain("Host: checkout.example.com");
    expect(failureTitle).toContain(`Full URL: ${url}`);
    expect(failureTitle).toContain("Retry opening this URL in your browser?");
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(onUrlAccepted).toHaveBeenCalledWith("payment-retry");
    expect(result).toEqual({ action: "accept" });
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

  it.each([
    { width: 80, rows: 24 },
    { width: 80, rows: 16 },
    { width: 40, rows: 10 },
  ])(
    "scrolls a long custom form consent message without overflow at $width x $rows",
    async ({ width, rows }) => {
      const restore = setTerminalSize({ columns: width, rows });
      onTestFinished(restore);
      const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
      const host = await createPanelHost();
      onTestFinished(host.dispose);
      const message = `BEGIN_MESSAGE ${"Review ".repeat(80)}END_MESSAGE`;
      const pending = handleElicitationRequest(
        { serverName: "demo", ui: customUi(host), allowUrl: false },
        request({
          mode: "form",
          message,
          requestedSchema: { type: "object", properties: {} },
        }),
      );
      await waitDialog(host);
      expectBlockedStatus(host, "question", "MCP Input Request");
      let lines = renderDialog(host, width);
      expectDialogFits(lines, width, rows);
      expect(lines.join("\n")).toContain("MCP Input Request");
      expect(lines.join("\n")).toContain("Continue");
      expect(lines.join("\n")).toContain("Decline");
      let sawEnd = lines.join("\n").includes("END_MESSAGE");
      for (let step = 0; step < 60 && !sawEnd; step++) {
        host.input("\x1b[6~");
        lines = renderDialog(host, width);
        expectDialogFits(lines, width, rows);
        sawEnd = lines.join("\n").includes("END_MESSAGE");
      }
      expect(sawEnd).toBe(true);
      host.input("\x1b[B");
      lines = renderDialog(host, width);
      expectDialogFits(lines, width, rows);
      expect(lines.join("\n")).toContain("> Decline");
      host.input("\r");
      await expect(pending).resolves.toEqual({ action: "decline" });
    },
  );

  it.each([
    { width: 80, rows: 24 },
    { width: 80, rows: 16 },
    { width: 80, rows: 14 },
    { width: 40, rows: 10 },
  ])(
    "scrolls a 1,450-character custom URL elicitation and keeps Decline reachable at $width x $rows",
    async ({ width, rows }) => {
      const restore = setTerminalSize({ columns: width, rows });
      onTestFinished(restore);
      const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
      const host = await createPanelHost();
      onTestFinished(host.dispose);
      const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => Promise.resolve());
      const urlMiddle = "URL_MIDDLE_SEGMENT";
      const urlTail = "URL_TAIL_TOKEN";
      const url = `https://authorize.example.com/callback?${"x".repeat(688)}/${urlMiddle}/${"y".repeat(688)}/${urlTail}`;
      const pending = handleElicitationRequest(
        { serverName: "payments", ui: customUi(host), allowUrl: true, openBrowser },
        request({
          mode: "url",
          message: "Authorize the payment provider",
          elicitationId: "payment-long",
          url,
        }),
      );
      await waitDialog(host);
      expectBlockedStatus(host, "auth", "MCP Browser Request");
      let lines = renderDialog(host, width);
      expectDialogFits(lines, width, rows);
      expect(lines.join("\n")).toContain("Open");
      expect(lines.join("\n")).toContain("Decline");
      const frames: string[] = [];
      const capture = (rendered: string[]) => {
        frames.push(
          rendered
            .filter((line) => line.startsWith("│"))
            .map((line) => line.slice(1, -1).trim())
            .join(""),
        );
      };
      capture(lines);
      const indicator = (rendered: string[]) => {
        const match = /\b(\d+)-(\d+)\/(\d+)\b/.exec(rendered[0] ?? "");
        return match
          ? { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) }
          : undefined;
      };
      let info = indicator(lines);
      assert.ok(info);
      expect(info.start).toBe(1);
      for (let step = 0; step < 80 && info.end < info.total; step++) {
        host.input("\x1b[6~");
        lines = renderDialog(host, width);
        expectDialogFits(lines, width, rows);
        capture(lines);
        const next = indicator(lines);
        assert.ok(next);
        info = next;
      }
      expect(info.end).toBe(info.total);
      const renderedFrames = frames.join("\n");
      expect(renderedFrames).toContain("https://authorize.example.com");
      expect(renderedFrames).toContain(urlMiddle);
      expect(renderedFrames).toContain(urlTail);
      host.input("\x1b[B");
      lines = renderDialog(host, width);
      expectDialogFits(lines, width, rows);
      expect(lines.join("\n")).toContain("> Decline");
      host.input("\r");
      await expect(pending).resolves.toEqual({ action: "decline" });
      expect(openBrowser).not.toHaveBeenCalled();
    },
  );

  it("marks the custom launch-failure retry dialog as an auth block and retries opening the browser", async () => {
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    mocks.open.mockRejectedValueOnce(new Error("no browser"));
    const onUrlAccepted = vi.fn<(elicitationId: string) => void>();
    const url = "https://checkout.example.com/authorize?state=custom-retry";
    const pending = handleElicitationRequest(
      { serverName: "payments", ui: customUi(host), allowUrl: true, onUrlAccepted },
      request({
        mode: "url",
        message: "Authorize the payment provider",
        elicitationId: "payment-custom-retry",
        url,
      }),
    );
    const consent = await waitDialog(host);
    expectBlockedStatus(host, "auth", "MCP Browser Request");
    host.input("\r");
    await waitDialog(host, consent);
    expectBlockedStatus(host, "auth", "MCP Browser Request");
    const rendered = renderDialog(host, 80).join("\n");
    expect(rendered).toContain("Could not open browser:");
    expect(rendered).toContain("no browser");
    expect(rendered).toContain("Host: checkout.example.com");
    expect(rendered).toContain(`Full URL: ${url}`);
    expect(rendered).toContain("> Retry");
    expect(rendered).toContain("Cancel");
    host.input("\r");
    await expect(pending).resolves.toEqual({ action: "accept" });
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(onUrlAccepted).toHaveBeenCalledWith("payment-custom-retry");
  });

  it("scrolls a long reviewed value in a custom review dialog at 80x16", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 16 });
    onTestFinished(restore);
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const longValue = `REVIEW_START ${"界".repeat(320)} REVIEW_END`;
    const scripted = createElicitationUi([], [longValue]);
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: customUi(host, scripted), allowUrl: false },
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
    await waitDialog(host);
    const consent = host.component();
    host.input("\r");
    await waitDialog(host, consent);
    expectBlockedStatus(host, "question", "Review input for demo");
    let lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 16);
    const rendered = lines.join("\n");
    expect(rendered).toContain("Review input for demo");
    expect(rendered).toContain("Submit");
    expect(rendered).toContain("Edit");
    expect(rendered).toContain("Decline");
    let sawEnd = rendered.includes("REVIEW_END");
    for (let step = 0; step < 60 && !sawEnd; step++) {
      host.input("\x1b[6~");
      lines = renderDialog(host, 80);
      expectDialogFits(lines, 80, 16);
      sawEnd = lines.join("\n").includes("REVIEW_END");
    }
    expect(sawEnd).toBe(true);
    host.input("\r");
    await expect(pending).resolves.toEqual({
      action: "accept",
      content: { note: longValue },
    });
  });

  it("shows the existing 10-region enum selection immediately in a custom dialog at 80x10", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 10 });
    onTestFinished(restore);
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const regions = Array.from({ length: 10 }, (_, index) => `region-${index}`);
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
    const schema = formParams.requestedSchema.properties["region"];
    assert.ok(schema !== undefined);
    const pending = collectValidField(customUi(host), formParams, {
      name: "region",
      schema,
      current: "region-9",
    });
    await waitDialog(host);
    expectBlockedStatus(host, "question", "Region");
    const lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> ✓ region-9");
    host.input("\r");
    await expect(pending).resolves.toEqual({ cancelled: false, value: "region-9" });
  });

  it("scrolls a 10-region enum to region-9 in a custom dialog at 80x10", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 10 });
    onTestFinished(restore);
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const regions = Array.from({ length: 10 }, (_, index) => `region-${index}`);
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
    const schema = formParams.requestedSchema.properties["region"];
    assert.ok(schema !== undefined);
    const pending = collectValidField(customUi(host), formParams, { name: "region", schema });
    await waitDialog(host);
    let lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> region-0");
    host.input("\x1b[6~");
    lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> region-4");
    host.input("\x1b[5~");
    lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 10);
    expect(lines.join("\n")).toContain("> region-0");
    expect(lines.join("\n")).not.toContain("> region-5");
    for (let step = 0; step < 9; step++) {
      host.input("\x1b[B");
      lines = renderDialog(host, 80);
      expectDialogFits(lines, 80, 10);
    }
    expect(lines.join("\n")).toContain("> region-9");
    host.input("\r");
    await expect(pending).resolves.toEqual({ cancelled: false, value: "region-9" });
  });

  it("keeps middle-differing deployment paths readable in a custom enum dialog at 80x14", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 14 });
    onTestFinished(restore);
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const prefix = "deployments/platform/very-long-organization-name/".repeat(4);
    const suffix = "/services/checkout-api/us-east-1/namespace".repeat(4);
    const production = `${prefix}production-middle${suffix}-production-end`;
    const staging = `${prefix}staging-middle${suffix}-staging-end`;
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose a target",
      requestedSchema: {
        type: "object",
        properties: {
          target: { type: "string", title: "Target", enum: [production, staging] },
        },
        required: ["target"],
      },
    };
    const schema = formParams.requestedSchema.properties["target"];
    assert.ok(schema !== undefined);
    const pending = collectValidField(customUi(host), formParams, { name: "target", schema });
    await waitDialog(host);
    let lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 14);
    expect(lines.join("\n")).toContain("production-middle");
    expect(lines.join("\n")).not.toContain("…");
    host.input("\x1b[B");
    lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 14);
    let readable = lines.join("\n");
    for (let step = 0; step < 20 && !readable.includes("staging-middle"); step++) {
      host.input("\x1b[6~");
      lines = renderDialog(host, 80);
      expectDialogFits(lines, 80, 14);
      readable = lines.join("\n");
    }
    expect(readable).toContain("staging-middle");
    let sawEnd = readable.includes("staging-end");
    for (let step = 0; step < 20 && !sawEnd; step++) {
      host.input("\x1b[6~");
      lines = renderDialog(host, 80);
      expectDialogFits(lines, 80, 14);
      sawEnd = lines.join("\n").includes("staging-end");
    }
    expect(sawEnd).toBe(true);
    host.input("\r");
    await expect(pending).resolves.toEqual({ cancelled: false, value: staging });
  });

  it("toggles multiselect choices with Space and confirms with Enter in a custom dialog", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 14 });
    onTestFinished(restore);
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose tags",
      requestedSchema: {
        type: "object",
        properties: {
          tags: {
            type: "array",
            title: "Tags",
            items: { type: "string", enum: ["alpha", "beta", "gamma"] },
          },
        },
        required: ["tags"],
      },
    };
    const schema = formParams.requestedSchema.properties["tags"];
    assert.ok(schema !== undefined);
    const pending = collectValidField(customUi(host), formParams, { name: "tags", schema });
    await waitDialog(host);
    expectBlockedStatus(host, "question", "Tags");
    let lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 14);
    expect(lines.join("\n")).toContain("alpha");
    host.input(" ");
    lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 14);
    expect(lines.join("\n")).toContain("✓ alpha");
    host.input("\x1b[B");
    renderDialog(host, 80);
    host.input(" ");
    lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 14);
    expect(lines.join("\n")).toContain("> ✓ beta");
    host.input("\r");
    await expect(pending).resolves.toEqual({
      cancelled: false,
      value: ["alpha", "beta"],
    });
  });

  it("falls back to ui.select multiselect when Space, x, and Tab are all bound", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const host = await createPanelHost({
      "tui.select.confirm": "space",
      "tui.select.cancel": "x",
      "tui.select.down": "tab",
    });
    onTestFinished(host.dispose);
    const scripted = createElicitationUi(["alpha", "Done"]);
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Choose tags",
      requestedSchema: {
        type: "object",
        properties: {
          tags: {
            type: "array",
            title: "Tags",
            items: { type: "string", enum: ["alpha", "beta"] },
          },
        },
        required: ["tags"],
      },
    };
    const schema = formParams.requestedSchema.properties["tags"];
    assert.ok(schema !== undefined);
    const result = await collectValidField(customUi(host, scripted), formParams, {
      name: "tags",
      schema,
    });
    expect(result).toEqual({ cancelled: false, value: ["alpha"] });
    expect(scripted.select).toHaveBeenCalledTimes(2);
    expect(scripted.select.mock.calls[0]?.[1]).toEqual(["Done", "alpha", "beta"]);
    expect(scripted.select.mock.calls[1]?.[1]).toEqual(["Done", "✓ alpha", "beta"]);
  });

  it("keeps unique multiselect labels in the plain ui.select fallback including pre-checked labels", async () => {
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const ui = createElicitationUi(["Production", "Done"]);
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Select targets",
      requestedSchema: {
        type: "object",
        properties: {
          targets: {
            type: "array",
            title: "Targets",
            items: { type: "string", enum: ["✓ Production", "Production"] },
          },
        },
        required: ["targets"],
      },
    };
    const schema = formParams.requestedSchema.properties["targets"];
    assert.ok(schema !== undefined);
    const result = await collectValidField(ui, formParams, { name: "targets", schema });
    expect(result).toEqual({ cancelled: false, value: ["Production"] });
    expect(ui.select).toHaveBeenCalledTimes(2);
    const secondActions = ui.select.mock.calls[1]?.[1] ?? [];
    expect(secondActions.filter((label) => label.startsWith("✓ Production"))).toHaveLength(2);
    expect(new Set(secondActions).size).toBe(secondActions.length);
  });

  it("marks a custom boolean field dialog as a blocked question", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 14 });
    onTestFinished(restore);
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Confirm",
      requestedSchema: {
        type: "object",
        properties: { enabled: { type: "boolean", title: "Enabled" } },
        required: ["enabled"],
      },
    };
    const schema = formParams.requestedSchema.properties["enabled"];
    assert.ok(schema !== undefined);
    const pending = collectValidField(customUi(host), formParams, { name: "enabled", schema });
    await waitDialog(host);
    expectBlockedStatus(host, "question", "Enabled");
    host.input("\r");
    await expect(pending).resolves.toEqual({ cancelled: false, value: true });
  });

  it("disambiguates colliding multiselect choices in custom and fallback dialogs", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 14 });
    onTestFinished(restore);
    const { collectValidField } = await import("../../elicitation-form-dialog.ts");
    const formParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Select regions",
      requestedSchema: {
        type: "object",
        properties: {
          regions: {
            type: "array",
            title: "Regions",
            items: { type: "string", enum: ["Region\u001b[31m", "Region"] },
          },
        },
        required: ["regions"],
      },
    };
    const schema = formParams.requestedSchema.properties["regions"];
    assert.ok(schema !== undefined);

    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const customPending = collectValidField(customUi(host), formParams, {
      name: "regions",
      schema,
    });
    await waitDialog(host);
    expectBlockedStatus(host, "question", "Regions");
    const lines = renderDialog(host, 80);
    expectDialogFits(lines, 80, 14);
    expect(lines.join("\n")).toContain("Region…");
    host.input("\x1b[B");
    host.input(" ");
    host.input("\r");
    await expect(customPending).resolves.toEqual({ cancelled: false, value: ["Region"] });

    const ui = createElicitationUi(["Region…", "Done"]);
    const fallbackPending = collectValidField(ui, formParams, { name: "regions", schema });
    await expect(fallbackPending).resolves.toEqual({ cancelled: false, value: ["Region"] });
    expect(ui.select.mock.calls[0]?.[1]).toEqual(["Done", "Region", "Region…"]);
    expect(ui.select.mock.calls[1]?.[1]).toContain("✓ Region…");
  });

  it("marks the custom edit-field selector as a blocked question", async () => {
    const restore = setTerminalSize({ columns: 80, rows: 16 });
    onTestFinished(restore);
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const controller = new AbortController();
    const scripted = createElicitationUi([], ["old"]);
    const pending = handleElicitationRequest(
      {
        serverName: "demo",
        ui: customUi(host, scripted),
        allowUrl: false,
        signal: controller.signal,
      },
      request({
        mode: "form",
        message: "Enter the name",
        requestedSchema: {
          type: "object",
          properties: { name: { type: "string", title: "Name" } },
          required: ["name"],
        },
      }),
    );
    const consent = await waitDialog(host);
    host.input("\r");
    const review = await waitDialog(host, consent);
    host.input("\x1b[B");
    host.input("\r");
    await waitDialog(host, review);
    expectBlockedStatus(host, "question", "Choose a field to edit");
    controller.abort(new Error("session ended"));
    await expect(pending).resolves.toEqual({ action: "cancel" });
  });

  it("closes a custom elicitation dialog immediately when the signal aborts", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const controller = new AbortController();
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: customUi(host), allowUrl: false, signal: controller.signal },
      request({
        mode: "form",
        message: "Choose",
        requestedSchema: { type: "object", properties: {} },
      }),
    );
    await waitDialog(host);
    controller.abort(new Error("session ended"));
    await expect(pending).resolves.toEqual({ action: "cancel" });
  });

  it("cancels an open custom elicitation dialog when the host disposes it", async () => {
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: customUi(host), allowUrl: false },
      request({
        mode: "form",
        message: "Choose",
        requestedSchema: { type: "object", properties: {} },
      }),
    );
    const component = await waitDialog(host);
    component.dispose?.();
    await expect(pending).resolves.toEqual({ action: "cancel" });
  });

  it("cancels when the host disposes a prefilled custom input overlay", async () => {
    initTheme("dark");
    const { handleElicitationRequest } = await import("../../elicitation-handler.ts");
    const host = await createPanelHost();
    onTestFinished(host.dispose);
    const ui = createElicitationUi(["Continue"], ["a"]);
    const pending = handleElicitationRequest(
      { serverName: "demo", ui: customUi(host, ui), allowUrl: false },
      request({
        mode: "form",
        message: "Name",
        requestedSchema: {
          type: "object",
          properties: { name: { type: "string", title: "Name", minLength: 2 } },
          required: ["name"],
        },
      }),
    );
    const consent = await waitDialog(host);
    host.input("\r");
    const input = await waitDialog(host, consent);
    expectBlockedStatus(host, "question", "Name");
    input.dispose?.();
    await expect(pending).resolves.toEqual({ action: "cancel" });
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
