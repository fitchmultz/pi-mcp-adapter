import assert from "node:assert/strict";
import type * as Child from "node:child_process";
import type { ChildProcess, ExecFileOptions, execFile } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectToolExecutor } from "../direct-tools.ts";
import type * as Glimpse from "../glimpse-ui.ts";
import { executeCall } from "../proxy-modes.ts";
import type { McpExtensionState } from "../state.ts";
import { maybeStartUiSession, summarizeUiSessionResult } from "../ui-session.ts";
import { APP_REQUEST, makeState, textOf } from "./fixtures/ui-session-state.ts";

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

beforeEach(() => {
  vi.stubEnv("MCP_UI_VIEWER", "");
  vi.stubEnv("SSH_CONNECTION", "");
  vi.stubEnv("SSH_TTY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  shell.who = "";
  glimpseMocks.isGlimpseAvailable.mockClear();
  glimpseMocks.openGlimpseWindow.mockClear();
});

describe("remote MCP UI viewers and launch races", () => {
  it("does not return a superseded UI while its browser launch is pending", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state } = await makeState();
    const launched = Promise.withResolvers<null>();
    state.openBrowser.mockImplementationOnce(async () => {
      await launched.promise;
    });

    const opening = maybeStartUiSession(state, APP_REQUEST);
    await expect.poll(() => state.openBrowser.mock.calls.length).toBe(1);
    const current = await maybeStartUiSession(state, { ...APP_REQUEST, toolName: "other" });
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
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, connection } = await makeState();
    const callTool = vi.spyOn(connection.client, "callTool");
    const first = await maybeStartUiSession(state, APP_REQUEST);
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
    const current = await maybeStartUiSession(state, { ...APP_REQUEST, toolName: "other" });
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
    vi.stubEnv("MCP_UI_VIEWER", "glimpse");
    const { state } = await makeState();
    const firstWindow = { close: vi.fn<() => void>() };
    const currentWindow = { close: vi.fn<() => void>() };
    const lateWindow = Promise.withResolvers<typeof firstWindow>();
    glimpseMocks.openGlimpseWindow
      .mockImplementationOnce(async () => lateWindow.promise)
      .mockResolvedValueOnce(currentWindow);

    const opening = maybeStartUiSession(state, APP_REQUEST);
    await expect.poll(() => glimpseMocks.openGlimpseWindow.mock.calls.length).toBe(1);
    const current = await maybeStartUiSession(state, { ...APP_REQUEST, toolName: "other" });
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
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state, connection } = await makeState();
    const callTool = vi.spyOn(connection.client, "callTool");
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
    vi.stubEnv("SSH_CONNECTION", "192.0.2.10 55555 127.0.0.1 22");
    const { state } = await makeState();

    const runtime = await maybeStartUiSession(state, APP_REQUEST);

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

    const runtime = await maybeStartUiSession(state, APP_REQUEST);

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

  it("scopes Glimpse windows per session so concurrent sessions do not clobber each other", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "glimpse");
    const { state: stateA } = await makeState();
    const { state: stateB } = await makeState();
    const windowA = { close: vi.fn<() => void>() };
    const windowB = { close: vi.fn<() => void>() };
    const windowB2 = { close: vi.fn<() => void>() };
    glimpseMocks.openGlimpseWindow
      .mockResolvedValueOnce(windowA)
      .mockResolvedValueOnce(windowB)
      .mockResolvedValueOnce(windowB2);

    const sessionA = await maybeStartUiSession(stateA, APP_REQUEST);
    const sessionB = await maybeStartUiSession(stateB, APP_REQUEST);
    assert.ok(sessionA && sessionB);
    expect(windowA.close).not.toHaveBeenCalled();
    expect(windowB.close).not.toHaveBeenCalled();

    // Replacing session B closes only session B's Glimpse window, never session A's.
    const sessionB2 = await maybeStartUiSession(stateB, { ...APP_REQUEST, toolName: "other" });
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
});

