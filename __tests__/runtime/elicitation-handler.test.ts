import { describe, expect, it, onTestFinished, vi } from "vitest";
import { handleElicitationRequest, type ElicitationUIContext } from "../../elicitation-handler.ts";
import { createElicitationUi, formRequest } from "./fixtures/elicitation-ui.ts";

describe("MCP elicitation forms", () => {
  it("goes directly to required input and lets the user edit it from review", async () => {
    const ui = createElicitationUi(
      ["Continue", "Edit", "GitHub username (username)", "Submit"],
      ["octocat", "hubot"],
    );
    const result = await handleElicitationRequest(
      { serverName: "github", ui, allowUrl: false },
      formRequest(
        { username: { type: "string", title: "GitHub username", minLength: 1 } },
        ["username"],
        "Please provide your GitHub username",
      ),
    );

    expect(ui.select.mock.calls[0]?.[0]).toContain("Server: github");
    expect(ui.select.mock.calls[1]?.[0]).toContain("GitHub username: octocat");
    expect(ui.input.mock.calls).toEqual([
      ["GitHub username (required, min 1 char)", undefined],
      ["GitHub username (required, min 1 char)", "octocat"],
    ]);
    expect(result).toEqual({ action: "accept", content: { username: "hubot" } });
  });

  it.each([false, true])("preserves rejected text with a bound signal=%s", async (hasSignal) => {
    const ui = createElicitationUi(["Continue", "Submit"], ["a", "ab"]);
    const signal = hasSignal ? new AbortController().signal : undefined;
    const editor = vi.fn<NonNullable<ElicitationUIContext["editor"]>>(
      async (_title, prefill) => `${prefill ?? ""}b`,
    );

    await expect(
      handleElicitationRequest(
        {
          serverName: "demo",
          ui: { ...ui, editor },
          allowUrl: false,
          ...(signal ? { signal } : {}),
        },
        formRequest({ name: { type: "string", minLength: 2 } }, ["name"]),
      ),
    ).resolves.toEqual({ action: "accept", content: { name: "ab" } });
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("shorter"), "error");
    const title = "Name (required, min 2 chars)";
    expect(ui.input.mock.calls).toEqual(
      signal
        ? [
            [title, undefined, { signal }],
            [title, "a", { signal }],
          ]
        : [[title, undefined]],
    );
    expect(editor.mock.calls).toEqual(signal ? [] : [[title, "a"]]);
  });

  it.each([
    { type: "number", required: false },
    { type: "integer", required: true },
  ] as const)(
    "rejects blank $type input and lets the user correct it",
    async ({ type, required }) => {
      const ui = createElicitationUi(
        required ? ["Continue", "Submit"] : ["Continue", "Enter value", "Enter value", "Submit"],
        ["   ", "7"],
      );

      await expect(
        handleElicitationRequest(
          { serverName: "demo", ui, allowUrl: false },
          formRequest({ quantity: { type } }, required ? ["quantity"] : []),
        ),
      ).resolves.toEqual({ action: "accept", content: { quantity: 7 } });
      expect(ui.notify).toHaveBeenCalledWith(
        "Elicitation field Quantity must be a number",
        "error",
      );
    },
  );

  it("rejects an invalid email and submits the corrected value", async () => {
    const ui = createElicitationUi(["Continue", "Submit"], ["not-an-email", "octocat@example.com"]);

    await expect(
      handleElicitationRequest(
        { serverName: "demo", ui, allowUrl: false },
        formRequest({ email: { type: "string", format: "email" } }, ["email"]),
      ),
    ).resolves.toEqual({ action: "accept", content: { email: "octocat@example.com" } });
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("email"), "error");
  });

  it.each([
    ["Decline", "decline"],
    [undefined, "cancel"],
  ] as const)("maps consent selection %s to %s", async (answer, action) => {
    const ui = createElicitationUi([answer]);
    await expect(
      handleElicitationRequest({ serverName: "demo", ui, allowUrl: false }, formRequest()),
    ).resolves.toEqual({ action });
  });

  it.each(["consent", "input"] as const)(
    "cancels stalled plain %s when the runtime stops",
    async (step) => {
      const controller = new AbortController();
      const ui = createElicitationUi(["Continue", "Submit"]);
      const opened = Promise.withResolvers<undefined>();
      const pendingAnswer = Promise.withResolvers<string | undefined>();
      (step === "input" ? ui.input : ui.select).mockImplementationOnce(() => {
        opened.resolve(undefined);
        return pendingAnswer.promise;
      });
      onTestFinished(() => pendingAnswer.resolve(undefined));
      const pending = handleElicitationRequest(
        { serverName: "demo", ui, allowUrl: false, signal: controller.signal },
        formRequest({ note: { type: "string" } }, ["note"]),
      );

      await opened.promise;
      const dialog = step === "input" ? ui.input : ui.select;
      expect(dialog.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
      controller.abort(new Error("session ended"));
      await expect(pending).resolves.toEqual({ action: "cancel" });
    },
  );

  it("supports every primitive form field, defaults, and omission", async () => {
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
      formRequest(
        {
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
        ["priority", "enabled", "count", "colors"],
        "Configure the operation",
      ),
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
});
