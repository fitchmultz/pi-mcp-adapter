import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as authFlow from "../mcp-auth-flow.ts";
import type { McpAdapterHost } from "../host-contract.ts";
import { executeGateway } from "../host-gateway.ts";
import { attemptAutoAuth, executeAuthComplete, executeAuthStart } from "../proxy-auth.ts";
import { prepareMcpConnection } from "../proxy-connection.ts";
import type { McpExtensionState } from "../state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import { firstText, proxyRuntimeConnection, proxyRuntimeState } from "./fixtures/proxy-runtime.ts";

const oauthDefinition = {
  url: "https://example.test/mcp",
  auth: "oauth" as const,
  oauth: { grantType: "client_credentials" as const },
};

function oauthState(): McpExtensionState {
  return createTestState({
    config: { mcpServers: { demo: oauthDefinition }, settings: { autoAuth: true } },
  });
}

async function manualAuthState() {
  const host = await createTestExtensionContext();
  onTestFinished(() => host.dispose());
  const state = createTestState({
    config: {
      settings: {},
      mcpServers: {
        demo: { url: "https://api.example.com/mcp", auth: "oauth" },
        bearer: { url: "https://api.example.com/mcp", auth: "bearer" },
      },
    },
    ui: host.context.ui,
    failureTracker: new Map([["demo", Date.now()]]),
    failureMessages: new Map([["demo", "stale failure"]]),
  });
  const definition = state.config.mcpServers["demo"];
  assert.ok(definition);
  const connection = await proxyRuntimeConnection(definition);
  vi.spyOn(state.manager, "getConnection").mockReturnValue(connection);
  return { state, connection, host };
}

async function gateway(state: McpExtensionState) {
  const host = await createTestExtensionContext();
  onTestFinished(() => host.dispose());
  const adapter: McpAdapterHost = {
    state,
    owner: state.owner,
    initPromise: null,
    config: state.config,
    configPath: undefined,
    programmaticConfig: true,
    directToolsFrozen: false,
    syncToolSurface: vi.fn<() => void>(),
    applyDirectToolConfigChanges: () => undefined,
    setServerDisabled: async () => ({ applied: false }),
    syncWorkingDirectory: vi.fn<McpAdapterHost["syncWorkingDirectory"]>(async (ctx) => ctx),
    ensureCommandState: async () => state,
    getToolState: async () => state,
  };
  return (params: Record<string, unknown>) =>
    executeGateway(host.api, adapter, {}, [
      "auth-gateway",
      params,
      undefined,
      undefined,
      host.runner.createToolContext("auth-gateway", undefined),
    ]);
}

async function oauthRecoveryFixture() {
  const { state, connection } = await proxyRuntimeState();
  state.config.mcpServers["demo"] = oauthDefinition;
  state.config.settings = { autoAuth: true };
  const prepared = await prepareMcpConnection(state, "demo");
  assert.ok(prepared.connection);
  vi.spyOn(authFlow, "authenticate").mockResolvedValue("authenticated");
  return { state, connection, recover: prepared.recoverAuthConnection };
}

beforeAll(() => {
  initTheme();
});
afterEach(() => vi.restoreAllMocks());

