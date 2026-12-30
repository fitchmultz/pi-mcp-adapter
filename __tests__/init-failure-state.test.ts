import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearFailure,
  getFailureAgeSeconds,
  getFailureMessage,
  getFailureRemainingSeconds,
  lazyConnect,
  recordFailure,
} from "../init-status.ts";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import { createMcpStatusSnapshot, type McpStatusEventBus } from "../mcp-status.ts";
import { createTestState } from "./test-state.ts";
import { createActivationFixture } from "./fixtures/strict-activation-boundaries.ts";
import type { ServerConnection } from "../server-manager.ts";

describe("MCP failure state", () => {
  afterEach(() => vi.useRealTimers());

  it("bounds messages, expires backoff exponentially, and retains diagnostics until clearFailure", () => {
    vi.useFakeTimers();
    const emit = vi.fn<McpStatusEventBus["emit"]>();
    const state = createTestState({
      config: { mcpServers: { demo: { command: "node" } } },
      statusEvents: { emit },
    });

    // 1st failure: 2s backoff
    recordFailure(state, "demo", "x".repeat(100_000));
    expect(state.failureMessages.get("demo")).toHaveLength(8 * 1024);
    expect(getFailureAgeSeconds(state, "demo")).toBe(0);
    expect(getFailureRemainingSeconds(state, "demo")).toBe(2);
    expect(getFailureMessage(state, "demo")).toHaveLength(8 * 1024);
    expect(createMcpStatusSnapshot(state).servers[0]?.status).toBe("failed");

    vi.advanceTimersByTime(1_999);
    expect(state.failureTracker.has("demo")).toBe(true);
    expect(getFailureRemainingSeconds(state, "demo")).toBe(1);

    vi.advanceTimersByTime(1);
    expect(state.failureTracker.has("demo")).toBe(false);
    expect(getFailureAgeSeconds(state, "demo")).toBeNull();
    expect(getFailureRemainingSeconds(state, "demo")).toBeNull();
    // Diagnostic message survives backoff expiry until connect/reset.
    expect(state.failureMessages.get("demo")).toHaveLength(8 * 1024);
    expect(getFailureMessage(state, "demo")).toHaveLength(8 * 1024);
    expect(createMcpStatusSnapshot(state).servers[0]?.status).toBe("not-connected");
    expect(emit).toHaveBeenCalledTimes(1);

    // 2nd failure: 10s backoff
    recordFailure(state, "demo", "second failure");
    expect(getFailureRemainingSeconds(state, "demo")).toBe(10);
    vi.advanceTimersByTime(9_999);
    expect(state.failureTracker.has("demo")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(state.failureTracker.has("demo")).toBe(false);
    expect(getFailureMessage(state, "demo")).toBe("second failure");

    // 3rd failure: 30s backoff
    recordFailure(state, "demo", "third failure");
    expect(getFailureRemainingSeconds(state, "demo")).toBe(30);
    vi.advanceTimersByTime(30_000);
    expect(state.failureTracker.has("demo")).toBe(false);

    // 4th and 5th failures: capped at 60s
    recordFailure(state, "demo", "fourth failure");
    expect(getFailureRemainingSeconds(state, "demo")).toBe(60);
    vi.advanceTimersByTime(60_000);
    expect(state.failureTracker.has("demo")).toBe(false);

    recordFailure(state, "demo", "fifth failure");
    expect(getFailureRemainingSeconds(state, "demo")).toBe(60);

    // Reset clears both backoff and retained message, restarting at 2s.
    clearFailure(state, "demo");
    expect(state.failureTracker.has("demo")).toBe(false);
    expect(state.failureMessages.has("demo")).toBe(false);
    expect(getFailureMessage(state, "demo")).toBeNull();

    recordFailure(state, "demo", "fresh failure");
    expect(getFailureRemainingSeconds(state, "demo")).toBe(2);
  });

  it("clears a prior expiry timer when a failure recovers", () => {
    vi.useFakeTimers();
    const state = createTestState();

    recordFailure(state, "demo", "failed");
    clearFailure(state, "demo");
    vi.advanceTimersByTime(60_000);

    expect(state.failureTracker.size).toBe(0);
    expect(state.failureMessages.size).toBe(0);
  });

  it.each(["disabled", "disconnected", "aborted"] as const)(
    "does not publish a completed lazy connection after it is %s",
    async (change) => {
      const fixture = await createActivationFixture();
      onTestFinished(() => fixture.dispose());
      const wire = await fixture.wire();
      const state = fixture.state({ config: { mcpServers: { demo: wire.definition } } });
      const changed = vi.fn<() => void>();
      state.onToolMetadataUpdated = changed;
      const ready = Promise.withResolvers<ServerConnection>();
      const release = Promise.withResolvers<undefined>();
      const connect = state.manager.connect.bind(state.manager);
      vi.spyOn(state.manager, "connect").mockImplementationOnce(async (...args) => {
        const connection = await connect(...args);
        ready.resolve(connection);
        await release.promise;
        return connection;
      });
      const request = new AbortController();
      const pending = lazyConnect(state, "demo", request.signal);
      try {
        const connection = await Promise.race([ready.promise, pending]);
        expect(connection).toMatchObject({ status: "connected" });
        if (change === "disabled") {
          state.config.mcpServers["demo"] = { ...wire.definition, disabled: true };
        } else if (change === "disconnected") {
          await state.manager.close("demo");
        } else {
          request.abort();
        }
        release.resolve(undefined);
        await expect(pending).resolves.toBe(false);
        expect(changed).not.toHaveBeenCalled();
        expect(state.toolMetadata.has("demo")).toBe(false);
      } finally {
        release.resolve(undefined);
        await pending;
      }
    },
  );

  it.each(["removed", "disabled"] as const)(
    "does not record a lazy connection failure after %s",
    async (change) => {
      const state = createTestState({ config: { mcpServers: { demo: { command: "node" } } } });
      const pending = Promise.withResolvers<ServerConnection>();
      vi.spyOn(state.manager, "connect").mockReturnValueOnce(pending.promise);
      const connecting = lazyConnect(state, "demo");
      if (change === "removed") {
        state.config = { mcpServers: {} };
      } else {
        state.config.mcpServers["demo"] = { command: "node", disabled: true };
      }
      pending.reject(new Error("handshake ended"));
      await expect(connecting).resolves.toBe(false);
      expect(state.failureMessages.has("demo")).toBe(false);
      await state.owner.stop();
    },
  );

  it("does not publish failure expiry after the runtime owner stops", async () => {
    vi.useFakeTimers();
    const owner = createMcpRuntimeOwner();
    const emit = vi.fn<McpStatusEventBus["emit"]>();
    const state = createTestState({ owner, statusEvents: { emit } });

    recordFailure(state, "demo", "failed");
    await owner.stop("session shutdown");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);

    expect(emit).not.toHaveBeenCalled();
  });
});