describe("MCP_UI_VIEWER=none, config precedence, and headless defaults", () => {
  it.each(["none", "off", "disabled"])("disables UI completely for %s", async (value) => {
    vi.stubEnv("MCP_UI_VIEWER", value);
    const { state, connection } = await makeState();
    const readResource = vi.spyOn(connection.client, "readResource");

    const runtime = await maybeStartUiSession(state, APP_REQUEST);

    expect(runtime).toBeNull();
    expect(state.uiServer).toBeNull();
    expect(readResource).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(glimpseMocks.isGlimpseAvailable).not.toHaveBeenCalled();
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();
    expect(state.ui.notify).not.toHaveBeenCalled();
  });

  it("omits UI session, notification, and footer in proxy and direct tool results", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "none");
    const { state, connection, host } = await makeState();
    const readResource = vi.spyOn(connection.client, "readResource");

    const proxyResult = await executeCall(state, {
      toolName: "mcp__demo__app",
      args: {},
      serverOverride: "demo",
    });
    const executeDirect = createDirectToolExecutor(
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
    const directResult = await executeDirect(
      "call-1",
      {},
      undefined,
      undefined,
      host.runner.createToolContext("call-1", state.owner.signal),
    );

    for (const result of [proxyResult, directResult]) {
      expect(textOf(result)).toBe("tool output");
      expect(result.details["uiOpen"]).toBeUndefined();
      expect(result.details["uiViewer"]).toBeUndefined();
      expect(result.details["uiUrl"]).toBeUndefined();
    }
    expect(state.uiServer).toBeNull();
    expect(readResource).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(state.ui.notify).not.toHaveBeenCalled();
  });

  it("disables UI silently via per-server uiViewer='none' without closing another open UI", async () => {
    const { state, connection } = await makeState();
    const readResource = vi.spyOn(connection.client, "readResource");
    const activeOther = await maybeStartUiSession(state, { ...APP_REQUEST, toolName: "other" });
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

  it("applies settings.uiViewer < per-server uiViewer < MCP_UI_VIEWER precedence", async () => {
    const { state } = await makeState();
    state.config.settings = { ...state.config.settings, uiViewer: "none" };

    expect(await maybeStartUiSession(state, APP_REQUEST)).toBeNull();
    expect(state.uiServer).toBeNull();
    expect(state.ui.notify).not.toHaveBeenCalled();

    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "browser" };
    const byServer = await maybeStartUiSession(state, APP_REQUEST);
    expect(byServer).toMatchObject({ viewer: "browser" });
    expect(state.openBrowser).toHaveBeenCalledTimes(1);
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();
    byServer?.close("test-cleanup");

    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "none" };
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const byEnv = await maybeStartUiSession(state, APP_REQUEST);
    expect(byEnv).toMatchObject({ viewer: "browser" });
    expect(state.openBrowser).toHaveBeenCalledTimes(2);
    byEnv?.close("test-cleanup");
  });

  it("skips UI by default in headless sessions and honors explicit browser overrides", async () => {
    const { state: headed, connection } = await makeState();
    const readResource = vi.spyOn(connection.client, "readResource");
    const state: McpExtensionState = { ...headed };
    delete state.ui;

    expect(await maybeStartUiSession(state, APP_REQUEST)).toBeNull();
    expect(state.uiServer).toBeNull();

    const result = await executeCall(state, {
      toolName: "mcp__demo__app",
      args: {},
      serverOverride: "demo",
    });
    expect(textOf(result)).toBe("tool output");
    expect(result.details["uiOpen"]).toBeUndefined();
    expect(readResource).not.toHaveBeenCalled();
    expect(headed.openBrowser).not.toHaveBeenCalled();
    expect(glimpseMocks.isGlimpseAvailable).not.toHaveBeenCalled();
    expect(glimpseMocks.openGlimpseWindow).not.toHaveBeenCalled();

    vi.stubEnv("MCP_UI_VIEWER", "auto");
    expect(await maybeStartUiSession(state, APP_REQUEST)).toBeNull();

    vi.stubEnv("MCP_UI_VIEWER", "");
    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "browser" };
    const byConfig = await maybeStartUiSession(state, APP_REQUEST);
    expect(byConfig).toMatchObject({ viewer: "browser" });
    expect(headed.openBrowser).toHaveBeenCalledTimes(1);
    byConfig?.close("test-cleanup");

    state.config.mcpServers["demo"] = { ...state.config.mcpServers["demo"], uiViewer: "auto" };
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const byEnv = await maybeStartUiSession(state, APP_REQUEST);
    expect(byEnv).toMatchObject({ viewer: "browser" });
    expect(headed.openBrowser).toHaveBeenCalledTimes(2);
    byEnv?.close("test-cleanup");
  });
});
