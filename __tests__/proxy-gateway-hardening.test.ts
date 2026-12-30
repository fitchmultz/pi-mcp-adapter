import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as authFlow from "../mcp-auth-flow.ts";
import type { McpAdapterHost } from "../host-contract.ts";
import { executeGateway } from "../host-gateway.ts";
import { attemptAutoAuth, executeAuthComplete, executeAuthStart } from "../proxy-auth.ts";
import { executeCall } from "../proxy-call.ts";
import { toolCallResult } from "../proxy-call-result.ts";
import { validateGatewayCallArguments } from "../proxy-call-validate.ts";
import { executeConnect, prepareMcpConnection } from "../proxy-connection.ts";
import { executeStatus } from "../proxy-status.ts";
import type { McpExtensionState } from "../state.ts";
import { trackToolTransportFailure } from "../tool-transport.ts";
import { firstText, proxyRuntimeState } from "./fixtures/proxy-runtime.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";

const oauthDefinition = {
  url: "https://example.test/mcp",
  auth: "oauth" as const,
  oauth: { grantType: "client_credentials" as const },
};
const call = { toolName: "tool", serverOverride: "demo" };
const schema = { type: "object" as const, properties: { query: { type: "string" } } };

function oauthState() {
  return createTestState({
    config: { mcpServers: { demo: oauthDefinition }, settings: { autoAuth: true } },
  });
}

