import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { materializeUiMessages } from "../ui-message-history.ts";
import { maybeStartUiSession } from "../ui-session.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import { closeUiServer, connectUiPeer, openUiServer, postUi } from "./ui-server.fixtures.ts";

const messageRoute = "/proxy/ui/message";
const contextRoute = "/proxy/ui/context";
const errorRoute = "/proxy/ui/error";

describe("UI server message history", () => {
  it.each([
    { role: 7 },
    { content: "not an array" },
    { type: "unsupported" },
    { message: 7 },
    { prompt: false },
    { intent: [] },
    { params: [] },
  ])("rejects malformed message fields: %j", async (params) => {
    const onMessage = vi.fn<() => void>();
    const handle = await openUiServer({ onMessage });
    const res = await postUi(handle, messageRoute, params);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Invalid UI message params" });
    expect(onMessage).not.toHaveBeenCalled();
    expect(handle.getSessionMessages()).toEqual({
      prompts: [],
      intents: [],
      notifications: [],
      contexts: [],
    });
  });

  it("rejects anonymous messages without forwarding or saving them", async () => {
    const onMessage = vi.fn<() => void>();
    const handle = await openUiServer({ onMessage });
    const res = await request(new URL(messageRoute, handle.url).href, {
      method: "POST",
      body: { params: { type: "prompt", prompt: "Injected" } },
    });
    expect(res.status).toBe(403);
    expect(handle.getSessionMessages().prompts).toEqual([]);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("preserves prompt order across supported formats and escapes Unicode separators on disk", async () => {
    const handle = await openUiServer();
    const note = "line\u2028separator\u2029end";
    const messages = [
      { type: "prompt", prompt: "First" },
      { type: "notify", message: note },
      { prompt: "Legacy prompt" },
      {
        role: "user",
        content: [
          { type: "text", text: { invalid: true } },
          { type: "text", text: 123 },
          { type: "text", text: ["nested"] },
          { type: "text", text: "Native AppBridge prompt" },
        ],
      },
    ];
    for (const params of messages) {
      expect((await postUi(handle, messageRoute, params)).status).toBe(200);
    }
    const history = handle.getSessionMessages();
    assert(history.historyRef !== undefined && history.historyRef !== "");
    const raw = await readFile(history.historyRef, "utf8");
    expect(raw).toContain("line\\u2028separator\\u2029end");
    expect(raw).not.toMatch(/[\u2028\u2029]/u);
    expect(history.historyBytes).toBe(Buffer.byteLength(raw));
    const { prompts, notifications } = await materializeUiMessages(history);
    expect(prompts).toEqual(["First", "Legacy prompt", "Native AppBridge prompt"]);
    expect(notifications).toEqual([note]);
  });

  it("forwards message extensions and round-trips arbitrary intent parameters on disk", async () => {
    const forwarded: string[] = [];
    const handle = await openUiServer({
      onMessage: (params) => {
        forwarded.push(JSON.stringify(params));
      },
    });
    const params = {
      vendor: { opaque: ["extension"] },
      ["__proto__"]: { own: "top-level key" },
      type: "intent",
      intent: "inspect",
      params: {
        node: "雪😀",
        ["__proto__"]: { own: "intent parameter" },
        extension: { values: [null, 7, true] },
      },
      _meta: { vendor: "unchanged" },
    };
    expect((await postUi(handle, messageRoute, params)).status).toBe(200);
    expect(forwarded).toEqual([JSON.stringify(params)]);
    const history = handle.getSessionMessages();
    assert(history.historyRef !== undefined && history.historyRef !== "");
    const intent = { intent: params.intent, params: params.params };
    expect(await readFile(history.historyRef, "utf8")).toBe(
      `${JSON.stringify({ category: "intents", value: intent })}\n`,
    );
    const { intents } = await materializeUiMessages(history);
    expect(JSON.stringify(intents)).toBe(JSON.stringify([intent]));
  });

  it("retains messages in memory and warns when persistence fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-ui-server-failure-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const blocked = join(root, "blocked");
    await writeFile(blocked, "not a directory");
    const context = await createTestExtensionContext();
    onTestFinished(context.dispose);
    const notify = vi.spyOn(context.context.ui, "notify");
    const handle = await openUiServer({
      state: createTestState({ outputDirectory: blocked, ui: context.context.ui }),
    });
    const res = await postUi(handle, messageRoute, {
      type: "prompt",
      prompt: "recover this message",
    });
    expect(res.status).toBe(200);
    const warning: unknown = expect.stringContaining("remain in memory");
    expect(res.body).toMatchObject({ ok: true, warning });
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("lost on reload or process exit"),
      "warning",
    );
    expect((await materializeUiMessages(handle.getSessionMessages())).prompts).toEqual([
      "recover this message",
    ]);
  });
});

