import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActivationFixture } from "./fixtures/strict-activation-boundaries.ts";
import { McpHostRuntime } from "../host-runtime.ts";
import { bootstrapDirectTools, connectStartupServers } from "../init-startup.ts";
import { McpServerManager } from "../server-manager.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

let host: Awaited<ReturnType<typeof createActivationFixture>>;
beforeEach(async () => {
  host = await createActivationFixture();
});
afterEach(async () => {
  await host.dispose();
  vi.useRealTimers();
});

describe("initializeMcp vs. a ctx invalidated mid-connect", () => {
  it("does not publish a lazy pin timeout when the owner stops at the deadline", async () => {
    const wire = await host.wire({ legacy: true });
    wire.delay("initialize");
    const state = host.state({ config: { mcpServers: { cold: wire.definition } } });
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const pending = bootstrapDirectTools(state, ["cold"], {
      runtime: state.owner.signal,
      initial: undefined,
      isCurrent: state.owner.isActive,
    });
    const outcome = Promise.allSettled([pending]);
    try {
      await expect.poll(wire.started).toBe(true);
      deadline.abort();
      await state.owner.stop("session replaced");
      expect(await outcome).toMatchObject([
        { status: "rejected", reason: { message: "session replaced" } },
      ]);
      expect(state.failureMessages.size).toBe(0);
      expect(state.failureTracker.size).toBe(0);
    } finally {
      wire.release();
    }
  });

  it("joins every eager handshake's cancellation cleanup before rejecting startup", async () => {
    const wire = await host.wire({ legacy: true });
    wire.delay("initialize");
    const state = host.state({
      config: { mcpServers: { first: wire.definition, last: wire.definition } },
    });
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const connect = state.manager.connect.bind(state.manager);
    const unwinding = new Set<string>();
    vi.spyOn(state.manager, "connect").mockImplementation(async (name, definition, signal) => {
      try {
        return await connect(name, definition, signal);
      } finally {
        unwinding.add(name);
        if (name === "last") {
          await release.promise;
        }
      }
    });
    const settled = vi.fn<() => void>();
    const startup = connectStartupServers(state, Object.entries(state.config.mcpServers), {
      runtime: state.owner.signal,
      initial: undefined,
      isCurrent: state.owner.isActive,
    }).completion.finally(settled);
    const outcome = Promise.allSettled([startup]);
    try {
      await expect
        .poll(() => wire.methods.filter((method) => method === "initialize").length)
        .toBe(2);
      await state.owner.stop("session replaced");
      await expect.poll(() => unwinding.size).toBe(2);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      wire.release();
    }
    expect(await outcome).toMatchObject([
      { status: "rejected", reason: { message: "session replaced" } },
    ]);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "does not reject once the session is disposed mid-connect — it should abandon quietly",
      message: undefined,
    },
    {
      name: "does not read guarded ctx getters again after startup connects",
      message: "unexpected ui failure",
    },
  ])("$name", async ({ message }) => {
    const wire = await host.wire();
    wire.delay("tools/list");
    const pending = host.initialize({
      config: {
        mcpServers: { demo: { ...wire.definition, lifecycle: "eager" } },
        settings: {},
      },
    });
    // Invalidate the actual SDK context only after native discovery is in flight.
    // Both its standard stale diagnostic and a nonstandard UI failure must remain unread.
    await expect.poll(wire.started).toBe(true);
    host.runner.invalidate(message);
    expect(() => host.context.hasUI).toThrow(message ?? "stale");
    wire.release();

    await expect(pending).resolves.toMatchObject({
      toolMetadata: new Map([["demo", [expect.objectContaining({ originalName: "echo" })]]]),
    });
    expect(wire.methods).toContain("tools/list");
    expect(host.ui.notify).not.toHaveBeenCalled();
    const state = await pending;
    expect(state.owner.isActive()).toBe(false);
    expect(state.manager.getConnection("demo")).toBeUndefined();
  });

  it("shares first-use initialization and discards a live import after shutdown", async () => {
    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { lazy: { command: "unused" } } },
    });
    runtime.install();
    await host.runner.emit({ type: "session_start", reason: "startup" });
    expect(runtime.initPromise).toBeNull();
    expect(runtime.state).toBeNull();
    const first = runtime.getToolState();
    const opening = requireValue(runtime.initPromise);
    const second = runtime.ensureCommandState(runtime.owner, host.context);
    expect(runtime.initPromise).toBe(opening);
    const state = await first;
    expect(await second).toBe(state);
    expect(runtime.state).toBe(state);
    expect(runtime.initPromise).toBeNull();
    await host.runner.emit({ type: "session_start", reason: "new" });
    const owner = requireValue(runtime.owner);
    const stale = runtime.getToolState().catch((error: unknown) => error);
    await owner.stop("session ended during live import");
    expect(await stale).toBeInstanceOf(Error);
    expect(runtime.state).toBeNull();
  });

  it("abandons /mcp status blocked on previous-session cleanup before discovery starts", async () => {
    const runtime = new McpHostRuntime(host.api, { config: { mcpServers: {} } });
    runtime.install();
    await host.runner.emit({ type: "session_start", reason: "startup" });
    const previous = requireValue(runtime.owner);
    const cleanup = Promise.withResolvers<undefined>();
    previous.addCleanup(() => cleanup.promise);
    const replacement = host.runner.emit({ type: "session_start", reason: "new" });
    await expect.poll(() => previous.signal.aborted).toBe(true);
    const owner = requireValue(runtime.owner);
    const waiting = vi.spyOn(runtime, "syncWorkingDirectory");
    const command = requireValue(host.runner.getCommand("mcp")).handler(
      "status",
      host.runner.createCommandContext(),
    );
    try {
      await expect.poll(() => waiting.mock.calls.length).toBe(1);
      expect(owner.isActive()).toBe(true);
      expect(runtime.initPromise).toBeNull();
      host.runner.invalidate();
    } finally {
      cleanup.resolve(undefined);
    }
    await Promise.all([replacement, command]);
    expect(owner.isActive()).toBe(false);
    expect(host.ui.notify).not.toHaveBeenCalled();
  });

  it("retires a pending direct-tool session without publishing tools or footer updates", async () => {
    const wire = await host.wire();
    wire.delay("tools/list");
    const runtime = new McpHostRuntime(host.api, {
      config: {
        mcpServers: { demo: { ...wire.definition, directTools: true } },
        settings: { mcpFooterStatus: "off" },
      },
    });
    runtime.install();
    const onError = vi.fn<Parameters<typeof host.runner.onError>[0]>();
    host.runner.onError(onError);
    const pending = host.runner.emit({ type: "session_start", reason: "startup" });
    await expect.poll(wire.started).toBe(true);
    const owner = requireValue(runtime.owner);
    const waiting = vi.spyOn(runtime, "ensureCommandState");
    const command = requireValue(host.runner.getCommand("mcp")).handler(
      "status",
      host.runner.createCommandContext(),
    );
    await expect.poll(() => waiting.mock.calls.length).toBe(1);
    const register = vi.spyOn(host.api, "registerTool");
    host.runner.invalidate("runner replaced");
    wire.release();
    await Promise.all([pending, command]);

    expect(onError).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(host.ui.notify).not.toHaveBeenCalled();
    expect(host.ui.setStatus).not.toHaveBeenCalled();
    expect(owner.isActive()).toBe(false);
    expect(runtime.state).toBeNull();
    expect(runtime.initPromise).toBeNull();
  });

  it("propagates the same UI failure from a live runner", async () => {
    const wire = await host.wire();
    const failure = new Error("unexpected ui failure");
    host.ui.notify.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(
      host.initialize({
        config: { mcpServers: { demo: { ...wire.definition, lifecycle: "eager" } } },
      }),
    ).rejects.toBe(failure);
  });
});

