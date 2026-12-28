import { setTerminalSize } from "../fixtures/terminal-size.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { ChildProcess } from "node:child_process";
import type { ElicitRequest } from "@modelcontextprotocol/client";
import type open from "open";
import type { ElicitationUIContext } from "../../elicitation-handler.ts";
import { createElicitationUi } from "./fixtures/elicitation-ui.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

const mocks = vi.hoisted(() => ({
  open: vi.fn<typeof open>(),
}));

vi.mock("open", () => ({ default: mocks.open }));

function request(params: ElicitRequest["params"]): ElicitRequest {
  return { method: "elicitation/create", params };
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
    ).toEqual(Array<number>(12).fill(128));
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