async function outputDirectory() {
  const dir = await mkdtemp(join(tmpdir(), "proxy-gateway-hardening-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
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
  return {
    host,
    adapter,
    run: (params: Record<string, unknown>) =>
      executeGateway(host.api, adapter, {}, [
        "gateway-regression",
        params,
        undefined,
        undefined,
        host.runner.createToolContext("gateway-regression", undefined),
      ]),
  };
}

afterEach(() => vi.restoreAllMocks());

it.each(["constructor", "toString", "__proto__", "removed"])(
  "R04-01 never resolves unconfigured server %s as enabled",
  async (name) => {
    const state = createTestState({
      toolMetadata: new Map([
        [name, [{ name: "tool", originalName: "tool", description: "Stale tool" }]],
      ]),
    });
    const connect = vi.spyOn(state.manager, "connect");
    expect(
      (await executeCall(state, { toolName: "tool", serverOverride: name })).details.error,
    ).toBe("server_not_found");
    expect((await executeCall(state, { toolName: "tool" })).details.error).toBe("tool_not_found");
    expect((await prepareMcpConnection(state, name)).error?.details.error).toBe("server_not_found");
    expect((await executeConnect(state, { serverName: name })).details.error).toBe("not_found");
    expect((await executeAuthStart(state, name)).details.error).toBe("not_found");
    expect((await executeAuthComplete(state, name)).details.error).toBe("not_found");
    expect(connect).not.toHaveBeenCalled();
  },
);

it("R04-02 rejects cyclic objects and arrays but accepts shared references", () => {
  const array: unknown[] = [];
  const object = { array };
  array.push(object);
  expect(validateGatewayCallArguments("tool", schema, object)).toEqual({
    ok: false,
    message: "Invalid arguments: circular reference is not JSON-serializable",
  });
  const shared = { value: true };
  expect(validateGatewayCallArguments("tool", schema, { left: shared, right: [shared] })).toEqual({
    ok: true,
    args: { left: { value: true }, right: [{ value: true }] },
  });
});

it.each([
  ["NaN", NaN],
  ["positive infinity", Infinity],
  ["negative infinity", -Infinity],
  ["Date", new Date(0)],
  ["Map", new Map()],
  ["Set", new Set()],
  ["typed array", new Uint8Array(1)],
  ["bigint", 1n],
  ["function", () => undefined],
  ["symbol", Symbol("input")],
  ["undefined array entry", [undefined]],
  ["function array entry", [() => undefined]],
] as const)("R04-03 rejects %s instead of rewriting or dropping it", (_label, value) => {
  expect(validateGatewayCallArguments("tool", schema, { value })).toMatchObject({
    ok: false,
    message: /JSON/,
  });
});

it("R04-03 preserves null-prototype arguments and omits undefined object properties", () => {
  const args = { query: "q", omitted: undefined };
  Object.setPrototypeOf(args, null);
  expect(validateGatewayCallArguments("tool", schema, args)).toEqual({
    ok: true,
    args: { query: "q" },
  });
  const nonPlain = {};
  Object.setPrototypeOf(nonPlain, Date.prototype);
  expect(validateGatewayCallArguments("tool", schema, nonPlain)).toMatchObject({
    ok: false,
    message: /JSON/,
  });
});

it.each([
  [{ action: "list", server: " \t" }, "list requires server"],
  [{ action: "call", tool: " \t" }, "call requires tool"],
  [{ action: "get-prompt", server: "demo", prompt: " \t" }, "get-prompt requires prompt"],
  [{ action: "read-resource", server: "demo", uri: " \t" }, "read-resource requires uri"],
  [{ action: "read-result", ref: " \t" }, "read-result requires ref"],
  [
    { action: "read-result", ref: "saved", offset: Number.MAX_SAFE_INTEGER + 1 },
    "offset must be a safe integer",
  ],
  [
    { action: "read-result", ref: "saved", limit: Number.MAX_SAFE_INTEGER + 1 },
    "limit must be a safe integer",
  ],
] as const)(
  "R04-04 rejects invalid gateway arguments %j before preparing gateway state",
  async (params, message) => {
    const { adapter, run } = await gateway(createTestState());
    await expect(run(params)).rejects.toThrow(message);
    expect(adapter.syncWorkingDirectory).not.toHaveBeenCalled();
  },
);

it("R04-04 retains whitespace queries as unfiltered searches", async () => {
  const { run } = await gateway(createTestState());
  await expect(run({ action: "search", query: " \t" })).resolves.toMatchObject({
    details: { mode: "search" },
  });
});

it.each(["", " \t"])(
  "R04-05 rejects explicit blank server %j on both call entry points",
  async (server) => {
    const { state, connection } = await proxyRuntimeState();
    state.outputDirectory = await outputDirectory();
    const { run } = await gateway(state);
    const dispatch = vi.spyOn(connection.client, "callTool");
    const bare = await executeCall(state, { toolName: "mcp__demo__tool", serverOverride: server });
    expect(bare.details.error).toBe("invalid_arguments");
    const throughGateway = await run({
      action: "call",
      tool: "mcp__demo__tool",
      server,
      format: "structured",
    });
    expect(throughGateway).toMatchObject({
      isError: true,
      details: { error: "invalid_arguments" },
      structuredContent: { isError: true },
    });
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it("R04-06 uses callback mode only when no own auth input key is present", async () => {
  const complete = vi.spyOn(authFlow, "completeAuthFromInput").mockResolvedValue("authenticated");
  const { run } = await gateway(oauthState());
  const args = { action: "auth-complete", server: "demo" };
  for (const input of [
    { redirectUrl: null },
    { code: null, input: "spare" },
    { input: null },
    { code: 42 },
    { input: " " },
  ]) {
    await expect(run({ ...args, args: input })).rejects.toThrow("non-empty");
  }
  expect(complete).not.toHaveBeenCalled();
  const inherited = {};
  Object.setPrototypeOf(inherited, { code: "inherited" });
  for (const input of [{}, "{}", inherited]) {
    expect((await run({ ...args, args: input })).details.authenticated).toBe(true);
  }
  expect(complete.mock.calls.map(([, input]) => input)).toEqual([undefined, undefined, undefined]);
  await run({ ...args, args: { code: "explicit" } });
  expect(complete.mock.calls.at(-1)?.[1]).toBe("explicit");
});

it.each([
  ["call request", { toolName: " " }],
  ["argument container", { toolName: "echo", args: [] }],
] as const)("R04-07 marks an invalid %s as an error", async (_label, request) => {
  expect(await executeCall(createTestState(), request)).toMatchObject({
    isError: true,
    details: { error: "invalid_arguments" },
  });
});

it.each(["inline", "oversized"])(
  "R04-08 keeps %s completed outcomes recoverable without duplication",
  async (size) => {
    const large = size === "oversized";
    const structuredContent = { marker: "recover me", data: "é".repeat(large ? 1000 : 2) };
    const { state, connection } = await proxyRuntimeState({
      result: { content: [], structuredContent },
    });
    state.outputDirectory = await outputDirectory();
    state.config.settings = { outputGuard: { detailsMaxBytes: 512 } };
    state.onToolCall = async (event) => {
      if (event.phase === "after") {
        throw new Error("capture store failed");
      }
    };
    const dispatch = vi.spyOn(connection.client, "callTool");
    const result = await executeCall(state, { ...call, identity: { toolCallId: "capture-id" } });
    expect(firstText(result)).toContain("retained outcome");
    expect(result.details).toMatchObject({
      error: "call_capture_failed",
      recovery: {
        phase: "after",
        toolCallId: "capture-id",
        result: large ? { omitted: true } : { structuredContent },
      },
    });
    const ref = result.details.resultRef;
    assert.ok(typeof ref === "string");
    expect(await readFile(ref, "utf8")).toContain(structuredContent.data);
    expect(JSON.stringify(result.details).includes(structuredContent.data)).toBe(!large);
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

it("R04-08 preserves the primary protocol error if after-capture also fails", async () => {
  const { state, connection } = await proxyRuntimeState();
  state.onToolCall = async (event) => {
    if (event.phase === "after") {
      throw new Error("capture store failed");
    }
  };
  vi.spyOn(connection.client, "callTool").mockRejectedValue(
    new ProtocolError(ProtocolErrorCode.InvalidParams, "provider rejected input"),
  );
  const result = await executeCall(state, call);
  expect(result.details.error).toBe("call_failed");
  expect(firstText(result)).toContain("provider rejected input");
  expect(firstText(result)).not.toContain("retained outcome");
});

it.each(["abort", "before capture fails"])(
  "R04-09 closes a fresh UI before dispatch when %s",
  async (reason) => {
    const uiResourceUri = "ui://demo/view";
    const { state, connection } = await proxyRuntimeState({
      uiResourceUri,
      readResource: () => ({
        contents: [
          { uri: uiResourceUri, mimeType: "text/html;profile=mcp-app", text: "<p>Demo</p>" },
        ],
      }),
    });
    state.outputDirectory = await outputDirectory();
    state.config.settings = { uiViewer: "browser" };
    const controller = new AbortController();
    let opened = false;
    state.onToolCall = async (event) => {
      if (event.phase !== "before") {
        return;
      }
      opened = state.uiServer !== null;
      if (reason === "abort") {
        controller.abort(new Error("cancelled before dispatch"));
      } else {
        throw new Error("before capture failed");
      }
    };
    onTestFinished(() => state.uiServer?.close());
    const dispatch = vi.spyOn(connection.client, "callTool");
    const result = await executeCall(state, { ...call, signal: controller.signal });
    expect(opened).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    expect(state.uiServer).toBeNull();
    expect(result.details.error).toBe(reason === "abort" ? "aborted" : "call_capture_failed");
  },
);

it("R04-10 includes the request timeout hint for an unwrapped interrupted SDK timeout", async () => {
  const { state, connection } = await proxyRuntimeState();
  vi.spyOn(state.manager, "getRequestOptions").mockReturnValue({ timeout: 3500 });
  vi.spyOn(connection.client, "callTool").mockImplementation(() =>
    trackToolTransportFailure(
      "https://example.test/mcp",
      { method: "POST", headers: { "Mcp-Method": "tools/call" } },
      async () => {
        throw new SdkError(SdkErrorCode.RequestTimeout, "SDK timed out");
      },
    ).then(() => {
      throw new Error("Unexpected response");
    }),
  );
  const result = await executeCall(state, call);
  expect(result.details.error).toBe("ambiguous_outcome");
  expect(firstText(result)).toContain("timed out after 3500ms");
  expect(firstText(result)).toContain("requestTimeoutMs");
});

it("R04-11 displays expected parameters when only stderr mentions the output schema", async () => {
  const { state, connection } = await proxyRuntimeState();
  connection.getStderrTail = () => "output schema compilation was successful";
  vi.spyOn(connection.client, "callTool").mockImplementation(async () => {
    connection.status = "closed";
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "incorrect query");
  });
  const result = await executeCall(state, call);
  expect(firstText(result)).toContain("Expected parameters:");
  expect(result.details.stderr).toContain("output schema");
});

it("R04-12 renders validation hints and UI status on errors with rendered-only diagnostics", async () => {
  const result = await toolCallResult(
    {
      isError: true,
      contents: [{ uri: "demo://diagnostic", text: "Missing required argument: query" }],
      structuredContent: { code: "missing_query" },
    },
    {
      target: { inputSchema: schema },
      uiSummary: { message: "Interactive UI is open.", uiOpen: true },
      detailsBase: { server: "demo", tool: "tool" },
      outputGuardOptions: { outputDirectory: await outputDirectory() },
    },
  );
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  expect(text).toContain("Expected parameters:");
  expect(text).toContain("Interactive UI is open.");
  expect(text).toContain("missing_query");
});

it("R04-13 points to the persistence error when truncated diagnostics cannot be written", async () => {
  const { state, connection } = await proxyRuntimeState();
  state.outputDirectory = join(await outputDirectory(), "not-a-directory");
  await writeFile(state.outputDirectory, "occupied");
  state.config.settings = { outputGuard: { maxBytes: 160 } };
  vi.spyOn(connection.client, "callTool").mockRejectedValue(new Error("failed ".repeat(100)));
  const result = await executeCall(state, call);
  expect(result.details.message).toBe("output truncated; see outputGuard.writeError");
  expect(result.details.outputGuard).toHaveProperty(
    "writeError",
    expect.stringContaining("EEXIST"),
  );
  expect(result.details.outputGuard).not.toHaveProperty("fullOutputPath");
});

it("R04-14 an aborted auto-auth caller cannot cancel another waiter for the same flow", async () => {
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
});

it("R04-14 aborts an active OAuth flow when its only waiter cancels", async () => {
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const completed = Promise.withResolvers<"authenticated">();
  onTestFinished(() => completed.resolve("authenticated"));
  vi.spyOn(authFlow, "authenticate").mockImplementation((_name, _url, _definition, { signal }) => {
    started.resolve(signal);
    return completed.promise;
  });
  const caller = new AbortController();
  const result = Promise.allSettled([attemptAutoAuth(oauthState(), "demo", caller.signal)]);
  const authSignal = await started.promise;
  const reason = new Error("only OAuth waiter cancelled");
  caller.abort(reason);
  expect(await result).toEqual([{ status: "rejected", reason }]);
  assert.ok(authSignal);
  expect(authSignal.aborted).toBe(true);
  expect(authSignal.reason).toBe(reason);
});

it.each(["start", "complete"])(
  "R04-15 rethrows abort from manual auth %s without reporting an OAuth failure",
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

async function oauthRecoveryFixture() {
  const { state, connection } = await proxyRuntimeState();
  state.config.mcpServers.demo = oauthDefinition;
  state.config.settings = { autoAuth: true };
  const prepared = await prepareMcpConnection(state, "demo");
  assert.ok(prepared.connection);
  vi.spyOn(authFlow, "authenticate").mockResolvedValue("authenticated");
  return { state, connection, recover: prepared.recoverAuthConnection };
}

it("R04-16 connects once after recovery authenticates without a current connection", async () => {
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
  "R04-16 does not accept a %s connection after a post-auth lazy connect",
  async (outcome) => {
    const { state, connection, recover } = await oauthRecoveryFixture();
    const current = vi.spyOn(state.manager, "getConnection").mockReturnValue(undefined);
    const fresh = outcome === "closed" ? { ...connection, status: "closed" as const } : connection;
    if (outcome === "disabled") {
      state.onToolMetadataUpdated = () => {
        state.config.mcpServers.demo = { ...oauthDefinition, disabled: true };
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

it("R04-16 rethrows cancellation during a post-auth lazy connect", async () => {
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

it("R04-16 does not reconnect twice when recovery's replacement is already closed", async () => {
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
  "R04-16 does not return a %s replacement if the server was disabled during reconnect",
  async (status) => {
    const { state, connection, recover } = await oauthRecoveryFixture();
    const current = vi
      .spyOn(state.manager, "getConnection")
      .mockReturnValue({ ...connection, status: "needs-auth" });
    vi.spyOn(state.manager, "hasFreshOAuthCredentials").mockResolvedValue(false);
    const replacement = { ...connection, status };
    const reconnect = vi.spyOn(state.manager, "reconnect").mockImplementation(async () => {
      state.config.mcpServers.demo = { ...oauthDefinition, disabled: true };
      current.mockReturnValue(replacement);
      return replacement;
    });
    await expect(recover("demo")).resolves.toBeUndefined();
    expect(reconnect).toHaveBeenCalledOnce();
  },
);

it("R04-17 rejects closed connections without publishing a catalog or syncing the tool surface", async () => {
  const { state, connection } = await proxyRuntimeState();
  const { adapter, run } = await gateway(state);
  state.toolMetadata.delete("demo");
  const closed = { ...connection, status: "closed" as const };
  vi.spyOn(state.manager, "reconnect").mockResolvedValue(closed);
  const notify = vi.fn<NonNullable<McpExtensionState["onToolMetadataUpdated"]>>();
  state.onToolMetadataUpdated = notify;
  const result = await run({ action: "connect", server: "demo" });
  expect(result.details.error).toBe("connect_failed");
  expect(state.toolMetadata.has("demo")).toBe(false);
  expect(notify).not.toHaveBeenCalled();
  expect(adapter.syncToolSurface).not.toHaveBeenCalled();
});

it.each(["caller", "owner"])("R04-17 rethrows %s cancellation during connect", async (cancel) => {
  const { state, connection } = await proxyRuntimeState();
  const { host } = await gateway(state);
  state.ui = host.context.ui;
  state.config.settings = { showStatusIcon: false, mcpFooterStatus: "off" };
  const status = vi.spyOn(state.ui, "setStatus");
  const controller = new AbortController();
  vi.spyOn(state.manager, "reconnect").mockImplementation(async () => {
    if (cancel === "owner") {
      await state.owner.stop("owner cancelled");
    } else {
      controller.abort(new Error("caller cancelled"));
    }
    return connection;
  });
  await expect(
    executeConnect(state, { serverName: "demo", signal: controller.signal }),
  ).rejects.toThrow(`${cancel} cancelled`);
  expect(state.failureMessages.has("demo")).toBe(false);
  expect(status).toHaveBeenCalledTimes(cancel === "owner" ? 1 : 2);
});

it.each(["connect", "call"] as const)(
  "R04-18 %s uses the current config after awaited connection work",
  async (mode) => {
    const { state, connection } = await proxyRuntimeState();
    const run = async () =>
      mode === "connect"
        ? executeConnect(state, { serverName: "demo" })
        : (await prepareMcpConnection(state, "demo")).error;
    const definition = connection.definition;
    const reconnect = vi.spyOn(state.manager, "reconnect");
    for (const disabled of [false, true]) {
      state.config.mcpServers.demo = definition;
      const change = () => {
        if (disabled) {
          state.config.mcpServers.demo = { ...definition, disabled: true };
        } else {
          delete state.config.mcpServers.demo;
        }
      };
      reconnect.mockImplementation(async () => {
        change();
        return connection;
      });
      if (mode === "call") {
        state.staleCachedServers?.add("demo");
        state.onToolMetadataUpdated = change;
      }
      expect((await run())?.details.error).toBe(disabled ? "server_disabled" : "server_not_found");
    }
  },
);

it("R04-18 returns the replacement connection published during stale catalog refresh", async () => {
  const { state, connection } = await proxyRuntimeState();
  const replacement = { ...connection };
  const current = vi.spyOn(state.manager, "getConnection");
  state.staleCachedServers?.add("demo");
  state.onToolMetadataUpdated = () => {
    current.mockReturnValue(replacement);
  };
  const prepared = await prepareMcpConnection(state, "demo");
  expect(prepared.connection).toBe(replacement);
});

it("R04-19 drops obsolete non-auth explanations from needs-auth status", async () => {
  const { state, connection } = await proxyRuntimeState();
  vi.spyOn(state.manager, "getConnection").mockReturnValue({ ...connection, status: "needs-auth" });
  state.failureTracker.set("demo", Date.now());
  state.failureMessages.set("demo", "previous DNS failure");
  const auth = executeStatus(state);
  expect(firstText(auth)).toContain("needs auth");
  expect(firstText(auth)).not.toContain("previous DNS failure");
  expect(auth.details.servers).toMatchObject([{ name: "demo", status: "needs-auth" }]);
});

it("R04-19 falls back from an empty failure to closed stderr for status and backoff", async () => {
  const { state, connection } = await proxyRuntimeState();
  state.failureTracker.set("demo", Date.now());
  vi.spyOn(state.manager, "getConnection").mockReturnValue({
    ...connection,
    status: "closed",
    getStderrTail: () => "server process exited",
  });
  state.failureMessages.set("demo", "");
  expect(firstText(executeStatus(state))).toContain("server process exited");
  const prepared = await prepareMcpConnection(state, "demo");
  expect(prepared.error?.details).toMatchObject({
    error: "server_backoff",
    failureMessage: "server process exited",
  });
});
