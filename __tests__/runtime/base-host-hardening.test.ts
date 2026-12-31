import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import nodeHttp from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { updateStatusBar } from "../../host-catalog.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import { createMcpAdapter } from "../../index.ts";
import { publishMcpStatusSnapshot } from "../../mcp-status.ts";
import {
  computeServerHash,
  isServerCacheUsable,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { executeCall } from "../../proxy-call.ts";
import { McpServerManager, shutdownOAuth } from "../../public-runtime.ts";
import { withSessionRecovery } from "../../session-recovery.ts";
import { maybeStartUiSession } from "../../ui-session.ts";
import { createAbortHttp } from "../fixtures/abort-http.ts";
import { createLifecycleHost } from "../fixtures/extension-lifecycle.ts";
import { createOAuthRecoveryFixture } from "../fixtures/oauth-recovery.ts";
import { proxyRuntimeState } from "../fixtures/proxy-runtime.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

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

    createMcpAdapter({ config: { mcpServers: {} } })(first.api);
    createMcpAdapter({ config: { mcpServers: {} } })(second.api);
    createMcpAdapter({ config: { mcpServers: {} } })(third.api);
    expect(first.spies.registerCommand).toHaveBeenCalledTimes(2);
    expect(second.spies.registerCommand).toHaveBeenCalledTimes(2);
    expect(third.spies.registerCommand).toHaveBeenCalledTimes(2);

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
