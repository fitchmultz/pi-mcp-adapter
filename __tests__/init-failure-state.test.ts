import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearFailure,
  getFailureMessage,
  getFailureRemainingSeconds,
  lazyConnect,
  recordFailure,
} from "../init-status.ts";
import {
  createMcpStatusSnapshot,
  MCP_STATUS_EVENT,
  type McpStatusEventBus,
} from "../mcp-status.ts";
import { createTestState } from "./test-state.ts";
import { createActivationFixture } from "./fixtures/strict-activation-boundaries.ts";
import type { ServerConnection } from "../server-manager.ts";

describe("MCP failure state", () => {
  afterEach(() => vi.useRealTimers());

  it("bounds diagnostics, publishes backoff expiry, and resets after recovery", async () => {
    vi.useFakeTimers();
    const emit = vi.fn<McpStatusEventBus["emit"]>();
    const state = createTestState({
      config: { mcpServers: { demo: { command: "node" } } },
      statusEvents: { emit },
    });
    onTestFinished(() => state.owner.stop());

    const diagnostic = "x".repeat(100_000);
    for (const [index, seconds] of [2, 10, 30, 60, 60].entries()) {
      const message = index === 0 ? diagnostic : `failure ${index + 1}`;
      recordFailure(state, "demo", message);
      expect(getFailureRemainingSeconds(state, "demo")).toBe(seconds);
      vi.advanceTimersByTime(seconds * 1000 - 1);
      expect(createMcpStatusSnapshot(state).servers[0]?.status).toBe("failed");
      vi.advanceTimersByTime(1);

      expect(getFailureRemainingSeconds(state, "demo")).toBeNull();
      expect(getFailureMessage(state, "demo")).toBe(message.slice(0, 8 * 1024));
      expect(emit).toHaveBeenLastCalledWith(
        MCP_STATUS_EVENT,
        expect.objectContaining({
          servers: [expect.objectContaining({ status: "not-connected" })],
        }),
      );
    }
    expect(emit).toHaveBeenCalledTimes(5);

    recordFailure(state, "demo", "recovered before expiry");
    clearFailure(state, "demo");
    vi.advanceTimersByTime(60_000);
    expect(emit).toHaveBeenCalledTimes(5);
    expect(getFailureMessage(state, "demo")).toBeNull();

    recordFailure(state, "demo", "fresh failure");
    expect(getFailureRemainingSeconds(state, "demo")).toBe(2);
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
      onTestFinished(() => state.owner.stop());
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
      expect(getFailureMessage(state, "demo")).toBeNull();
    },
  );

  it("does not publish failure expiry after the runtime owner stops", async () => {
    vi.useFakeTimers();
    const emit = vi.fn<McpStatusEventBus["emit"]>();
    const state = createTestState({ statusEvents: { emit } });

    recordFailure(state, "demo", "failed");
    await state.owner.stop("session shutdown");
    vi.advanceTimersByTime(60_000);

    expect(emit).not.toHaveBeenCalled();
  });
});
