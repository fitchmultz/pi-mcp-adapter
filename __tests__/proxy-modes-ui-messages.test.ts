import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { executeUiMessages } from "../proxy-ui-messages.ts";
import type { McpExtensionState } from "../state.ts";
import { createUiMessageHistory } from "../ui-message-history.ts";
import { readMcpResult } from "../mcp-output-guard.ts";
import { startUiServer } from "../ui-server.ts";
import { ConsentManager } from "../consent-manager.ts";
import { McpServerManager } from "../server-manager.ts";
import { createTestState } from "./test-state.ts";
import { firstText } from "./fixtures/proxy-runtime.ts";

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function completedSession(state: McpExtensionState) {
  const session = state.completedUiSessions[0];
  assert.ok(session);
  return session;
}

function resultRef(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

async function deliveryText(
  result: Awaited<ReturnType<typeof executeUiMessages>>,
): Promise<string> {
  const ref = result.details["resultRef"];
  return typeof ref === "string" ? await readFile(ref, "utf8") : firstText(result);
}

function createState(prompts: string[]): McpExtensionState {
  return createTestState({
    completedUiSessions: [
      {
        serverName: "interactive-visualizer",
        toolName: "show_visualization",
        completedAt: new Date("2026-03-12T16:00:00Z"),
        reason: "done",
        messages: { prompts, notifications: [], intents: [], contexts: [] },
      },
    ],
  });
}

function createDiskSessionState(
  root: string,
  mode: "inline" | "paged",
  populate: (history: ReturnType<typeof createUiMessageHistory>) => void,
) {
  const history = createUiMessageHistory(root);
  populate(history);
  const state = createState([]);
  state.outputDirectory = root;
  state.config = {
    mcpServers: {},
    settings: { outputGuard: mode === "paged" ? { maxBytes: 1000, detailsMaxBytes: 1 } : {} },
  };
  completedSession(state).messages = history.messages;
  return { state, history };
}

describe("executeUiMessages", () => {
  it.each(["inline", "paged"] as const)(
    "delivers disk-backed %s sessions only once to concurrent callers",
    async (mode) => {
      const root = await tempDir("mcp-ui-concurrent-");
      const { state, history } = createDiskSessionState(root, mode, (h) => {
        h.append("prompts", "deliver once");
        h.append("notifications", "one receipt");
      });
      const historyRef = resultRef(history.messages.historyRef);

      const [delivered, empty] = await Promise.all([
        executeUiMessages(state),
        executeUiMessages(state),
      ]);
      expect([delivered.details["sessions"], empty.details["sessions"]]).toEqual([1, 0]);
      expect(delivered.details["cleared"]).toBe(true);
      expect(firstText(empty)).toBe("No UI session messages available.");
      const ref = delivered.details["resultRef"];
      expect(typeof ref === "string").toBe(mode === "paged");
      const text = await deliveryText(delivered);
      expect(text).toContain("deliver once");
      expect(text).toContain("one receipt");

      const retainedRef = typeof ref === "string" ? ref : historyRef;
      expect((await stat(retainedRef)).mode & 0o777).toBe(0o600);
      const retained = await readFile(retainedRef, "utf8");
      const page = await readMcpResult({ ref: retainedRef, limit: 30 }, { outputDirectory: root });
      expect(page.details).toMatchObject({ nextOffset: 30 });
      expect(firstText(page)).toBe(retained.slice(0, 30));
      expect(state.completedUiSessions).toEqual([]);
    },
  );

  it.each(["inline", "paged"] as const)(
    "leaves sessions completed during %s I/O for the next queued caller",
    async (mode) => {
      const root = await tempDir("mcp-ui-arrival-");
      const { state } = createDiskSessionState(root, mode, (h) => {
        h.append("prompts", "first session");
      });

      const first = executeUiMessages(state);
      state.completedUiSessions.push(completedSession(createState(["arrived during I/O"])));
      const next = executeUiMessages(state);
      const [delivered, arrived] = await Promise.all([first, next]);
      expect([delivered.details["sessions"], arrived.details["sessions"]]).toEqual([1, 1]);
      expect(await deliveryText(delivered)).toContain("first session");
      expect(await deliveryText(delivered)).not.toContain("arrived during I/O");
      expect(await deliveryText(arrived)).toContain("arrived during I/O");
      expect(state.completedUiSessions).toEqual([]);
    },
  );

  it.each([
    ["inline", "empty"],
    ["inline", "valid-prefix"],
    ["paged", "empty"],
    ["paged", "valid-prefix"],
  ] as const)(
    "retains %s sessions when accepted history is truncated to %s",
    async (mode, truncation) => {
      const root = await tempDir("mcp-ui-truncated-");
      const { state, history } = createDiskSessionState(root, mode, (h) => {
        h.append("prompts", "accepted first");
        h.append("prompts", "accepted second");
      });
      const historyRef = resultRef(history.messages.historyRef);
      const original = await readFile(historyRef, "utf8");
      await writeFile(
        historyRef,
        truncation === "empty" ? "" : `${String(original.split("\n")[0])}\n`,
      );

      const [failed, queuedFailure] = await Promise.all([
        executeUiMessages(state),
        executeUiMessages(state),
      ]);
      expect(failed).toMatchObject({
        isError: true,
        details: { error: "ui_history_delivery_failed", cleared: false },
      });
      expect(queuedFailure).toMatchObject({
        isError: true,
        details: { error: "ui_history_delivery_failed", cleared: false },
      });
      expect(state.completedUiSessions).toHaveLength(1);

      await writeFile(historyRef, original);
      const recovered = await executeUiMessages(state);
      expect(recovered.details["cleared"]).toBe(true);
      const delivered = await deliveryText(recovered);
      expect(delivered).toContain("accepted first");
      expect(delivered).toContain("accepted second");
      expect(state.completedUiSessions).toEqual([]);
    },
  );

  it("keeps small disk-backed histories inline with category order and private permissions", async () => {
    const root = await tempDir("mcp-ui-history-");
    const { state, history } = createDiskSessionState(root, "inline", (h) => {
      h.append("prompts", "first");
      h.append("notifications", "notice");
      h.append("intents", { intent: "navigate", params: { to: "/home" } });
      h.append("prompts", "second");
    });
    const historyRef = resultRef(history.messages.historyRef);

    const result = await executeUiMessages(state);
    expect(result.details).toMatchObject({
      prompts: ["first", "second"],
      intents: [{ intent: "navigate", params: { to: "/home" } }],
      cleared: true,
    });
    const text = firstText(result);
    expect(text.indexOf("### Prompts")).toBeLessThan(text.indexOf("### Intents"));
    expect(text.indexOf("### Intents")).toBeLessThan(text.indexOf("### Notifications"));
    expect((await stat(historyRef)).mode & 0o777).toBe(0o600);
    expect(history.messages.prompts).toEqual([]);
    expect(state.completedUiSessions).toEqual([]);
  });

  it("streams >1 MiB of retained events and pages the complete receipt without draining on failed delivery", async () => {
    const root = await tempDir("mcp-ui-large-");
    const eventCount = 500;
    const { state, history } = createDiskSessionState(root, "inline", (h) => {
      for (let i = 0; i < eventCount; i++) {
        h.append("prompts", `event-${i} ${"x".repeat(2100)}`);
      }
    });
    expect(history.messages.historyCount).toBe(eventCount);
    expect(history.messages.prompts).toHaveLength(0);
    expect(history.messages.historyBytes).toBeGreaterThan(1_000_000);

    const blocked = join(root, "not-a-directory");
    await writeFile(blocked, "blocked");
    state.outputDirectory = blocked;
    const failed = await executeUiMessages(state);
    expect(failed).toMatchObject({ isError: true, details: { cleared: false } });
    expect(state.completedUiSessions).toHaveLength(1);

    state.outputDirectory = root;
    const delivered = await executeUiMessages(state);
    expect(delivered.details["cleared"]).toBe(true);
    expect(state.completedUiSessions).toEqual([]);
    const ref = resultRef(delivered.details["resultRef"]);
    const full = await readFile(ref, "utf8");
    expect(full.match(/\n- event-/g)).toHaveLength(eventCount);
    expect(full).toContain(`event-${eventCount - 1} `);
    const page = await readMcpResult({ ref, limit: 500 }, { outputDirectory: root });
    expect(page.details).toMatchObject({ nextOffset: 500 });
    expect(page.content[0]).toEqual({ type: "text", text: full.slice(0, 500) });
    expect(delivered.details["historyRefs"]).toEqual([history.messages.historyRef]);
  }, 30_000);

  it("retains failed history writes in memory and truthfully reports recovery", async () => {
    const blocked = join(await tempDir("mcp-ui-failure-"), "blocked");
    await writeFile(blocked, "file");
    const history = createUiMessageHistory(blocked);
    expect(history.append("prompts", "recover me")).toContain("remain in memory");
    expect(history.append("notifications", "also recover")).toContain("remain in memory");
    const state = createState([]);
    completedSession(state).messages = history.messages;
    const recovered = await executeUiMessages(state);
    expect(recovered.details["prompts"]).toEqual(["recover me"]);
    expect(firstText(recovered)).toContain("History persistence warning");
    expect(state.completedUiSessions).toEqual([]);
  });

  it("normalizes canonical handoff prompts into intents while preserving ordinary prompts and context updates", async () => {
    const handoffPrompt =
      'visualization_annotations_submitted\n{"visualizationId":"flow","annotations":[{"id":"a1","kind":"pin","text":"Check this"}]}';
    const handoffState = createState([handoffPrompt, "Please analyze this flow"]);
    completedSession(handoffState).messages.contexts.push({
      payload: { content: [{ type: "text", text: "Selected node A" }] },
      summary: '{"content":[{"type":"text","text":"Selected node A"}]}',
      truncated: false,
    });

    const result = await executeUiMessages(handoffState);
    const text = firstText(result);
    expect(text).toContain("### Intents:\n- visualization_annotations_submitted");
    expect(text).not.toContain("### Prompts:\n- visualization_annotations_submitted");
    expect(text).toContain("### Prompts:\n- Please analyze this flow");
    expect(text).toContain(
      '### Context updates:\n- {"content":[{"type":"text","text":"Selected node A"}]}',
    );
    const expectedIntent = {
      intent: "visualization_annotations_submitted",
      params: {
        visualizationId: "flow",
        annotations: [{ id: "a1", kind: "pin", text: "Check this" }],
      },
    };
    expect(result.details).toMatchObject({
      prompts: [handoffPrompt, "Please analyze this flow"],
      intents: [expectedIntent],
      handoffs: [{ ...expectedIntent, raw: handoffPrompt }],
      contexts: [
        { payload: { content: [{ type: "text", text: "Selected node A" }] }, truncated: false },
      ],
      cleared: true,
    });
    expect(handoffState.completedUiSessions).toEqual([]);
  });

  it("snapshots messages from an active open UI session without closing it or losing messages", async () => {
    const root = await tempDir("mcp-ui-active-messages-");
    const state = createTestState({ outputDirectory: root });
    const handle = await startUiServer({
      port: 0,
      serverName: "interactive-visualizer",
      toolName: "show_visualization",
      toolArgs: {},
      resource: { uri: "ui://viz", html: "<h1>Viz</h1>", mimeType: "text/html", meta: {} },
      manager: new McpServerManager(),
      consentManager: new ConsentManager(),
      state,
    });
    onTestFinished(() => handle.close("test-cleanup"));
    state.uiServer = handle;

    const empty = await executeUiMessages(state);
    expect(empty.details).toEqual({ sessions: 0 });
    expect(firstText(empty)).toBe("No UI session messages available.");

    const post = async (endpoint: string, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: handle.sessionToken, params }),
      });
      expect(response.status).toBe(200);
    };
    await post("/proxy/ui/message", { type: "prompt", prompt: "Inspect cluster B" });
    await post("/proxy/ui/message", {
      type: "intent",
      intent: "filter_rows",
      params: { severity: "high" },
    });
    await post("/proxy/ui/message", { type: "notify", message: "Zoom updated" });
    await post("/proxy/ui/context", { structuredContent: { activePanel: "logs" } });

    state.completedUiSessions.push({
      serverName: "earlier-server",
      toolName: "earlier_tool",
      completedAt: new Date("2026-03-12T16:00:00Z"),
      reason: "done",
      messages: { prompts: ["Completed prompt"], notifications: [], intents: [], contexts: [] },
    });

    const firstSnapshot = await executeUiMessages(state);
    expect(firstSnapshot.details).toMatchObject({
      sessions: 2,
      prompts: ["Completed prompt", "Inspect cluster B"],
      intents: [{ intent: "filter_rows", params: { severity: "high" } }],
      cleared: false,
      activeSession: true,
    });
    expect(firstText(firstSnapshot)).toContain("interactive-visualizer / show_visualization");
    expect(firstText(firstSnapshot)).toContain(", active)");
    expect(firstText(firstSnapshot)).toContain("Zoom updated");
    expect(firstText(firstSnapshot)).toContain('"activePanel":"logs"');
    expect(state.completedUiSessions).toEqual([]);
    expect(state.uiServer).toBe(handle);
    expect(
      (await fetch(`http://127.0.0.1:${handle.port}/health?session=${handle.sessionToken}`)).status,
    ).toBe(200);

    const secondSnapshot = await executeUiMessages(state);
    expect(secondSnapshot.details).toMatchObject({
      sessions: 1,
      prompts: ["Inspect cluster B"],
      cleared: false,
      activeSession: true,
    });
  });
});
