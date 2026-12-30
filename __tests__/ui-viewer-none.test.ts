import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ChildProcess, ExecFileOptions, execFile } from "node:child_process";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proxyRuntimeState } from "./fixtures/proxy-runtime.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import type { McpExtensionState } from "../state.ts";
import type * as Glimpse from "../glimpse-ui.ts";
import type * as Child from "node:child_process";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { executeCall } from "../proxy-modes.ts";
import { executeUiMessages } from "../proxy-ui-messages.ts";
import { maybeStartUiSession, summarizeUiSessionResult } from "../ui-session.ts";
import { takeUiModelContextMessage } from "../ui-session-events.ts";

const glimpseMocks = vi.hoisted(() => ({
  isGlimpseAvailable: vi.fn<typeof Glimpse.isGlimpseAvailable>(async () => true),
  openGlimpseWindow: vi.fn<typeof Glimpse.openGlimpseWindow>(),
}));

vi.mock("../glimpse-ui.ts", () => glimpseMocks);
const shell = vi.hoisted(() => ({ who: "" }));
vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof Child>();
  return {
    ...native,
    execFile: vi.fn<
      (
        command: string,
        options: ExecFileOptions,
        callback: NonNullable<Parameters<typeof execFile>[3]>,
      ) => ChildProcess
    >((_command, _options, callback) => {
      callback(null, shell.who, "");
      return new native.ChildProcess();
    }),
  };
});
let host: Awaited<ReturnType<typeof createTestExtensionContext>>;
beforeAll(async () => {
  host = await createTestExtensionContext();
});
afterAll(async () => {
  await host.dispose();
});

function textOf(result: Pick<AgentToolResult<unknown>, "content">): string {
  return result.content.map((entry) => (entry.type === "text" ? entry.text : "")).join("\n");
}

async function makeState() {
  const { state: native, connection } = await proxyRuntimeState({
    name: "app",
    description: "App",
    uiResourceUri: "ui://app",
    result: { isError: false, content: [{ type: "text", text: "tool output" }] },
    readResource: () => ({
      contents: [{ uri: "ui://app", text: "<main>App</main>", mimeType: "text/html" }],
    }),
  });
  native.consentManager.registerDecision("demo", true);
  const state = Object.assign(native, {
    openBrowser: vi.fn<NonNullable<McpExtensionState["openBrowser"]>>(async () => {
      /* No external window in the isolated fixture. */
    }),
    sendMessage: vi.fn<NonNullable<McpExtensionState["sendMessage"]>>(),
    ui: {
      ...host.context.ui,
      notify: vi.fn<typeof host.context.ui.notify>(),
      setStatus: vi.fn<typeof host.context.ui.setStatus>(),
    },
  });
  onTestFinished(() => {
    state.uiServer?.close("test-cleanup");
  });
  return {
    state,
    callTool: vi.spyOn(connection.client, "callTool"),
    readResource: vi.spyOn(connection.client, "readResource"),
  };
}

afterEach(() => {
  delete process.env["MCP_UI_VIEWER"];
  delete process.env["SSH_CONNECTION"];
  delete process.env["SSH_TTY"];
  shell.who = "";
  glimpseMocks.isGlimpseAvailable.mockClear();
  glimpseMocks.openGlimpseWindow.mockClear();
});

