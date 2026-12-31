import assert from "node:assert/strict";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { ElicitResultSchema } from "@modelcontextprotocol/core";
import { expect, it, vi } from "vitest";
import { executeCall } from "../../proxy-modes.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { elicitationRequest, samplingRequest } from "./fixtures/callback-http.ts";
import { callbackHost, callbackRuntime, samplingResponse } from "./fixtures/callback-lifetime.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";

vi.mock("open", () => ({
  default: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

it.each(["sampling", "elicitation"] as const)(
  "owns real inbound %s promises with default TUI features without replaying answered requests",
  async (kind) => {
    const t = await connectionTestContext();
    const f = await t.wire({ inbound: true });
    const h = await callbackHost(t);
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    if (kind === "sampling") {
      h.ui.confirm.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return true;
      });
    } else {
      h.ui.select.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return "Continue";
      });
    }
    const state = await callbackRuntime(t, f.config, h);
    t.defer(async () => gate.resolve());
    await expect.poll(f.streamReady).toBe(true);
    expect(f.clientCapabilities()).toMatchObject({
      sampling: {},
      elicitation: { form: {}, url: {} },
    });
    const request = f.callback(
      kind === "sampling" ? "sampling/createMessage" : "elicitation/create",
      kind === "sampling" ? samplingRequest : elicitationRequest,
    );
    await entered.promise;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 1000);
    expect(state.manager.isIdle(f.name, 1)).toBe(false);
    clock.mockRestore();
    gate.resolve();
    expect(await request.response).not.toHaveProperty("error");
    await requireValue(state.manager.getConnection(f.name)).client.callTool({
      name: "echo",
      arguments: {},
    });
    const before = f.calls();
    await state.owner.stop();
    const restored = await callbackRuntime(t, f.config, await callbackHost(t));
    expect(f.calls()).toBe(before); // ordinary startup discovery, never replay the old tool/callback
    await requireValue(restored.manager.getConnection(f.name)).client.callTool({
      name: "echo",
      arguments: {},
    });
    expect(f.calls()).toBe(before + 1);
  },
);

it("keeps the SDK's callback reply HTTP send owned after the handler itself has returned", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ inbound: true });
  const state = await callbackRuntime(t, f.config);
  await expect.poll(f.streamReady).toBe(true);
  f.delay("callback-reply");
  const request = f.callback("elicitation/create", elicitationRequest);
  const reply = await request.response;
  assert.ok("result" in reply);
  expect(ElicitResultSchema.parse(reply.result).action).toBe("accept");
  expect(f.started()).toBe(true);
  // The form is answered and its promise is done, but the native reply's HTTP/auth work is not.
  const closed = vi.fn<() => void>();
  const closing = state.manager.close(f.name).then(closed);
  await nextImmediate();
  expect(closed).not.toHaveBeenCalled();
  f.release();
  await closing;
});

it("stops the runtime while an elicitation dialog is still open", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ inbound: true });
  const h = await callbackHost(t);
  let dismissed = false;
  // Mirror Pi's dialog behavior: an aborted dialog signal resolves the dialog as dismissed.
  h.ui.select.mockImplementation(async (_title, _choices, opts) => {
    const signal = opts?.signal;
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
  });
  const state = await callbackRuntime(t, f.config, h);
  await expect.poll(f.streamReady).toBe(true);
  const request = f.callback("elicitation/create", elicitationRequest);
  await expect.poll(() => h.ui.select.mock.calls.length).toBeGreaterThan(0);
  // Session shutdown must settle the dialog and drain the callback without waiting for
  // an answer that can no longer be delivered.
  await state.owner.stop("session shutdown");
  expect(dismissed).toBe(true);
  request.cancel();
});

