import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import { restoreCachedMetadata, verifiedCatalogCache } from "../../host-catalog.ts";
import { applyLiveServerDisabledToggle } from "../../host-live-toggle.ts";
import { PrintDeferredController } from "../../host-print-bootstrap.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import {
  canPreserveFrozenTools,
  HostReconcileCoordinator,
  HostSession,
} from "../../host-session.ts";
import { WorkingSessionCoordinator } from "../../host-working-session.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
import { shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  isServerCacheUsable,
  type MetadataCache,
} from "../../metadata-cache.ts";
import { createMcpRuntimeOwner } from "../../runtime-owner.ts";
import type { McpExtensionState } from "../../state.ts";
import { SAVED_TOOL_OWNERS } from "../../tool-branch.ts";
import type { McpConfig, ServerEntry } from "../../types.ts";
import type { UiServerHandle } from "../../ui-server-contracts.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import { createConnectedEntry } from "./host-runtime-hardening-harness.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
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

describe("host session reconcile, toggle atomicity, and branch recovery", () => {
  it("catches async cache-save failures during reconcile and still notifies surface changes", async () => {
    const dir = await makeTempDir("pi-mcp-reconcile-cache-fail-");
    const agentDir = join(dir, "agent");
    await mkdir(getMetadataCachePath(agentDir), { recursive: true });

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
    onTestFinished(async () => {
      await owner.stop();
      await shutdownOAuth(state.oauthRuntime);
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
  });

  it("stops reconcile transitions when the owner stops during onConfigApplied", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const owner = createMcpRuntimeOwner();
    const state = createTestState({
      owner,
      config: { mcpServers: { a: { url: "https://a.example.test/mcp" } } },
    });
    onTestFinished(() => shutdownOAuth(state.oauthRuntime));

    const registerSpy = vi.spyOn(state.lifecycle, "registerServer");
    vi.spyOn(state.manager, "close").mockResolvedValue(undefined);
    const onSurfaceChanged = vi.fn<() => void>();
    let stopPromise: Promise<void> | undefined;

    await expect(
      reconcileSessionState({
        state,
        ctx: host.context,
        previousConfig: state.config,
        nextConfig: { mcpServers: { b: { url: "https://b.example.test/mcp" } } },
        cwdChanged: false,
        cwd: host.context.cwd,
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        owner,
        onConfigApplied: () => {
          stopPromise = owner.stop("stopped during transitions");
        },
        onSurfaceChanged,
      }),
    ).rejects.toThrow("stopped during transitions");
    await stopPromise;
    expect(registerSpy).not.toHaveBeenCalled();
    expect(onSurfaceChanged).not.toHaveBeenCalled();
  });

  it("clears retired server records synchronously before onConfigApplied", async () => {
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
    onTestFinished(async () => {
      await owner.stop();
      await shutdownOAuth(state.oauthRuntime);
    });
    state.toolMetadata.set("demo", [
      { name: "demo_ping", originalName: "ping", description: "ping" },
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
  });

  it("keeps applyLiveServerDisabledToggle config atomic when owner aborts after apply", async () => {
    const dir = await makeTempDir("pi-mcp-toggle-atomic-");
    const configPath = join(dir, "mcp.json");
    const nextDef: ServerEntry = { url: "https://demo.example.test/mcp", lifecycle: "eager" };
    await writeFile(configPath, JSON.stringify({ mcpServers: { demo: nextDef } }));

    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const owner = createMcpRuntimeOwner();
    const initialConfig: McpConfig = {
      mcpServers: { demo: { ...nextDef, disabled: true } },
    };
    const state = createTestState({ owner, config: initialConfig });
    onTestFinished(() => shutdownOAuth(state.oauthRuntime));

    const session = new HostSession();
    session.begin(owner);
    session.ready(state);
    let hostConfig: McpConfig = initialConfig;
    const applySurface = vi.fn<() => void>();
    vi.spyOn(state.manager, "connect").mockImplementation(async () => {
      await owner.stop("aborted after config applied");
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

    expect(hostConfig).toBe(state.config);
    expect(hostConfig.mcpServers["demo"]?.disabled).toBeUndefined();
    expect(applySurface).not.toHaveBeenCalled();
  });

  it.each<{ label: string; before: ServerEntry; after: ServerEntry }>([
    {
      label: "toolExposure key order changes",
      before: {
        url: "https://example.test/mcp",
        toolExposure: { "*": "hidden", read: "direct" },
      },
      after: {
        url: "https://example.test/mcp",
        toolExposure: { read: "direct", "*": "hidden" },
      },
    },
    {
      label: "literalSecretFields provenance changes",
      before: { url: "https://example.test/mcp", bearerToken: "tok" },
      after: setLiteralSecretFields(
        { url: "https://example.test/mcp", bearerToken: "tok" },
        { bearerToken: true },
      ),
    },
  ])("invalidates canPreserveFrozenTools when $label", ({ before, after }) => {
    const prevConfig: McpConfig = {
      settings: { freezeDirectTools: true },
      mcpServers: { demo: before },
    };
    const nextConfig: McpConfig = {
      settings: { freezeDirectTools: true },
      mcpServers: { demo: after },
    };
    expect(
      canPreserveFrozenTools(
        true,
        { config: prevConfig, configPath: undefined, cacheEnabled: true },
        { config: nextConfig, configPath: undefined, cacheEnabled: true },
      ),
    ).toBe(false);
  });

  it("re-applies deferred print config when server global scope changes", async () => {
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
  });

  it("resets stale resource counts and excludes disabled servers from verifiedCatalogCache", async () => {
    const def: ServerEntry = {
      url: "https://demo.example.test/mcp",
      auth: false,
      exposeResources: false,
    };
    const state = createTestState({ config: { mcpServers: { demo: def } } });
    onTestFinished(async () => {
      await state.owner.stop();
      await shutdownOAuth(state.oauthRuntime);
    });
    state.resourceCounts.set("demo", 5);
    const cachedWithoutResources = {
      configHash: computeServerHash(def),
      cachedAt: Date.now(),
      tools: [],
    };
    expect(isServerCacheUsable(cachedWithoutResources, def)).toBe(false);
    const cachedEntry = { ...cachedWithoutResources, resources: [] };
    restoreCachedMetadata(state, { name: "demo", definition: def, cachedEntry });
    expect(state.resourceCounts.get("demo")).toBe(0);

    const disabledDef: ServerEntry = { url: "https://disabled.example.test/mcp", disabled: true };
    const rawCache: MetadataCache = {
      version: 2,
      servers: {
        demo: cachedEntry,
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
  });

  it("fences branchEpoch during WorkingSessionCoordinator recovery and syncs unbound metadata", async () => {
    const def: ServerEntry = {
      url: "https://demo.example.test/mcp",
      auth: false,
      exposeResources: false,
    };
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const state = createTestState({ config: { mcpServers: { demo: def } } });
    const stateUnbound = createTestState({ config: { mcpServers: { demo: def } } });
    onTestFinished(async () => {
      await Promise.all([
        state.owner.stop(),
        stateUnbound.owner.stop(),
        shutdownOAuth(state.oauthRuntime),
        shutdownOAuth(stateUnbound.oauthRuntime),
      ]);
    });

    const sessionManager = SessionManager.inMemory(host.context.cwd);
    sessionManager.appendCustomEntry(SAVED_TOOL_OWNERS, [{ name: "demo_ping", server: "demo" }]);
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

    const coordinator = new WorkingSessionCoordinator();
    const activateGate = Promise.withResolvers<{ state: McpExtensionState } | null>();
    const syncToolSurface = vi.fn<() => void>();
    const recoveryPromise = coordinator.recoverSavedMcpTools(null, savedCtx, {
      config: { mcpServers: { demo: def } },
      activate: () => activateGate.promise,
      pi: piSurface,
      serverForTool: (name) => (name === "demo_ping" ? "demo" : undefined),
      syncToolSurface,
    });
    coordinator.restoreBranch(
      { ...host.context, sessionManager },
      { pi: piSurface, serverForTool: () => undefined },
    );
    vi.spyOn(state.manager, "connect").mockResolvedValue(createConnectedEntry(def));
    activateGate.resolve({ state });
    await recoveryPromise;
    expect(syncToolSurface).not.toHaveBeenCalled();
    expect(setActiveTools).not.toHaveBeenCalled();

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
    const syncUnbound = vi.fn<() => void>();
    await new WorkingSessionCoordinator().recoverSavedMcpTools(stateUnbound, savedCtx, {
      config: { mcpServers: { demo: def } },
      activate: async () => ({ state: stateUnbound }),
      pi: piSurface,
      serverForTool: (name) => (name === "demo_ping" ? "demo" : undefined),
      syncToolSurface: syncUnbound,
    });
    expect(syncUnbound).toHaveBeenCalledOnce();
  });
});