async function cancelledStartup() {
  const ready = await host.wire();
  const delayed = await host.wire();
  delayed.delay("tools/list");
  const controller = new AbortController();
  vi.spyOn(host.context, "signal", "get").mockReturnValue(controller.signal);
  const connects = vi.spyOn(McpServerManager.prototype, "connect");
  // Advance the session's health timer explicitly while leaving the wall clock real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const initialization = host.initialize({
      config: {
        mcpServers: {
          ready: { ...ready.definition, lifecycle: "eager" },
          delayed: { ...delayed.definition, lifecycle: "keep-alive" },
        },
        settings: {},
      },
    });
    await expect.poll(delayed.started).toBe(true);
    await requireValue(connects.mock.results[0]).value;
    controller.abort(new Error("agent turn cancelled"));
    delayed.release();
    const state = await initialization;
    return state;
  } finally {
    delayed.release();
  }
}

describe("startup cancelled by an agent turn", () => {
  it("preserves completed metadata", async () => {
    const state = await cancelledStartup();
    expect(state.owner.isActive()).toBe(true);
    expect(state.failureMessages.size).toBe(0);
    expect(state.toolMetadata.get("ready")).toEqual([
      expect.objectContaining({ originalName: "echo" }),
    ]);
  });

  it("preserves session health checks", async () => {
    const state = await cancelledStartup();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect.poll(() => state.manager.getConnection("delayed")?.status).toBe("connected");
    expect(state.toolMetadata.get("delayed")).toEqual([
      expect.objectContaining({ originalName: "echo" }),
    ]);
  });
});
