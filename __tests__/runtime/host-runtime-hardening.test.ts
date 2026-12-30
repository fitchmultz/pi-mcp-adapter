import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import { createDirectToolExecutor } from "../../direct-tools.ts";
import { restoreCachedMetadata, verifiedCatalogCache } from "../../host-catalog.ts";
import { McpHostCommands } from "../../host-commands.ts";
import { resolveRawHostConfig } from "../../host-config-resolve.ts";
import type { McpAdapterHost } from "../../host-contract.ts";
import {
  applyLiveServerDisabledToggle,
  bootstrapHostSession,
  loadHostModules,
} from "../../host-live-toggle.ts";
import * as HostLiveToggleMod from "../../host-live-toggle.ts";
import { PrintDeferredController } from "../../host-print-bootstrap.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import {
  HostPromptRegistry,
  resolveFallbackMcpToolRenderers,
  stageHostReconcile,
} from "../../host-registered-servers.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import {
  canPreserveFrozenTools,
  HostReconcileCoordinator,
  HostSession,
} from "../../host-session.ts";
import { McpStateCleanup, stopRejectedInitialization } from "../../host-state-cleanup.ts";
import { McpHostTools } from "../../host-tools.ts";
import { WorkingSessionCoordinator } from "../../host-working-session.ts";
import { McpLifecycleManager } from "../../lifecycle.ts";
import {
  isLiteralBearerToken,
  isLiteralRecordKey,
  setLiteralSecretFields,
} from "../../literal-secrets.ts";
import { createOAuthRuntime, shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { createSkillsRuntimeId, getRuntimeSkillsDir } from "../../mcp-skills-fs.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  saveMetadataCache,
  type MetadataCache,
} from "../../metadata-cache.ts";
import * as MetadataCacheMod from "../../metadata-cache.ts";
import { createMcpRuntimeOwner, type McpRuntimeOwner } from "../../runtime-owner.ts";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import { McpServersPromptState } from "../../mcp-servers-prompt.ts";
import type { McpExtensionState } from "../../state.ts";
import type { McpConfig, PromptMetadata, ServerCacheEntry, ServerEntry } from "../../types.ts";
import { SAVED_TOOL_OWNERS } from "../../tool-branch.ts";
import type { UiServerHandle } from "../../ui-server-contracts.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createConnectedEntry(definition: ServerEntry): ServerConnection {
  const [clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  vi.spyOn(client, "callTool").mockResolvedValue({
    content: [{ type: "text", text: "ok" }],
  });
  vi.spyOn(client, "close").mockResolvedValue(undefined);
  return {
    client,
    transport: clientTransport,
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    status: "connected",
    lastUsedAt: Date.now(),
    definition,
  };
}

function createStubUiHandle(serverName: string, close: (reason?: string) => void): UiServerHandle {
  return {
    url: "http://127.0.0.1:0",
    port: 0,
    sessionToken: "tok",
    serverName,
    toolName: "view",
    close,
    sendToolInput: () => undefined,
    sendToolResult: () => undefined,
    sendResultPatch: () => undefined,
    sendToolCancelled: () => undefined,
    sendHostContext: () => undefined,
    getSessionMessages: () => ({
      prompts: [],
      notifications: [],
      intents: [],
      contexts: [],
    }),
    takeModelContext: () => undefined,
    getStreamSummary: () => undefined,
  };
}

