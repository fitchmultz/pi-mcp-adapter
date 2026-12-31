import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeUiMessages } from "../proxy-ui-messages.ts";
import { parseUiPromptHandoff } from "../types.ts";
import type { UiServerHandle } from "../ui-server-contracts.ts";
import { maybeStartUiSession, summarizeUiSessionResult } from "../ui-session.ts";
import { takeUiModelContextMessage } from "../ui-session-events.ts";
import { APP_REQUEST, makeState, textOf } from "./fixtures/ui-session-state.ts";

beforeEach(() => {
  vi.stubEnv("MCP_UI_VIEWER", "browser");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function postUi(handle: UiServerHandle, path: string, params: unknown) {
  const response = await fetch(`http://127.0.0.1:${handle.port}/proxy/ui/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: handle.sessionToken, params }),
  });
  const body: unknown = await response.json();
  return { status: response.status, body };
}

describe("UI session messages, context retention, and host errors", () => {
  describe("named handoff envelopes", () => {
    it("parses canonical intent-newline-json payloads", () => {
      const raw =
        'visualization_annotations_submitted\n{"visualizationId":"flow","annotations":[]}';
      expect(parseUiPromptHandoff(raw)).toEqual({
        intent: "visualization_annotations_submitted",
        params: { visualizationId: "flow", annotations: [] },
        raw,
      });
    });

    it.each([
      { label: "free-form prompt", prompt: "Please analyze this chart" },
      { label: "single-line intent and JSON", prompt: "visualization_annotations_submitted {}" },
    ])("ignores $label", ({ prompt }) => {
      expect(parseUiPromptHandoff(prompt)).toBeUndefined();
    });
  });

  it("rejects an authenticated message whose upload finishes after UI completion", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-ui-late-message-"));
    const { state } = await makeState();
    state.outputDirectory = root;
    const runtime = await maybeStartUiSession(state, APP_REQUEST);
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
    const { state } = await makeState();
    const runtime = await maybeStartUiSession(state, APP_REQUEST);
    assert.ok(runtime);
    const handle = state.uiServer;
    assert.ok(handle);

    expect(
      await postUi(handle, "message", {
        type: "intent",
        intent: "call_tool",
        params: { tool: "check_settings", isError: false },
      }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
    expect(
      await postUi(handle, "message", {
        type: "intent",
        intent: "refresh_ui",
        role: "user",
        content: [{ type: "text", text: "Not a chat request" }],
      }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
    expect(
      await postUi(handle, "context", { structuredContent: { selection: "previous" } }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
    expect(
      await postUi(handle, "context", { structuredContent: { selection: "current" } }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
    expect(state.sendMessage).not.toHaveBeenCalled();

    const prompt = 'inspect_selection\n{"format":"table"}';
    expect(
      await postUi(handle, "message", {
        role: "user",
        content: [{ type: "text", text: prompt }],
      }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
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

    expect(
      await postUi(handle, "context", { structuredContent: { selection: "cleared" } }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
    expect(await postUi(handle, "context", {})).toEqual({
      status: 200,
      body: { ok: true, result: {} },
    });
    expect(
      await postUi(handle, "message", {
        role: "user",
        content: [{ type: "text", text: "Show the chart" }],
      }),
    ).toEqual({ status: 200, body: { ok: true, result: {} } });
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

  it("retains pending modelContext across UI close until consumed, cleared, or superseded", async () => {
    const { state } = await makeState();
    const first = await maybeStartUiSession(state, APP_REQUEST);
    assert.ok(first && state.uiServer);

    expect(
      (await postUi(state.uiServer, "context", { structuredContent: { selection: "after-close" } }))
        .status,
    ).toBe(200);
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
    const second = await maybeStartUiSession(state, APP_REQUEST);
    assert.ok(second);
    expect(
      (await postUi(state.uiServer, "context", { structuredContent: { selection: "stale" } }))
        .status,
    ).toBe(200);
    second.close("done");
    expect(state.pendingUiModelContext).toBeDefined();

    const third = await maybeStartUiSession(state, { ...APP_REQUEST, toolName: "other" });
    assert.ok(third);
    expect(state.pendingUiModelContext).toBeUndefined();
    expect(takeUiModelContextMessage(state.uiServer, state.pendingUiModelContext)).toBeUndefined();

    // An empty context update clears pending context so nothing survives close.
    expect(
      (await postUi(state.uiServer, "context", { structuredContent: { selection: "will-clear" } }))
        .status,
    ).toBe(200);
    expect((await postUi(state.uiServer, "context", {})).status).toBe(200);
    third.close("done");
    expect(state.pendingUiModelContext).toBeUndefined();
  });

  it("surfaces host errors reported via /proxy/ui/error across opening and reused sessions", async () => {
    const { state } = await makeState();
    const runtime = await maybeStartUiSession(state, APP_REQUEST);
    assert.ok(runtime && state.uiServer);

    const response = await postUi(state.uiServer, "error", {
      message: "Failed to initialize AppBridge: Error: broken",
    });
    expect(response.status).toBe(200);
    expect(summarizeUiSessionResult(runtime)).toMatchObject({
      uiOpen: true,
      message: "Interactive UI reported an error: Failed to initialize AppBridge: Error: broken",
    });

    const reused = await maybeStartUiSession(state, { ...APP_REQUEST, toolArgs: { page: 2 } });
    assert.ok(reused);
    expect(reused.reused).toBe(true);
    expect(summarizeUiSessionResult(reused)).toMatchObject({
      uiOpen: true,
      message: "Interactive UI reported an error: Failed to initialize AppBridge: Error: broken",
    });
    runtime.close("test-cleanup");
  });
});