it.each(["sampling", "elicitation"] as const)(
  "does not lose a cancelled %s callback tail on transport close",
  async function retainsCancelledCallbackTail(kind) {
    const t = await connectionTestContext();
    const f = await t.wire({ inbound: true });
    const h = await callbackHost(t);
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const state = await callbackRuntime(t, f.config, h);
    // Cleanup releases the real handler before owner.stop tries to drain it.
    t.defer(async () => gate.resolve());
    if (kind === "sampling") {
      h.complete.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return samplingResponse("SYNTHETIC-LATE");
      });
    } else {
      h.ui.select.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return "Decline";
      });
    }
    await expect.poll(f.streamReady).toBe(true);
    const request = f.callback(
      kind === "sampling" ? "sampling/createMessage" : "elicitation/create",
      kind === "sampling" ? samplingRequest : elicitationRequest,
    );
    await entered.promise;
    const transport = requireValue(state.manager.getConnection(f.name)).transport;
    const receive = transport.onmessage;
    let cancellationDispatched = false;
    transport.onmessage = (message, extra) => {
      receive?.(message, extra);
      if ("method" in message && message.method === "notifications/cancelled") {
        cancellationDispatched = true;
      }
    };
    request.cancel();
    await expect.poll(() => cancellationDispatched).toBe(true);
    // A real SDK roundtrip, not an arbitrary sleep, then checks the still-running handler.
    await requireValue(state.manager.getConnection(f.name)).client.callTool({
      name: "echo",
      arguments: {},
    });
    const closed = vi.fn<() => void>();
    const closing = state.manager.close(f.name).then(closed);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    gate.resolve();
    await closing;
  },
);

it.each(["sampling", "elicitation"] as const)(
  "owns a cancelled modern input-required %s handler beyond the tool's abortable facade",
  async (kind) => {
    const t = await connectionTestContext();
    const f = await t.wire({ input: kind });
    const h = await callbackHost(t);
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const state = await callbackRuntime(t, f.config, h);
    t.defer(async () => gate.resolve());
    if (kind === "sampling") {
      h.ui.confirm.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return true;
      });
    } else {
      h.ui.select.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return "Decline";
      });
    }
    const controller = new AbortController();
    const call = executeCall(state, {
      toolName: "echo",
      args: {},
      serverOverride: f.name,
      signal: controller.signal,
    });
    await entered.promise;
    controller.abort(new Error("synthetic modern cancellation"));
    expect((await call).details["error"]).toBe("aborted");
    gate.resolve();
    await state.manager.close(f.name);
    expect(f.calls()).toBe(1); // cancelled input continuation was not dispatched after the late answer
    f.finishInput();
    expect(
      (await executeCall(state, { toolName: "echo", args: {}, serverOverride: f.name })).details[
        "error"
      ],
    ).toBeUndefined();
    expect(f.calls()).toBe(2);
  },
);

it("clears completed URL IDs only after the last actual completion notification", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ inbound: true });
  const h = await callbackHost(t);
  h.ui.select.mockResolvedValue("Open");
  await callbackRuntime(t, f.config, h);
  await expect.poll(f.streamReady).toBe(true);
  for (const id of ["first", "second"]) {
    const request = f.callback("elicitation/create", {
      mode: "url",
      message: "Synthetic browser request",
      elicitationId: id,
      url: f.origin + "/continue",
    });
    const reply = await request.response;
    assert.ok("result" in reply);
    expect(ElicitResultSchema.parse(reply.result).action).toBe("accept");
  }
  f.notify("notifications/elicitation/complete", { elicitationId: "unknown" });
  f.notify("notifications/elicitation/complete", { elicitationId: "first" });
  await expect
    .poll(() => h.ui.notify.mock.calls.filter(([text]) => text.includes("completed")).length)
    .toBe(1);
  f.notify("notifications/elicitation/complete", { elicitationId: "first" });
  f.notify("notifications/elicitation/complete", { elicitationId: "second" });
  await expect
    .poll(() => h.ui.notify.mock.calls.filter(([text]) => text.includes("completed")).length)
    .toBe(2);
});
