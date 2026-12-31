import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { UI_ABANDONED_GRACE_MS, UI_WATCHDOG_INTERVAL_MS } from "../ui-session-timing.ts";
import { UI_STREAM_STRUCTURED_CONTENT_KEY } from "../ui-stream-types.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { openUiEvents, openUiServer, postUi, sessionUrl } from "./ui-server.fixtures.ts";

function frame(streamId: string, sequence: number, frameType: "checkpoint" | "patch") {
  return {
    content: [],
    structuredContent: {
      [UI_STREAM_STRUCTURED_CONTENT_KEY]: {
        streamId,
        sequence,
        frameType,
        phase: "detail",
        status: "ok",
      },
    },
  };
}

describe("UI server SSE delivery and replay", () => {
  it("replays only events after the viewer's checkpoint", async () => {
    const handle = await openUiServer();
    const first = await openUiEvents(handle);
    const checkpoint = frame("stream-1", 0, "checkpoint");
    handle.sendResultPatch(checkpoint);
    const final = { content: [{ type: "text" as const, text: "final" }] };
    handle.sendToolResult(final);
    await expect
      .poll(() => first.events.map(({ name, data }) => ({ name, data })))
      .toEqual([
        { name: "result-patch", data: checkpoint },
        { name: "tool-result", data: final },
      ]);
    const cursor = first.events[0]?.id;
    assert(cursor !== undefined && cursor !== "");
    first.close();

    const replay = await openUiEvents(handle, { "Last-Event-ID": cursor });
    await expect
      .poll(() => replay.events.map(({ name, data }) => ({ name, data })))
      .toEqual([{ name: "tool-result", data: final }]);
  });

  it.each(["   ", "-1", "1.5", "1e2", "0x1", "99999999999999999999999", "2"])(
    "replays initial state for invalid or future Last-Event-ID %j",
    async (cursor) => {
      const handle = await openUiServer();
      handle.sendToolInput({ step: 1 });
      const { events } = await openUiEvents(handle, { "Last-Event-ID": cursor });
      await expect
        .poll(() => events)
        .toEqual([{ name: "tool-input", data: { arguments: { step: 1 } }, id: "1" }]);
    },
  );

  it("does not replay an earlier tool call's checkpoint to a lagging viewer after reuse", async () => {
    const handle = await openUiServer();
    handle.sendResultPatch(frame("call-1", 1, "patch"));
    handle.sendResultPatch(frame("call-1", 2, "checkpoint"));
    // Evict the viewer's cursor from the finite replay log.
    for (let sequence = 3; sequence <= 132; sequence += 1) {
      handle.sendResultPatch(frame("call-1", sequence, "patch"));
    }
    handle.beginReplayBoundary?.({ toolArgs: {}, streamHostContext: undefined });
    handle.sendResultPatch(frame("call-2", 1, "patch"));
    handle.sendResultPatch(frame("call-2", 2, "patch"));

    const { events } = await openUiEvents(handle, { "Last-Event-ID": "1" });
    const checkpoint = frame("call-2", 3, "checkpoint");
    handle.sendResultPatch(checkpoint);
    await expect
      .poll(() => events.map(({ name, data }) => ({ name, data })))
      .toEqual([{ name: "result-patch", data: checkpoint }]);
  });

  it("replays the initial result even when the tool completes before a viewer connects", async () => {
    const result = { content: [{ type: "text" as const, text: "initial" }] };
    const handle = await openUiServer({ initialResultPromise: Promise.resolve(result) });
    const { events } = await openUiEvents(handle);
    await expect
      .poll(() => events.find(({ name }) => name === "tool-result")?.data)
      .toEqual(result);
  });

  it("sends cancellation when the initial result fails", async () => {
    const initial = Promise.withResolvers<never>();
    const handle = await openUiServer({ initialResultPromise: initial.promise });
    const { events } = await openUiEvents(handle);
    initial.reject(new Error("Tool failed"));
    await expect
      .poll(() => events.find(({ name }) => name === "tool-cancelled")?.data)
      .toEqual({
        reason: "Tool failed",
      });
  });

  it.each([
    {
      requested: "fullscreen",
      available: ["inline", "fullscreen", "pip"] as const,
      mode: "fullscreen",
    },
    { requested: "pip", available: ["inline", "fullscreen", "pip"] as const, mode: "pip" },
    { requested: "fullscreen", available: ["inline"] as const, mode: "inline" },
  ])("reports display mode $mode to connected viewers", async ({ requested, available, mode }) => {
    const handle = await openUiServer({
      hostContext: { displayMode: "inline", availableDisplayModes: [...available] },
    });
    const { events } = await openUiEvents(handle);
    const res = await postUi(handle, "/proxy/ui/request-display-mode", { mode: requested });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, result: { mode } });
    await expect
      .poll(() => events.find(({ name }) => name === "host-context")?.data)
      .toEqual({
        displayMode: mode,
      });
  });
});

describe("UI server watchdog", () => {
  function useWatchdogClock(): void {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  it("only starts expiring an unopened session after its first viewer access", async () => {
    useWatchdogClock();
    const onComplete = vi.fn<(reason: string) => void>();
    const handle = await openUiServer({ onComplete });
    const grace = UI_ABANDONED_GRACE_MS + UI_WATCHDOG_INTERVAL_MS;
    vi.advanceTimersByTime(grace);
    expect(onComplete).not.toHaveBeenCalled();
    expect((await request(handle.url)).status).toBe(200);
    vi.advanceTimersByTime(grace);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("stale");
  });

  it("keeps a background tab alive with SSE connected, then expires after disconnect", async () => {
    useWatchdogClock();
    const onComplete = vi.fn<(reason: string) => void>();
    const handle = await openUiServer({ onComplete });
    const { close } = await openUiEvents(handle);
    vi.advanceTimersByTime(120_000);
    expect(onComplete).not.toHaveBeenCalled();
    expect((await request(sessionUrl(handle, "/health"))).status).toBe(200);

    close();
    await expect.poll(() => handle.getViewerConnectionState?.()).toBe("disconnected");
    vi.advanceTimersByTime(65_000);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("stale");
  });
});
