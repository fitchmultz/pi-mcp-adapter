import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionContext,
  ExtensionEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDirectToolExecutor } from "../../direct-tools.ts";
import type { McpAdapterHost } from "../../host-contract.ts";
import { bootstrapHostSession, loadHostModules } from "../../host-live-toggle.ts";
import { PrintDeferredController } from "../../host-print-bootstrap.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostSession } from "../../host-session.ts";
import { McpStateCleanup, stopRejectedInitialization } from "../../host-state-cleanup.ts";
import { McpHostTools } from "../../host-tools.ts";
import { McpLifecycleManager } from "../../lifecycle.ts";
import { createOAuthRuntime, shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { createSkillsRuntimeId, getRuntimeSkillsDir } from "../../mcp-skills-fs.ts";
import { computeServerHash, saveMetadataCache } from "../../metadata-cache.ts";
import * as MetadataCacheMod from "../../metadata-cache.ts";
import { createMcpRuntimeOwner, type McpRuntimeOwner } from "../../runtime-owner.ts";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import type { McpExtensionState } from "../../state.ts";
import type { ServerEntry } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import {
  cleanupHardeningHarness,
  createConnectedEntry,
  makeTempDir,
} from "./host-runtime-hardening-harness.ts";

afterEach(cleanupHardeningHarness);

describe("host-runtime hardening R14-01..R14-09, R14-13..R14-16", () => {
  it("R14-01: readyPromise resolves only after bindHostMetadataUpdates and completeHostInitialization, and still resolves to state if post-adopt completion throws", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const modules = await loadHostModules();
    const initMod = await import("../../init-catalog.ts");
    const session = new HostSession();
    const ownerState = createTestState({
      config: { mcpServers: {}, settings: { freezeDirectTools: false } },
    });
    const order: string[] = [];
    const syncTools = vi.fn<() => void>(() => {
      order.push("syncTools");
      throw new Error("post-adopt sync failure");
    });
    let frozen = false;
    modules.init = {
      ...initMod,
      initializeMcp: vi.fn<typeof initMod.initializeMcp>(async () => {
        order.push("initializeMcp");
        return ownerState;
      }),
      bindHostMetadataUpdates: vi.fn<typeof initMod.bindHostMetadataUpdates>((input) => {
        order.push("bindHostMetadataUpdates");
        initMod.bindHostMetadataUpdates(input);
      }),
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const { initialization } = await bootstrapHostSession({
      pi: host.api,
      ctx: host.context,
      wasFrozen: false,
      previousState: null,
      options: { config: { mcpServers: {}, settings: { freezeDirectTools: false } } },
      sessionConfig: { mcpServers: {}, settings: { freezeDirectTools: false } },
      programmaticConfig: true,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      session,
      modules,
      isCurrentStart: () => true,
      onInvalidated: async () => undefined,
      getSnapshot: () => ({
        config: { mcpServers: {}, settings: { freezeDirectTools: false } },
        configPath: undefined,
        cacheEnabled: false,
        owner: null,
        oauthRuntime: null,
      }),
      applyPatch: (patch) => {
        if (patch.directToolsFrozen !== undefined) {
          frozen = patch.directToolsFrozen;
        }
      },
      syncCachedPrompts: () => undefined,
      syncCatalog: () => false,
      isFrozen: () => frozen,
      syncPrompts: () => order.push("syncPrompts"),
      syncSkills: () => order.push("syncSkills"),
      syncTools,
      syncDeferred: () => undefined,
      isSyncedWithState: () => false,
      syncMetadataNames: () => undefined,
    });
    const pending = requireValue(session.startLive());
    const resolvedState = await pending;
    await initialization;

    expect(resolvedState).toBe(ownerState);
    expect(session.phase).toBe("ready");
    expect(ownerState.onToolMetadataUpdated).toBeTypeOf("function");
    expect(order).toEqual([
      "initializeMcp",
      "bindHostMetadataUpdates",
      "syncPrompts",
      "syncSkills",
      "syncTools",
    ]);
    await ownerState.owner.stop();
    await shutdownOAuth(ownerState.oauthRuntime);
  });

  it("R14-02: synchronous throw in warm deferred launchHostInitialization transitions session to failed instead of wedging in cached", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const modules = await loadHostModules();
    const initMod = await import("../../init-catalog.ts");
    const oauthSpy = vi.fn<() => ReturnType<typeof createOAuthRuntime>>(() => createOAuthRuntime());
    modules.init = {
      ...initMod,
      createOAuthRuntime: oauthSpy,
      buildHostInitOptions: () => {
        throw new Error("sync boom in deferred init");
      },
    };
    const session = new HostSession();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await bootstrapHostSession({
      pi: host.api,
      ctx: host.context,
      wasFrozen: false,
      previousState: null,
      options: { config: { mcpServers: {} } },
      sessionConfig: { mcpServers: {} },
      programmaticConfig: true,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      session,
      modules,
      isCurrentStart: () => true,
      onInvalidated: async () => undefined,
      getSnapshot: () => ({
        config: { mcpServers: {} },
        configPath: undefined,
        cacheEnabled: false,
        owner: null,
        oauthRuntime: null,
      }),
      applyPatch: () => undefined,
      syncCachedPrompts: () => undefined,
      syncCatalog: () => true,
      isFrozen: () => false,
      syncPrompts: () => undefined,
      syncSkills: () => undefined,
      syncTools: () => undefined,
      syncDeferred: () => undefined,
      isSyncedWithState: () => true,
      syncMetadataNames: () => undefined,
    });

    expect(session.phase).toBe("cached");
    const owner = requireValue(session.currentOwner);
    const pending = session.startLive();
    expect(pending).not.toBeNull();
    await expect(pending).rejects.toThrow("sync boom in deferred init");
    await vi.waitFor(() => {
      expect(session.phase).toBe("failed");
      expect(owner.isActive()).toBe(false);
    });
    expect(session.failureMessage).toContain("sync boom in deferred init");
    expect(oauthSpy).toHaveBeenCalledOnce();
  });

  it("R14-03: calls stopStaleInitState before onInvalidated when Pi runtime invalidates during initializeMcp", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const modules = await loadHostModules();
    const initMod = await import("../../init-catalog.ts");
    const state = createTestState();
    const order: string[] = [];
    const gate = Promise.withResolvers<McpExtensionState>();

    modules.init = {
      ...initMod,
      initializeMcp: vi.fn<typeof initMod.initializeMcp>(() => gate.promise),
      stopStaleInitState: vi.fn<typeof initMod.stopStaleInitState>(async (staleState, flush) => {
        order.push("stopStaleInitState");
        await initMod.stopStaleInitState(staleState, flush);
      }),
    };

    const session = new HostSession();
    await bootstrapHostSession({
      pi: host.api,
      ctx: host.context,
      wasFrozen: false,
      previousState: null,
      options: { config: { mcpServers: {} } },
      sessionConfig: { mcpServers: {} },
      programmaticConfig: true,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      session,
      modules,
      isCurrentStart: () => true,
      onInvalidated: async () => {
        order.push("onInvalidated");
        session.end();
      },
      getSnapshot: () => ({
        config: { mcpServers: {} },
        configPath: undefined,
        cacheEnabled: false,
        owner: null,
        oauthRuntime: null,
      }),
      applyPatch: () => undefined,
      syncCachedPrompts: () => undefined,
      syncCatalog: () => true,
      isFrozen: () => false,
      syncPrompts: () => undefined,
      syncSkills: () => undefined,
      syncTools: () => undefined,
      syncDeferred: () => undefined,
      isSyncedWithState: () => true,
      syncMetadataNames: () => undefined,
    });

    const pending = requireValue(session.startLive());
    vi.spyOn(host.api, "getFlag").mockImplementation(() => {
      throw new Error("Pi runtime disposed");
    });
    gate.resolve(state);
    await expect(pending).rejects.toThrow("Pi runtime invalidated during MCP startup");

    expect(order).toEqual(["stopStaleInitState", "onInvalidated"]);
    expect(state.owner.isActive()).toBe(false);
    await shutdownOAuth(state.oauthRuntime);
  });

  it("R14-04: retireDuplicate tears down active state/owner and session_start awaits its cleanup promise", async () => {
    const first = await createTestExtensionContext("builtin");
    const second = await createTestExtensionContext("builtin");
    onTestFinished(async () => {
      await first.dispose();
      await second.dispose();
    });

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
    Object.defineProperty(first.api, "events", { value: makeEvents(), configurable: true });
    Object.defineProperty(second.api, "events", { value: makeEvents(), configurable: true });

    const runtimeA = new McpHostRuntime(first.api, { config: { mcpServers: {} } });
    const runtimeB = new McpHostRuntime(second.api, { config: { mcpServers: {} } });
    runtimeA.install();
    runtimeB.install();

    const startOf = (host: typeof first) =>
      requireValue(
        host.resourceLoader
          .getExtensions()
          .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
      );

    await startOf(second)({ type: "session_start", reason: "startup" }, second.context);
    await runtimeB.getToolState();
    const ownerB = requireValue(runtimeB.owner);
    expect(ownerB.isActive()).toBe(true);

    await startOf(first)({ type: "session_start", reason: "startup" }, first.context);
    await runtimeA.getToolState();
    const ownerA = requireValue(runtimeA.owner);
    expect(ownerA.isActive()).toBe(true);

    await startOf(second)({ type: "session_start", reason: "resume" }, first.context);

    expect(runtimeB.isActiveHost()).toBe(false);
    expect(ownerB.isActive()).toBe(false);
    expect(runtimeB.state).toBeNull();
    expect(runtimeA.isActiveHost()).toBe(true);
    expect(ownerA.isActive()).toBe(true);

    const shutdownA = requireValue(
      first.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );
    await shutdownA({ type: "session_shutdown", reason: "quit" }, first.context);
  });

  it("R14-05: setServerDisabled awaits in-flight bootstrapPromise before capturing owner", async () => {
    const dir = await makeTempDir("pi-mcp-r14-05-");
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: { demo: { url: "https://example.test/mcp" } },
      }),
    );

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, { configPath });
    runtime.install();

    const startHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
    );
    const shutdownHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );

    const configReadGate = Promise.withResolvers<undefined>();
    const afterConfigRead = Promise.withResolvers<undefined>();
    const originalBind = MetadataCacheMod.bindServerWorkingDirectories;
    let pausedOnce = false;
    vi.spyOn(MetadataCacheMod, "bindServerWorkingDirectories").mockImplementation((cfg, cwd) => {
      const bound = originalBind(cfg, cwd);
      if (!pausedOnce && bound.mcpServers["demo"]?.disabled !== true) {
        pausedOnce = true;
        afterConfigRead.resolve(undefined);
      }
      return bound;
    });
    const HostCatalogMod = await import("../../host-catalog.ts");
    const origVerified = HostCatalogMod.verifiedCatalogCache;
    let heldBootstrap = false;
    vi.spyOn(HostCatalogMod, "verifiedCatalogCache").mockImplementation(async (cfg, cache) => {
      if (!heldBootstrap) {
        heldBootstrap = true;
        await configReadGate.promise;
      }
      return origVerified(cfg, cache);
    });

    const startPromise = startHandler({ type: "session_start", reason: "startup" }, host.context);
    await afterConfigRead.promise;
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: { demo: { url: "https://example.test/mcp", disabled: true } },
      }),
    );
    const togglePromise = runtime.setServerDisabled("demo", true, host.context);
    configReadGate.resolve(undefined);
    await startPromise;
    const toggleResult = await togglePromise;

    expect(toggleResult).toEqual({ applied: true, outcome: "disabled" });
    expect(runtime.config.mcpServers["demo"]?.disabled).toBe(true);
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, host.context);
  });

  it("R14-06: clears directToolsFrozen in applyDirectToolConfigChanges and setServerDisabled", async () => {
    const dir = await makeTempDir("pi-mcp-r14-06-");
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        settings: { freezeDirectTools: true },
        mcpServers: { demo: { url: "https://example.test/mcp" } },
      }),
    );

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, { configPath });
    runtime.install();

    const startHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
    );
    const shutdownHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );

    await startHandler({ type: "session_start", reason: "startup" }, host.context);
    await runtime.getToolState();
    expect(runtime.directToolsFrozen).toBe(true);

    runtime.applyDirectToolConfigChanges(new Map([["demo", true]]));
    expect(runtime.directToolsFrozen).toBe(false);

    runtime.directToolsFrozen = true;
    await writeFile(
      configPath,
      JSON.stringify({
        settings: { freezeDirectTools: true },
        mcpServers: { demo: { url: "https://example.test/mcp", disabled: true } },
      }),
    );
    const result = await runtime.setServerDisabled("demo", true, host.context);
    expect(result).toEqual({ applied: true, outcome: "disabled" });
    expect(runtime.directToolsFrozen).toBe(false);

    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, host.context);
  });

  it("R14-07: resets services/toolLoader on shutdown so post-shutdown print restart retains canDeferPrint, and resets save queue on /new", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { demo: { url: "https://example.test/mcp", lifecycle: "lazy" } } },
    });
    runtime.install();

    const callbacks = (type: ExtensionEvent["type"]) =>
      host.resourceLoader.getExtensions().extensions.flatMap((ext) => ext.handlers.get(type) ?? []);
    const emit = (event: ExtensionEvent, ctx = host.context) =>
      requireValue(callbacks(event.type)[0])(event, ctx);

    await emit({ type: "session_start", reason: "startup" });
    await runtime.getToolState();
    expect(runtime.state).not.toBeNull();

    const saveCallbacks = host.resourceLoader
      .getExtensions()
      .extensions.flatMap((ext) => ext.handlers.get("working_session_save") ?? []);
    const holdA = new AbortController();
    if (saveCallbacks[0]) {
      await saveCallbacks[0](
        { type: "working_session_save", boundary: "settled", signal: holdA.signal },
        host.context,
      );
    }
    await emit({ type: "session_start", reason: "new" });
    const syncSpy = vi.spyOn(runtime, "syncToolSurface");
    holdA.abort();
    expect(syncSpy).not.toHaveBeenCalled();

    await emit({ type: "session_shutdown", reason: "quit" });
    const tryStartSpy = vi.spyOn(PrintDeferredController.prototype, "tryStart");
    await emit({ type: "session_start", reason: "startup" }, { ...host.context, mode: "print" });

    expect(tryStartSpy).toHaveBeenCalledOnce();
    expect(runtime.state).toBeNull();

    await emit({ type: "session_shutdown", reason: "quit" });
  });

  it("R14-08: does not re-activate Session A pins in Session B before Session B catalog replaces them", async () => {
    const dir = await makeTempDir("pi-mcp-r14-08-");
    const agentDir = join(dir, "agent");
    const configPath = join(dir, "mcp.json");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const alphaDef: ServerEntry = {
      url: "https://alpha.example.test/mcp",
      auth: false,
      directTools: true,
    };
    const betaDef: ServerEntry = {
      url: "https://beta.example.test/mcp",
      auth: false,
      directTools: true,
    };
    await writeFile(configPath, JSON.stringify({ mcpServers: { alpha: alphaDef } }));
    saveMetadataCache(
      {
        version: 2,
        servers: {
          alpha: {
            configHash: computeServerHash(alphaDef),
            cachedAt: Date.now(),
            tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
            resources: [],
          },
          beta: {
            configHash: computeServerHash(betaDef),
            cachedAt: Date.now(),
            tools: [{ name: "pong", inputSchema: { type: "object", properties: {} } }],
            resources: [],
          },
        },
      },
      true,
      [],
      undefined,
      agentDir,
    );

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, { configPath });
    runtime.install();

    const startHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
    );
    const shutdownHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );

    await startHandler({ type: "session_start", reason: "startup" }, host.context);
    expect(host.api.getActiveTools()).toContain("mcp__alpha__ping");

    host.api.setActiveTools([]);
    await writeFile(configPath, JSON.stringify({ mcpServers: { beta: betaDef } }));
    const setActiveSpy = vi.spyOn(host.api, "setActiveTools");

    await startHandler({ type: "session_start", reason: "new" }, host.context);

    for (const [tools] of setActiveSpy.mock.calls) {
      expect(tools).not.toContain("mcp__alpha__ping");
    }
    expect(host.api.getActiveTools()).toContain("mcp__beta__pong");

    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, host.context);
  });

  it("R14-09: fences resources_discover and before_agent_start after awaits when session is replaced or shut down", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { demo: { url: "https://example.test/mcp" } } },
    });
    runtime.install();

    const callbacks = (type: ExtensionEvent["type"]) =>
      host.resourceLoader.getExtensions().extensions.flatMap((ext) => ext.handlers.get(type) ?? []);
    const startHandler = requireValue(callbacks("session_start")[0]);
    const shutdownHandler = requireValue(callbacks("session_shutdown")[0]);
    const discoverHandler = requireValue(callbacks("resources_discover")[0]);
    const beforeStartHandler = requireValue(callbacks("before_agent_start")[0]);

    await startHandler({ type: "session_start", reason: "startup" }, host.context);

    const syncGate = Promise.withResolvers<ExtensionContext>();
    vi.spyOn(runtime, "syncWorkingDirectory").mockImplementationOnce(() => syncGate.promise);
    const systemPromptOptions: { sections: Record<string, string> } = { sections: {} };
    const beforePromise = beforeStartHandler(
      {
        type: "before_agent_start",
        prompt: "hi",
        messageType: "user",
        systemPromptOptions,
      },
      host.context,
    );
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, host.context);
    syncGate.resolve(host.context);
    await beforePromise;
    expect(systemPromptOptions.sections).toEqual({});

    const printCtx = { ...host.context, mode: "print" as const };
    const printGate = Promise.withResolvers<undefined>();
    vi.spyOn(PrintDeferredController.prototype, "tryStart").mockImplementationOnce(async () => {
      await printGate.promise;
      return;
    });
    const printStart = startHandler({ type: "session_start", reason: "startup" }, printCtx);
    const discoverPromise = discoverHandler(
      { type: "resources_discover", cwd: printCtx.cwd, reason: "startup" },
      printCtx,
    );
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, printCtx);
    printGate.resolve(undefined);
    await printStart;
    expect(await discoverPromise).toBeUndefined();
  });

  it("R14-13: lifecycle fences stale reconnect/closeIdleServer across generations and clears backoff on unregisterServer", async () => {
    const connectGate1 = Promise.withResolvers<ServerConnection>();
    const connectGate2 = Promise.withResolvers<ServerConnection>();
    const closeGate1 = Promise.withResolvers<undefined>();
    const closeGate2 = Promise.withResolvers<undefined>();
    let connectCalls = 0;
    let closeCalls = 0;
    const manager = new McpServerManager();
    vi.spyOn(manager, "getConnection").mockReturnValue(undefined);
    vi.spyOn(manager, "connect").mockImplementation(() => {
      connectCalls += 1;
      return connectCalls === 1 ? connectGate1.promise : connectGate2.promise;
    });
    vi.spyOn(manager, "isIdle").mockReturnValue(true);
    const closeSpy = vi.spyOn(manager, "close").mockImplementation(async () => {
      closeCalls += 1;
      await (closeCalls === 1 ? closeGate1.promise : closeGate2.promise);
    });
    vi.spyOn(manager, "closeAll").mockResolvedValue(undefined);

    const lifecycle = new McpLifecycleManager(manager, () => false);
    const onReconnect = vi.fn<(name: string) => void>();
    const onReconnectFailure = vi.fn<(name: string, error: unknown) => void>();
    const onIdleShutdown = vi.fn<(name: string) => void>();
    lifecycle.setReconnectCallback(onReconnect);
    lifecycle.setReconnectFailureCallback(onReconnectFailure);
    lifecycle.setIdleShutdownCallback(onIdleShutdown);

    const defA: ServerEntry = { url: "https://a.example.test/mcp", lifecycle: "keep-alive" };
    const defIdle: ServerEntry = { url: "https://idle.example.test/mcp", lifecycle: "lazy" };
    lifecycle.registerServer("a", defA);
    lifecycle.markKeepAlive("a", defA);
    lifecycle.registerServer("idle", defIdle, { idleTimeout: 1 });

    lifecycle.startHealthChecks(10);
    await vi.waitFor(() => {
      expect(connectCalls).toBe(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    lifecycle.unregisterServer("a");
    lifecycle.registerServer("a", defA);
    lifecycle.markKeepAlive("a", defA);

    lifecycle.unregisterServer("idle");
    lifecycle.registerServer("idle", defIdle, { idleTimeout: 1 });

    connectGate1.resolve(createConnectedEntry(defA));
    closeGate1.resolve(undefined);
    await delay(25);

    expect(onReconnect).not.toHaveBeenCalled();
    expect(onReconnectFailure).not.toHaveBeenCalled();
    expect(onIdleShutdown).not.toHaveBeenCalled();

    connectGate2.resolve(createConnectedEntry(defA));
    closeGate2.resolve(undefined);
    await lifecycle.gracefulShutdown();
  });

  it("R14-14: McpStateCleanup.stop runs cleanupRuntimeSkills after owner.stop, and stopRejectedInitialization settles and reports all rejections", async () => {
    const dir = await makeTempDir("pi-mcp-r14-14-");
    const agentDir = join(dir, "agent");
    const owner = createMcpRuntimeOwner();
    const skillsRuntimeId = createSkillsRuntimeId();
    const state = createTestState({ owner, agentDir, skillsRuntimeId });
    const runtimeDir = getRuntimeSkillsDir(skillsRuntimeId, agentDir);
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(join(runtimeDir, "skill.md"), "# skill");

    const order: string[] = [];
    owner.addCleanup(async () => {
      order.push("owner.stop");
      expect(existsSync(runtimeDir)).toBe(true);
    });

    await new McpStateCleanup(state).stop("test_stop", () => {
      order.push("flush");
    });

    expect(order).toEqual(["flush", "owner.stop"]);
    expect(existsSync(runtimeDir)).toBe(false);
    await shutdownOAuth(state.oauthRuntime);

    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const badOwner: McpRuntimeOwner = {
      ...createMcpRuntimeOwner(),
      stop: vi.fn<() => Promise<void>>(async () => {
        throw new Error("owner stop boom");
      }),
    };
    const oauthRuntime = createOAuthRuntime();
    await stopRejectedInitialization(badOwner, oauthRuntime);
    expect(badOwner.stop).toHaveBeenCalledWith("MCP initialization failed");
    expect(consoleErr).toHaveBeenCalledWith(expect.stringContaining("owner stop boom"));
  });

  it("R14-15: direct tool executor re-checks state/owner identity, propagates session cancellation, and clones context lazily", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    const cancellingExec = createDirectToolExecutor(
      () => null,
      () => Promise.reject(new Error("session_restart")),
      { serverName: "demo", originalName: "ping", prefixedName: "demo_ping", description: "ping" },
    );
    await expect(
      cancellingExec(
        "c1",
        {},
        undefined,
        undefined,
        host.runner.createToolContext("c1", undefined),
      ),
    ).rejects.toThrow("session_restart");

    const stateA = createTestState();
    const stateB = createTestState();
    let currentState: McpExtensionState | null = null;
    const replacedExec = createDirectToolExecutor(
      () => currentState,
      async () => {
        currentState = stateB;
        return stateA;
      },
      { serverName: "demo", originalName: "ping", prefixedName: "demo_ping", description: "ping" },
    );
    await expect(
      replacedExec("c2", {}, undefined, undefined, host.runner.createToolContext("c2", undefined)),
    ).rejects.toThrow("MCP session replaced");

    const def: ServerEntry = { url: "https://demo.example.test/mcp" };
    const liveState = createTestState({ config: { mcpServers: { demo: def } } });
    const conn = createConnectedEntry(def);
    conn.tools = [{ name: "ping", inputSchema: { type: "object", properties: {} } }];
    liveState.manager.getAllConnections().set("demo", conn);
    vi.spyOn(liveState.manager, "getConnection").mockReturnValue(conn);

    const guardedRead = vi.fn<() => never>(() => {
      throw new Error("must not read guarded property");
    });
    const rawCtx = host.runner.createToolContext("c3", undefined);
    Object.defineProperty(rawCtx, "modelRegistry", {
      get: guardedRead,
      enumerable: true,
      configurable: true,
    });
    let receivedSignal: AbortSignal | undefined;
    let receivedDescriptor: PropertyDescriptor | undefined;
    const directExec = createDirectToolExecutor(
      () => liveState,
      () => null,
      { serverName: "demo", originalName: "ping", prefixedName: "demo_ping", description: "ping" },
      {
        beforeExecute: async (_id, ctx) => {
          receivedSignal = ctx.signal;
          receivedDescriptor = Object.getOwnPropertyDescriptor(ctx, "modelRegistry");
        },
      },
    );
    const result = await directExec("c3", {}, undefined, undefined, rawCtx);
    expect(result.isError).toBeUndefined();
    expect(guardedRead).not.toHaveBeenCalled();
    expect(receivedDescriptor).toMatchObject({ get: guardedRead });
    expect(receivedSignal).toBeDefined();

    await Promise.all([
      stateA.owner.stop(),
      stateB.owner.stop(),
      liveState.owner.stop(),
      shutdownOAuth(stateA.oauthRuntime),
      shutdownOAuth(stateB.oauthRuntime),
      shutdownOAuth(liveState.oauthRuntime),
    ]);
  });

  it("R14-16: McpHostTools.registerProxyTool fences inactive_duplicate and calls hydratePrint", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    let active = false;
    const hydratePrint = vi.fn<(ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>>(
      async () => undefined,
    );
    const fakeHost: McpAdapterHost = {
      state: null,
      owner: null,
      initPromise: null,
      config: { mcpServers: {} },
      configPath: undefined,
      programmaticConfig: true,
      directToolsFrozen: false,
      syncToolSurface: () => undefined,
      isActiveHost: () => active,
      applyDirectToolConfigChanges: () => undefined,
      setServerDisabled: async () => ({ applied: false }),
      syncWorkingDirectory: async (ctx) => ctx,
      ensureCommandState: async () => null,
      getToolState: async () => ({
        content: [{ type: "text", text: "MCP not initialized" }],
        details: { error: "not_initialized" },
        isError: true,
      }),
    };

    const registered = new Map<string, ToolDefinition>();
    const registerSpy = vi.spyOn(host.api, "registerTool").mockImplementation((def) => {
      registered.set(def.name, def);
    });

    const hostTools = new McpHostTools(host.api, fakeHost, {}, hydratePrint);
    hostTools.syncGateways({ mcpServers: {} }, null, new Map());
    expect(registerSpy).toHaveBeenCalled();

    const mcpTool = requireValue(registered.get("mcp"));
    const toolCtx = host.runner.createToolContext("t1", undefined);
    const inactiveResult = await mcpTool.execute("t1", {}, undefined, undefined, toolCtx);
    expect(inactiveResult.isError).toBe(true);
    expect(inactiveResult.details).toEqual({ error: "inactive_duplicate" });
    expect(hydratePrint).not.toHaveBeenCalled();

    active = true;
    const activeResult = await mcpTool.execute(
      "t2",
      { action: "status" },
      undefined,
      undefined,
      toolCtx,
    );
    expect(hydratePrint).toHaveBeenCalledOnce();
    expect(activeResult.isError).toBe(true);
  });
});
