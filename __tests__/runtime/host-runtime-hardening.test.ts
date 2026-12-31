import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ExtensionContext,
  type ExtensionEvent,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { bootstrapHostSession, loadHostModules } from "../../host-live-toggle.ts";
import * as HostLiveToggleMod from "../../host-live-toggle.ts";
import { PrintDeferredController } from "../../host-print-bootstrap.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostSession } from "../../host-session.ts";
import { McpStateCleanup, stopRejectedInitialization } from "../../host-state-cleanup.ts";
import type { McpAdapterOptions } from "../../host-types.ts";
import { createOAuthRuntime, shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { createSkillsRuntimeId, getRuntimeSkillsDir } from "../../mcp-skills-fs.ts";
import { computeServerHash, saveMetadataCache } from "../../metadata-cache.ts";
import * as MetadataCacheMod from "../../metadata-cache.ts";
import { createMcpRuntimeOwner, type McpRuntimeOwner } from "../../runtime-owner.ts";
import type { McpExtensionState } from "../../state.ts";
import type { McpConfig, ServerEntry } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function openHostRuntime(options: McpAdapterOptions) {
  const host = await createTestExtensionContext("builtin");
  onTestFinished(() => host.dispose());
  const runtime = new McpHostRuntime(host.api, options);
  runtime.install();
  const callbacks = (type: string) =>
    host.resourceLoader.getExtensions().extensions.flatMap((ext) => ext.handlers.get(type) ?? []);
  const emit = (event: ExtensionEvent, ctx = host.context) =>
    requireValue(callbacks(event.type)[0])(event, ctx);
  return { host, runtime, callbacks, emit };
}

function createBootstrapArgs(
  host: Awaited<ReturnType<typeof createTestExtensionContext>>,
  session: HostSession,
  modules: Awaited<ReturnType<typeof loadHostModules>>,
  overrides: Partial<Parameters<typeof bootstrapHostSession>[0]> = {},
): Parameters<typeof bootstrapHostSession>[0] {
  const config: McpConfig = { mcpServers: {} };
  return {
    pi: host.api,
    ctx: host.context,
    wasFrozen: false,
    previousState: null,
    options: { config },
    sessionConfig: config,
    programmaticConfig: true,
    envRaw: undefined,
    envDirectToolOverride: undefined,
    session,
    modules,
    isCurrentStart: () => true,
    onInvalidated: async () => undefined,
    getSnapshot: () => ({
      config,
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
    ...overrides,
  };
}

describe("host-runtime bootstrap, duplicate retirement, and shutdown hardening", () => {
  it("keeps metadata updates live when the first tool sync fails", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const modules = await loadHostModules();
    const initMod = await import("../../init-catalog.ts");
    const session = new HostSession();
    const config: McpConfig = { mcpServers: {}, settings: { freezeDirectTools: false } };
    const ownerState = createTestState({ config });
    const syncTools = vi.fn<() => void>(() => {
      throw new Error("post-adopt sync failure");
    });
    let frozen = false;
    modules.init = {
      ...initMod,
      initializeMcp: async () => ownerState,
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const { initialization } = await bootstrapHostSession(
      createBootstrapArgs(host, session, modules, {
        options: { config },
        sessionConfig: config,
        getSnapshot: () => ({
          config,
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
        syncCatalog: () => false,
        isFrozen: () => frozen,
        syncTools,
        isSyncedWithState: () => false,
      }),
    );
    const resolvedState = await requireValue(session.startLive());
    await initialization;

    expect(resolvedState).toBe(ownerState);
    expect(session.phase).toBe("ready");
    expect(ownerState.onToolMetadataUpdated).toBeTypeOf("function");
    expect(syncTools).toHaveBeenCalled();
    await ownerState.owner.stop();
    await shutdownOAuth(ownerState.oauthRuntime);
  });

  it("transitions warm deferred bootstrap to failed on synchronous throw instead of wedging in cached", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const modules = await loadHostModules();
    const initMod = await import("../../init-catalog.ts");
    modules.init = {
      ...initMod,
      buildHostInitOptions: () => {
        throw new Error("sync boom in deferred init");
      },
    };
    const session = new HostSession();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await bootstrapHostSession(createBootstrapArgs(host, session, modules));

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
  });

  it("retires a stale owner before handing control back to the invalidated host", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const modules = await loadHostModules();
    const initMod = await import("../../init-catalog.ts");
    const state = createTestState();
    let activeAtHandoff: boolean | undefined;
    const gate = Promise.withResolvers<McpExtensionState>();

    modules.init = {
      ...initMod,
      initializeMcp: () => gate.promise,
    };

    const session = new HostSession();
    await bootstrapHostSession(
      createBootstrapArgs(host, session, modules, {
        onInvalidated: async () => {
          activeAtHandoff = state.owner.isActive();
          session.end();
        },
      }),
    );

    const pending = requireValue(session.startLive());
    vi.spyOn(host.api, "getFlag").mockImplementation(() => {
      throw new Error("Pi runtime disposed");
    });
    gate.resolve(state);
    await expect(pending).rejects.toThrow("Pi runtime invalidated during MCP startup");

    expect(activeAtHandoff).toBe(false);
    await shutdownOAuth(state.oauthRuntime);
  });

  it("tears down active state and owner when a duplicate adapter retires on session takeover", async () => {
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

    const handlerOf = (host: typeof first, type: ExtensionEvent["type"]) =>
      requireValue(
        host.resourceLoader
          .getExtensions()
          .extensions.flatMap((ext) => ext.handlers.get(type) ?? [])[0],
      );

    await handlerOf(second, "session_start")(
      { type: "session_start", reason: "startup" },
      second.context,
    );
    await runtimeB.getToolState();
    const ownerB = requireValue(runtimeB.owner);
    expect(ownerB.isActive()).toBe(true);

    await handlerOf(first, "session_start")(
      { type: "session_start", reason: "startup" },
      first.context,
    );
    await runtimeA.getToolState();
    const ownerA = requireValue(runtimeA.owner);
    expect(ownerA.isActive()).toBe(true);

    await handlerOf(second, "session_start")(
      { type: "session_start", reason: "resume" },
      first.context,
    );

    expect(runtimeB.isActiveHost()).toBe(false);
    expect(ownerB.isActive()).toBe(false);
    expect(runtimeB.state).toBeNull();
    expect(runtimeA.isActiveHost()).toBe(true);
    expect(ownerA.isActive()).toBe(true);

    await handlerOf(first, "session_shutdown")(
      { type: "session_shutdown", reason: "quit" },
      first.context,
    );
  });

  it("awaits in-flight bootstrap before capturing owner in setServerDisabled", async () => {
    const dir = await makeTempDir("pi-mcp-toggle-bootstrap-");
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { demo: { url: "https://example.test/mcp" } } }),
    );

    const { host, runtime, emit } = await openHostRuntime({ configPath });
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

    const startPromise = emit({ type: "session_start", reason: "startup" });
    await afterConfigRead.promise;
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { demo: { url: "https://example.test/mcp", disabled: true } } }),
    );
    const togglePromise = runtime.setServerDisabled("demo", true, host.context);
    configReadGate.resolve(undefined);
    await startPromise;
    const toggleResult = await togglePromise;

    expect(toggleResult).toEqual({ applied: true, outcome: "disabled" });
    expect(runtime.config.mcpServers["demo"]?.disabled).toBe(true);
    await emit({ type: "session_shutdown", reason: "quit" });
  });

  it("clears directToolsFrozen in applyDirectToolConfigChanges and setServerDisabled", async () => {
    const dir = await makeTempDir("pi-mcp-freeze-clear-");
    const configPath = join(dir, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        settings: { freezeDirectTools: true },
        mcpServers: { demo: { url: "https://example.test/mcp" } },
      }),
    );

    const { host, runtime, emit } = await openHostRuntime({ configPath });
    await emit({ type: "session_start", reason: "startup" });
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

    await emit({ type: "session_shutdown", reason: "quit" });
  });

  it("resets services on shutdown so post-shutdown print stays deferrable, and resets save queue on /new", async () => {
    const { host, runtime, callbacks, emit } = await openHostRuntime({
      config: { mcpServers: { demo: { url: "https://example.test/mcp", lifecycle: "lazy" } } },
    });

    await emit({ type: "session_start", reason: "startup" });
    await runtime.getToolState();
    expect(runtime.state).not.toBeNull();

    const saveHandler = callbacks("working_session_save")[0];
    const holdA = new AbortController();
    if (saveHandler) {
      await saveHandler(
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

  it("does not resurrect services if ensureServices resolves after shutdown", async () => {
    const loadGate = Promise.withResolvers<Awaited<ReturnType<typeof loadHostModules>>>();
    const loadStarted = Promise.withResolvers<undefined>();
    const realModulesPromise = loadHostModules();
    const loadSpy = vi.spyOn(HostLiveToggleMod, "loadHostModules").mockImplementationOnce(() => {
      loadStarted.resolve(undefined);
      return loadGate.promise;
    });
    const createServicesSpy = vi.spyOn(HostLiveToggleMod, "createHostServices");

    const { host, emit } = await openHostRuntime({
      config: { mcpServers: { lazy: { url: "https://lazy.example.test/mcp", lifecycle: "lazy" } } },
    });

    const discoverPromise = emit({
      type: "resources_discover",
      cwd: host.context.cwd,
      reason: "startup",
    });
    await loadStarted.promise;
    expect(loadSpy).toHaveBeenCalledOnce();

    await emit({ type: "session_shutdown", reason: "quit" });
    loadGate.resolve(await realModulesPromise);
    await discoverPromise;
    expect(createServicesSpy).not.toHaveBeenCalled();

    const printCtx: ExtensionContext = {
      ...host.context,
      mode: "print",
      sessionManager: SessionManager.inMemory(host.context.cwd),
    };
    await emit({ type: "session_start", reason: "startup" }, printCtx);
    expect(createServicesSpy).not.toHaveBeenCalled();
    await emit({ type: "session_shutdown", reason: "quit" }, printCtx);
  });

  it("does not re-activate Session A direct-tool pins in Session B during /new", async () => {
    const dir = await makeTempDir("pi-mcp-session-pins-");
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

    const { host, emit } = await openHostRuntime({ configPath });
    await emit({ type: "session_start", reason: "startup" });
    expect(host.api.getActiveTools()).toContain("mcp__alpha__ping");

    host.api.setActiveTools([]);
    await writeFile(configPath, JSON.stringify({ mcpServers: { beta: betaDef } }));
    const setActiveSpy = vi.spyOn(host.api, "setActiveTools");

    await emit({ type: "session_start", reason: "new" });
    for (const [tools] of setActiveSpy.mock.calls) {
      expect(tools).not.toContain("mcp__alpha__ping");
    }
    expect(host.api.getActiveTools()).toContain("mcp__beta__pong");
    await emit({ type: "session_shutdown", reason: "quit" });
  });

  it("fences before_agent_start and resources_discover after awaits when session shuts down", async () => {
    const { host, runtime, emit } = await openHostRuntime({
      config: { mcpServers: { demo: { url: "https://example.test/mcp" } } },
    });

    await emit({ type: "session_start", reason: "startup" });
    const syncGate = Promise.withResolvers<ExtensionContext>();
    vi.spyOn(runtime, "syncWorkingDirectory").mockImplementationOnce(() => syncGate.promise);
    const systemPromptOptions = {
      cwd: host.context.cwd,
      selectedTools: [],
      hiddenTools: [],
      toolSnippets: {},
      toolGuidelines: {},
      promptGuidelines: [],
      appendSystemPrompt: "",
      sections: {},
      contextFiles: [],
      skills: [],
    };
    const beforePromise = emit({
      type: "before_agent_start",
      prompt: "hi",
      messageType: "user",
      systemPrompt: "sys",
      systemPromptOptions,
    });
    await emit({ type: "session_shutdown", reason: "quit" });
    syncGate.resolve(host.context);
    await beforePromise;
    expect(systemPromptOptions.sections).toEqual({});

    const printCtx = { ...host.context, mode: "print" as const };
    const printGate = Promise.withResolvers<undefined>();
    vi.spyOn(PrintDeferredController.prototype, "tryStart").mockImplementationOnce(async () => {
      await printGate.promise;
      return;
    });
    const printStart = emit({ type: "session_start", reason: "startup" }, printCtx);
    const discoverPromise = emit(
      { type: "resources_discover", cwd: printCtx.cwd, reason: "startup" },
      printCtx,
    );
    await emit({ type: "session_shutdown", reason: "quit" }, printCtx);
    printGate.resolve(undefined);
    await printStart;
    expect(await discoverPromise).toBeUndefined();
  });

  it("preserves loaded MCP tools in Pi active tool list across reload shutdown", async () => {
    const dir = await makeTempDir("pi-mcp-reload-tools-");
    const agentDir = join(dir, "agent");
    const projectDir = join(dir, "project");
    await mkdir(agentDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const serverDef: ServerEntry = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
      cwd: projectDir,
      lifecycle: "eager",
    };

    const { host, runtime, emit } = await openHostRuntime({
      config: { mcpServers: { local: serverDef } },
    });
    const projectCtx = { ...host.context, cwd: projectDir };
    await emit({ type: "session_start", reason: "startup" }, projectCtx);
    await runtime.getToolState();
    await vi.waitFor(() => {
      expect(host.api.getAllTools().some((tool) => tool.name === "mcp__local__noop")).toBe(true);
    });

    host.api.setActiveTools([...host.api.getActiveTools(), "mcp__local__noop"]);
    expect(host.api.getActiveTools()).toContain("mcp__local__noop");

    await emit({ type: "session_shutdown", reason: "reload" }, projectCtx);
    expect(host.api.getActiveTools()).toContain("mcp__local__noop");
  });

  it("cleans up runtime skills after owner.stop and reports all stopRejectedInitialization failures", async () => {
    const dir = await makeTempDir("pi-mcp-state-cleanup-");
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
});
