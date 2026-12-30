import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import { restoreCachedMetadata, verifiedCatalogCache } from "../../host-catalog.ts";
import { McpHostCommands } from "../../host-commands.ts";
import { resolveRawHostConfig } from "../../host-config-resolve.ts";
import type { McpAdapterHost } from "../../host-contract.ts";
import { applyLiveServerDisabledToggle, loadHostModules } from "../../host-live-toggle.ts";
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
import { WorkingSessionCoordinator } from "../../host-working-session.ts";
import {
  isLiteralBearerToken,
  isLiteralRecordKey,
  setLiteralSecretFields,
} from "../../literal-secrets.ts";
import { shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  saveMetadataCache,
  type MetadataCache,
} from "../../metadata-cache.ts";
import * as MetadataCacheMod from "../../metadata-cache.ts";
import { createMcpRuntimeOwner, type McpRuntimeOwner } from "../../runtime-owner.ts";
import { McpServersPromptState } from "../../mcp-servers-prompt.ts";
import type { McpExtensionState } from "../../state.ts";
import type { McpConfig, PromptMetadata, ServerCacheEntry, ServerEntry } from "../../types.ts";
import { SAVED_TOOL_OWNERS } from "../../tool-branch.ts";
import type { UiServerHandle } from "../../ui-server-contracts.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import {
  cleanupHardeningHarness,
  createConnectedEntry,
  makeTempDir,
} from "./host-runtime-hardening-harness.ts";

afterEach(cleanupHardeningHarness);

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

describe("host-runtime reconcile hardening R14-10..R14-12, R14-17..R14-20, Review-1..4", () => {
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
    expect(hostConfig.mcpServers["demo"]?.disabled).toBeUndefined();
    expect(applySurface).not.toHaveBeenCalled();
    await shutdownOAuth(state2.oauthRuntime);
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
          const entry = requireValue(cfg.mcpServers["api"]);
          entry.bearerToken = "${REPLACED_TOKEN}";
          if (entry.headers) {
            entry.headers["X-Swap"] = "${REPLACED_HEADER}";
          }
          if (entry.env) {
            entry.env["SWAP_ENV"] = "${REPLACED_ENV}";
          }
          return cfg;
        },
      },
    });
    const out = requireValue(resolved.config.mcpServers["api"]);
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
    expect(verified?.servers["demo"]).toBeDefined();
    expect(verified?.servers["off"]).toBeUndefined();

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
    await vi.waitFor(() => {
      expect(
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
        ),
      ).toBe("saved");
    });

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
