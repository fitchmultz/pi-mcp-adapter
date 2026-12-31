import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPrintWorkspace, ONE_PIXEL_PNG, openPrintSession } from "./print-session-harness.ts";

describe("print-mode MCP prompt commands", () => {
  it.each(["lazy", "eager"] as const)(
    "transforms MCP prompts with attached images in %s print sessions without registering slash commands",
    async (lifecycle) => {
      const workspace = await createPrintWorkspace({ prompts: true, lifecycle });
      const h = await openPrintSession(workspace, { fixtureModel: true });
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      await h.session.prompt("/mcp__demo__brief mcp", {
        images: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
      });
      const user = h.session.messages.at(-2);
      assert.ok(user !== undefined && user.role === "user" && Array.isArray(user.content));
      expect(
        user.content.some(
          (block) => block.type === "text" && block.text === "Give me the brief on mcp for today.",
        ),
      ).toBe(true);
      expect(
        user.content.some((block) => block.type === "image" && block.mimeType === "image/png"),
      ).toBe(true);
      expect(h.session.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "fixture response" }],
      });
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      expect(h.errors).toEqual([]);
    },
    20_000,
  );

  it("executes a known MCP prompt immediately after an unknown MCP prompt hydrates in print mode", async () => {
    const h = await openPrintSession(await createPrintWorkspace({ prompts: true }), {
      fixtureModel: true,
    });
    await h.session.prompt("/mcp__demo__unknown x");
    expect(h.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "fixture response" }],
    });

    const assistantCountBefore = h.session.messages.filter(
      (message) => message.role === "assistant",
    ).length;
    await h.session.prompt("/mcp__demo__brief second");
    const assistantMessages = h.session.messages.filter((message) => message.role === "assistant");
    expect(assistantMessages).toHaveLength(assistantCountBefore + 1);
    expect(assistantMessages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "fixture response" }],
    });
    expect(h.session.messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: [{ type: "text", text: "Give me the brief on second for today." }],
      }),
    );
    expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(false);
    expect(h.errors).toEqual([]);
  }, 20_000);

  it("waits for the full assistant turn when another input handler yields", async () => {
    const h = await openPrintSession(
      await createPrintWorkspace({ prompts: true, lifecycle: "eager" }),
      { fixtureModel: true, slowInputMs: 50 },
    );
    await h.session.prompt("/mcp__demo__brief mcp");
    expect(h.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "fixture response" }],
    });
    expect(h.session.messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: [{ type: "text", text: "Give me the brief on mcp for today." }],
      }),
    );
    expect(h.errors).toEqual([]);
  }, 20_000);

  it("completes cleanly when another input handler handles an eager print prompt", async () => {
    const handledInputs: string[] = [];
    const h = await openPrintSession(
      await createPrintWorkspace({ prompts: true, lifecycle: "eager" }),
      { fixtureModel: true, handledInputLog: handledInputs },
    );
    await h.session.prompt("/mcp__demo__brief mcp");
    expect(handledInputs).toEqual(["Give me the brief on mcp for today."]);
    expect(h.session.messages).toEqual([]);
    expect(h.errors).toEqual([]);
  }, 20_000);

  it("returns handled when the print session restarts during prompts/get", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const marker = join(workspace.root, "prompts-get-started");
    const release = join(workspace.root, "prompts-get-release");
    vi.stubEnv("MCP_TEST_PROMPTS_HOLD_MARKER", marker);
    vi.stubEnv("MCP_TEST_PROMPTS_HOLD_RELEASE", release);
    const h = await openPrintSession(workspace, { fixtureModel: true });
    const writeError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const prompt = h.session.prompt("/mcp__demo__brief wait");
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
      const restart = h.session.extensionRunner.emit({ type: "session_start", reason: "startup" });
      writeFileSync(release, "release");
      await Promise.all([prompt, restart]);
      expect(h.session.messages.filter((message) => message.role === "user")).toEqual([]);
      expect(h.session.messages.filter((message) => message.role === "assistant")).toEqual([]);
      expect(writeError).not.toHaveBeenCalled();
      expect(h.errors).toEqual([]);
    } finally {
      writeFileSync(release, "release");
    }
  }, 20_000);

  it.each([
    ["missing required args", "/mcp__demo__brief", "Missing required argument"],
    ["server failure", "/mcp__demo__brief server-error", "Prompt backend unavailable"],
  ] as const)(
    "handles a recognized MCP prompt %s in print mode without sending raw text",
    async (_label, input, expectedError) => {
      const h = await openPrintSession(await createPrintWorkspace({ prompts: true }), {
        fixtureModel: true,
      });
      const writeError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await h.session.prompt(input);
      expect(h.session.messages).toEqual([]);
      expect(writeError).toHaveBeenCalledWith(expect.stringContaining(expectedError));
      expect(h.errors).toEqual([]);
    },
    20_000,
  );

  it("leaves ordinary print prose and unrelated slash commands for the model", async () => {
    const h = await openPrintSession(await createPrintWorkspace({ prompts: true }), {
      fixtureModel: true,
    });
    for (const prompt of ["ordinary prose /mcp__demo__brief", "/not-an-mcp-command topic"]) {
      await h.session.prompt(prompt);
      expect(h.session.messages.at(-2)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: prompt }],
      });
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__noop");
    }
    await h.session.prompt("/mcp__demo__brief mcp", { source: "extension" });
    expect(h.session.messages.at(-2)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "/mcp__demo__brief mcp" }],
    });
    expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(false);
    expect(h.errors).toEqual([]);
  }, 20_000);
});