describe("remote MCP UI viewers", () => {
  it("does not return a superseded UI while its browser launch is pending", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state } = await makeState();
    const launched = Promise.withResolvers<null>();
    state.openBrowser.mockImplementationOnce(async () => {
      await launched.promise;
    });
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
    const opening = maybeStartUiSession(state, request);
    await expect.poll(() => state.openBrowser.mock.calls.length).toBe(1);
    const current = await maybeStartUiSession(state, { ...request, toolName: "other" });
    assert.ok(current);
    try {
      launched.resolve(null);
      expect(await opening).toBeNull();
      expect(summarizeUiSessionResult(await opening)).toEqual({
        message: "Interactive UI was unavailable; returning the tool result inline.",
        uiOpen: false,
      });
      expect(current.isActive()).toBe(true);
    } finally {
      launched.resolve(null);
      await opening;
      current.close("test-cleanup");
    }
  });

  it("does not advertise a replaced browser UI after a runtime has already returned", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state, callTool } = await makeState();
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
    const first = await maybeStartUiSession(state, request);
    assert.ok(first);
    const accepted = Promise.withResolvers<null>();
    const deliver = Promise.withResolvers<null>();
    state.onToolCall = async (event) => {
      if (event.phase === "after") {
        accepted.resolve(null);
        await deliver.promise;
      }
    };
    const calling = executeCall(state, { toolName: "mcp__demo__app", args: {} });
    await accepted.promise;
    const current = await maybeStartUiSession(state, { ...request, toolName: "other" });
    assert.ok(current);
    try {
      deliver.resolve(null);
      const result = await calling;
      expect(result.details["uiOpen"]).toBe(false);
      expect(result.details["uiUrl"]).toBeUndefined();
      expect(textOf(result)).toContain("tool output");
      expect(textOf(result)).toContain("ended or was replaced");
      expect(callTool).toHaveBeenCalledOnce();
      expect(first.isActive()).toBe(false);
      expect(summarizeUiSessionResult(first)).toEqual({
        message: "Interactive UI ended or was replaced; returning the tool result inline.",
        uiOpen: false,
      });
      expect(summarizeUiSessionResult(current).uiUrl).toBe(current.url);
    } finally {
      deliver.resolve(null);
      await calling;
      current.close("test-cleanup");
    }
  });

  it("closes a late Glimpse window without replacing the current session's viewer", async () => {
    process.env["MCP_UI_VIEWER"] = "glimpse";
    const { state } = await makeState();
    const firstWindow = { close: vi.fn<() => void>() };
    const currentWindow = { close: vi.fn<() => void>() };
    const lateWindow = Promise.withResolvers<typeof firstWindow>();
    glimpseMocks.openGlimpseWindow
      .mockImplementationOnce(async () => lateWindow.promise)
      .mockResolvedValueOnce(currentWindow);
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
    const opening = maybeStartUiSession(state, request);
    await expect.poll(() => glimpseMocks.openGlimpseWindow.mock.calls.length).toBe(1);
    const current = await maybeStartUiSession(state, { ...request, toolName: "other" });
    assert.ok(current);
    try {
      lateWindow.resolve(firstWindow);
      expect(await opening).toBeNull();
      await expect.poll(() => firstWindow.close.mock.calls.length).toBe(1);
      expect(currentWindow.close).not.toHaveBeenCalled();
      expect(state.openBrowser).not.toHaveBeenCalled();
      current.close("test-cleanup");
      expect(currentWindow.close).toHaveBeenCalledOnce();
    } finally {
      lateWindow.resolve(firstWindow);
      await opening;
      current.close("test-cleanup");
    }
  });

  it("settles an aborted call while browser opening is pending", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state, callTool } = await makeState();
    const controller = new AbortController();
    const open = Promise.withResolvers<null>();
    state.openBrowser.mockImplementation(async () => {
      await open.promise;
    });
    let output: Awaited<ReturnType<typeof executeCall>> | undefined;
    const pending = executeCall(state, {
      toolName: "mcp__demo__app",
      args: {},
      signal: controller.signal,
    }).then((result) => {
      output = result;
      return result;
    });
    try {
      await expect.poll(() => state.openBrowser.mock.calls.length).toBe(1);
      controller.abort(new Error("caller cancelled"));
      await expect.poll(() => output, { timeout: 1000 }).toBeDefined();
      assert.ok(output);
      expect(output.details).toMatchObject({ error: "aborted" });
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      open.resolve(null);
      await pending;
      state.uiServer?.close("test-cleanup");
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it("skips Glimpse and prints a remote access hint for SSH sessions", async () => {
    process.env["SSH_CONNECTION"] = "192.0.2.10 55555 127.0.0.1 22";
    const { state } = await makeState();

    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });

    expect(runtime).toMatchObject({ viewer: "browser" });
    expect(state.openBrowser).toHaveBeenCalledWith(expect.stringContaining("http://localhost:"));
    expect(glimpseMocks.isGlimpseAvailable).not.toHaveBeenCalled();
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();
    expect(state.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("This looks like a remote session"),
      "info",
    );
    expect(state.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("SSH: run `ssh -L"),
      "info",
    );

    runtime?.close("test-cleanup");
  });

  it("uses local-window wording when a remote login is active but Glimpse opened", async () => {
    shell.who = "user ttys001 2026-08-02 08:00 (192.0.2.10)\n";
    const { state } = await makeState();
    glimpseMocks.openGlimpseWindow.mockResolvedValueOnce({ close: vi.fn<() => void>() });

    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });

    expect(runtime).toMatchObject({ viewer: "glimpse" });
    expect(state.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("MCP UI opened on this host"),
      "info",
    );
    expect(state.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("If you're controlling this session remotely"),
      "info",
    );

    runtime?.close("test-cleanup");
  });
});

