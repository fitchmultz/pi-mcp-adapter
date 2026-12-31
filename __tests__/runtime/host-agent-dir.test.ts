import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SessionManager,
  type ExtensionContext,
  type ExtensionEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PrintDeferredController } from "../../host-print-bootstrap.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import { resolveFallbackMcpToolRenderers } from "../../host-registered-servers.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostSession } from "../../host-session.ts";
import type { McpAdapterOptions } from "../../host-types.ts";
import { McpServersPromptState } from "../../mcp-servers-prompt.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import type { McpConfig, ServerEntry } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createSessionDir(agentDir: string, projectDir: string): Promise<string> {
  const encoded = projectDir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  const sessionDir = join(agentDir, "sessions", `--${encoded}--`);
  await mkdir(sessionDir, { recursive: true });
  return sessionDir;
}

async function openHostRuntime(options: McpAdapterOptions) {
  const host = await createTestExtensionContext("builtin");
  onTestFinished(() => host.dispose());
  const runtime = new McpHostRuntime(host.api, options);
  runtime.install();
  const emit = (event: ExtensionEvent, ctx = host.context) =>
    requireValue(
      host.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get(event.type) ?? [])[0],
    )(event, ctx);
  return { host, runtime, emit };
}

describe("custom session agentDir threading and cache isolation", () => {
  it("threads explicit agentDir through resolveFallbackMcpToolRenderers", async () => {
    const dir = await makeTempDir("pi-mcp-agent-renderer-");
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
  });

  it("loads cached direct tools from the session's custom agentDir during startup", async () => {
    const dir = await makeTempDir("pi-mcp-agent-startup-");
    const customAgentDir = join(dir, "custom-agent");
    const otherAgentDir = join(dir, "other-agent");
    const projectDir = join(dir, "project");
    await mkdir(projectDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", otherAgentDir);
    const sessionDir = await createSessionDir(customAgentDir, projectDir);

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

    const { host, emit } = await openHostRuntime({
      config: { mcpServers: { cached: cachedDef } },
    });
    const sessionManager = SessionManager.create(projectDir, sessionDir);
    await emit(
      { type: "session_start", reason: "startup" },
      { ...host.context, cwd: projectDir, sessionManager },
    );
    expect(host.api.getActiveTools()).toContain("mcp__cached__from_custom_agent");
    await emit({ type: "session_shutdown", reason: "quit" });
  });

  it("disables cache writes for untrusted projects with an in-project custom agentDir", async () => {
    const dir = await makeTempDir("pi-mcp-agent-untrusted-");
    const defaultAgentDir = join(dir, "default-agent");
    const projectDir = join(dir, "project");
    const inProjectAgentDir = join(projectDir, ".custom-agent");
    await mkdir(defaultAgentDir, { recursive: true });
    await mkdir(inProjectAgentDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", defaultAgentDir);
    const sessionDir = await createSessionDir(inProjectAgentDir, projectDir);

    const eagerDef: ServerEntry = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
      cwd: projectDir,
      lifecycle: "eager",
      directTools: true,
    };

    const { host, runtime, emit } = await openHostRuntime({
      config: { mcpServers: { demo: eagerDef } },
    });
    const sessionManager = SessionManager.create(projectDir, sessionDir);
    await emit(
      { type: "session_start", reason: "startup" },
      {
        ...host.context,
        cwd: projectDir,
        sessionManager,
        isProjectTrusted: () => false,
      },
    );
    await runtime.getToolState();
    const state = requireValue(runtime.state);
    expect(state.agentDir).toBe(inProjectAgentDir);
    expect(state.metadataCacheEnabled).toBe(false);
    expect(state.toolMetadata.get("demo")?.map((t) => t.name)).toContain("mcp__demo__noop");

    await emit({ type: "session_shutdown", reason: "quit" });
    expect(existsSync(getMetadataCachePath(defaultAgentDir))).toBe(false);
    expect(existsSync(getMetadataCachePath(inProjectAgentDir))).toBe(false);
  });

  it("writes eager cache to trusted external agentDir and reads it in adoptDiskCatalog and reconcile", async () => {
    const dir = await makeTempDir("pi-mcp-agent-external-");
    const defaultAgentDir = join(dir, "default-agent");
    const projectDir = join(dir, "project");
    const externalAgentDir = join(dir, "external-agent");
    await mkdir(defaultAgentDir, { recursive: true });
    await mkdir(externalAgentDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", defaultAgentDir);
    const sessionDir = await createSessionDir(externalAgentDir, projectDir);

    const eagerDef: ServerEntry = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
      cwd: projectDir,
      lifecycle: "eager",
      directTools: true,
    };
    const lazyDef: ServerEntry = {
      url: "https://custom-agent.example.test/mcp",
      auth: false,
      lifecycle: "lazy",
    };

    const { host, runtime, emit } = await openHostRuntime({
      config: { mcpServers: { demo: eagerDef, lazy: lazyDef } },
    });
    const sessionManager = SessionManager.create(projectDir, sessionDir);
    const trustedCtx: ExtensionContext = {
      ...host.context,
      cwd: projectDir,
      sessionManager,
      isProjectTrusted: () => true,
    };
    await emit({ type: "session_start", reason: "startup" }, trustedCtx);
    await runtime.getToolState();
    const state = requireValue(runtime.state);
    expect(state.agentDir).toBe(externalAgentDir);
    expect(state.metadataCacheEnabled).toBe(true);
    await vi.waitFor(() => {
      expect(existsSync(getMetadataCachePath(externalAgentDir))).toBe(true);
    });
    expect(existsSync(getMetadataCachePath(defaultAgentDir))).toBe(false);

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
    session.begin(state.owner);
    session.ready(state);
    const adopted = await session.adoptDiskCatalog(
      { mcpServers: { lazy: lazyDef } },
      externalAgentDir,
    );
    expect(adopted).toEqual({ changed: true, complete: true });
    expect(state.toolMetadata.get("lazy")?.map((t) => t.name)).toContain(
      "mcp__lazy__from_external_agent",
    );

    state.toolMetadata.clear();
    await reconcileSessionState({
      state,
      ctx: trustedCtx,
      previousConfig: { mcpServers: {} },
      nextConfig: { mcpServers: { lazy: lazyDef } },
      cwd: projectDir,
      cacheEnabled: true,
      cwdChanged: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: () => undefined,
    });
    expect(state.agentDir).toBe(externalAgentDir);
    expect(state.toolMetadata.get("lazy")?.map((t) => t.name)).toContain(
      "mcp__lazy__from_external_agent",
    );

    await emit({ type: "session_shutdown", reason: "quit" });
    expect(existsSync(getMetadataCachePath(defaultAgentDir))).toBe(false);
  });

  it.each([
    { label: "equal cache eligibility (external -> external)", targetInsideProject: false },
    { label: "differing cache eligibility (external -> in-project)", targetInsideProject: true },
  ])(
    "invalidates PrintDeferredController stage and frozen prompt on agentDir switch with $label",
    async ({ targetInsideProject }) => {
      const dir = await makeTempDir("pi-mcp-agent-print-");
      const projectDir = join(dir, "project");
      const agentDirA = join(dir, "outside-agent-a");
      const agentDirB = targetInsideProject
        ? join(projectDir, ".inside-agent")
        : join(dir, "outside-agent-b");
      await mkdir(agentDirA, { recursive: true });
      await mkdir(agentDirB, { recursive: true });
      const sessionDirA = await createSessionDir(agentDirA, projectDir);
      const sessionDirB = await createSessionDir(agentDirB, projectDir);

      const host = await createTestExtensionContext("builtin");
      onTestFinished(() => host.dispose());

      const makeCtx = (sessionDir: string): ExtensionContext => ({
        ...host.context,
        mode: "print",
        cwd: projectDir,
        isProjectTrusted: () => false,
        sessionManager: SessionManager.create(projectDir, sessionDir),
      });
      const ctxA = makeCtx(sessionDirA);
      const ctxB = makeCtx(sessionDirB);

      const applyDeferred = vi.fn<() => void>();
      const promptState = new McpServersPromptState();
      const freezeSpy = vi.spyOn(promptState, "freezeSection");
      const controller = new PrintDeferredController({
        pi: host.api,
        options: {},
        sessionConfig: {
          mcpServers: { demo: { url: "https://example.test/mcp", lifecycle: "lazy" } },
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

      expect(await controller.tryStart(ctxA, 1)).toBeUndefined();
      expect(applyDeferred).toHaveBeenCalledTimes(1);
      expect(
        await controller.handleBeforeAgentStart(
          {
            type: "before_agent_start",
            messageType: "user",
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
          },
          ctxA,
          false,
        ),
      ).toBe(true);
      expect(controller.needsRefresh(ctxB)).toBe(true);
      await controller.refresh(ctxB);
      expect(applyDeferred).toHaveBeenCalledTimes(2);
      await controller.ensureHydrated(ctxB);
      expect(freezeSpy).not.toHaveBeenCalled();
    },
  );
});