describe("host-runtime hardening R14-01..R14-20", () => {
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
      if (!pausedOnce && bound.mcpServers.demo?.disabled !== true) {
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
    expect(runtime.config.mcpServers.demo?.disabled).toBe(true);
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

  it("R14-10: ignores stale onReconcileInterrupted callbacks after session ceases to be current", async () => {
    const coordinator = new HostReconcileCoordinator();
    let current = true;
    await coordinator.execute(
      async (hooks) => {
        current = false;
        hooks.onReconcileInterrupted("stale-server", true);
      },
      () => undefined,
      () => current,
    );

    let observed = new Map<string, boolean>();
    await coordinator.execute(
      async (hooks) => {
        observed = new Map(hooks.interruptedServers);
      },
      () => undefined,
      () => true,
    );
    expect(observed.size).toBe(0);
  });

  it("R14-11: catches cache saveAsync failures during reconcile, runs skills before onSurfaceChanged, and stops after inactive transition", async () => {
    const dir = await makeTempDir("pi-mcp-r14-11-");
    const agentDir = join(dir, "agent");
    const cachePath = getMetadataCachePath(agentDir);
    await mkdir(cachePath, { recursive: true });

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const owner = createMcpRuntimeOwner();
    const def: ServerEntry = { url: "https://example.test/mcp", lifecycle: "eager" };
    const state = createTestState({
      owner,
      agentDir,
      metadataCacheEnabled: true,
      config: { mcpServers: {} },
    });
    const connected = createConnectedEntry(def);
    let demoConnected = false;
    vi.spyOn(state.manager, "getConnection").mockImplementation((name) =>
      name === "demo" && demoConnected ? connected : undefined,
    );
    vi.spyOn(state.manager, "connect").mockImplementation(async () => {
      demoConnected = true;
      return connected;
    });
    const onSurfaceChanged = vi.fn<() => void>();

    const result = await reconcileSessionState({
      state,
      ctx: host.context,
      previousConfig: { mcpServers: {} },
      nextConfig: { mcpServers: { demo: def } },
      cwdChanged: false,
      cwd: host.context.cwd,
      cacheEnabled: true,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner,
      onSurfaceChanged,
    });

    expect(result.connectOutcomes.get("demo")).toEqual({ outcome: "connected", toolCount: 0 });
    expect(onSurfaceChanged).toHaveBeenCalledOnce();
    await owner.stop();
    await shutdownOAuth(state.oauthRuntime);

    const owner2 = createMcpRuntimeOwner();
    const state2 = createTestState({
      owner: owner2,
      config: {
        mcpServers: {
          a: { url: "https://a.example.test/mcp" },
        },
      },
    });
    const addSpy = vi.spyOn(state2.lifecycle, "registerServer");
    vi.spyOn(state2.manager, "close").mockImplementation(async () => undefined);
    const prevOAuth = state2.oauthRuntime;
    const onSurface2 = vi.fn<() => void>();
    let stopPromise: Promise<void> | undefined;
    await expect(
      reconcileSessionState({
        state: state2,
        ctx: host.context,
        previousConfig: state2.config,
        nextConfig: { mcpServers: { b: { url: "https://b.example.test/mcp" } } },
        cwdChanged: false,
        cwd: host.context.cwd,
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        owner: owner2,
        onConfigApplied: () => {
          stopPromise = owner2.stop("stopped during transitions");
        },
        onSurfaceChanged: onSurface2,
      }),
    ).rejects.toThrow("stopped during transitions");
    await stopPromise;
    expect(addSpy).not.toHaveBeenCalled();
    expect(onSurface2).not.toHaveBeenCalled();
    await shutdownOAuth(prevOAuth);
  });

  it("R14-12: clears retired server records synchronously before onConfigApplied and keeps applyDisabledReconcile config atomic", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const owner = createMcpRuntimeOwner();
    const uiClose = vi.fn<(reason?: string) => void>();
    const def: ServerEntry = { url: "https://demo.example.test/mcp" };
    const state = createTestState({
      owner,
      config: { mcpServers: { demo: def } },
      uiServer: createStubUiHandle("demo", uiClose),
    });
    state.toolMetadata.set("demo", [
      {
        name: "demo_ping",
        originalName: "ping",
        description: "ping",
      },
    ]);
    state.approvedToolCalls.set("demo\u0000ping", true);

    let metadataPresentAtApply = true;
    let approvalsAtApply = -1;
    let uiServerAtApply: unknown = "unset";

    await reconcileSessionState({
      state,
      ctx: host.context,
      previousConfig: state.config,
      nextConfig: { mcpServers: {} },
      cwdChanged: false,
      cwd: host.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner,
      onConfigApplied: () => {
        metadataPresentAtApply = state.toolMetadata.has("demo");
        approvalsAtApply = state.approvedToolCalls.size;
        uiServerAtApply = state.uiServer;
      },
      onSurfaceChanged: () => undefined,
    });

    expect(metadataPresentAtApply).toBe(false);
    expect(approvalsAtApply).toBe(0);
    expect(uiServerAtApply).toBeNull();
    expect(uiClose).toHaveBeenCalledWith("server_reconfigured");
    await owner.stop();
    await shutdownOAuth(state.oauthRuntime);

    const dir = await makeTempDir("pi-mcp-r14-12-");
    const configPath = join(dir, "mcp.json");
    const nextDef: ServerEntry = { url: "https://demo.example.test/mcp", lifecycle: "eager" };
    await writeFile(configPath, JSON.stringify({ mcpServers: { demo: nextDef } }));

    const owner2 = createMcpRuntimeOwner();
    const initialConfig: McpConfig = {
      mcpServers: { demo: { ...nextDef, disabled: true } },
    };
    const state2 = createTestState({ owner: owner2, config: initialConfig });
    const session = new HostSession();
    session.begin(owner2);
    session.ready(state2);
    let hostConfig: McpConfig = initialConfig;
    const applySurface = vi.fn<() => void>();
    vi.spyOn(state2.manager, "connect").mockImplementation(async () => {
      await owner2.stop("aborted after config applied");
      throw new Error("aborted after config applied");
    });

    await expect(
      applyLiveServerDisabledToggle({
        serverName: "demo",
        disabled: false,
        pi: host.api,
        options: { configPath },
        ctx: host.context,
        session,
        reconcile: new HostReconcileCoordinator(),
        getConfig: () => hostConfig,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        initModule: undefined,
        applyConfig: (next) => {
          hostConfig = next;
        },
        applySurface,
        refreshSurface: () => undefined,
      }),
    ).rejects.toThrow("aborted after config applied");

    expect(hostConfig).toBe(state2.config);
    expect(hostConfig.mcpServers.demo?.disabled).toBeUndefined();
    expect(applySurface).not.toHaveBeenCalled();
    await shutdownOAuth(state2.oauthRuntime);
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

  it("R14-17: preserves getters/prototype in stageHostReconcile, threads agentDir in fallback renderers, and hardens HostPromptRegistry", async () => {
    const dir = await makeTempDir("pi-mcp-r14-17-");
    const customAgentDir = join(dir, "custom-agent");
    const otherAgentDir = join(dir, "other-agent");
    vi.stubEnv("PI_CODING_AGENT_DIR", otherAgentDir);

    const def: ServerEntry = { url: "https://docs.example.test/mcp", toolPrefix: "none" };
    const config: McpConfig = { mcpServers: { docs: def } };
    saveMetadataCache(
      {
        version: 2,
        servers: {
          docs: {
            configHash: computeServerHash(def),
            cachedAt: Date.now(),
            tools: [{ name: "lookup_doc", inputSchema: { type: "object", properties: {} } }],
            resources: [],
          },
        },
      },
      true,
      [],
      undefined,
      customAgentDir,
    );

    expect(
      resolveFallbackMcpToolRenderers("lookup_doc", config, true, otherAgentDir),
    ).toBeUndefined();
    expect(
      resolveFallbackMcpToolRenderers("lookup_doc", config, true, customAgentDir),
    ).toBeDefined();

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const getterSpy = vi.fn<() => never>(() => {
      throw new Error("guarded getter invoked");
    });
    const protoMarker = { protoMethod: () => "preserved" };
    const protoCtx: ExtensionContext = { ...host.context, cwd: join(dir, "other") };
    Reflect.setPrototypeOf(protoCtx, protoMarker);
    Object.defineProperty(protoCtx, "guarded", {
      get: getterSpy,
      enumerable: true,
      configurable: true,
    });
    let seenCtx: ExtensionContext | undefined;
    stageHostReconcile({
      agentDir: customAgentDir,
      pi: host.api,
      ctx: protoCtx,
      options: {
        config,
        transformConfig: (cfg, ctx) => {
          seenCtx = ctx;
          return cfg;
        },
      },
      sessionConfig: config,
      runtimeCwd: join(dir, "runtime"),
      cwdChanged: false,
      directToolsFrozen: false,
      previous: { config, configPath: undefined, cacheEnabled: true },
    });
    expect(getterSpy).not.toHaveBeenCalled();
    expect(Reflect.getPrototypeOf(requireValue(seenCtx))).toBe(protoMarker);
    expect(seenCtx?.cwd).toBe(join(dir, "runtime"));

    const registeredCommands = new Map<
      string,
      {
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      }
    >();
    vi.spyOn(host.api, "registerCommand").mockImplementation((name, cmd) => {
      registeredCommands.set(name, cmd);
    });

    let liveState: McpExtensionState | null = null;
    const hydratedState = createTestState({ config });
    const registry = new HostPromptRegistry(
      host.api,
      () => liveState,
      async (ctx) => {
        liveState = hydratedState;
        await hydratedState.owner.stop("stopped right after hydration");
        return ctx;
      },
    );
    const promptMeta: PromptMetadata = {
      serverName: "docs",
      originalName: "summarize",
      commandName: "mcp__docs__summarize",
      description: "Summarize",
      arguments: [],
    };
    hydratedState.promptMetadata.set("docs", [promptMeta]);
    registry.syncFromState(
      config,
      {
        version: 2,
        servers: {
          docs: {
            configHash: computeServerHash(def),
            cachedAt: Date.now(),
            tools: [],
            resources: [],
            prompts: [{ name: "summarize", description: "Summarize" }],
          },
        },
      },
      false,
    );
    const registered = requireValue(registeredCommands.get("mcp__docs__summarize"));

    await expect(registered.handler("", host.commandContext)).rejects.toThrow(
      "stopped right after hydration",
    );

    registry.clear();
    expect(await registered.getArgumentCompletions?.("a")).toBeNull();
    await shutdownOAuth(hydratedState.oauthRuntime);
  });

  it("R14-18: uses serverDefinitionsEqual + serverToolExposureOrderEqual (+ isGlobal) in frozen/stage checks and threads sessionAgentDir", async () => {
    const baseA: ServerEntry = {
      url: "https://example.test/mcp",
      toolExposure: { "*": "hidden", read: "direct" },
    };
    const reorderedB: ServerEntry = {
      url: "https://example.test/mcp",
      toolExposure: { read: "direct", "*": "hidden" },
    };
    const cfgA: McpConfig = {
      settings: { freezeDirectTools: true },
      mcpServers: { demo: baseA },
    };
    const cfgB: McpConfig = {
      settings: { freezeDirectTools: true },
      mcpServers: { demo: reorderedB },
    };

    expect(
      canPreserveFrozenTools(
        true,
        { config: cfgA, configPath: undefined, cacheEnabled: true },
        { config: cfgB, configPath: undefined, cacheEnabled: true },
      ),
    ).toBe(false);

    const plain: ServerEntry = { url: "https://example.test/mcp", bearerToken: "tok" };
    const literal = setLiteralSecretFields(
      { url: "https://example.test/mcp", bearerToken: "tok" },
      { bearerToken: true },
    );
    expect(
      canPreserveFrozenTools(
        true,
        {
          config: { settings: { freezeDirectTools: true }, mcpServers: { demo: plain } },
          configPath: undefined,
          cacheEnabled: true,
        },
        {
          config: { settings: { freezeDirectTools: true }, mcpServers: { demo: literal } },
          configPath: undefined,
          cacheEnabled: true,
        },
      ),
    ).toBe(false);

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const sessionDef: ServerEntry = { url: "https://example.test/mcp" };
    const applyDeferred = vi.fn<() => void>();
    const controller = new PrintDeferredController({
      pi: host.api,
      options: {},
      sessionConfig: { mcpServers: { demo: sessionDef } },
      envRaw: undefined,
      envDirectToolOverride: undefined,
      currentGeneration: () => 1,
      isActiveHost: () => true,
      transformPromptCommand: async () => undefined,
      shutdown: async () => undefined,
      applyDeferred,
      hydrate: async () => undefined,
    });
    await controller.tryStart(host.context, 1);
    expect(applyDeferred).toHaveBeenCalledTimes(1);
    await controller.refresh(host.context);
    expect(applyDeferred).toHaveBeenCalledTimes(1);
    setGlobalServerDefinition(sessionDef, true);
    await controller.refresh(host.context);
    expect(applyDeferred).toHaveBeenCalledTimes(2);

    const dir = await makeTempDir("pi-mcp-r14-18-");
    const customAgentDir = join(dir, "custom-agent");
    const otherAgentDir = join(dir, "other-agent");
    const projectDir = join(dir, "project");
    await mkdir(projectDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", otherAgentDir);
    const encoded = projectDir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
    const sessionDir = join(customAgentDir, "sessions", `--${encoded}--`);
    await mkdir(sessionDir, { recursive: true });

    const cachedDef: ServerEntry = {
      url: "https://cached.example.test/mcp",
      auth: false,
      directTools: true,
    };
    saveMetadataCache(
      {
        version: 2,
        servers: {
          cached: {
            configHash: computeServerHash(cachedDef),
            cachedAt: Date.now(),
            tools: [{ name: "from_custom_agent", inputSchema: { type: "object", properties: {} } }],
            resources: [],
          },
        },
      },
      true,
      [],
      undefined,
      customAgentDir,
    );

    const sessionManager = SessionManager.create(projectDir, sessionDir);
    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { cached: cachedDef } },
    });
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
    await startHandler(
      { type: "session_start", reason: "startup" },
      { ...host.context, cwd: projectDir, sessionManager },
    );
    expect(host.api.getActiveTools()).toContain("mcp__cached__from_custom_agent");
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, host.context);
  });

  it("R14-19: transformHostConfig copies literal-secret tags only for strictly equal values; McpHostCommands re-snapshots ctx with state.owner and uses Object.hasOwn", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    const originalEntry: ServerEntry = setLiteralSecretFields(
      {
        url: "https://api.example.test/mcp",
        bearerToken: "secret-token",
        headers: { "X-Keep": "keep-val", "X-Swap": "orig-val" },
        env: { KEEP_ENV: "env-keep", SWAP_ENV: "env-orig" },
      },
      { bearerToken: true, headers: ["X-Keep", "X-Swap"], env: ["KEEP_ENV", "SWAP_ENV"] },
    );
    const resolved = resolveRawHostConfig({
      pi: host.api,
      ctx: host.context,
      sessionConfig: { mcpServers: { api: originalEntry } },
      options: {
        transformConfig: (cfg) => {
          const entry = requireValue(cfg.mcpServers.api);
          entry.bearerToken = "${REPLACED_TOKEN}";
          if (entry.headers) {
            entry.headers["X-Swap"] = "${REPLACED_HEADER}";
          }
          if (entry.env) {
            entry.env.SWAP_ENV = "${REPLACED_ENV}";
          }
          return cfg;
        },
      },
    });
    const out = requireValue(resolved.config.mcpServers.api);
    expect(isLiteralBearerToken(out)).toBe(false);
    expect(isLiteralRecordKey(out.headers, "X-Keep")).toBe(true);
    expect(isLiteralRecordKey(out.headers, "X-Swap")).toBe(false);
    expect(isLiteralRecordKey(out.env, "KEEP_ENV")).toBe(true);
    expect(isLiteralRecordKey(out.env, "SWAP_ENV")).toBe(false);

    const registeredCommands = new Map<
      string,
      { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
    >();
    vi.spyOn(host.api, "registerCommand").mockImplementation((name, cmd) => {
      registeredCommands.set(name, cmd);
    });

    const hydratedState = createTestState({ config: { mcpServers: {} } });
    let currentOwner: McpRuntimeOwner | null = null;
    let currentState: McpExtensionState | null = null;
    const notifications: Array<{ message: string; level: string }> = [];
    const fakeHost: McpAdapterHost = {
      get state() {
        return currentState;
      },
      get owner() {
        return currentOwner;
      },
      initPromise: null,
      config: { mcpServers: {} },
      configPath: undefined,
      programmaticConfig: false,
      directToolsFrozen: false,
      syncToolSurface: () => undefined,
      applyDirectToolConfigChanges: () => undefined,
      setServerDisabled: async () => ({ applied: false }),
      syncWorkingDirectory: async (ctx) => ctx,
      ensureCommandState: async () => {
        currentOwner = hydratedState.owner;
        currentState = hydratedState;
        return hydratedState;
      },
      getToolState: async () => hydratedState,
    };

    new McpHostCommands(host.api, fakeHost).register();
    const mcpCmd = requireValue(registeredCommands.get("mcp"));

    const cmdCtx: ExtensionCommandContext = {
      ...host.commandContext,
      hasUI: true,
      ui: {
        ...host.commandContext.ui,
        notify: (message, level = "info") => {
          notifications.push({ message, level });
        },
      },
    };

    await mcpCmd.handler("disable toString", cmdCtx);
    expect(notifications).toContainEqual({
      message: 'Server "toString" not found in effective config',
      level: "error",
    });

    currentOwner = null;
    currentState = null;
    const reconnectState = createTestState({ config: { mcpServers: {} } });
    let stopPromise: Promise<void> | undefined;
    const fakeHost2: McpAdapterHost = {
      ...fakeHost,
      get state() {
        return currentState;
      },
      get owner() {
        return currentOwner;
      },
      ensureCommandState: async () => {
        currentOwner = reconnectState.owner;
        currentState = reconnectState;
        return reconnectState;
      },
      consumePendingSkillReload: () => {
        stopPromise = reconnectState.owner.stop("stopped before reload");
        return true;
      },
    };
    registeredCommands.clear();
    new McpHostCommands(host.api, fakeHost2).register();
    const reloadSpy = vi.fn<() => Promise<void>>(async () => undefined);
    await expect(
      requireValue(registeredCommands.get("mcp")).handler("reconnect", {
        ...cmdCtx,
        reload: reloadSpy,
      }),
    ).rejects.toThrow("stopped before reload");
    await stopPromise;
    expect(reloadSpy).not.toHaveBeenCalled();

    await Promise.all([
      hydratedState.owner.stop(),
      reconnectState.owner.stop(),
      shutdownOAuth(hydratedState.oauthRuntime),
      shutdownOAuth(reconnectState.oauthRuntime),
    ]);
  });

  it("R14-20: deletes stale resourceCounts, skips disabled servers in verifiedCatalogCache, fences branchEpoch, and syncs when onToolMetadataUpdated is unbound", async () => {
    const def: ServerEntry = {
      url: "https://demo.example.test/mcp",
      auth: false,
      exposeResources: false,
    };
    const state = createTestState({ config: { mcpServers: { demo: def } } });
    state.resourceCounts.set("demo", 5);
    const cachedWithoutResources: ServerCacheEntry = {
      configHash: computeServerHash(def),
      cachedAt: Date.now(),
      tools: [],
      resources: [],
    };
    Reflect.deleteProperty(cachedWithoutResources, "resources");
    vi.spyOn(MetadataCacheMod, "isServerCacheUsable").mockReturnValueOnce(true);
    restoreCachedMetadata(state, {
      name: "demo",
      definition: def,
      cachedEntry: cachedWithoutResources,
    });
    expect(state.resourceCounts.has("demo")).toBe(false);

    const disabledDef: ServerEntry = { url: "https://disabled.example.test/mcp", disabled: true };
    const rawCache: MetadataCache = {
      version: 2,
      servers: {
        demo: {
          configHash: computeServerHash(def),
          cachedAt: Date.now(),
          tools: [],
          resources: [],
        },
        off: {
          configHash: computeServerHash(disabledDef),
          cachedAt: Date.now(),
          tools: [{ name: "secret", inputSchema: { type: "object", properties: {} } }],
          resources: [],
        },
      },
    };
    const verified = await verifiedCatalogCache(
      { mcpServers: { demo: def, off: disabledDef } },
      rawCache,
    );
    expect(verified?.servers.demo).toBeDefined();
    expect(verified?.servers.off).toBeUndefined();

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const coordinator = new WorkingSessionCoordinator();
    const sessionManager = SessionManager.inMemory(host.context.cwd);
    sessionManager.appendCustomEntry(SAVED_TOOL_OWNERS, [{ name: "demo_ping", server: "demo" }]);

    const activateGate = Promise.withResolvers<{ state: McpExtensionState } | null>();
    const syncToolSurface = vi.fn<() => void>();
    const setActiveTools = vi.fn<(tools: string[]) => void>();
    const sampleSourceInfo = requireValue(host.api.getAllTools()[0]).sourceInfo;
    const piSurface: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools"> = {
      getAllTools: () => [
        {
          name: "demo_ping",
          description: "ping",
          parameters: { type: "object", properties: {} },
          exposure: "hidden",
          sourceInfo: sampleSourceInfo,
        },
      ],
      getActiveTools: () => [],
      setActiveTools,
    };

    const savedCtx = {
      ...host.context,
      sessionManager,
      getPendingTools: () => ["demo_ping"],
      getPendingMcpTools: () => ["demo_ping"],
    };
    const recoveryPromise = coordinator.recoverSavedMcpTools(null, savedCtx, {
      config: { mcpServers: { demo: def } },
      activate: () => activateGate.promise,
      pi: piSurface,
      serverForTool: (name) => (name === "demo_ping" ? "demo" : undefined),
      syncToolSurface,
    });

    coordinator.restoreBranch(
      { ...host.context, sessionManager },
      {
        pi: piSurface,
        serverForTool: () => undefined,
      },
    );
    vi.spyOn(state.manager, "connect").mockResolvedValue(createConnectedEntry(def));
    activateGate.resolve({ state });
    await recoveryPromise;

    expect(syncToolSurface).not.toHaveBeenCalled();
    expect(setActiveTools).not.toHaveBeenCalled();

    const stateUnbound = createTestState({ config: { mcpServers: { demo: def } } });
    delete stateUnbound.onToolMetadataUpdated;
    const connectedEntry = createConnectedEntry(def);
    let isConnected = false;
    vi.spyOn(stateUnbound.manager, "getConnection").mockImplementation(() =>
      isConnected ? connectedEntry : undefined,
    );
    vi.spyOn(stateUnbound.manager, "connect").mockImplementation(async () => {
      isConnected = true;
      return connectedEntry;
    });

    const coordinator2 = new WorkingSessionCoordinator();
    const syncUnbound = vi.fn<() => void>();
    await coordinator2.recoverSavedMcpTools(stateUnbound, savedCtx, {
      config: { mcpServers: { demo: def } },
      activate: async () => ({ state: stateUnbound }),
      pi: piSurface,
      serverForTool: (name) => (name === "demo_ping" ? "demo" : undefined),
      syncToolSurface: syncUnbound,
    });
    expect(syncUnbound).toHaveBeenCalledOnce();

    await Promise.all([
      state.owner.stop(),
      stateUnbound.owner.stop(),
      shutdownOAuth(state.oauthRuntime),
      shutdownOAuth(stateUnbound.oauthRuntime),
    ]);
  });

  it("Review-1: threads custom session agentDir and cache policy into createInitialState for eager discovery writes, adoptDiskCatalog, and reconcile", async () => {
    const dir = await makeTempDir("pi-mcp-r14-review1-");
    const defaultAgentDir = join(dir, "default-agent");
    const projectDir = join(dir, "project");
    const inProjectAgentDir = join(projectDir, ".custom-agent");
    const externalAgentDir = join(dir, "external-agent");
    await mkdir(defaultAgentDir, { recursive: true });
    await mkdir(inProjectAgentDir, { recursive: true });
    await mkdir(externalAgentDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", defaultAgentDir);

    const encoded = projectDir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
    const inProjectSessionDir = join(inProjectAgentDir, "sessions", `--${encoded}--`);
    const externalSessionDir = join(externalAgentDir, "sessions", `--${encoded}--`);
    await mkdir(inProjectSessionDir, { recursive: true });
    await mkdir(externalSessionDir, { recursive: true });

    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const eagerDef: ServerEntry = {
      command: process.execPath,
      args: [fixtureServer],
      cwd: projectDir,
      lifecycle: "eager",
      directTools: true,
    };

    // Part A: untrusted project with in-project custom agentDir and a cold eager server.
    // Eager startup discovery must NOT write metadata cache to default PI_CODING_AGENT_DIR
    // or the untrusted in-project agentDir.
    const hostA = await createTestExtensionContext("builtin");
    onTestFinished(() => hostA.dispose());
    const runtimeA = new McpHostRuntime(hostA.api, {
      config: { mcpServers: { demo: eagerDef } },
    });
    runtimeA.install();
    const startA = requireValue(
      hostA.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
    );
    const shutdownA = requireValue(
      hostA.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );
    const sessionManagerA = SessionManager.create(projectDir, inProjectSessionDir);
    await startA(
      { type: "session_start", reason: "startup" },
      {
        ...hostA.context,
        cwd: projectDir,
        sessionManager: sessionManagerA,
        isProjectTrusted: () => false,
      },
    );
    await runtimeA.getToolState();
    const stateA = requireValue(runtimeA.state);
    expect(stateA.agentDir).toBe(inProjectAgentDir);
    expect(stateA.metadataCacheEnabled).toBe(false);
    expect(stateA.toolMetadata.get("demo")?.map((t) => t.name)).toContain("mcp__demo__noop");
    await shutdownA({ type: "session_shutdown", reason: "quit" }, hostA.context);
    expect(existsSync(getMetadataCachePath(defaultAgentDir))).toBe(false);
    expect(existsSync(getMetadataCachePath(inProjectAgentDir))).toBe(false);

    // Part B: trusted project with external custom agentDir and a cold eager server.
    // Eager discovery must write the cache to externalAgentDir (NOT defaultAgentDir),
    // and subsequent adoptDiskCatalog + reconcileSessionState must use externalAgentDir.
    const lazyDef: ServerEntry = {
      url: "https://custom-agent.example.test/mcp",
      auth: false,
      lifecycle: "lazy",
    };
    const hostB = await createTestExtensionContext("builtin");
    onTestFinished(() => hostB.dispose());
    const runtimeB = new McpHostRuntime(hostB.api, {
      config: { mcpServers: { demo: eagerDef, lazy: lazyDef } },
    });
    runtimeB.install();
    const startB = requireValue(
      hostB.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
    );
    const shutdownB = requireValue(
      hostB.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );
    const sessionManagerB = SessionManager.create(projectDir, externalSessionDir);
    await startB(
      { type: "session_start", reason: "startup" },
      {
        ...hostB.context,
        cwd: projectDir,
        sessionManager: sessionManagerB,
        isProjectTrusted: () => true,
      },
    );
    await runtimeB.getToolState();
    const stateB = requireValue(runtimeB.state);
    expect(stateB.agentDir).toBe(externalAgentDir);
    expect(stateB.metadataCacheEnabled).toBe(true);
    await vi.waitFor(() => {
      expect(existsSync(getMetadataCachePath(externalAgentDir))).toBe(true);
    });
    expect(existsSync(getMetadataCachePath(defaultAgentDir))).toBe(false);

    // Write an updated cache entry strictly in externalAgentDir and verify adoptDiskCatalog
    // and reconcileSessionState read it via explicit/state agentDir.
    saveMetadataCache(
      {
        version: 2,
        servers: {
          lazy: {
            configHash: computeServerHash(lazyDef),
            cachedAt: Date.now(),
            tools: [
              { name: "from_external_agent", inputSchema: { type: "object", properties: {} } },
            ],
            resources: [],
          },
        },
      },
      true,
      [],
      undefined,
      externalAgentDir,
    );

    const session = new HostSession();
    session.begin(stateB.owner);
    session.ready(stateB);
    const adopted = await session.adoptDiskCatalog(
      { mcpServers: { lazy: lazyDef } },
      externalAgentDir,
    );
    expect(adopted).toEqual({ changed: true, complete: true });
    expect(stateB.toolMetadata.get("lazy")?.map((t) => t.name)).toContain(
      "mcp__lazy__from_external_agent",
    );

    stateB.toolMetadata.clear();
    await reconcileSessionState({
      state: stateB,
      ctx: {
        ...hostB.context,
        cwd: projectDir,
        sessionManager: sessionManagerB,
        isProjectTrusted: () => true,
      },
      previousConfig: { mcpServers: {} },
      nextConfig: { mcpServers: { lazy: lazyDef } },
      cwd: projectDir,
      cacheEnabled: true,
      cwdChanged: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: stateB.owner,
      onSurfaceChanged: () => undefined,
    });
    expect(stateB.agentDir).toBe(externalAgentDir);
    expect(stateB.toolMetadata.get("lazy")?.map((t) => t.name)).toContain(
      "mcp__lazy__from_external_agent",
    );

    await shutdownB({ type: "session_shutdown", reason: "quit" }, hostB.context);
    expect(existsSync(getMetadataCachePath(defaultAgentDir))).toBe(false);
  });

  it("Review-2: ensureServices does not resurrect services after shutdown, keeping next print session deferrable", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    const loadGate = Promise.withResolvers<Awaited<ReturnType<typeof loadHostModules>>>();
    const loadStarted = Promise.withResolvers<undefined>();
    const realModulesPromise = loadHostModules();
    const loadSpy = vi.spyOn(HostLiveToggleMod, "loadHostModules").mockImplementationOnce(() => {
      loadStarted.resolve(undefined);
      return loadGate.promise;
    });
    const createServicesSpy = vi.spyOn(HostLiveToggleMod, "createHostServices");

    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { lazy: { url: "https://lazy.example.test/mcp", lifecycle: "lazy" } } },
    });
    runtime.install();

    const startHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? [])[0],
    );
    const resourcesHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("resources_discover") ?? [])[0],
    );
    const shutdownHandler = requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_shutdown") ?? [])[0],
    );

    // Trigger ensureServices via resources_discover and pause it mid-await.
    const discoverPromise = resourcesHandler(
      { type: "resources_discover", cwd: host.context.cwd, reason: "startup" },
      host.context,
    );
    await loadStarted.promise;
    expect(loadSpy).toHaveBeenCalledOnce();

    // Shutdown fires while ensureServices is awaiting loadHostModules().
    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, host.context);

    // Now resolve the paused module load. It must NOT resurrect this.services.
    loadGate.resolve(await realModulesPromise);
    await discoverPromise;
    expect(createServicesSpy).not.toHaveBeenCalled();

    // A subsequent print-mode session_start must still be eligible for canDeferPrint
    // (because this.services remained null) and therefore NOT call createHostServices.
    const printCtx: ExtensionContext = {
      ...host.context,
      mode: "print",
      sessionManager: SessionManager.inMemory(host.context.cwd),
    };
    await startHandler({ type: "session_start", reason: "startup" }, printCtx);
    expect(createServicesSpy).not.toHaveBeenCalled();

    await shutdownHandler({ type: "session_shutdown", reason: "quit" }, printCtx);
  });

  it("Review-3: PrintDeferredController invalidates stage reuse and frozen prompt when session agentDir changes with same cwd and trust (both differing and equal cache eligibility)", async () => {
    const dir = await makeTempDir("pi-mcp-r14-review3-");
    const projectDir = join(dir, "project");
    const outsideAgentDirA = join(dir, "outside-agent-a");
    const outsideAgentDirB = join(dir, "outside-agent-b");
    const insideAgentDir = join(projectDir, ".inside-agent");
    await mkdir(outsideAgentDirA, { recursive: true });
    await mkdir(outsideAgentDirB, { recursive: true });
    await mkdir(insideAgentDir, { recursive: true });

    const encoded = projectDir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
    const outsideSessionDirA = join(outsideAgentDirA, "sessions", `--${encoded}--`);
    const outsideSessionDirB = join(outsideAgentDirB, "sessions", `--${encoded}--`);
    const insideSessionDir = join(insideAgentDir, "sessions", `--${encoded}--`);
    await mkdir(outsideSessionDirA, { recursive: true });
    await mkdir(outsideSessionDirB, { recursive: true });
    await mkdir(insideSessionDir, { recursive: true });

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    const makeBeforeAgentEvent = () => ({
      type: "before_agent_start" as const,
      messageType: "user" as const,
      prompt: "hi",
      systemPrompt: "sys",
      systemPromptOptions: {
        cwd: projectDir,
        selectedTools: [],
        hiddenTools: [],
        toolSnippets: {},
        toolGuidelines: {},
        promptGuidelines: [],
        appendSystemPrompt: "",
        sections: {},
        contextFiles: [],
        skills: [],
      },
    });

    const ctxOutsideA: ExtensionContext = {
      ...host.context,
      mode: "print",
      cwd: projectDir,
      isProjectTrusted: () => false,
      sessionManager: SessionManager.create(projectDir, outsideSessionDirA),
    };
    const ctxOutsideB: ExtensionContext = {
      ...host.context,
      mode: "print",
      cwd: projectDir,
      isProjectTrusted: () => false,
      sessionManager: SessionManager.create(projectDir, outsideSessionDirB),
    };
    const ctxInside: ExtensionContext = {
      ...host.context,
      mode: "print",
      cwd: projectDir,
      isProjectTrusted: () => false,
      sessionManager: SessionManager.create(projectDir, insideSessionDir),
    };

    const createController = () => {
      const applyDeferred = vi.fn<() => void>();
      const promptState = new McpServersPromptState();
      const freezeSpy = vi.spyOn(promptState, "freezeSection");
      const controller = new PrintDeferredController({
        pi: host.api,
        options: {},
        sessionConfig: {
          mcpServers: {
            demo: { url: "https://example.test/mcp", lifecycle: "lazy" },
          },
          settings: { freezeDirectTools: true },
        },
        envRaw: undefined,
        envDirectToolOverride: undefined,
        currentGeneration: () => 1,
        isActiveHost: () => true,
        transformPromptCommand: async () => undefined,
        shutdown: async () => undefined,
        applyDeferred,
        hydrate: async () => promptState,
      });
      return { controller, applyDeferred, freezeSpy };
    };

    // Case 1: switch between two external agentDirs where BOTH allow caching
    // (same cwd, trust, config, and cache eligibility). Frozen prompt must NOT carry over.
    const sameEligibility = createController();
    expect(await sameEligibility.controller.tryStart(ctxOutsideA, 1)).toBeUndefined();
    expect(sameEligibility.applyDeferred).toHaveBeenCalledTimes(1);
    expect(
      await sameEligibility.controller.handleBeforeAgentStart(
        makeBeforeAgentEvent(),
        ctxOutsideA,
        false,
      ),
    ).toBe(true);
    expect(sameEligibility.controller.needsRefresh(ctxOutsideB)).toBe(true);
    await sameEligibility.controller.refresh(ctxOutsideB);
    expect(sameEligibility.applyDeferred).toHaveBeenCalledTimes(2);
    await sameEligibility.controller.ensureHydrated(ctxOutsideB);
    expect(sameEligibility.freezeSpy).not.toHaveBeenCalled();

    // Case 2: switch from external agentDir (cache enabled) to in-project agentDir (cache disabled).
    const changedEligibility = createController();
    expect(await changedEligibility.controller.tryStart(ctxOutsideA, 1)).toBeUndefined();
    expect(changedEligibility.applyDeferred).toHaveBeenCalledTimes(1);
    expect(
      await changedEligibility.controller.handleBeforeAgentStart(
        makeBeforeAgentEvent(),
        ctxOutsideA,
        false,
      ),
    ).toBe(true);
    expect(changedEligibility.controller.needsRefresh(ctxInside)).toBe(true);
    await changedEligibility.controller.refresh(ctxInside);
    expect(changedEligibility.applyDeferred).toHaveBeenCalledTimes(2);
    await changedEligibility.controller.ensureHydrated(ctxInside);
    expect(changedEligibility.freezeSpy).not.toHaveBeenCalled();
  });

  it("Review-4: session_shutdown for reload preserves loaded MCP tools in Pi active tool list", async () => {
    const dir = await makeTempDir("pi-mcp-r14-reload-");
    const agentDir = join(dir, "agent");
    const projectDir = join(dir, "project");
    await mkdir(agentDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const serverDef: ServerEntry = {
      command: process.execPath,
      args: [fixtureServer],
      cwd: projectDir,
      lifecycle: "eager",
    };

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { local: serverDef } },
    });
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

    await startHandler(
      { type: "session_start", reason: "startup" },
      { ...host.context, cwd: projectDir },
    );
    await runtime.getToolState();
    await vi.waitFor(() => {
      expect(host.api.getAllTools().some((tool) => tool.name === "mcp__local__noop")).toBe(true);
    });

    // Simulate Pi activating a deferred MCP tool (as tool_search / branch navigation does).
    host.api.setActiveTools([...host.api.getActiveTools(), "mcp__local__noop"]);
    expect(host.api.getActiveTools()).toContain("mcp__local__noop");

    // Reload shutdown must NOT strip Pi-owned active tools before Pi reloads extensions.
    await shutdownHandler(
      { type: "session_shutdown", reason: "reload" },
      { ...host.context, cwd: projectDir },
    );
    expect(host.api.getActiveTools()).toContain("mcp__local__noop");
  });
});
