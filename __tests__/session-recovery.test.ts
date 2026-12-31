import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
  SdkError,
  SdkHttpError,
  SdkErrorCode,
  ProtocolError,
} from "@modelcontextprotocol/client";
import {
  SessionRecoveryAuthRequiredError,
  isTerminatedSession,
  withSessionRecovery,
} from "../session-recovery.ts";
import { McpServerManager, type ServerConnection } from "../server-manager.ts";
import type { McpConfig } from "../types.ts";
import { createTestState } from "./test-state.ts";

type RecoveryCall = (connection: ServerConnection) => Promise<string>;

function makeConnection(sessionId?: string): ServerConnection {
  return {
    client: new Client({ name: "recovery-policy", version: "1" }),
    transport: new StreamableHTTPClientTransport(
      new URL("https://example.test/mcp"),
      sessionId === undefined ? {} : { sessionId },
    ),
    definition: { url: "https://example.test/mcp" },
    tools: [],
    resources: [],
    prompts: [],
    lastUsedAt: Date.now(),
    status: "connected",
  };
}

function httpError(status: number, message: string) {
  return new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, message, { status });
}

function protocolBody(message: string): string {
  return `Error POSTing to endpoint: ${JSON.stringify({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  })}`;
}

describe("session expiry classification", () => {
  it.each([
    { label: "HTTP session not found", error: httpError(404, "Session not found") },
    {
      label: "protocol not initialized",
      error: new ProtocolError(-32000, "Server not initialized"),
    },
    {
      label: "SDK bad-request protocol error",
      error: new ProtocolError(-32000, "Bad Request: Server not initialized"),
    },
    {
      label: "SDK bad-request HTTP error body",
      error: httpError(400, protocolBody("Bad Request: Server not initialized")),
    },
  ])("treats $label as expiry only for an existing session", ({ error }) => {
    expect(isTerminatedSession(error, true)).toBe(true);
    expect(isTerminatedSession(error, false)).toBe(false);
  });

  it.each([
    {
      label: "missing session header",
      error: httpError(400, protocolBody("Bad Request: Mcp-Session-Id header is required")),
    },
    { label: "unrelated protocol error", error: new ProtocolError(-32000, "Connection closed") },
    { label: "wrong error code", error: new ProtocolError(-32603, "Server not initialized") },
    { label: "ambiguous bad request", error: httpError(400, "Bad request") },
    {
      label: "plain protocol-like error",
      error: new Error("MCP error -32000: Bad Request: Server not initialized"),
    },
    {
      label: "plain HTTP-like error",
      error: new Error("Streamable HTTP error: 404 session not found"),
    },
    { label: "cancellation", error: new DOMException("The operation was aborted", "AbortError") },
    { label: "non-error", error: "boom" },
    { label: "missing error", error: undefined },
  ])("does not treat $label as expiry", ({ error }) => {
    expect(isTerminatedSession(error, true)).toBe(false);
  });
});