describe("manual OAuth proxy actions", () => {
  it("returns copyable instructions and authorization URL", async () => {
    const startAuth = vi.spyOn(authFlow, "startAuth").mockResolvedValue({
      authorizationUrl:
        "https://auth.example.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A19876%2Fcallback",
    });
    const { state } = await manualAuthState();

    const result = await executeAuthStart(state, "demo");

    expect(startAuth).toHaveBeenCalledWith(
      "demo",
      "https://api.example.com/mcp",
      state.config.mcpServers["demo"],
      { runtime: state.oauthRuntime, signal: state.owner.signal },
    );
    expect(firstText(result)).toContain("Open this URL in your local browser");
    expect(firstText(result)).toContain("https://auth.example.com/authorize");
    expect(firstText(result)).toContain('mcp({ action: "auth-complete", server: "demo" })');
    expect(firstText(result)).toContain('args: { redirectUrl: "PASTE_REDIRECT_URL_HERE" }');
    expect(firstText(result)).toContain('args: { code: "PASTE_CODE_HERE" }');
    expect(result.details).toMatchObject({ mode: "auth-start", server: "demo" });
  });

  it("rejects auth-start for non-OAuth servers", async () => {
    const startAuth = vi.spyOn(authFlow, "startAuth");
    const { state } = await manualAuthState();

    const result = await executeAuthStart(state, "bearer");

    expect(startAuth).not.toHaveBeenCalled();
    expect(firstText(result)).toContain("not configured for OAuth");
    expect(result.details).toMatchObject({ error: "oauth_not_supported" });
  });

  it("completes auth from a copied redirect URL, retires the captured connection, and updates status", async () => {
    const complete = vi.spyOn(authFlow, "completeAuthFromInput").mockResolvedValue("authenticated");
    const { state, connection, host } = await manualAuthState();
    const retire = vi.spyOn(state.manager, "retire").mockImplementation(() => {});
    const close = vi.spyOn(state.manager, "close");
    const setStatus = vi.spyOn(host.context.ui, "setStatus");

    const result = await executeAuthComplete(
      state,
      "demo",
      "http://localhost:19876/callback?code=abc&state=state",
    );

    expect(complete).toHaveBeenCalledWith(
      "demo",
      "http://localhost:19876/callback?code=abc&state=state",
      { runtime: state.oauthRuntime, signal: state.owner.signal },
    );
    expect(retire).toHaveBeenCalledWith("demo", connection);
    expect(close).not.toHaveBeenCalled();
    expect(state.failureTracker.has("demo")).toBe(false);
    expect(state.failureMessages.has("demo")).toBe(false);
    expect(setStatus).toHaveBeenCalledWith("mcp", expect.stringContaining("MCP 0/2"));
    expect(firstText(result)).toContain("OAuth authentication successful");
    expect(result.details).toMatchObject({
      mode: "auth-complete",
      server: "demo",
      authenticated: true,
    });
  });

  it("uses callback mode in gateway auth-complete only when no own auth input key is present", async () => {
    const complete = vi.spyOn(authFlow, "completeAuthFromInput").mockResolvedValue("authenticated");
    const run = await gateway(oauthState());
    const base = { action: "auth-complete", server: "demo" };
    for (const input of [
      { redirectUrl: null },
      { code: null, input: "spare" },
      { input: null },
      { code: 42 },
      { input: " " },
    ]) {
      await expect(run({ ...base, args: input })).rejects.toThrow("non-empty");
    }
    expect(complete).not.toHaveBeenCalled();

    const inherited = {};
    Object.setPrototypeOf(inherited, { code: "inherited" });
    for (const input of [{}, "{}", inherited]) {
      expect((await run({ ...base, args: input })).details["authenticated"]).toBe(true);
    }
    expect(complete.mock.calls.map(([, input]) => input)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    await run({ ...base, args: { code: "explicit" } });
    expect(complete.mock.calls.at(-1)?.[1]).toBe("explicit");
  });

  it.each(["start", "complete"] as const)(
    "rethrows abort from manual auth %s without reporting an OAuth failure",
    async (mode) => {
      const state = oauthState();
      const controller = new AbortController();
      const reason = new Error("caller cancelled manual auth");
      const fail = async () => {
        controller.abort(reason);
        throw reason;
      };
      const start = vi.spyOn(authFlow, "startAuth").mockImplementation(fail);
      const complete = vi.spyOn(authFlow, "completeAuthFromInput").mockImplementation(fail);
      const invoke = () =>
        mode === "start"
          ? executeAuthStart(state, "demo", controller.signal)
          : executeAuthComplete(state, "demo", undefined, controller.signal);
      await expect(invoke()).rejects.toBe(reason);
      await expect(invoke()).rejects.toBe(reason);
      expect(start.mock.calls.length + complete.mock.calls.length).toBe(1);
    },
  );
});

describe("auto-auth cancellation and post-auth recovery races", () => {
  it("shares an in-flight auto-auth across waiters and aborts only when all waiters cancel", async () => {
    const state = oauthState();
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const completed = Promise.withResolvers<"authenticated">();
    onTestFinished(() => completed.resolve("authenticated"));
    const authenticate = vi
      .spyOn(authFlow, "authenticate")
      .mockImplementation(async (_name, _url, _def, { signal }) => {
        started.resolve(signal);
        await completed.promise;
        signal?.throwIfAborted();
        return "authenticated";
      });
    const first = new AbortController();
    const second = new AbortController();
    const firstResult = Promise.allSettled([attemptAutoAuth(state, "demo", first.signal)]);
    const signal = await started.promise;
    const secondResult = Promise.allSettled([attemptAutoAuth(state, "demo", second.signal)]);
    const failure = new Error("first waiter cancelled");
    first.abort(failure);
    await Promise.resolve();
    expect(await firstResult).toEqual([{ status: "rejected", reason: failure }]);
    expect(signal?.aborted).toBe(false);
    completed.resolve("authenticated");
    expect(await secondResult).toEqual([{ status: "fulfilled", value: { status: "success" } }]);
    expect(authenticate).toHaveBeenCalledOnce();

    const singleStarted = Promise.withResolvers<AbortSignal | undefined>();
    const singleCompleted = Promise.withResolvers<"authenticated">();
    onTestFinished(() => singleCompleted.resolve("authenticated"));
    authenticate.mockImplementationOnce((_name, _url, _definition, { signal: flowSignal }) => {
      singleStarted.resolve(flowSignal);
      return singleCompleted.promise;
    });
    const caller = new AbortController();
    const singleResult = Promise.allSettled([attemptAutoAuth(oauthState(), "demo", caller.signal)]);
    const authSignal = await singleStarted.promise;
    const reason = new Error("only OAuth waiter cancelled");
    caller.abort(reason);
    expect(await singleResult).toEqual([{ status: "rejected", reason }]);
    assert.ok(authSignal);
    expect(authSignal.aborted).toBe(true);
    expect(authSignal.reason).toBe(reason);
  });

  it("connects once after recovery authenticates without a current connection", async () => {
    const { state, connection, recover } = await oauthRecoveryFixture();
    const current = vi.spyOn(state.manager, "getConnection").mockReturnValue(undefined);
    const connect = vi.spyOn(state.manager, "connect").mockImplementation(async () => {
      current.mockReturnValue(connection);
      return connection;
    });
    await expect(recover("demo")).resolves.toBe(connection);
    expect(connect).toHaveBeenCalledOnce();
  });

  it.each(["replaced", "closed", "disabled"] as const)(
    "does not accept a %s connection after a post-auth lazy connect",
    async (outcome) => {
      const { state, connection, recover } = await oauthRecoveryFixture();
      const current = vi.spyOn(state.manager, "getConnection").mockReturnValue(undefined);
      const fresh =
        outcome === "closed" ? { ...connection, status: "closed" as const } : connection;
      if (outcome === "disabled") {
        state.onToolMetadataUpdated = () => {
          state.config.mcpServers["demo"] = { ...oauthDefinition, disabled: true };
        };
      }
      const connect = vi.spyOn(state.manager, "connect").mockImplementation(async () => {
        current.mockReturnValue(outcome === "replaced" ? { ...fresh } : fresh);
        return fresh;
      });
      await expect(recover("demo")).resolves.toBeUndefined();
      expect(connect).toHaveBeenCalledOnce();
    },
  );

  it("rethrows cancellation during a post-auth lazy connect", async () => {
    const { state, connection, recover } = await oauthRecoveryFixture();
    const current = vi.spyOn(state.manager, "getConnection").mockReturnValue(undefined);
    const caller = new AbortController();
    const reason = new Error("cancelled during the OAuth reconnect");
    vi.spyOn(state.manager, "connect").mockImplementation(async () => {
      caller.abort(reason);
      current.mockReturnValue(connection);
      return connection;
    });
    await expect(recover("demo", caller.signal)).rejects.toBe(reason);
  });

  it("does not reconnect twice when recovery's replacement is already closed", async () => {
    const { state, connection, recover } = await oauthRecoveryFixture();
    const needsAuth = { ...connection, status: "needs-auth" as const };
    const closed = { ...connection, status: "closed" as const };
    const current = vi.spyOn(state.manager, "getConnection").mockReturnValue(needsAuth);
    vi.spyOn(state.manager, "hasFreshOAuthCredentials").mockResolvedValue(false);
    vi.spyOn(state.manager, "reconnect").mockImplementation(async () => {
      current.mockReturnValue(closed);
      return closed;
    });
    const connect = vi.spyOn(state.manager, "connect").mockResolvedValue(closed);
    await expect(
      recover("demo", undefined, {
        connection: needsAuth,
        error: new Error("Authentication required"),
      }),
    ).resolves.toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(["connected", "needs-auth"] as const)(
    "does not return a %s replacement if the server was disabled during reconnect",
    async (status) => {
      const { state, connection, recover } = await oauthRecoveryFixture();
      const current = vi
        .spyOn(state.manager, "getConnection")
        .mockReturnValue({ ...connection, status: "needs-auth" });
      vi.spyOn(state.manager, "hasFreshOAuthCredentials").mockResolvedValue(false);
      const replacement = { ...connection, status };
      const reconnect = vi.spyOn(state.manager, "reconnect").mockImplementation(async () => {
        state.config.mcpServers["demo"] = { ...oauthDefinition, disabled: true };
        current.mockReturnValue(replacement);
        return replacement;
      });
      await expect(recover("demo")).resolves.toBeUndefined();
      expect(reconnect).toHaveBeenCalledOnce();
    },
  );
});