describe("UI server model context", () => {
  it("preserves extensions and key order in the retained context payload", async () => {
    const handle = await openUiServer();
    const params = {
      vendor: { opaque: [null, 7, true] },
      ["__proto__"]: { own: "top-level key" },
      _meta: { progressToken: "selection-7" },
      structuredContent: { selected: "雪😀", ["__proto__"]: { own: "structured key" } },
      content: [
        {
          type: "text",
          text: "selection",
          _meta: { vendor: "block" },
          vendor: { opaque: ["retained block extension"] },
        },
      ],
    };
    expect((await postUi(handle, contextRoute, params)).status).toBe(200);
    const [context] = handle.getSessionMessages().contexts;
    expect(context).toMatchObject({ summary: JSON.stringify(params), truncated: false });
    expect(JSON.stringify(context?.payload)).toBe(JSON.stringify(params));
  });

  it.each([
    { content: "some context data" },
    { content: [{ type: "text", text: 42 }] },
    { structuredContent: [] },
  ])("rejects malformed context updates: %j", async (params) => {
    const handle = await openUiServer();
    const res = await postUi(handle, contextRoute, params);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Invalid update-model-context params" });
    expect(handle.getSessionMessages().contexts).toEqual([]);
  });

  it("retains a bounded summary without storing oversized context payloads", async () => {
    const handle = await openUiServer();
    const res = await postUi(handle, contextRoute, {
      content: [{ type: "text", text: "x".repeat(12_100) }],
    });
    expect(res.status).toBe(200);
    const [context] = handle.getSessionMessages().contexts;
    assert(context !== undefined);
    expect(context.truncated).toBe(true);
    expect(context.summary.length).toBeLessThanOrEqual(12_000);
    expect(context.payload).toBeUndefined();
  });
});

describe("UI server notifications", () => {
  it("records host errors, forwards them, and sanitizes the terminal warning", async () => {
    const extension = await createTestExtensionContext();
    onTestFinished(extension.dispose);
    const notify = vi.spyOn(extension.context.ui, "notify");
    const onError = vi.fn<(message: string) => void>();
    const handle = await openUiServer({
      state: createTestState({ ui: extension.context.ui }),
      onError,
    });
    const message = "\x1b[31mboom\x1b[0m\x1b]0;title\x07\r\nnext";
    expect((await postUi(handle, errorRoute, { message })).status).toBe(200);
    expect(onError).toHaveBeenCalledExactlyOnceWith(message);
    expect(notify).toHaveBeenCalledWith(
      "MCP UI error for test_tool (test-server): boom next",
      "warning",
    );
    const { notifications } = await materializeUiMessages(handle.getSessionMessages());
    expect(notifications).toEqual([`UI host error: ${message}`]);
  });

  it("does not split a Unicode character when truncating a host error", async () => {
    const handle = await openUiServer();
    const prefix = "a".repeat(499);
    expect((await postUi(handle, errorRoute, { message: `${prefix}🚀tail` })).status).toBe(200);
    const { notifications } = await materializeUiMessages(handle.getSessionMessages());
    expect(notifications).toEqual([`UI host error: ${prefix}`]);
  });

  it.each([{}, { message: "   " }])("rejects empty host errors: %j", async (params) => {
    const handle = await openUiServer();
    expect((await postUi(handle, errorRoute, params)).status).toBe(400);
  });

  it("sanitizes app notifications before writing to the terminal", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const extension = await createTestExtensionContext();
    onTestFinished(extension.dispose);
    const notify = vi.spyOn(extension.context.ui, "notify");
    const { manager, wire } = await connectUiPeer();
    const state = createTestState({
      manager,
      config: { mcpServers: { "test-server": wire.definition() } },
      ui: extension.context.ui,
    });
    onTestFinished(() => closeUiServer(state.uiServer));
    await maybeStartUiSession(state, {
      serverName: "test-server",
      toolName: "some_tool",
      toolArgs: {},
      uiResourceUri: "ui://test/widget",
    });
    const handle = state.uiServer;
    assert(handle !== null);
    const res = await postUi(handle, messageRoute, {
      type: "notify",
      message: "\x1b[32mhi\x1b[0m\x1b]52;c;abc\x07\tthere",
    });
    expect(res.status).toBe(200);
    expect(notify).toHaveBeenCalledWith("[test-server] hi there", "info");
  });
});