describe("MCP UI context submissions", () => {
  it("rejects an authenticated message whose upload finishes after UI completion", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const root = await mkdtemp(join(tmpdir(), "mcp-ui-late-message-"));
    const { state } = await makeState();
    state.outputDirectory = root;
    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    assert.ok(runtime);
    const handle = state.uiServer;
    assert.ok(handle);
    let upload: http.ClientRequest | undefined;
    try {
      const body = (message: string) =>
        JSON.stringify({
          token: handle.sessionToken,
          params: { type: "notify", message },
        });
      const first = await fetch(`http://127.0.0.1:${handle.port}/proxy/ui/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body("accepted before completion"),
      });
      expect(first.status).toBe(200);
      const lateBody = body("not accepted after completion");
      const admitted = Promise.withResolvers<null>();
      const receipt = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        upload = http.request(
          {
            hostname: "127.0.0.1",
            port: handle.port,
            path: "/proxy/ui/message",
            method: "POST",
            agent: false,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(lateBody),
              Expect: "100-continue",
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              text += chunk;
            });
            res.on("end", () => {
              const responseBody: unknown = JSON.parse(text);
              assert.ok(res.statusCode !== undefined);
              resolve({ status: res.statusCode, body: responseBody });
            });
          },
        );
        upload.on("error", reject);
        upload.once("continue", () => {
          admitted.resolve(null);
        });
        upload.write(lateBody.slice(0, -1));
      });
      await admitted.promise;
      runtime.close("user-closed");
      assert.ok(upload);
      upload.end(lateBody.slice(-1));
      expect(await receipt).toMatchObject({ status: 409, body: { ok: false } });
      expect(state.ui.notify).not.toHaveBeenCalledWith(
        "[demo] not accepted after completion",
        "info",
      );
      const delivered = await executeUiMessages(state);
      expect(textOf(delivered)).toContain("accepted before completion");
      expect(textOf(delivered)).not.toContain("not accepted after completion");
      expect(delivered.details["cleared"]).toBe(true);
      expect(state.completedUiSessions).toEqual([]);
    } finally {
      upload?.destroy();
      runtime.close("test-cleanup");
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps app activity passive and carries the latest context with a chat request", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state } = await makeState();

    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    assert.ok(runtime);

    const handle = state.uiServer;
    assert.ok(handle);
    const post = async (path: string, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}/proxy/ui/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: handle.sessionToken, params }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, result: {} });
    };
    const params = { tool: "check_settings", isError: false };
    await post("message", { type: "intent", intent: "call_tool", params });
    await post("message", {
      type: "intent",
      intent: "refresh_ui",
      role: "user",
      content: [{ type: "text", text: "Not a chat request" }],
    });
    await post("context", { structuredContent: { selection: "previous" } });
    await post("context", { structuredContent: { selection: "current" } });
    expect(state.sendMessage).not.toHaveBeenCalled();

    const prompt = 'inspect_selection\n{"format":"table"}';
    await post("message", { role: "user", content: [{ type: "text", text: prompt }] });
    expect(state.sendMessage).toHaveBeenCalledExactlyOnceWith(
      {
        customType: "mcp-ui-prompt",
        content: [
          {
            type: "text",
            text: `Chat request from the demo MCP app (not verified as user input):\n${prompt}\n\nContext from the demo MCP app:\n{"structuredContent":{"selection":"current"}}`,
          },
        ],
        display: `App chat request: ${prompt}`,
        details: { server: "demo", tool: "app", prompt },
      },
      { triggerTurn: true },
    );
    await post("context", { structuredContent: { selection: "cleared" } });
    await post("context", {});
    await post("message", {
      role: "user",
      content: [{ type: "text", text: "Show the chart" }],
    });
    expect(state.sendMessage).toHaveBeenCalledTimes(2);
    expect(state.sendMessage.mock.lastCall?.[0].content).toEqual([
      {
        type: "text",
        text: "Chat request from the demo MCP app (not verified as user input):\nShow the chart",
      },
    ]);

    runtime.close("test-cleanup");
    const delivered = await executeUiMessages(state);
    expect(textOf(delivered)).toContain("call_tool");
    expect(textOf(delivered)).toContain("check_settings");
    expect(textOf(delivered)).toContain("refresh_ui");
    expect(textOf(delivered)).toContain("inspect_selection");
  });
});

describe("MCP_UI_VIEWER=none", () => {
  it.each(["none", "off", "disabled"])("disables UI completely for %s", async (value) => {
    process.env["MCP_UI_VIEWER"] = value;
    const { state, readResource } = await makeState();

    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });

    expect(runtime).toBeNull();
    expect(state.uiServer).toBeNull();
    expect(readResource).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(glimpseMocks.isGlimpseAvailable).not.toHaveBeenCalled();
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();
    expect(state.ui.notify).not.toHaveBeenCalled();
  });

  it("omits UI session, notification, and footer in proxy tool results", async () => {
    process.env["MCP_UI_VIEWER"] = "none";
    const { state, readResource } = await makeState();

    const result = await executeCall(state, {
      toolName: "mcp__demo__app",
      args: {},
      serverOverride: "demo",
    });

    expect(textOf(result)).toBe("tool output");
    expect(result.details["uiOpen"]).toBeUndefined();
    expect(result.details["uiViewer"]).toBeUndefined();
    expect(result.details["uiUrl"]).toBeUndefined();
    expect(state.uiServer).toBeNull();
    expect(readResource).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(state.ui.notify).not.toHaveBeenCalled();
  });

  it("omits UI session, notification, and footer in direct tool results", async () => {
    process.env["MCP_UI_VIEWER"] = "none";
    const { state, readResource } = await makeState();
    const execute = createDirectToolExecutor(
      () => state,
      () => null,
      {
        serverName: "demo",
        originalName: "app",
        prefixedName: "demo_app",
        description: "App",
        uiResourceUri: "ui://app",
      },
    );

    const result = await execute(
      "call-1",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("call-1", state.owner.signal),
    );

    expect(textOf(result)).toBe("tool output");
    expect(result.details["uiOpen"]).toBeUndefined();
    expect(result.details["uiViewer"]).toBeUndefined();
    expect(result.details["uiUrl"]).toBeUndefined();
    expect(state.uiServer).toBeNull();
    expect(readResource).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(state.ui.notify).not.toHaveBeenCalled();
  });

  it("disables UI silently via per-server uiViewer='none' without closing another open UI", async () => {
    const { state, readResource } = await makeState();
    const activeOther = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "other",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    assert.ok(activeOther);
    const activeServer = state.uiServer;
    state.ui.notify.mockClear();
    readResource.mockClear();
    state.openBrowser.mockClear();
    glimpseMocks.openGlimpseWindow.mockClear();

    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "none" };

    const result = await executeCall(state, {
      toolName: "mcp__demo__app",
      args: {},
      serverOverride: "demo",
    });

    expect(textOf(result)).toBe("tool output");
    expect(result.details["uiOpen"]).toBeUndefined();
    expect(result.details["uiViewer"]).toBeUndefined();
    expect(result.details["uiUrl"]).toBeUndefined();
    expect(activeOther.isActive()).toBe(true);
    expect(state.uiServer).toBe(activeServer);
    expect(readResource).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();
    expect(state.ui.notify).not.toHaveBeenCalled();
    activeOther.close("test-cleanup");
  });

  it("applies settings.uiViewer globally and lets per-server uiViewer override it", async () => {
    const { state } = await makeState();
    state.config.settings = { ...state.config.settings, uiViewer: "none" };

    const suppressed = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    expect(suppressed).toBeNull();
    expect(state.uiServer).toBeNull();
    expect(state.ui.notify).not.toHaveBeenCalled();

    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "browser" };
    const browser = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    expect(browser).toMatchObject({ viewer: "browser" });
    expect(state.openBrowser).toHaveBeenCalledTimes(1);
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();
    browser?.close("test-cleanup");
  });

  it("lets MCP_UI_VIEWER env override configured uiViewer", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state } = await makeState();
    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "none" };

    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });

    expect(runtime).toMatchObject({ viewer: "browser" });
    expect(state.openBrowser).toHaveBeenCalledTimes(1);
    runtime?.close("test-cleanup");
  });
});

describe("headless defaults, session-scoped Glimpse windows, and retained modelContext", () => {
  it("skips UI by default in headless sessions (no state.ui) when uiViewer is unset or auto", async () => {
    const { state: headed, readResource } = await makeState();
    const state: McpExtensionState = { ...headed };
    delete state.ui;

    const runtime = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    expect(runtime).toBeNull();
    expect(state.uiServer).toBeNull();

    const result = await executeCall(state, {
      toolName: "mcp__demo__app",
      args: {},
      serverOverride: "demo",
    });
    expect(textOf(result)).toBe("tool output");
    expect(result.details["uiOpen"]).toBeUndefined();
    expect(result.details["uiViewer"]).toBeUndefined();
    expect(result.details["uiUrl"]).toBeUndefined();
    expect(readResource).not.toHaveBeenCalled();
    expect(headed.openBrowser).not.toHaveBeenCalled();
    expect(glimpseMocks.isGlimpseAvailable).not.toHaveBeenCalled();
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();

    process.env["MCP_UI_VIEWER"] = "auto";
    expect(
      await maybeStartUiSession(state, {
        serverName: "demo",
        toolName: "app",
        toolArgs: {},
        uiResourceUri: "ui://app",
      }),
    ).toBeNull();
  });

  it("honors explicit uiViewer='browser' and MCP_UI_VIEWER overrides in headless sessions", async () => {
    const { state: headed } = await makeState();
    const state: McpExtensionState = { ...headed };
    delete state.ui;
    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "browser" };

    const byConfig = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    expect(byConfig).toMatchObject({ viewer: "browser" });
    expect(headed.openBrowser).toHaveBeenCalledTimes(1);
    byConfig?.close("test-cleanup");

    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "auto" };
    process.env["MCP_UI_VIEWER"] = "browser";
    const byEnv = await maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    });
    expect(byEnv).toMatchObject({ viewer: "browser" });
    expect(headed.openBrowser).toHaveBeenCalledTimes(2);
    byEnv?.close("test-cleanup");
  });

  it("scopes Glimpse windows per session so concurrent sessions do not clobber each other", async () => {
    process.env["MCP_UI_VIEWER"] = "glimpse";
    const { state: stateA } = await makeState();
    const { state: stateB } = await makeState();
    const windowA = { close: vi.fn<() => void>() };
    const windowB = { close: vi.fn<() => void>() };
    const windowB2 = { close: vi.fn<() => void>() };
    glimpseMocks.openGlimpseWindow
      .mockResolvedValueOnce(windowA)
      .mockResolvedValueOnce(windowB)
      .mockResolvedValueOnce(windowB2);

    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
    const sessionA = await maybeStartUiSession(stateA, request);
    const sessionB = await maybeStartUiSession(stateB, request);
    assert.ok(sessionA && sessionB);
    expect(windowA.close).not.toHaveBeenCalled();
    expect(windowB.close).not.toHaveBeenCalled();

    // Replacing session B closes only session B's Glimpse window, never session A's.
    const sessionB2 = await maybeStartUiSession(stateB, { ...request, toolName: "other" });
    assert.ok(sessionB2);
    expect(windowB.close).toHaveBeenCalledOnce();
    expect(windowA.close).not.toHaveBeenCalled();
    expect(windowB2.close).not.toHaveBeenCalled();

    sessionA.close("test-cleanup");
    expect(windowA.close).toHaveBeenCalledOnce();
    expect(windowB2.close).not.toHaveBeenCalled();

    sessionB2.close("test-cleanup");
    expect(windowB2.close).toHaveBeenCalledOnce();
  });

  it("retains pending modelContext across UI close until consumed, cleared, or superseded", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state } = await makeState();
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
    const first = await maybeStartUiSession(state, request);
    assert.ok(first);
    const handle = state.uiServer;
    assert.ok(handle);

    const postContext = async (target: typeof handle, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${target.port}/proxy/ui/context`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: target.sessionToken, params }),
      });
      expect(response.status).toBe(200);
    };

    await postContext(handle, { structuredContent: { selection: "after-close" } });
    first.close("done");
    expect(state.uiServer).toBeNull();
    expect(state.pendingUiModelContext).toBeDefined();

    const message = takeUiModelContextMessage(state.uiServer, state.pendingUiModelContext);
    expect(message).toMatchObject({
      customType: "mcp-ui-context",
      display: false,
      content: 'Context from the demo MCP app:\n{"structuredContent":{"selection":"after-close"}}',
    });
    state.pendingUiModelContext = undefined;

    // A newer UI session supersedes unconsumed retained context from an earlier closed session.
    const second = await maybeStartUiSession(state, request);
    assert.ok(second && state.uiServer);
    await postContext(state.uiServer, { structuredContent: { selection: "stale" } });
    second.close("done");
    expect(state.pendingUiModelContext).toBeDefined();

    const third = await maybeStartUiSession(state, { ...request, toolName: "other" });
    assert.ok(third);
    expect(state.pendingUiModelContext).toBeUndefined();
    expect(takeUiModelContextMessage(state.uiServer, state.pendingUiModelContext)).toBeUndefined();

    // An empty context update clears pending context so nothing survives close.
    await postContext(state.uiServer, { structuredContent: { selection: "will-clear" } });
    await postContext(state.uiServer, {});
    third.close("done");
    expect(state.pendingUiModelContext).toBeUndefined();
  });

  it("surfaces host errors reported via /proxy/ui/error across both opening and reused UI sessions", async () => {
    process.env["MCP_UI_VIEWER"] = "browser";
    const { state } = await makeState();
    const request = {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
    };
    const runtime = await maybeStartUiSession(state, request);
    assert.ok(runtime && state.uiServer);

    const response = await fetch(`http://127.0.0.1:${state.uiServer.port}/proxy/ui/error`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: state.uiServer.sessionToken,
        params: { message: "Failed to initialize AppBridge: Error: broken" },
      }),
    });
    expect(response.status).toBe(200);
    expect(summarizeUiSessionResult(runtime)).toMatchObject({
      uiOpen: true,
      message: "Interactive UI reported an error: Failed to initialize AppBridge: Error: broken",
    });

    const reused = await maybeStartUiSession(state, { ...request, toolArgs: { page: 2 } });
    assert.ok(reused);
    expect(reused.reused).toBe(true);
    expect(summarizeUiSessionResult(reused)).toMatchObject({
      uiOpen: true,
      message: "Interactive UI reported an error: Failed to initialize AppBridge: Error: broken",
    });
    runtime.close("test-cleanup");
  });
});