describe("withSessionRecovery", () => {
  function makeManager(overrides: {
    getConnection: McpServerManager["getConnection"];
    reconnect: McpServerManager["reconnect"];
  }) {
    const manager = new McpServerManager();
    const current = vi.spyOn(manager, "getConnection").mockImplementation(overrides.getConnection);
    const reconnect = vi.spyOn(manager, "reconnect").mockImplementation(async (...args) => {
      const fresh = await overrides.reconnect(...args);
      current.mockReturnValue(fresh);
      return fresh;
    });
    return { manager, reconnect, current };
  }

  const config: McpConfig = {
    mcpServers: { demo: { url: "https://example.test/mcp" } },
  };

  it("does not replay SDK2 ConnectionClosed while a sibling is recovering", async () => {
    const stale = makeConnection("session-1");
    const fresh = makeConnection("session-2");
    const replacement = Promise.withResolvers<ServerConnection>();
    const { manager, reconnect } = makeManager({
      getConnection: () => stale,
      reconnect: () => replacement.promise,
    });
    const siblingFailure = Promise.withResolvers<string>();
    const siblingFn = vi
      .fn<RecoveryCall>()
      .mockImplementationOnce(() => siblingFailure.promise)
      .mockResolvedValue("unsafe replay");
    const sibling = withSessionRecovery({ manager, config }, "demo", siblingFn);
    const closed = new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed");
    const siblingResult = Promise.allSettled([sibling]);
    const rejectedFn = vi
      .fn<RecoveryCall>()
      .mockRejectedValueOnce(
        new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Session not found", {
          status: 404,
        }),
      )
      .mockResolvedValueOnce("recovered");
    const rejected = withSessionRecovery({ manager, config }, "demo", rejectedFn);
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1));
    siblingFailure.reject(closed);
    replacement.resolve(fresh);
    const [siblingOutcome] = await siblingResult;
    assert(siblingOutcome.status === "rejected");
    expect(siblingOutcome.reason).toBe(closed);
    expect(await rejected).toBe("recovered");
    expect(siblingFn).toHaveBeenCalledTimes(1);
    expect(rejectedFn).toHaveBeenCalledTimes(2);
  });

  it("lets an auth callback replace a needs-auth reconnect before retrying", async () => {
    const stale = makeConnection("session-1");
    const needsAuth: ServerConnection = { ...makeConnection("session-2"), status: "needs-auth" };
    const authed = makeConnection("session-3");
    const { manager, current } = makeManager({
      getConnection: () => stale,
      reconnect: async () => needsAuth,
    });
    const onNeedsAuth = vi.fn<() => Promise<ServerConnection>>(async () => {
      current.mockReturnValue(authed);
      return authed;
    });

    const fn = vi.fn<RecoveryCall>(async (conn) => {
      if (conn === stale) {
        throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Session not found", {
          status: 404,
        });
      }
      return conn === authed ? "ok" : "wrong-connection";
    });

    const result = await withSessionRecovery({ manager, config, onNeedsAuth }, "demo", fn);

    expect(result).toBe("ok");
    expect(onNeedsAuth).toHaveBeenCalledWith("demo", undefined);
    expect(fn).toHaveBeenNthCalledWith(2, authed);
  });

  it("uses a concurrent live replacement when authorization returns a superseded connection", async () => {
    const stale = makeConnection("session-1");
    const authed = makeConnection("session-2");
    const replacement = makeConnection("session-3");
    replacement.tools.push({ name: "winner", inputSchema: { type: "object" } });
    const { manager, current } = makeManager({
      getConnection: () => stale,
      reconnect: async () => ({ ...makeConnection(), status: "needs-auth" }),
    });
    const state = createTestState({ manager, config });
    onTestFinished(async () => state.owner.stop());
    const onNeedsAuth = async () => {
      current.mockReturnValue(replacement);
      return authed;
    };
    const fn = vi
      .fn<RecoveryCall>()
      .mockRejectedValueOnce(new ProtocolError(-32000, "Server not initialized"))
      .mockResolvedValueOnce("recovered");
    await expect(
      withSessionRecovery({ manager, state, config, onNeedsAuth }, "demo", fn),
    ).resolves.toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, replacement);
    expect(state.toolMetadata.get("demo")?.[0]?.originalName).toBe("winner");
  });

  it("reports auth required when reconnect cannot produce a connected session", async () => {
    const stale = makeConnection("session-1");
    const needsAuth: ServerConnection = { ...makeConnection("session-2"), status: "needs-auth" };
    const { manager } = makeManager({
      getConnection: () => stale,
      reconnect: async () => needsAuth,
    });
    const fn = vi.fn<RecoveryCall>(async () => {
      throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Session not found", {
        status: 404,
      });
    });

    await expect(withSessionRecovery({ manager, config }, "demo", fn)).rejects.toBeInstanceOf(
      SessionRecoveryAuthRequiredError,
    );
  });

  it("does not reconnect after the caller aborts", async () => {
    const stale = makeConnection("session-1");
    const reason = new Error("stop");
    const controller = new AbortController();
    const { manager, reconnect } = makeManager({
      getConnection: () => stale,
      reconnect: async () => makeConnection("session-2"),
    });
    const fn = vi.fn<RecoveryCall>(async () => {
      controller.abort(reason);
      throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Session not found", {
        status: 404,
      });
    });

    await expect(
      withSessionRecovery({ manager, config, signal: controller.signal }, "demo", fn),
    ).rejects.toBe(reason);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it.each([
    { label: "protocol error", failure: () => new ProtocolError(-32000, "Server not initialized") },
    { label: "HTTP 404", failure: () => httpError(404, "Session not found") },
  ])("propagates the second $label without further retry", async ({ failure }) => {
    const stale = makeConnection("session-1");
    const fresh = makeConnection("session-2");
    const { manager, reconnect } = makeManager({
      getConnection: () => stale,
      reconnect: async () => fresh,
    });
    const retryError = failure();
    const operation = vi
      .fn<RecoveryCall>()
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(retryError);
    await expect(withSessionRecovery({ manager, config }, "demo", operation)).rejects.toBe(
      retryError,
    );
    expect(operation.mock.calls).toEqual([[stale], [fresh]]);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("does not recover a resolved tool-result error (isError content is not a thrown error)", async () => {
    const connection = makeConnection("session-1");
    const { manager, reconnect } = makeManager({
      getConnection: () => connection,
      reconnect: async () => connection,
    });
    const fn = vi.fn<() => Promise<{ isError: boolean; content: unknown[] }>>(async () => ({
      isError: true,
      content: [],
    }));

    const result = await withSessionRecovery({ manager, config }, "demo", fn);

    expect(result).toEqual({ isError: true, content: [] });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("rethrows the original error when the server was removed from config before reconnecting", async () => {
    const connection = makeConnection("session-1");
    const { manager, reconnect } = makeManager({
      getConnection: () => connection,
      reconnect: async () => connection,
    });
    const err = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Session not found", {
      status: 404,
    });
    const fn = vi.fn<RecoveryCall>().mockRejectedValue(err);
    const emptyConfig: McpConfig = { mcpServers: {} };

    await expect(withSessionRecovery({ manager, config: emptyConfig }, "demo", fn)).rejects.toBe(
      err,
    );
    expect(fn).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
  });
});
