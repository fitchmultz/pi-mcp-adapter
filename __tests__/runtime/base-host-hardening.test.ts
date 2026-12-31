import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import nodeHttp from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createMcpAdapter } from "../../index.ts";
import { updateStatusBar } from "../../host-catalog.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import { hasPendingAuth } from "../../mcp-oauth-runtime.ts";
import { publishMcpStatusSnapshot } from "../../mcp-status.ts";
import {
  computeServerHash,
  isServerCacheUsable,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import {
  authenticate,
  completeAuthFromInput,
  createOAuthRuntime,
  McpServerManager,
  shutdownOAuth,
  startAuth,
  type OAuthExternalCallbackRegistration,
  type OAuthExternalCallbackResult,
} from "../../public-runtime.ts";
import { executeCall } from "../../proxy-call.ts";
import { withSessionRecovery } from "../../session-recovery.ts";
import { maybeStartUiSession } from "../../ui-session.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import { createAbortHttp } from "../fixtures/abort-http.ts";
import { createLifecycleHost } from "../fixtures/extension-lifecycle.ts";
import { createOAuthRecoveryFixture, settled } from "../fixtures/oauth-recovery.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";

vi.mock("open", () => ({ default: async () => undefined }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("MCP host ownership", () => {
  it("claims the shared Pi host once and releases it synchronously on shutdown", async () => {
    const host = await createLifecycleHost();
    onTestFinished(() => host.dispose());
    const flag = vi.spyOn(host.api, "registerFlag");
    const renderer = vi.spyOn(host.api, "registerToolRenderer");
    const events = vi.spyOn(host.api, "on");
    const install = createMcpAdapter({ config: { mcpServers: {} } });
    install(host.api);
    const registrationCount = events.mock.calls.length;
    install(host.api);
    expect(flag).toHaveBeenCalledTimes(1);
    expect(renderer).toHaveBeenCalledTimes(1);
    expect(host.spies.registerTool).toHaveBeenCalledTimes(1);
    expect(host.spies.registerCommand).toHaveBeenCalledTimes(2);
    expect(events).toHaveBeenCalledTimes(registrationCount);
    await host.runner.emit({ type: "session_shutdown", reason: "reload" });
    install(host.api);
    expect(flag).toHaveBeenCalledTimes(2);
    expect(host.spies.registerCommand).toHaveBeenCalledTimes(4);
    expect(events).toHaveBeenCalledTimes(registrationCount * 2);
  });

  it("allows a reloaded factory on a shared event bus while blocking duplicate adapters in the same session", async () => {
    const first = await createLifecycleHost();
    onTestFinished(() => first.dispose());
    const second = await createLifecycleHost();
    onTestFinished(() => second.dispose());
    const third = await createLifecycleHost();
    onTestFinished(() => third.dispose());

    // Share one underlying event bus with distinct ExtensionAPI event wrappers (like resourceLoader.reload).
    const listeners = new Map<string, Set<(data: unknown) => void>>();
    const makeEvents = () => ({
      emit(channel: string, data: unknown) {
        for (const listener of listeners.get(channel) ?? []) {
          listener(data);
        }
      },
      on(channel: string, handler: (data: unknown) => void) {
        const set = listeners.get(channel) ?? new Set<(data: unknown) => void>();
        set.add(handler);
        listeners.set(channel, set);
        return () => set.delete(handler);
      },
    });
    for (const host of [first, second, third]) {
      Object.defineProperty(host.api, "events", { value: makeEvents(), configurable: true });
    }

    // Preloaded first factory is never bound to a session; second factory must still register cleanly.
    createMcpAdapter({ config: { mcpServers: {} } })(first.api);
    createMcpAdapter({ config: { mcpServers: {} } })(second.api);
    createMcpAdapter({ config: { mcpServers: {} } })(third.api);
    expect(first.spies.registerCommand).toHaveBeenCalledTimes(2);
    expect(second.spies.registerCommand).toHaveBeenCalledTimes(2);
    expect(third.spies.registerCommand).toHaveBeenCalledTimes(2);

    // When second and third bind to the same sessionManager, second wins and third stays inert.
    const sharedCtx = await createTestExtensionContext();
    onTestFinished(() => sharedCtx.dispose());
    second.spies.getFlag.mockClear();
    await second.handlers.get("session_start")(
      { reason: "startup" },
      { sessionManager: sharedCtx.context.sessionManager },
    );
    third.spies.getFlag.mockClear();
    await third.handlers.get("session_start")(
      { reason: "startup" },
      { sessionManager: sharedCtx.context.sessionManager },
    );
    expect(second.spies.getFlag).toHaveBeenCalledWith("mcp-config");
    expect(third.spies.getFlag).not.toHaveBeenCalled();

    // First prompt on the losing adapter must stay inert and never read mcp-config or start.
    const beforeStart = await third.handlers.emitBeforeAgentStart({
      sessionManager: sharedCtx.context.sessionManager,
    });
    expect(beforeStart.messages).toEqual([]);
    expect(beforeStart.systemPromptOptions.sections).toEqual({});
    expect(third.spies.getFlag).not.toHaveBeenCalled();
  });

  it("stops publishing both status channels when the owner stops", async () => {
    const native = await createTestExtensionContext();
    onTestFinished(native.dispose);
    const emit = vi.fn<(channel: string, data: unknown) => void>();
    const setStatus = vi.fn<typeof native.context.ui.setStatus>();
    const state = createTestState({
      statusEvents: { emit },
      ui: { ...native.context.ui, setStatus },
    });
    onTestFinished(() => shutdownOAuth(state.oauthRuntime));
    updateStatusBar(state);
    await state.owner.stop();
    publishMcpStatusSnapshot(state);
    updateStatusBar(state);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it("releases the UI listener if a browser launch is cancelled before it returns", async () => {
    vi.stubEnv("MCP_UI_VIEWER", "browser");
    const { state } = await proxyRuntimeState({
      uiResourceUri: "ui://app",
      readResource: () => ({
        contents: [{ uri: "ui://app", text: "<main>App</main>", mimeType: "text/html" }],
      }),
    });
    const opening = Promise.withResolvers<string>();
    const servers = vi.spyOn(nodeHttp, "createServer");
    const launch: PromiseWithResolvers<void> = Promise.withResolvers();
    state.openBrowser = (url) => {
      opening.resolve(url);
      return launch.promise;
    };
    const controller = new AbortController();
    const pending = maybeStartUiSession(state, {
      serverName: "demo",
      toolName: "app",
      toolArgs: {},
      uiResourceUri: "ui://app",
      signal: controller.signal,
    });
    try {
      const url = await opening.promise;
      // Other UI sessions can claim the same discovery port as soon as this listener closes.
      const created = servers.mock.results.at(-1);
      assert(created?.type === "return");
      const listener = created.value;
      const port = Number(new URL(url).port);
      expect(listener.address()).toMatchObject({ port });
      const closed = once(listener, "close");
      controller.abort(new Error("launch cancelled"));
      await expect(pending).rejects.toThrow("launch cancelled");
      expect(state.uiServer).toBeNull();
      expect(listener.listening).toBe(false);
      await closed;
    } finally {
      launch.resolve();
      state.uiServer?.close();
      await shutdownOAuth(state.oauthRuntime);
    }
  });
});

describe("transport seams", () => {
  it("stops a pending stdio connection and closes a transport that arrives after shutdown", async () => {
    const manager = new McpServerManager();
    const entered = Promise.withResolvers<boolean>();
    const creating = Promise.withResolvers<InMemoryTransport>();
    const transport = new InMemoryTransport();
    const close = vi.spyOn(transport, "close");
    manager.setTransportHooks({
      createStdioTransport: (input) => {
        entered.resolve("envOverrides" in input);
        return creating.promise;
      },
    });
    const pending = manager.connect("remote", { command: "remote-only" });
    expect(await entered.promise).toBe(false);
    const stopping = manager.closeAll();
    await expect(pending).rejects.toThrow("was closed");
    await stopping;
    creating.resolve(transport);
    await creating.promise;
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.getConnection("remote")).toBeUndefined();
  });

  it.each([
    ["~", "."],
    ["~\\project", "project"],
    ["./sub", "project/sub"],
    ["", "project"],
    [undefined, "project"],
  ])("launches local stdio cwd %j relative to the session or home", async (cwd, expected) => {
    const home = await mkdtemp(join(tmpdir(), "local-stdio-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const project = join(home, "project");
    const manager = new McpServerManager(project);
    onTestFinished(async () => {
      await manager.closeAll();
      await rm(home, { recursive: true, force: true });
    });
    await mkdir(join(project, "sub"), { recursive: true });
    const { client } = await manager.connect("local", {
      command: process.execPath,
      args: [join(import.meta.dirname, "fixtures/manager-cwd-server.ts")],
      ...(cwd === undefined ? {} : { cwd }),
    });
    expect(await client.callTool({ name: "cwd", arguments: {} })).toMatchObject({
      content: [{ type: "text", text: await realpath(join(homedir(), expected)) }],
    });
  });

  it("diagnoses missing environment variables in an explicit local stdio cwd", async () => {
    const home = await mkdtemp(join(tmpdir(), "local-stdio-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("UNSET_CWD_VAR", undefined);
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const manager = new McpServerManager(project);
    onTestFinished(async () => {
      await manager.closeAll();
      await rm(home, { recursive: true, force: true });
    });
    for (const cwd of ["${UNSET_CWD_VAR}", "${UNSET_CWD_VAR}/sub"]) {
      await expect(
        manager.connect("missing-cwd", {
          command: process.execPath,
          args: [join(import.meta.dirname, "fixtures/manager-cwd-server.ts")],
          cwd,
        }),
      ).rejects.toThrow("Missing environment variable in MCP server cwd: UNSET_CWD_VAR");
    }
  });

  const remoteCwd = "/remote/workspace";
  it.each([
    [undefined, remoteCwd],
    ["", remoteCwd],
    ["./sub", "./sub"],
    ["~", "~"],
    ["~/project", "~/project"],
    ["~\\project", "~\\project"],
    ["~/${HOST_TEST}", "~/resolved"],
  ])(
    "delegates stdio discovery for cwd %s and closes the supplied transport",
    async (cwd, expected) => {
      const manager = new McpServerManager(remoteCwd);
      const server = new McpServer({ name: "remote", version: "1" });
      server.registerTool("ping", {}, () => ({ content: [{ type: "text", text: "pong" }] }));
      const [transport, remote] = InMemoryTransport.createLinkedPair();
      const close = vi.spyOn(transport, "close");
      onTestFinished(async () => {
        await manager.closeAll();
        await server.close();
      });
      const definition = {
        command: "remote-only",
        args: ["--stdio"],
        ...(cwd === undefined ? {} : { cwd }),
        env: { CUSTOM: "$env:HOST_TEST" },
      };
      vi.stubEnv("HOST_TEST", "resolved");
      vi.stubEnv("UNSET_CWD_VAR", undefined);
      manager.setTransportHooks({
        createStdioTransport: async (input) => {
          expect(input).toMatchObject({
            serverName: "remote",
            command: definition.command,
            args: definition.args,
            cwd: expected,
            definition,
          });
          expect(input.env["CUSTOM"]).toBe("resolved");
          expect(input.env["HOST_TEST"]).toBe("resolved");
          expect(input.envOverrides).toEqual({ CUSTOM: "resolved" });
          expect(input.signal?.aborted).toBe(false);
          input.onStderr?.("remote stderr");
          await server.connect(remote);
          return transport;
        },
      });
      const connection = await manager.connect("remote", definition);
      expect(connection.tools.map((tool) => tool.name)).toEqual(["ping"]);
      await manager.close("remote");
      expect(close).toHaveBeenCalled();
    },
  );

  it("diagnoses missing environment variables in an explicit delegated stdio cwd", async () => {
    const manager = new McpServerManager(remoteCwd);
    let delegated = false;
    manager.setTransportHooks({
      createStdioTransport: () => {
        delegated = true;
        return new InMemoryTransport();
      },
    });
    onTestFinished(() => manager.closeAll());
    vi.stubEnv("UNSET_CWD_VAR", undefined);
    await expect(
      manager.connect("remote-missing-cwd", {
        command: "remote-only",
        args: ["--stdio"],
        cwd: "${UNSET_CWD_VAR}",
      }),
    ).rejects.toThrow("Missing environment variable in MCP server cwd: UNSET_CWD_VAR");
    expect(delegated).toBe(false);
  });

  it("reports a lost legacy POST response before headers as ambiguous without replay", async () => {
    const http = await createAbortHttp("tools/call");
    const manager = new McpServerManager();
    const fetchFn = vi.fn<typeof globalThis.fetch>(globalThis.fetch);
    manager.setTransportHooks({ fetch: fetchFn });
    const definition = { ...http.definition, retryOnTransportFailure: true };
    const state = createTestState({
      manager,
      config: { mcpServers: { demo: definition } },
      toolMetadata: new Map([
        ["demo", [{ name: "mcp__demo__slow", originalName: "slow", description: "Slow tool" }]],
      ]),
    });
    let closed = false;
    onTestFinished(async () => {
      if (!closed) {
        await http.close();
      }
      await manager.closeAll();
      await shutdownOAuth(state.oauthRuntime);
    });
    await manager.connect("demo", definition);
    expect(fetchFn).toHaveBeenCalled();
    const result = executeCall(state, { toolName: "mcp__demo__slow", args: {} });
    await http.entered;
    await http.close();
    closed = true;
    expect((await result).details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { action: "readback" },
    });
    expect(http.messages.filter((message) => message.method === "tools/call")).toHaveLength(1);
  });
});

describe("external OAuth callbacks", () => {
  it("preserves the runtime's fetch when the manager has no fetch hook", async () => {
    const fixture = await createOAuthRecoveryFixture("legacy", `fetch-${crypto.randomUUID()}`);
    onTestFinished(fixture.dispose);
    const fetchFn = vi.fn<typeof globalThis.fetch>(globalThis.fetch);
    const runtime = createOAuthRuntime({ fetch: fetchFn });
    onTestFinished(() => shutdownOAuth(runtime));
    fixture.manager.setOAuthRuntime(runtime);
    fixture.manager.setTransportHooks({});
    fixture.manager.setTransportHooks(undefined);
    const { name, definition } = fixture;
    const { authorizationUrl } = await startAuth(name, definition.url, definition, { runtime });
    await completeAuthFromInput(fixture.name, await fixture.authorize(authorizationUrl), {
      runtime,
    });
    const paths = fetchFn.mock.calls.map(
      ([input]) => new URL(input instanceof Request ? input.url : input).pathname,
    );
    expect(paths).toContain("/.well-known/oauth-authorization-server");
    expect(paths).toContain("/token");
  });

  it.each([true, false])(
    "replaces a denied external callback without iss (issuer required: %s)",
    async (issuerRequired) => {
      const fixture = await createOAuthRecoveryFixture("legacy", `denied-${crypto.randomUUID()}`);
      onTestFinished(fixture.dispose);
      fixture.controls.issuerRequired = issuerRequired;
      const states: string[] = [];
      const dispose = vi.fn<() => void>();
      const runtime = createOAuthRuntime({
        externalCallback: {
          register: async ({ expectedState }) => {
            states.push(expectedState);
            return {
              redirectUrl: "https://receiver.example/x/pi.auth/callback",
              waitForCallback: async () => ({ state: expectedState, error: "access_denied" }),
              dispose,
            };
          },
        },
      });
      onTestFinished(() => shutdownOAuth(runtime));
      const start = () =>
        startAuth(fixture.name, fixture.definition.url, fixture.definition, { runtime });
      const first = await start();
      expect(await start()).toEqual(first);
      await expect(completeAuthFromInput(fixture.name, undefined, { runtime })).rejects.toThrow(
        "access_denied",
      );
      expect(hasPendingAuth(fixture.name, runtime)).toBe(false);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(fixture.exchanges).toHaveLength(0);
      const second = await start();
      expect(states).toHaveLength(2);
      expect(states[1]).not.toBe(states[0]);
      expect(new URL(second.authorizationUrl).searchParams.get("state")).toBe(states[1]);
    },
  );

  it.each([
    { failure: "receiver disconnected", error: "receiver disconnected" },
    { failure: "receiver cancelled", error: "receiver cancelled" },
    { failure: "state mismatch", error: "OAuth state mismatch" },
    { failure: "missing code", error: "OAuth callback missing authorization code" },
    { failure: "missing issuer", error: 'requires the RFC 9207 "iss" parameter' },
    { failure: "issuer mismatch", error: "does not match the discovered issuer" },
  ])("releases a failed receiver before a fresh sign-in: $failure", async ({ failure, error }) => {
    const fixture = await createOAuthRecoveryFixture("legacy", `receiver-${crypto.randomUUID()}`);
    onTestFinished(fixture.dispose);
    const dispose = vi.fn<() => void>();
    const controller = new AbortController();
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: async ({ expectedState }) => ({
          redirectUrl: "https://receiver.example/x/pi.auth/callback",
          waitForCallback: async () => {
            if (failure === "missing issuer") {
              return { state: expectedState, code: "missing-issuer" };
            }
            if (failure === "issuer mismatch") {
              return { state: expectedState, code: "code", iss: "https://wrong.invalid" };
            }
            if (failure === "state mismatch") {
              return { state: "wrong-state", code: "code" };
            }
            if (failure === "missing code") {
              return { state: expectedState };
            }
            if (failure === "receiver cancelled") {
              controller.abort(new Error(failure));
            }
            throw new Error("receiver disconnected");
          },
          dispose,
        }),
      },
    });
    onTestFinished(() => shutdownOAuth(runtime));
    const start = () =>
      startAuth(fixture.name, fixture.definition.url, fixture.definition, { runtime });
    const first = await start();
    await expect(
      completeAuthFromInput(fixture.name, undefined, { runtime, signal: controller.signal }),
    ).rejects.toThrow(error);
    expect(dispose).toHaveBeenCalledTimes(1);
    const second = await start();
    expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
    await completeAuthFromInput(fixture.name, await fixture.authorize(second.authorizationUrl), {
      runtime,
    });
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("shuts down without waiting for a receiver and disposes its late registration once", async () => {
    const registering = Promise.withResolvers<OAuthExternalCallbackRegistration>();
    const started = Promise.withResolvers<undefined>();
    const dispose = vi.fn<() => void>();
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: () => {
          started.resolve(undefined);
          return registering.promise;
        },
      },
    });
    const pending = startAuth("late", "https://example.test/mcp", undefined, { runtime });
    await started.promise;
    const stopping = shutdownOAuth(runtime);
    await expect(pending).rejects.toThrow("OAuth runtime stopped");
    await stopping;
    registering.resolve({
      redirectUrl: "https://receiver.example/x/pi.auth/callback",
      waitForCallback: async () => ({}),
      dispose,
    });
    await registering.promise;
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("lets a pasted redirect complete a pending external browser wait exactly once", async () => {
    const fixture = await createOAuthRecoveryFixture("legacy", `paste-${crypto.randomUUID()}`);
    onTestFinished(fixture.dispose);
    const dispose = vi.fn<() => void>();
    const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: async () => ({
          redirectUrl: "https://receiver.example/x/pi.auth/callback",
          waitForCallback: () => callback.promise,
          dispose,
        }),
      },
    });
    onTestFinished(() => shutdownOAuth(runtime));
    const result = await authenticate(fixture.name, fixture.definition.url, fixture.definition, {
      runtime,
      onAuthorizationUrl: async (url) => {
        await completeAuthFromInput(fixture.name, await fixture.authorize(url), { runtime });
      },
    });
    expect(result).toBe("authenticated");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("joins a pasted redirect completion from an external callback waiter", async () => {
    const fixture = await createOAuthRecoveryFixture("legacy", `wait-${crypto.randomUUID()}`);
    onTestFinished(fixture.dispose);
    const dispose = vi.fn<() => void>();
    const waiting = Promise.withResolvers<undefined>();
    const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: async () => ({
          redirectUrl: "https://receiver.example/x/pi.auth/callback",
          waitForCallback: () => {
            waiting.resolve(undefined);
            return callback.promise;
          },
          dispose,
        }),
      },
    });
    onTestFinished(() => shutdownOAuth(runtime));
    const { authorizationUrl } = await startAuth(
      fixture.name,
      fixture.definition.url,
      fixture.definition,
      { runtime },
    );
    const waiter = settled(
      completeAuthFromInput(fixture.name, undefined, {
        runtime,
        waitForCallback: true,
      }),
    );
    await waiting.promise;
    fixture.controls.holdToken = true;
    const pasted = completeAuthFromInput(fixture.name, await fixture.authorize(authorizationUrl), {
      runtime,
    });
    await expect.poll(() => fixture.exchanges.length).toBe(1);
    fixture.controls.releaseToken();
    expect(await pasted).toBe("authenticated");
    expect(await waiter).toEqual({ status: "fulfilled", value: "authenticated" });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("rejects a different external callback while a pasted exchange is in flight", async () => {
    const fixture = await createOAuthRecoveryFixture("legacy", `mismatch-${crypto.randomUUID()}`);
    onTestFinished(fixture.dispose);
    const dispose = vi.fn<() => void>();
    const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
    let expectedState = "";
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: async ({ expectedState: state }) => {
          expectedState = state;
          return {
            redirectUrl: "https://receiver.example/x/pi.auth/callback",
            waitForCallback: () => callback.promise,
            dispose,
          };
        },
      },
    });
    onTestFinished(() => shutdownOAuth(runtime));
    const { authorizationUrl } = await startAuth(
      fixture.name,
      fixture.definition.url,
      fixture.definition,
      { runtime },
    );
    const waiter = settled(
      completeAuthFromInput(fixture.name, undefined, { runtime, waitForCallback: true }),
    );
    const callbackUrl = await fixture.authorize(authorizationUrl);
    fixture.controls.holdToken = true;
    const pasted = completeAuthFromInput(fixture.name, callbackUrl, { runtime });
    await expect.poll(() => fixture.exchanges.length).toBe(1);
    callback.resolve({ state: expectedState, iss: fixture.origin, code: "different-code" });
    expect(await waiter).toHaveProperty(
      "reason.message",
      `A different OAuth callback is already completing for ${fixture.name}`,
    );
    fixture.controls.releaseToken();
    expect(await pasted).toBe("authenticated");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it.each([true, false])(
    "completes automatic OAuth with registration available: %s",
    async (external) => {
      const fixture = await createOAuthRecoveryFixture("legacy", `external-${crypto.randomUUID()}`);
      onTestFinished(fixture.dispose);
      const redirectUrl = "https://receiver.example/x/pi.auth/callback";
      const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
      const dispose = vi.fn<() => void>();
      let expectedState = "";
      const runtime = createOAuthRuntime({
        externalCallback: {
          register: async (input) => {
            expect(input.serverName).toBe(fixture.name);
            expect(input.serverUrl).toBe(fixture.definition.url);
            expectedState = input.expectedState;
            return external
              ? { redirectUrl, waitForCallback: () => callback.promise, dispose }
              : undefined;
          },
        },
      });
      onTestFinished(() => shutdownOAuth(runtime));
      const fetchFn = vi.fn<typeof globalThis.fetch>(globalThis.fetch);
      fixture.manager.setTransportHooks({ fetch: fetchFn });
      fixture.manager.setOAuthRuntime(runtime);
      const result = await authenticate(fixture.name, fixture.definition.url, fixture.definition, {
        runtime,
        onAuthorizationUrl: async (url) => {
          const destination = new URL(await fixture.authorize(url));
          const params = destination.searchParams;
          expect(params.get("state")).toBe(expectedState);
          expect(external ? destination.origin + destination.pathname : destination.hostname).toBe(
            external ? redirectUrl : "localhost",
          );
          if (external) {
            const code = params.get("code");
            const iss = params.get("iss");
            assert(code !== null && iss !== null);
            callback.resolve({ code, iss, state: expectedState });
          } else {
            const response = await fetch(destination);
            assert.equal(response.status, 200);
            await response.text();
          }
        },
      });
      expect(result).toBe("authenticated");
      expect(fixture.exchanges).toHaveLength(1);
      expect(
        fetchFn.mock.calls.some(
          ([input]) => new URL(input instanceof Request ? input.url : input).pathname === "/token",
        ),
      ).toBe(true);
      expect(dispose).toHaveBeenCalledTimes(external ? 1 : 0);
    },
  );
});

describe("configuration lifetimes", () => {
  it.each(["$env:CACHE_SCOPE", "{env:CACHE_SCOPE}"])(
    "rechecks %s before reusing a frozen catalog",
    async (expression) => {
      const root = await mkdtemp(join(tmpdir(), "mcp-dynamic-cache-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      vi.stubEnv("PI_CODING_AGENT_DIR", root);
      vi.stubEnv("CACHE_SCOPE", "one");
      const definition = { url: "https://example.test/mcp", headers: { scope: expression } };
      const entry = {
        configHash: computeServerHash(definition),
        cachedAt: Date.now(),
        tools: [],
        resources: [],
      };
      saveMetadataCache({ version: 1, servers: { demo: entry } });
      const frozen = loadMetadataCache()?.servers["demo"];
      assert(frozen && Object.isFrozen(frozen));
      expect(isServerCacheUsable(frozen, definition)).toBe(true);
      vi.stubEnv("CACHE_SCOPE", "two");
      expect(isServerCacheUsable(frozen, definition)).toBe(false);
    },
  );

  it.each(["during removal", "after removal", "after a policy change"])(
    "does not reconnect or replay %s",
    async (phase) => {
      const fixture = await createOAuthRecoveryFixture(
        "legacy",
        `reconcile-${crypto.randomUUID()}`,
      );
      onTestFinished(fixture.dispose);
      const native = await createTestExtensionContext();
      onTestFinished(native.dispose);
      const { state, name, manager } = fixture;
      const connection = await fixture.connect();
      const closing: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const close = connection.client.close.bind(connection.client);
      vi.spyOn(connection.client, "close").mockImplementationOnce(async () => {
        closing.resolve();
        await release.promise;
        await close();
      });
      const reconnected = vi.spyOn(manager, "reconnect");
      const expired = Promise.withResolvers<never>();
      const operation = withSessionRecovery(
        { manager, config: state.config, state },
        name,
        () => expired.promise,
      );
      const policyChanged = phase === "after a policy change";
      const reconcile = reconcileSessionState({
        state,
        owner: state.owner,
        ctx: native.context,
        cwd: native.context.cwd,
        cwdChanged: false,
        previousConfig: state.config,
        nextConfig: policyChanged
          ? { ...state.config, settings: { sampling: false } }
          : { mcpServers: {} },
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        onSurfaceChanged: vi.fn<() => void>(),
      });
      try {
        await closing.promise;
        await expect(
          withSessionRecovery(
            { manager, config: state.config, state },
            name,
            async () => "dispatched",
          ),
        ).rejects.toThrow("configuration changed during recovery");
        if (phase !== "during removal") {
          release.resolve();
          await reconcile;
        }
        expired.reject(
          new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Session expired", {
            status: 404,
          }),
        );
        await expect(operation).rejects.toThrow("configuration changed during recovery");
        expect(reconnected).not.toHaveBeenCalled();
        expect(state.configRevision).toBe(1);
      } finally {
        release.resolve();
        const result = await reconcile;
        expect(result.reconfiguredServers.has(name)).toBe(true);
      }
      expect(manager.getConnection(name)?.status).toBe(policyChanged ? "connected" : undefined);
    },
  );
});
