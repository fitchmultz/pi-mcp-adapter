import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
  AgentSession,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionError,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, Text, TuiMainScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { McpHostRuntime } from "../host-runtime.ts";
import { isCwdSensitiveStdioServer } from "../host-reconcile.ts";
import { setGlobalServerDefinition } from "../config-server-scope.ts";
import { WorkingSessionCoordinator } from "../host-working-session.ts";
import { createMcpAdapter } from "../index.ts";
import {
  loadMcpConfig,
  getProjectConfigPath,
  getProjectNativePiConfigPath,
  getProjectPiConfigPath,
  writeDirectToolsConfig,
} from "../config.ts";
import { lazyConnect } from "../init-status.ts";
import { computeServerHash, saveMetadataCache, serializeTools } from "../metadata-cache.ts";
import { CACHE_MAX_AGE_MS } from "../metadata-cache-constants.ts";
import { disambiguateToolName, formatToolName } from "../tool-names.ts";
import type { UiServerHandle } from "../ui-server-contracts.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { fixtureProvider } from "../scripts/native-compat/model.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function readStartCount(logPath: string): number {
  if (!existsSync(logPath)) {
    return 0;
  }
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for host parity condition");
    }
    await delay(20);
  }
}

describe("Pi host parity (MCP-212)", () => {
  const originalHome = process.env.HOME;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalCwd = process.cwd();
  const originalDirectTools = process.env.MCP_DIRECT_TOOLS;
  const tempRoots: string[] = [];

  function createWorkspace(): { root: string; home: string; agentDir: string; project: string } {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-host-parity-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const project = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.MCP_DIRECT_TOOLS;
    return { root, home, agentDir, project };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
    if (originalDirectTools === undefined) {
      delete process.env.MCP_DIRECT_TOOLS;
    } else {
      process.env.MCP_DIRECT_TOOLS = originalDirectTools;
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    "lists discovered MCP servers once with codemode first=%s and restores them when codemode is inactive",
    async (codemodeFirst) => {
      const { agentDir, project } = createWorkspace();
      const adapter = createMcpAdapter({
        config: {
          mcpServers: {
            docs: {
              command: process.execPath,
              args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
              lifecycle: "eager",
            },
            cold: { command: "unused" },
          },
        },
      });
      const codemode = createCodemodeExtension({ models: false });
      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd: project,
        agentDir,
        settingsManager,
        noExtensions: true,
        extensionFactories: codemodeFirst ? [codemode, adapter] : [adapter, codemode],
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd: project,
        agentDir,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(project),
        noTools: "builtin",
      });
      try {
        await session.bindExtensions({});
        await waitFor(() =>
          session
            .getAllTools()
            .some((tool) => tool.name === "mcp__docs__noop" && tool.exposure === "deferred"),
        );
        const start = () =>
          session.extensionRunner.emitBeforeAgentStart(
            { messageType: "user", prompt: "Find the docs" },
            { cwd: project },
          );
        const activeTools = session.getActiveToolNames();
        session.setActiveToolsByName([...activeTools, "codemode"]);
        const active = (await start()).systemPromptOptions.sections;
        expect(active.codemode).toContain("- mcp_docs");
        expect(active.mcp_servers).toContain("- cold");
        expect(active.mcp_servers).not.toContain("- docs");

        session.setActiveToolsByName(activeTools);
        const inactive = (await start()).systemPromptOptions.sections;
        expect(inactive.codemode).toBeUndefined();
        expect(inactive.mcp_servers).toContain("- docs");
        expect(inactive.mcp_servers).toContain("- cold");
      } finally {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      }
    },
  );

  it("consumes pi.getMcpServers() and reconciles mcp_servers_change add/update/remove without disrupting config servers", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const keepStartLog = join(root, "file-keep-starts.log");
    const fileOverrideLog = join(root, "file-override-starts.log");
    const extOverrideLog = join(root, "ext-override-starts.log");
    const extInitLog = join(root, "ext-init-starts.log");
    const extLateLog = join(root, "ext-late-starts.log");

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        "file-keep": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: root,
          env: { MCP_START_LOG_FILE: keepStartLog },
          lifecycle: "keep-alive",
        },
        overridden: {
          command: process.execPath,
          args: [fixtureServer],
          cwd: root,
          env: { MCP_START_LOG_FILE: fileOverrideLog },
          lifecycle: "eager",
          directTools: true,
        },
      },
    });

    let peerApi: ExtensionAPI | undefined;
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
        {
          name: "peer-mcp-registrar",
          factory: (pi) => {
            peerApi = pi;
            pi.registerMcpServer("ext-init", {
              command: process.execPath,
              args: [fixtureServer],
              cwd: root,
              env: { MCP_START_LOG_FILE: extInitLog },
              exposure: "direct",
            });
            pi.registerMcpServer("overridden", {
              command: process.execPath,
              args: [fixtureServer],
              cwd: root,
              env: { MCP_START_LOG_FILE: extOverrideLog },
              exposure: "direct",
            });
          },
        },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    const runnerErrors: ExtensionError[] = [];
    session.extensionRunner.onError((error) => {
      runnerErrors.push(error);
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(
        () =>
          session.getActiveToolNames().includes("mcp__ext_init__noop") &&
          session.getActiveToolNames().includes("mcp__overridden__noop") &&
          readStartCount(keepStartLog) === 1,
      );
      expect(runnerErrors).toEqual([]);
      expect(readStartCount(extInitLog)).toBe(1);
      // File config takes precedence over extension registration with the same name.
      expect(readStartCount(fileOverrideLog)).toBe(1);
      expect(readStartCount(extOverrideLog)).toBe(0);

      const api = requireValue(peerApi);
      // Add a new extension server mid-session.
      api.registerMcpServer("ext-late", {
        command: process.execPath,
        args: [fixtureServer],
        cwd: root,
        env: { MCP_START_LOG_FILE: extLateLog },
        exposure: "deferred",
      });
      await waitFor(() =>
        session.getAllTools().some((tool) => tool.name === "mcp__ext_late__noop"),
      );
      expect(
        session.getAllTools().find((tool) => tool.name === "mcp__ext_late__noop")?.exposure,
      ).toBe("deferred");
      expect(readStartCount(extLateLog)).toBe(1);
      expect(readStartCount(keepStartLog)).toBe(1);

      // Update the registered extension server to direct exposure.
      api.registerMcpServer("ext-late", {
        command: process.execPath,
        args: [fixtureServer],
        cwd: root,
        env: { MCP_START_LOG_FILE: extLateLog },
        exposure: "direct",
      });
      await waitFor(() => session.getActiveToolNames().includes("mcp__ext_late__noop"));
      expect(readStartCount(keepStartLog)).toBe(1);

      // Unregister the extension server and verify its tool is withdrawn while config servers stay up.
      api.unregisterMcpServer("ext-late");
      await waitFor(
        () =>
          session.getAllTools().find((tool) => tool.name === "mcp__ext_late__noop")?.exposure ===
          "hidden",
      );
      expect(readStartCount(keepStartLog)).toBe(1);
      expect(runnerErrors).toEqual([]);
    } finally {
      session.dispose();
    }
  }, 15_000);

  it("skips global <agentDir>/mcp.json when inline createMcpExtension() coexists so global servers never start twice", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const globalStartLog = join(root, "global-native-starts.log");
    writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        "global-native": {
          command: process.execPath,
          args: [fixtureServer],
          env: { MCP_START_LOG_FILE: globalStartLog },
          exposure: "direct",
        },
      },
    });

    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [createMcpExtension()],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(() => session.getActiveToolNames().includes("mcp__global_native__noop"));
      expect(session.getAllTools().map((tool) => tool.name)).not.toContain("global_native_noop");
      expect(readStartCount(globalStartLog)).toBe(1);
    } finally {
      session.dispose();
    }
  }, 15_000);

  it("registers a fallback pi.registerToolRenderer for unregistered MCP tools while deferring to next()", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        linear: { url: "https://mcp.linear.example.test/mcp", toolPrefix: "server" },
      },
    });
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });

      const noBase = (): undefined => {
        return;
      };
      const nativeFallback = session.extensionRunner.resolveToolRenderers(
        "mcp__github__list_issues",
        noBase,
      );
      expect(nativeFallback?.renderCall).toBeTypeOf("function");
      expect(nativeFallback?.renderResult).toBeTypeOf("function");

      const prefixFallback = session.extensionRunner.resolveToolRenderers(
        "linear_list_issues",
        noBase,
      );
      expect(prefixFallback?.renderCall).toBeTypeOf("function");
      expect(prefixFallback?.renderResult).toBeTypeOf("function");

      const baseRenderer = { renderCall: () => new Text("custom-base", 0, 0) };
      expect(
        session.extensionRunner.resolveToolRenderers(
          "mcp__github__list_issues",
          () => baseRenderer,
        ),
      ).toBe(baseRenderer);

      expect(session.extensionRunner.resolveToolRenderers("bash", noBase)).toBeUndefined();
      expect(
        session.extensionRunner.resolveToolRenderers("custom_non_mcp_tool", noBase),
      ).toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  describe("saved MCP tool recovery", () => {
    const ownerType = "mcp-adapter:saved-tool-owners/v1";
    const server = "saved-tools";
    const collision = "saved_tools";
    const called = "mcp__saved_tools__probe";
    const uncalled = "mcp__saved_tools__advance";
    const longServer = "saved-" + "long".repeat(14);
    const truncated = formatToolName("probe", longServer, "mcp");

    function recordDirectResult(manager: SessionManager, owner = server): void {
      manager.appendMessage({
        role: "assistant",
        content: [{ type: "toolCall", name: called, id: "direct-call", arguments: {} }],
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        stopReason: "toolUse",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: 1,
      });
      manager.appendMessage({
        role: "toolResult",
        toolCallId: "direct-call",
        toolName: called,
        isError: false,
        content: [{ type: "text", text: "probe 0" }],
        details: { server: owner, tool: "probe", mcpResult: { content: [] } },
        timestamp: 2,
      });
    }

    function recordSavedOwner(manager: SessionManager): void {
      manager.appendCustomEntry(ownerType, [{ name: uncalled, server }]);
    }

    function withoutNativePendingTools<T extends object>(overrides: T): T {
      // The fixture overlays these fields on the host context, which may already have the method.
      return Object.defineProperty(overrides, "getPendingTools", {
        value: undefined,
        enumerable: true,
      });
    }

    it.each<{
      scenario: string;
      pending: string[];
      target?: string;
      other?: "enabled" | "disabled";
      disabledOwner?: boolean;
      branch?: (manager: SessionManager) => void;
      oldCache?: boolean;
      legacyContext?: boolean;
      skipConnect?: boolean;
      repeatPrompt?: boolean;
    }>([
      {
        scenario: "cold legacy tools, called and uncalled",
        pending: [called, uncalled],
        legacyContext: true,
        branch: recordDirectResult,
      },
      { scenario: "a disabled colliding server", pending: [uncalled], other: "disabled" },
      {
        scenario: "a disabled saved owner with an enabled colliding server",
        pending: [uncalled],
        other: "enabled",
        disabledOwner: true,
        branch: recordSavedOwner,
        skipConnect: true,
      },
      {
        scenario: "conflicting recorded owners with one enabled colliding server",
        pending: [called],
        other: "enabled",
        disabledOwner: true,
        branch: (manager) => {
          recordDirectResult(manager);
          recordDirectResult(manager, collision);
        },
        skipConnect: true,
      },
      {
        scenario: "a saved owner with a colliding prefix and changed args",
        pending: [uncalled],
        other: "enabled",
        branch: recordSavedOwner,
        oldCache: true,
      },
      {
        scenario: "a matching legacy result with a colliding prefix",
        pending: [called],
        other: "enabled",
        branch: recordDirectResult,
      },
      {
        scenario: "an ambiguous prefix with no owner",
        pending: [uncalled],
        other: "enabled",
        skipConnect: true,
      },
      {
        scenario: "a later tool declaration invalidating the old owner",
        pending: [uncalled],
        other: "enabled",
        skipConnect: true,
        branch: (manager) => {
          recordSavedOwner(manager);
          manager.appendMessage({
            role: "system",
            content: "",
            timestamp: 3,
            toolsAdded: [
              { name: uncalled, description: "Advance", parameters: { type: "object" } },
            ],
          });
        },
      },
      {
        scenario: "a saved tool omitted from the host's pending loadout",
        pending: [],
        branch: recordSavedOwner,
        skipConnect: true,
      },
      {
        scenario: "a third-party tool that stays pending across prompts",
        pending: ["third_party_tool"],
        skipConnect: true,
        repeatPrompt: true,
      },
      { scenario: "a provider-truncated name", pending: [truncated], target: longServer },
      {
        scenario: "explicitly deselected tools",
        pending: [],
        skipConnect: true,
        branch: (manager) => {
          recordSavedOwner(manager);
          manager.appendMessage({
            role: "system",
            content: "",
            timestamp: 3,
            toolsRemoved: [{ name: uncalled }],
          });
        },
      },
    ])("handles $scenario before the prompt", async (test) => {
      const { root, agentDir, project } = createWorkspace();
      const host = await createLifecycleHost();
      const definition = {
        command: process.execPath,
        args: [
          resolve("__tests__/fixtures/search-catalog-server.mjs"),
          join(root, "phase"),
          join(root, "calls"),
        ],
      };
      const target = test.target ?? server;
      const runtime = new McpHostRuntime(host.api, {
        config: {
          mcpServers: {
            [target]: test.disabledOwner === true ? { ...definition, disabled: true } : definition,
            unrelated: definition,
            ...(test.other !== undefined
              ? { [collision]: { ...definition, disabled: test.other === "disabled" } }
              : {}),
          },
        },
      });
      runtime.install();

      const manager = SessionManager.inMemory(project);
      test.branch?.(manager);
      if (test.oldCache === true) {
        saveMetadataCache(
          {
            version: 1,
            servers: {
              [server]: {
                configHash: computeServerHash({ ...definition, args: ["old-args"] }),
                cachedAt: Date.now(),
                tools: [{ name: "advance", inputSchema: { type: "object" } }],
                resources: [],
              },
            },
          },
          true,
        );
      }
      expect(existsSync(join(agentDir, "fitch-mcp-adapter", "mcp-cache.json"))).toBe(
        test.oldCache === true,
      );

      try {
        // Official Pi runs the same event; supply the Fitch Pi context method here.
        const branchContext = { cwd: project, sessionManager: manager };
        const context =
          test.legacyContext === true
            ? withoutNativePendingTools({
                ...branchContext,
                getPendingMcpTools: () => test.pending,
              })
            : { ...branchContext, getPendingTools: () => test.pending };
        await host.handlers.get("session_start")({}, context);
        const state = requireValue(runtime.state);
        expect([...state.manager.getAllConnections().keys()]).toEqual([]);
        const select = () =>
          host.api
            .getAllTools()
            .map(({ name }) => name)
            .filter((name) => test.pending.includes(name));
        expect(select()).toEqual([]);
        const branch = vi.spyOn(manager, "getBranch");

        await host.handlers.emitBeforeAgentStart(context);
        expect(host.errors).toEqual([]);
        expect([...state.manager.getAllConnections().keys()]).toEqual(
          test.skipConnect === true ? [] : [target],
        );
        expect(select().sort()).toEqual(test.skipConnect === true ? [] : [...test.pending].sort());
        if (test.pending.length === 0 || test.repeatPrompt === true) {
          await host.handlers.emitBeforeAgentStart(context);
        }
        expect(branch).toHaveBeenCalledTimes(1);
      } finally {
        await host.dispose();
      }
    });

    it.each([
      { scenario: "a cold owner at startup", disabled: false, navigate: false },
      { scenario: "a disabled owner at startup", disabled: true, navigate: false },
      {
        scenario: "a cold owner after tree navigation with frozen direct tools",
        disabled: false,
        navigate: true,
      },
      {
        scenario: "a disabled owner after tree navigation with frozen direct tools",
        disabled: true,
        navigate: true,
      },
    ])(
      "keeps a cached lookalike off the saved name for $scenario",
      async ({ disabled, navigate }) => {
        const { project } = createWorkspace();
        const host = await createLifecycleHost();
        const definition = {
          command: process.execPath,
          args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
          cwd: project,
        };
        const name = formatToolName("noop", server, "mcp");
        const otherName = disambiguateToolName(name, `${collision}\0noop`);
        const runtime = new McpHostRuntime(host.api, {
          config: {
            settings: { freezeDirectTools: navigate },
            mcpServers: { [server]: { ...definition, disabled }, [collision]: definition },
          },
        });
        runtime.install();
        const manager = SessionManager.inMemory(project);
        const forkPoint = manager.appendCustomEntry("fork-point");
        const savedLeaf = manager.appendCustomEntry(ownerType, [{ name, server }]);
        if (navigate) {
          manager.branch(forkPoint);
        }
        expect(
          saveMetadataCache({
            version: 2,
            servers: {
              [collision]: {
                configHash: computeServerHash(definition),
                cachedAt: Date.now(),
                tools: serializeTools([
                  { name: "noop", inputSchema: { type: "object", properties: {} } },
                ]),
                resources: [],
                prompts: [],
              },
            },
          }),
        ).toBe("saved");
        // On navigation Pi sees the registered lookalike without knowing its MCP server.
        const context = {
          cwd: project,
          sessionManager: manager,
          getPendingTools: () => (navigate || disabled ? [] : [name]),
        };
        const visibleNames = () =>
          host.api
            .getAllTools()
            .filter(({ exposure }) => exposure !== "hidden")
            .map((tool) => tool.name);
        try {
          await host.handlers.get("session_start")({}, context);
          expect(visibleNames().filter((tool) => tool === name || tool === otherName)).toEqual([
            navigate ? name : otherName,
          ]);
          if (navigate) {
            host.api.setActiveTools([...host.api.getActiveTools(), name]);
            manager.branch(savedLeaf);
            await host.runner.emit({
              type: "session_tree",
              oldLeafId: forkPoint,
              newLeafId: savedLeaf,
            });
          }
          await host.handlers.emitBeforeAgentStart(context);
          const state = requireValue(runtime.state);
          expect(host.errors).toEqual([]);
          expect([...state.manager.getAllConnections().keys()]).toEqual(disabled ? [] : [server]);
          expect(visibleNames().includes(name)).toBe(!disabled);
          expect(visibleNames()).toContain(otherName);
          const calls = new Map([[otherName, collision]]);
          if (!disabled) {
            calls.set(name, server);
          }
          for (const [tool, owner] of calls) {
            expect((await host.tool(tool).execute("owner-check", {})).details).toMatchObject({
              server: owner,
            });
          }
        } finally {
          await host.dispose();
        }
      },
    );

    it.each([
      {
        scenario: "a pre-journal server-prefixed tool with a cached lookalike",
        ambiguous: false,
      },
      {
        scenario: "a pre-journal ambiguous tool with a cached lookalike",
        ambiguous: true,
      },
    ])(
      "keeps a cached lookalike off a declared-only saved name for $scenario",
      async ({ ambiguous }) => {
        const { project } = createWorkspace();
        const host = await createLifecycleHost();
        const definition = {
          command: process.execPath,
          args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
          cwd: project,
        };
        const competingServer = ambiguous ? collision : "other";
        const name = formatToolName("noop", server, ambiguous ? "mcp" : "server");
        const cachedToolName = ambiguous ? "noop" : name;
        const otherName = disambiguateToolName(name, `${competingServer}\0${cachedToolName}`);
        const runtime = new McpHostRuntime(host.api, {
          config: {
            settings: { toolPrefix: ambiguous ? "mcp" : "server" },
            mcpServers: {
              [server]: definition,
              [competingServer]: ambiguous ? definition : { ...definition, toolPrefix: "none" },
            },
          },
        });
        runtime.install();
        const manager = SessionManager.inMemory(project);
        manager.appendMessage({
          role: "system",
          content: "",
          timestamp: 1,
          toolsAdded: [{ name, description: "Saved tool", parameters: { type: "object" } }],
        });
        expect(
          saveMetadataCache({
            version: 2,
            servers: {
              [competingServer]: {
                configHash: computeServerHash(
                  ambiguous ? definition : { ...definition, toolPrefix: "none" },
                ),
                cachedAt: Date.now(),
                tools: serializeTools([
                  { name: cachedToolName, inputSchema: { type: "object", properties: {} } },
                ]),
                resources: [],
                prompts: [],
              },
            },
          }),
        ).toBe("saved");
        const context = withoutNativePendingTools({ cwd: project, sessionManager: manager });
        const visibleNames = () =>
          host.api
            .getAllTools()
            .filter(({ exposure }) => exposure !== "hidden")
            .map((tool) => tool.name);
        try {
          await host.handlers.get("session_start")({}, context);
          expect(visibleNames().filter((tool) => tool === name || tool === otherName)).toEqual([
            otherName,
          ]);
          await host.handlers.emitBeforeAgentStart(context);
          const state = requireValue(runtime.state);
          expect(host.errors).toEqual([]);
          expect([...state.manager.getAllConnections().keys()]).toEqual(ambiguous ? [] : [server]);
          expect(visibleNames().includes(name)).toBe(!ambiguous);
          expect(visibleNames()).toContain(otherName);
          const calls = ambiguous ? [] : [[name, server] as const];
          for (const [tool, owner] of calls) {
            expect((await host.tool(tool).execute("owner-check", {})).details).toMatchObject({
              server: owner,
            });
          }
        } finally {
          await host.dispose();
        }
      },
    );

    it("rescans branch reservations when a tool is declared after an unrelated pending prompt", async () => {
      const { project } = createWorkspace();
      const host = await createLifecycleHost();
      const definition = {
        command: process.execPath,
        args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
        cwd: project,
      };
      const competingServer = `${server}_competing`;
      const name = formatToolName("noop", server, "server");
      const competingName = disambiguateToolName(name, `${competingServer}\0${name}`);
      const competingDefinition = { ...definition, toolPrefix: "none" as const };
      const runtime = new McpHostRuntime(host.api, {
        config: {
          settings: { toolPrefix: "server" },
          mcpServers: {
            [server]: definition,
            [competingServer]: competingDefinition,
          },
        },
      });
      runtime.install();
      const manager = SessionManager.inMemory(project);
      expect(
        saveMetadataCache({
          version: 2,
          servers: {
            [server]: {
              configHash: computeServerHash(definition),
              cachedAt: Date.now(),
              tools: serializeTools([
                { name: "noop", inputSchema: { type: "object", properties: {} } },
              ]),
              resources: [],
              prompts: [],
            },
          },
        }),
      ).toBe("saved");
      const context = {
        cwd: project,
        sessionManager: manager,
        getPendingTools: () => ["third_party_tool"],
      };
      try {
        await host.handlers.get("session_start")({}, context);
        const branch = vi.spyOn(manager, "getBranch");
        await host.handlers.emitBeforeAgentStart(context);
        expect(branch).toHaveBeenCalledTimes(1);

        // Ordinary turns do not force a full branch rescan for an unrelated pending tool.
        manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
        await host.handlers.emitBeforeAgentStart(context);
        expect(branch).toHaveBeenCalledTimes(1);

        // A later tool declaration invalidates the cached branch so colliding catalogs keep its owner.
        manager.appendMessage({
          role: "system",
          content: "",
          timestamp: 2,
          toolsAdded: [{ name, description: "Declared later", parameters: { type: "object" } }],
        });
        await host.handlers.emitBeforeAgentStart(context);
        expect(branch).toHaveBeenCalledTimes(2);

        expect(
          saveMetadataCache({
            version: 2,
            servers: {
              [server]: {
                configHash: computeServerHash(definition),
                cachedAt: Date.now(),
                tools: serializeTools([
                  { name: "noop", inputSchema: { type: "object", properties: {} } },
                ]),
                resources: [],
                prompts: [],
              },
              [competingServer]: {
                configHash: computeServerHash(competingDefinition),
                cachedAt: Date.now(),
                tools: serializeTools([{ name, inputSchema: { type: "object", properties: {} } }]),
                resources: [],
                prompts: [],
              },
            },
          }),
        ).toBe("saved");
        runtime.syncToolSurface();
        const exposures = new Map(host.api.getAllTools().map((tool) => [tool.name, tool.exposure]));
        expect(exposures.get(name)).toBe("deferred");
        expect(exposures.get(competingName)).toBe("deferred");
      } finally {
        await host.dispose();
      }
    });

    it.runIf("acquireWorkingSession" in AgentSession.prototype).each([
      { scenario: "restores a server-prefixed tool without its cache", navigate: false },
      {
        scenario: "restores a pre-journal server-prefixed tool without its cache",
        navigate: false,
        preJournal: true,
      },
      { scenario: "restores a collision-resolved name on tree navigation", navigate: true },
      {
        scenario: "restores a branch tool while its cached lookalike is active",
        navigate: true,
        lookalike: "active",
      },
      {
        scenario: "restores a branch tool after a model change hides its cached lookalike",
        navigate: true,
        lookalike: "hidden",
      },
    ])("$scenario", async ({ navigate, preJournal, lookalike }) => {
      const { root, agentDir, project } = createWorkspace();
      const definition = {
        command: process.execPath,
        args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
        cwd: project,
      };
      const cachePath = join(agentDir, "fitch-mcp-adapter", "mcp-cache.json");
      const snapshotPath = join(root, "working-session.json");
      const model: Model<"openai-completions"> = {
        id: "fixture",
        name: "fixture",
        api: "openai-completions",
        provider: "fixture",
        baseUrl: "http://127.0.0.1:1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 1_000,
      };
      const otherModel = { ...model, id: "fixture-other" };
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: null,
        allowModelNetwork: false,
      });
      modelRuntime.registerProvider(model.provider, {
        baseUrl: model.baseUrl,
        api: model.api,
        apiKey: "fixture",
        models: [model, otherModel],
      });
      async function open(workingSession?: string) {
        let api: ExtensionAPI | undefined;
        let runtime: McpHostRuntime | undefined;
        const pending: { names: readonly string[]; native: boolean }[] = [];
        const settingsManager = SettingsManager.inMemory();
        const resourceLoader = new DefaultResourceLoader({
          cwd: project,
          agentDir,
          settingsManager,
          extensionFactories: [
            (pi) => {
              api = pi;
              pi.on(
                "before_agent_start",
                (
                  _event,
                  ctx: ExtensionContext & {
                    getPendingTools?: () => readonly string[];
                    getPendingMcpTools?: () => readonly string[];
                  },
                ) => {
                  pending.push({
                    names: [...(ctx.getPendingTools?.() ?? ctx.getPendingMcpTools?.() ?? [])],
                    native: ctx.getPendingTools !== undefined,
                  });
                },
              );
              runtime = new McpHostRuntime(pi, {
                config: {
                  mcpServers: navigate
                    ? { [server]: definition, [collision]: definition }
                    : { [server]: { ...definition, toolPrefix: "server" } },
                },
              });
              runtime.install();
            },
          ],
        });
        await resourceLoader.reload();
        const options = {
          cwd: project,
          agentDir,
          settingsManager,
          resourceLoader,
          modelRuntime,
          model,
          noTools: "builtin" as const,
          ...(workingSession === undefined
            ? { sessionManager: SessionManager.inMemory(project) }
            : { workingSession }),
        };
        const { session } = await createAgentSession(options);
        const errors: ExtensionError[] = [];
        await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
        session.agent.streamFunction = () => {
          const stream = createAssistantMessageEventStream();
          stream.push({
            type: "done",
            reason: "stop",
            message: {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              timestamp: Date.now(),
              content: [{ type: "text", text: "done" }],
              stopReason: "stop",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { ...model.cost, total: 0 },
              },
            },
          });
          return stream;
        };
        return {
          api: requireValue(api),
          session,
          state: requireValue(requireValue(runtime).state),
          pending,
          errors,
          dispose: async () => {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
            session.dispose();
          },
        };
      }
      async function capture(host: AgentSession): Promise<void> {
        const native: Pick<AgentSession, "sessionManager"> & {
          acquireWorkingSession?: () => Promise<{
            state: { entries: SessionEntry[]; leafId: string | null };
            release: () => Promise<void>;
          }>;
        } = host;
        const hold = requireValue(await native.acquireWorkingSession?.());
        try {
          if (preJournal === true) {
            // Remove the final owner snapshot to recreate the journal produced by the old adapter.
            const entries = hold.state.entries.slice(0, -1);
            const snapshot = requireValue(hold.state.entries.at(-1));
            assert(
              snapshot.id === hold.state.leafId &&
                snapshot.type === "custom" &&
                snapshot.customType === ownerType,
            );
            writeJson(snapshotPath, {
              ...hold.state,
              entries,
              leafId: snapshot.parentId,
            });
          } else {
            writeJson(snapshotPath, hold.state);
          }
        } finally {
          await hold.release();
        }
      }
      const base = formatToolName("noop", server, navigate ? "mcp" : "server");
      const name = navigate ? disambiguateToolName(base, `${server}\0noop`) : base;
      const initial = await open();
      let savedLeaf: string;
      let baseLeaf: string | undefined;
      try {
        const forkPoint = initial.session.sessionManager.appendCustomEntry("fork-point");
        expect(await lazyConnect(initial.state, server)).toBe(true);
        if (navigate) {
          initial.session.setActiveToolsByName([base]);
          await initial.session.prompt("Record the natural name before the collision.");
          await capture(initial.session);
          baseLeaf = requireValue(initial.session.sessionManager.getLeafId());
          await initial.session.navigateTree(forkPoint);
          await lazyConnect(initial.state, collision);
        }
        initial.session.setActiveToolsByName([name]);
        if (!navigate && preJournal !== true) {
          await capture(initial.session);
        }
        await initial.session.prompt("Record the selected tool.");
        expect(initial.session.getActiveToolNames()).toContain(name);
        await capture(initial.session);
        savedLeaf = requireValue(initial.session.sessionManager.getLeafId());
        if (navigate) {
          await initial.session.navigateTree(forkPoint);
          initial.session.setActiveToolsByName([]);
          await capture(initial.session);
        }
        expect(initial.errors).toEqual([]);
      } finally {
        await initial.dispose();
      }

      function cacheLookalike(): void {
        expect(
          saveMetadataCache({
            version: 2,
            servers: {
              [collision]: {
                configHash: computeServerHash(definition),
                cachedAt: Date.now(),
                tools: serializeTools([
                  { name: "noop", inputSchema: { type: "object", properties: {} } },
                ]),
                resources: [],
                prompts: [],
              },
            },
          }),
        ).toBe("saved");
      }
      async function expectLookalikeRecovery(
        restored: Awaited<ReturnType<typeof open>>,
        changeModel: boolean,
      ): Promise<void> {
        const exposure = () =>
          restored.session.getAllTools().find((tool) => tool.name === base)?.exposure;
        expect(exposure()).toBe("deferred");
        await restored.session.navigateTree(requireValue(baseLeaf));
        expect(restored.session.getActiveToolNames()).toContain(base);
        expect(restored.state.manager.getConnection(server)).toBeUndefined();
        if (changeModel) {
          await restored.session.setModel(otherModel);
        }
        expect(exposure()).toBe(changeModel ? "hidden" : "deferred");
        expect(restored.session.getActiveToolNames().includes(base)).toBe(!changeModel);
        await restored.session.prompt("Restore the selected tool.");
        expect(restored.pending.map(({ names }) => names)).toEqual([[]]);
        expect(restored.errors).toEqual([]);
        expect(restored.state.manager.getConnection(server)?.status).toBe("connected");
        expect(restored.state.manager.getConnection(collision)).toBeUndefined();
        expect(restored.session.getActiveToolNames()).toContain(base);
      }

      async function expectPendingRecovery(
        restored: Awaited<ReturnType<typeof open>>,
      ): Promise<void> {
        const setActiveTools = vi.spyOn(restored.api, "setActiveTools");
        if (navigate) {
          await lazyConnect(restored.state, server);
          await restored.session.navigateTree(savedLeaf);
        }
        const branch = restored.session.sessionManager.getBranch();
        expect(
          branch.some((entry) => entry.type === "custom" && entry.customType === ownerType),
        ).toBe(preJournal !== true);
        expect(
          branch.some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "system" &&
              entry.message.toolsAdded?.some((tool) => tool.name === name) === true,
          ),
        ).toBe(true);
        const registered = restored.session.getAllTools().map((tool) => tool.name);
        expect(registered.includes(base)).toBe(navigate);
        expect(registered).not.toContain(name);
        await restored.session.prompt("Restore the selected tool.");
        const native = requireValue(restored.pending[0]).native;
        const initialPending = native || navigate ? [name] : [];
        expect(restored.pending.map(({ names }) => names)).toEqual([initialPending]);
        expect(restored.errors).toEqual([]);
        expect(restored.state.manager.getConnection(server)?.status).toBe("connected");
        expect(restored.state.manager.getConnection(collision)).toBeUndefined();
        expect(restored.session.getActiveToolNames()).toContain(name);
        expect(restored.session.getAllTools().find((tool) => tool.name === base)?.exposure).toBe(
          navigate ? "hidden" : "deferred",
        );
        let earlierBranchTool: { exposure: string | undefined; active: boolean } | undefined;
        if (baseLeaf !== undefined) {
          await restored.session.navigateTree(baseLeaf);
          earlierBranchTool = {
            exposure: restored.session.getAllTools().find((tool) => tool.name === base)?.exposure,
            active: restored.session.getActiveToolNames().includes(base),
          };
          await restored.session.prompt("Restore the natural name on the earlier branch.");
        }
        expect(earlierBranchTool).toEqual(
          navigate ? { exposure: "hidden", active: false } : undefined,
        );
        expect(restored.pending.map(({ names }) => names)).toEqual(
          navigate ? [initialPending, native ? [base] : []] : [initialPending],
        );
        const manuallySelected = setActiveTools.mock.calls.flatMap(([tools]) => tools);
        expect(manuallySelected).not.toContain(name);
        expect(manuallySelected.includes(base)).toBe(navigate && !native);
        expect(
          restored.session.getActiveToolNames().filter((tool) => tool === base || tool === name),
        ).toEqual([base]);
        expect(restored.errors).toEqual([]);
      }

      rmSync(cachePath, { force: true });
      if (lookalike !== undefined) {
        cacheLookalike();
      }
      const restored = await open(snapshotPath);
      try {
        expect(restored.state.manager.getConnection(server)).toBeUndefined();
        if (lookalike !== undefined) {
          await expectLookalikeRecovery(restored, lookalike === "hidden");
        } else {
          await expectPendingRecovery(restored);
        }
      } finally {
        await restored.dispose();
      }
    });
  });

  it("defers tool-surface mutations during working_session_save and reports active blockers truthfully", async () => {
    const { project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const fixture = await createTestExtensionContext("builtin");
    const registerToolSpy = vi.spyOn(fixture.api, "registerTool");
    const registerCommandSpy = vi.spyOn(fixture.api, "registerCommand");
    const setActiveToolsSpy = vi.spyOn(fixture.api, "setActiveTools");
    const runtime = new McpHostRuntime(fixture.api, {
      config: {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [fixtureServer],
            lifecycle: "eager",
            directTools: true,
          },
        },
      },
    });
    runtime.install();
    try {
      const saveCallbacks = fixture.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("working_session_save") ?? []);
      expect(saveCallbacks).toHaveLength(1);
      const onSave = requireValue(saveCallbacks[0]);

      const startCallbacks = fixture.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? []);
      await requireValue(startCallbacks[0])(
        { type: "session_start", reason: "startup" },
        { ...fixture.context, cwd: project },
      );
      await waitFor(
        () => runtime.state !== null && fixture.api.getActiveTools().includes("mcp__demo__noop"),
      );
      const state = requireValue(runtime.state);
      const connection = requireValue(state.manager.getConnection("demo"));
      const manager = SessionManager.inMemory(project);
      const saveContext = { ...fixture.context, sessionManager: manager };
      const ownerEntries = () =>
        manager
          .getBranch()
          .flatMap((entry) =>
            entry.type === "custom" && entry.customType === "mcp-adapter:saved-tool-owners/v1"
              ? [entry.data]
              : [],
          );
      const appendEntry = (type: string, data: unknown) => manager.appendCustomEntry(type, data);

      // Idle save reports no blockers.
      const idleHold = new AbortController();
      expect(
        await onSave(
          {
            type: "working_session_save",
            boundary: "settled",
            signal: idleHold.signal,
            appendEntry,
          },
          saveContext,
        ),
      ).toEqual({ blockers: [] });
      const savedNoop = [{ name: "mcp__demo__noop", server: "demo" }];
      expect(ownerEntries()).toEqual([savedNoop]);

      // Tool-surface and prompt-command updates while saving are deferred until the hold signal aborts.
      registerToolSpy.mockClear();
      registerCommandSpy.mockClear();
      setActiveToolsSpy.mockClear();
      state.toolMetadata.set("demo", [
        { name: "mcp__demo__noop", originalName: "noop", description: "Noop" },
        { name: "mcp__demo__added", originalName: "added", description: "Added during save" },
      ]);
      state.promptMetadata.set("demo", [
        {
          serverName: "demo",
          originalName: "added",
          commandName: "mcp__demo__added",
          description: "Added prompt during save",
          arguments: [],
        },
      ]);
      state.promptMetadataLive.add("demo");
      await state.onToolMetadataUpdated?.("demo", "tools-list-changed");
      expect(registerToolSpy).not.toHaveBeenCalled();
      expect(registerCommandSpy).not.toHaveBeenCalled();
      expect(setActiveToolsSpy).not.toHaveBeenCalled();

      idleHold.abort();
      expect(registerToolSpy).toHaveBeenCalled();
      const addedPromptCall = registerCommandSpy.mock.calls.find(
        ([commandName]) => commandName === "mcp__demo__added",
      );
      expect(addedPromptCall?.[1].description).toContain("Added prompt during save");
      expect(fixture.api.getActiveTools()).toContain("mcp__demo__added");

      for (let save = 0; save < 2; save++) {
        const nextHold = new AbortController();
        try {
          await onSave(
            {
              type: "working_session_save",
              boundary: "settled",
              signal: nextHold.signal,
              appendEntry,
            },
            saveContext,
          );
          expect(ownerEntries()).toEqual([
            savedNoop,
            [...savedNoop, { name: "mcp__demo__added", server: "demo" }],
          ]);
        } finally {
          nextHold.abort();
        }
      }

      fixture.api.setActiveTools([]);
      const emptyHold = new AbortController();
      try {
        await onSave(
          {
            type: "working_session_save",
            boundary: "settled",
            signal: emptyHold.signal,
            appendEntry,
          },
          saveContext,
        );
        expect(ownerEntries().at(-1)).toEqual([]);
      } finally {
        emptyHold.abort();
      }

      // Active in-flight requests and scripts are reported as blockers.
      state.manager.incrementInFlight(connection);
      state.activeScripts = 1;
      const busyHold = new AbortController();
      try {
        const readiness = await onSave(
          { type: "working_session_save", boundary: "turn", signal: busyHold.signal },
          fixture.context,
        );
        expect(readiness).toEqual({
          blockers: ["MCP requests to demo are in progress", "MCP script execution is in progress"],
        });
      } finally {
        state.manager.decrementInFlight(connection);
        state.activeScripts = 0;
        busyHold.abort();
      }
    } finally {
      await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
      await fixture.dispose();
    }
  });

  it("walks up to the nearest project/git root, prefers explicit cwd files, and stops at .git and home boundaries", () => {
    const { root, home } = createWorkspace();
    const repo = join(root, "repo");
    const nested = join(repo, "packages", "app", "src");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeJson(join(repo, ".mcp.json"), {
      mcpServers: {
        repoShared: { command: "repo-shared", cwd: "./scripts" },
      },
    });
    writeJson(join(repo, ".pi", "mcp.json"), {
      mcpServers: {
        repoNative: { command: "repo-native", cwd: "./scripts" },
      },
    });
    writeJson(join(repo, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        repoPi: { command: "repo-pi", cwd: "./tools" },
      },
    });

    expect(getProjectConfigPath(nested)).toBe(resolve(repo, ".mcp.json"));
    expect(getProjectNativePiConfigPath(nested)).toBe(resolve(repo, ".pi", "mcp.json"));
    expect(getProjectPiConfigPath(nested)).toBe(
      resolve(repo, ".pi", "fitch-mcp-adapter", "mcp.json"),
    );

    const fromNested = loadMcpConfig(undefined, nested);
    expect(fromNested.mcpServers.repoShared).toEqual({
      command: "repo-shared",
      cwd: resolve(repo, "scripts"),
    });
    expect(fromNested.mcpServers.repoNative).toEqual({
      command: "repo-native",
      cwd: resolve(repo, "scripts"),
    });
    expect(fromNested.mcpServers.repoPi).toEqual({
      command: "repo-pi",
      cwd: resolve(repo, "tools"),
    });

    // Explicit file in cwd wins over ancestor file.
    writeJson(join(nested, ".mcp.json"), {
      mcpServers: {
        cwdOverride: { command: "cwd-only" },
      },
    });
    const fromOverride = loadMcpConfig(undefined, nested);
    expect(fromOverride.mcpServers.cwdOverride).toEqual({ command: "cwd-only" });
    expect(fromOverride.mcpServers.repoShared).toBeUndefined();

    // Nested git repository stops the walk and does not inherit the outer repo's .mcp.json.
    const nestedRepo = join(repo, "subrepo");
    mkdirSync(join(nestedRepo, ".git"), { recursive: true });
    expect(loadMcpConfig(undefined, nestedRepo).mcpServers.repoShared).toBeUndefined();

    // Home directory boundary prevents picking up ~/.mcp.json from ~/scratch/sub.
    writeJson(join(home, ".mcp.json"), {
      mcpServers: { homeLeak: { command: "should-not-load" } },
    });
    const homeChild = join(home, "scratch", "sub");
    mkdirSync(homeChild, { recursive: true });
    expect(loadMcpConfig(undefined, homeChild).mcpServers.homeLeak).toBeUndefined();

    // Outside any Git repository, ancestor configs (e.g., /tmp/.mcp.json) are never read or targeted.
    const nonGitOuter = join(root, "non-git-outer");
    const nonGitNested = join(nonGitOuter, "project", "sub");
    mkdirSync(nonGitNested, { recursive: true });
    writeJson(join(nonGitOuter, ".mcp.json"), {
      mcpServers: { outerLeak: { command: "should-not-load" } },
    });
    expect(loadMcpConfig(undefined, nonGitNested).mcpServers.outerLeak).toBeUndefined();
    expect(getProjectConfigPath(nonGitNested)).toBe(resolve(nonGitNested, ".mcp.json"));
    expect(getProjectPiConfigPath(nonGitNested)).toBe(
      resolve(nonGitNested, ".pi", "fitch-mcp-adapter", "mcp.json"),
    );
  });

  it("reconciles change_dir non-destructively, syncs slash command cwd, cleans stale prompts, and never mutates shared .mcp.json", async () => {
    const { root, agentDir } = createWorkspace();
    const toolsServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const promptsServer = resolve("__tests__/fixtures/prompts-server.mjs");
    const globalKeepLog = join(root, "global-keep.log");
    const cwdBoundLog = join(root, "cwd-bound.log");
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    const projectC = join(root, "project-c");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    mkdirSync(projectC, { recursive: true });

    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        "global-keep": {
          command: process.execPath,
          args: [toolsServer],
          cwd: root,
          env: { MCP_START_LOG_FILE: globalKeepLog },
          lifecycle: "keep-alive",
        },
        "cwd-bound": {
          command: process.execPath,
          args: [toolsServer],
          env: { MCP_START_LOG_FILE: cwdBoundLog },
          lifecycle: "eager",
        },
      },
    });
    const projectASharedPath = join(projectA, ".mcp.json");
    writeJson(projectASharedPath, {
      mcpServers: {
        "proj-a": {
          command: process.execPath,
          args: [promptsServer],
          lifecycle: "eager",
        },
      },
    });
    const projectASharedBefore = readFileSync(projectASharedPath, "utf-8");

    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        "proj-b": {
          command: process.execPath,
          args: [promptsServer],
          lifecycle: "eager",
        },
      },
    });
    writeJson(join(projectC, ".mcp.json"), {
      mcpServers: {
        "proj-c": {
          url: "https://project-c.example.test/mcp",
        },
      },
    });

    // Even if a caller supplies a direct `.mcp.json` provenance, writeDirectToolsConfig redirects
    // to `.pi/fitch-mcp-adapter/mcp.json` and leaves shared `.mcp.json` untouched.
    writeDirectToolsConfig(
      new Map([["proj-a", true]]),
      new Map([["proj-a", { path: projectASharedPath, kind: "project" }]]),
    );
    expect(readFileSync(projectASharedPath, "utf-8")).toBe(projectASharedBefore);
    expect(
      JSON.parse(readFileSync(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), "utf-8")),
    ).toEqual({ mcpServers: { "proj-a": { directTools: true } } });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(
        () =>
          runtime.state?.manager.getConnection("global-keep")?.status === "connected" &&
          runtime.state.manager.getConnection("cwd-bound")?.status === "connected" &&
          runtime.state.manager.getConnection("proj-a")?.status === "connected",
      );

      const state = requireValue(runtime.state);
      const initialOwner = requireValue(runtime.owner);
      const globalConnection = requireValue(state.manager.getConnection("global-keep"));
      const closeUi = vi.fn<UiServerHandle["close"]>();
      const noop = () => {
        /* stub UI server method */
      };
      state.uiServer = {
        serverName: "global-keep",
        toolName: "noop",
        sessionToken: "tok",
        port: 0,
        url: "http://127.0.0.1:0/",
        close: closeUi,
        sendToolInput: noop,
        sendToolResult: noop,
        sendResultPatch: noop,
        sendToolCancelled: noop,
        sendHostContext: noop,
        getSessionMessages: () => ({
          prompts: [],
          intents: [],
          notifications: [],
          contexts: [],
        }),
        takeModelContext: () => {
          return;
        },
        getStreamSummary: () => {
          return;
        },
      };
      state.approvedToolCalls.set("global-keep\u0000noop", true);
      state.approvedToolCalls.set("proj-a\u0000noop", true);

      expect(readStartCount(globalKeepLog)).toBe(1);
      expect(readStartCount(cwdBoundLog)).toBe(1);
      expect(host.runner.getCommand("mcp__proj_a__brief")).toBeDefined();

      // Switch working directory to projectB via before_agent_start.
      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(() => state.manager.getConnection("proj-b")?.status === "connected");

      // Global server keeps the exact same connection, approval, owner, and open UI server.
      expect(runtime.owner).toBe(initialOwner);
      expect(initialOwner.isActive()).toBe(true);
      expect(state.manager.getConnection("global-keep")).toBe(globalConnection);
      expect(readStartCount(globalKeepLog)).toBe(1);
      expect(state.approvedToolCalls.get("global-keep\u0000noop")).toBe(true);
      expect(closeUi).not.toHaveBeenCalled();
      expect(state.uiServer).not.toBeNull();

      // Cwd-sensitive stdio server reconnected in projectB; projectA server disconnected & cleaned.
      expect(readStartCount(cwdBoundLog)).toBe(2);
      expect(state.manager.getConnection("proj-a")).toBeUndefined();
      expect(state.approvedToolCalls.has("proj-a\u0000noop")).toBe(false);
      expect(host.runner.getCommand("mcp__proj_b__brief")).toBeDefined();

      // Stale project-a prompt command reports unavailable instead of trying to reconnect proj-a.
      const staleNotices: Array<[string, string | undefined]> = [];
      await host.command("mcp__proj_a__brief").handler("topic=test", {
        cwd: projectB,
        hasUI: true,
        ui: {
          notify: (message, level) => {
            staleNotices.push([message, level]);
          },
        },
      });
      expect(staleNotices).toContainEqual([
        expect.stringContaining("no longer available"),
        "error",
      ]);

      // Running `/mcp status` after moving to projectC syncs cwd immediately before showing status.
      const statusNotices: string[] = [];
      await host.command("mcp").handler("status", {
        cwd: projectC,
        hasUI: true,
        mode: "print",
        ui: {
          notify: (message) => {
            statusNotices.push(message);
          },
        },
      });
      expect(state.config.mcpServers["proj-c"]).toBeDefined();
      expect(state.config.mcpServers["proj-b"]).toBeUndefined();
      expect(statusNotices.join("\n")).toContain("proj-c");
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("updates sampling and elicitation policy on change_dir and skips mcp_servers_change in programmatic mode", async () => {
    const { root } = createWorkspace();
    const projectAllow = join(root, "allow-policy");
    const projectDeny = join(root, "deny-policy");
    mkdirSync(projectAllow, { recursive: true });
    mkdirSync(projectDeny, { recursive: true });
    writeJson(join(projectAllow, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { sampling: true, elicitation: true },
      mcpServers: {},
    });
    writeJson(join(projectDeny, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { sampling: false, elicitation: false },
      mcpServers: {},
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    const programmaticHost = await createLifecycleHost();
    const programmaticRuntime = new McpHostRuntime(programmaticHost.api, {
      config: { mcpServers: {} },
    });
    programmaticRuntime.install();
    try {
      // Programmatic config mode does not subscribe to mcp_servers_change, leaving Pi's warning intact.
      expect(host.runner.hasHandlers("mcp_servers_change")).toBe(true);
      expect(programmaticHost.runner.hasHandlers("mcp_servers_change")).toBe(false);

      await host.handlers.get("session_start")({}, { cwd: projectAllow, hasUI: true, mode: "tui" });
      await waitFor(() => runtime.state !== null);
      const state = requireValue(runtime.state);
      const setSampling = vi.spyOn(state.manager, "setSamplingConfig");
      const setElicitation = vi.spyOn(state.manager, "setElicitationConfig");

      await host.handlers.emitBeforeAgentStart({ cwd: projectDeny, hasUI: true, mode: "tui" });
      expect(setSampling.mock.lastCall).toEqual([undefined]);
      expect(setElicitation.mock.lastCall).toEqual([undefined]);

      await host.handlers.emitBeforeAgentStart({ cwd: projectAllow, hasUI: true, mode: "tui" });
      expect(setSampling).toHaveBeenLastCalledWith(expect.objectContaining({ autoApprove: false }));
      expect(setElicitation).toHaveBeenLastCalledWith(expect.objectContaining({ allowUrl: true }));
    } finally {
      await host.dispose();
      await programmaticHost.dispose();
    }
  });

  it("unfreezes and re-syncs direct tools on change_dir when two projects both set freezeDirectTools", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const projectA = join(root, "freeze-a");
    const projectB = join(root, "freeze-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { freezeDirectTools: true },
      mcpServers: {
        "proj-a": { command: process.execPath, args: [fixtureServer], directTools: true },
      },
    });
    writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { freezeDirectTools: true },
      mcpServers: {
        "proj-b": { command: process.execPath, args: [fixtureServer], directTools: true },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(
        () => host.api.getActiveTools().includes("mcp__proj_a__noop") && runtime.directToolsFrozen,
      );
      const beforeA = await host.handlers.emitBeforeAgentStart({ cwd: projectA });
      expect(beforeA.systemPromptOptions.sections.mcp_servers).toContain("proj-a");
      expect(beforeA.systemPromptOptions.sections.mcp_servers).not.toContain("proj-b");

      const beforeB = await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(() => host.api.getActiveTools().includes("mcp__proj_b__noop"));
      expect(host.api.getActiveTools()).not.toContain("mcp__proj_a__noop");
      expect(beforeB.systemPromptOptions.sections.mcp_servers).toContain("proj-b");
      expect(beforeB.systemPromptOptions.sections.mcp_servers).not.toContain("proj-a");
      const beforeBAgain = await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      expect(beforeBAgain.systemPromptOptions.sections.mcp_servers).toBe(
        beforeB.systemPromptOptions.sections.mcp_servers,
      );
      expect(runtime.directToolsFrozen).toBe(true);

      // A live config change via mcp_servers_change while frozen must also refresh <mcp_servers> and re-freeze.
      writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
        settings: { freezeDirectTools: true },
        mcpServers: {
          "proj-b": { command: process.execPath, args: [fixtureServer], directTools: true },
          "proj-c": { command: process.execPath, args: [fixtureServer], directTools: true },
        },
      });
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      await waitFor(() => host.api.getActiveTools().includes("mcp__proj_c__noop"));
      const beforeC = await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      expect(beforeC.systemPromptOptions.sections.mcp_servers).toContain("proj-b");
      expect(beforeC.systemPromptOptions.sections.mcp_servers).toContain("proj-c");
      expect(runtime.directToolsFrozen).toBe(true);
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it.for(["recorded removal", "reload before a prompt", "working session", "-name"])(
    "respects deselected discovery tools and pins: %s",
    async (reason, { skip, onTestFinished }) => {
      const { root, agentDir, project } = createWorkspace();
      const demo = {
        command: "unused",
        cwd: project,
        directTools: ["pin"],
        toolExposure: { script: "codemode" as const },
      };
      saveMetadataCache({
        version: 2,
        servers: {
          demo: {
            configHash: computeServerHash(demo),
            cachedAt: Date.now(),
            tools: [{ name: "pin" }, { name: "search" }, { name: "script" }],
            resources: [],
          },
        },
      });
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: null,
        allowModelNetwork: false,
      });
      modelRuntime.registerProvider("fixture", fixtureProvider("http://127.0.0.1:1"));
      const names = ["tool_search", "codemode", "mcp__demo__pin"];
      const open = async (options: { tools?: string[]; workingSession?: string } = {}) => {
        const settingsManager = SettingsManager.inMemory();
        const resourceLoader = new DefaultResourceLoader({
          cwd: project,
          agentDir,
          settingsManager,
          noExtensions: true,
          extensionFactories: [
            createMcpAdapter({ config: { mcpServers: { demo } } }),
            createToolSearchExtension(),
            createCodemodeExtension({ models: false }),
          ],
        });
        await resourceLoader.reload();
        const { session } = await createAgentSession({
          cwd: project,
          agentDir,
          settingsManager,
          resourceLoader,
          modelRuntime,
          model: requireValue(modelRuntime.getModel("fixture", "fixture")),
          ...(options.workingSession === undefined
            ? { sessionManager: SessionManager.inMemory(project) }
            : {}),
          ...options,
        });
        onTestFinished(async () => {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          session.dispose();
        });
        await session.bindExtensions({ mode: "print" });
        return session;
      };
      let session = await open();
      const selected = () => names.filter((name) => session.getActiveToolNames().includes(name));
      expect(selected()).toEqual(names);
      session.setActiveToolsByName(
        session.getActiveToolNames().filter((name) => !names.includes(name)),
      );
      if (reason === "recorded removal") {
        session.sessionManager.appendMessage({
          role: "system",
          timestamp: 1,
          content: "",
          toolsRemoved: names.map((name) => ({ name })),
        });
      } else if (!session.getAllTools().some((tool) => "deactivated" in tool)) {
        skip("This host reports only removals recorded in branch history");
      }
      if (reason === "-name") {
        session = await open({ tools: names.map((name) => `-${name}`) });
      } else if (reason === "working session") {
        const native: Pick<AgentSession, "sessionManager"> & {
          acquireWorkingSession?: () => Promise<{ state: unknown; release: () => Promise<void> }>;
        } = session;
        const hold = requireValue(await native.acquireWorkingSession?.());
        const path = join(root, "restore.json");
        try {
          writeJson(path, hold.state);
        } finally {
          await hold.release();
        }
        session = await open({ workingSession: path });
      } else {
        await session.reload();
      }
      expect(selected()).toEqual([]);
      session.setActiveToolsByName([...session.getActiveToolNames(), ...names]);
      expect(selected()).toEqual(names);
    },
  );

  it.each([
    { cache: "missing", lifecycle: "eager", freezeDirectTools: false },
    { cache: "fresh", lifecycle: "eager", freezeDirectTools: false },
    { cache: "expired", lifecycle: "eager", freezeDirectTools: false },
    { cache: "expired", lifecycle: "lazy", freezeDirectTools: false },
    { cache: "expired", lifecycle: "lazy", freezeDirectTools: true },
  ] as const)(
    "keeps a removed pin off after $lifecycle discovery ($cache catalog, frozen=$freezeDirectTools)",
    async ({ cache, lifecycle, freezeDirectTools }) => {
      const { root, project } = createWorkspace();
      const definition = {
        command: process.execPath,
        args: [
          resolve("__tests__/fixtures/search-catalog-server.mjs"),
          join(root, "phase"),
          join(root, "calls"),
        ],
        cwd: project,
        lifecycle,
        directTools: true,
      };
      if (cache !== "missing") {
        saveMetadataCache({
          version: 2,
          servers: {
            demo: {
              configHash: computeServerHash(definition),
              cachedAt: cache === "expired" ? Date.now() - CACHE_MAX_AGE_MS - 1 : Date.now(),
              tools: [{ name: "probe" }, { name: "advance" }, { name: "hidden" }],
              resources: [],
            },
          },
        });
      }
      const name = "mcp__demo__probe";
      const sessionManager = SessionManager.inMemory(project);
      const advance = "mcp__demo__advance";
      const returning = "mcp__demo__hidden";
      sessionManager.appendMessage({
        role: "system",
        content: "",
        timestamp: 1,
        toolsRemoved: [
          { name },
          { name: returning },
          ...(lifecycle === "lazy" ? [{ name: advance }] : []),
        ],
      });
      const host = await createLifecycleHost();
      const runtime = new McpHostRuntime(host.api, {
        config: { mcpServers: { demo: definition }, settings: { freezeDirectTools } },
      });
      runtime.install();
      const selectPins = (pins: boolean | string[]) => {
        runtime.applyDirectToolConfigChanges(new Map([["demo", pins]]));
        runtime.syncToolSurface();
      };
      try {
        await host.handlers.get("session_start")(
          { reason: "resume" },
          { cwd: project, sessionManager },
        );
        await waitFor(() => runtime.state !== null);
        const exposure = () => host.api.getAllTools().find((tool) => tool.name === name)?.exposure;
        expect(exposure()).toBe(lifecycle === "lazy" ? "deferred" : "direct");
        expect(host.api.getActiveTools()).not.toContain(name);
        if (lifecycle === "lazy") {
          // Explicitly re-pin advance and hidden before their schemas are verified.
          selectPins(["probe"]);
          selectPins(true);
          await host.tool("mcp").execute("connect", { action: "connect", server: "demo" });
        }
        expect(host.api.getActiveTools()).toContain(advance);
        expect(exposure()).toBe("direct");
        expect(host.api.getActiveTools()).not.toContain(name);
        expect(host.api.getActiveTools()).not.toContain(returning);

        // The first live catalog omits hidden. The next one offers it again.
        writeFileSync(join(root, "phase"), "1");
        await host.command("mcp").handler("reconnect demo", { cwd: project, sessionManager });
        expect(host.api.getAllTools().find((tool) => tool.name === returning)?.exposure).toBe(
          "direct",
        );
        expect(host.api.getActiveTools().includes(returning)).toBe(lifecycle === "lazy");
        expect(host.api.getActiveTools()).not.toContain(name);

        selectPins(false);
        expect(exposure()).toBe("deferred");
        selectPins(true);
        expect(host.api.getActiveTools()).toContain(name);
        expect(host.errors).toEqual([]);
      } finally {
        await host.dispose();
      }
    },
  );

  it("restores warm-cached catalogs on change_dir with default mcp prefix and detects server opt-out changes", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const projectA = join(root, "cache-a");
    const projectB = join(root, "cache-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    const lazyServer = { command: process.execPath, args: [fixtureServer] };
    expect(
      saveMetadataCache({
        version: 2,
        servers: {
          "cached-b": {
            configHash: computeServerHash(lazyServer, projectB),
            tools: serializeTools([
              { name: "noop", description: "Noop tool", inputSchema: { type: "object" } },
            ]),
            resources: [],
            prompts: [],
            cachedAt: Date.now(),
          },
        },
      }),
    ).toBe("saved");

    writeJson(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), { mcpServers: {} });
    writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { "cached-b": lazyServer },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(() => runtime.state !== null);

      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(
        () =>
          runtime.state?.toolMetadata
            .get("cached-b")
            ?.some((tool) => tool.name === "mcp__cached_b__noop") ?? false,
      );
      expect(runtime.state?.toolMetadata.get("cached-b")?.map((tool) => tool.name)).not.toContain(
        "cached_b_noop",
      );

      writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
        settings: { toolPrefix: "server" },
        mcpServers: { "cached-b": lazyServer },
      });
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      await waitFor(
        () =>
          runtime.state?.toolMetadata
            .get("cached-b")
            ?.some((tool) => tool.name === "cached_b_noop") ?? false,
      );
    } finally {
      await host.dispose();
    }
  });

  it("rebinds the lazy MCP traceWriter to the new project cwd after change_dir reconcile", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const projectA = join(root, "trace-a");
    const projectB = join(root, "trace-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { trace: { enabled: true } },
      mcpServers: {
        "proj-a": { command: process.execPath, args: [fixtureServer], lifecycle: "eager" },
      },
    });
    writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { trace: { enabled: true } },
      mcpServers: {
        "proj-b": { command: process.execPath, args: [fixtureServer], lifecycle: "eager" },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(() => runtime.state?.manager.getConnection("proj-a")?.status === "connected");
      const tracesA = join(projectA, ".pi", "fitch-mcp-adapter", "traces");
      const tracesB = join(projectB, ".pi", "fitch-mcp-adapter", "traces");
      await waitFor(() => existsSync(tracesA) && readdirSync(tracesA).length > 0);
      expect(existsSync(tracesB)).toBe(false);

      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(() => runtime.state?.manager.getConnection("proj-b")?.status === "connected");
      await waitFor(() => existsSync(tracesB) && readdirSync(tracesB).length > 0);
      const traceBFile = join(tracesB, readdirSync(tracesB)[0] ?? "");
      await waitFor(() => readFileSync(traceBFile, "utf-8").includes('"server":"proj-b"'));
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("persists /mcp direct-tool pins for extension-registered servers across reconciles", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    let peerApi: ExtensionAPI | undefined;
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
        {
          name: "peer-mcp-pin",
          factory: (pi) => {
            peerApi = pi;
            pi.registerMcpServer("ext-pin", {
              command: process.execPath,
              args: [fixtureServer],
              cwd: root,
              exposure: "deferred",
            });
          },
        },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(() => session.getAllTools().some((tool) => tool.name === "mcp__ext_pin__noop"));
      expect(session.getActiveToolNames()).not.toContain("mcp__ext_pin__noop");

      const command = requireValue(session.extensionRunner.getCommand("mcp"));
      const baseContext = session.extensionRunner.createCommandContext();
      const tui = new TuiMainScreen(new ProcessTerminal());
      vi.spyOn(tui, "requestRender").mockImplementation(() => {
        /* Exercise panel callbacks without writing to stdout. */
      });
      const keybindings = new KeybindingsManager();
      await command.handler("", {
        ...baseContext,
        hasUI: true,
        mode: "tui",
        isProjectTrusted: () => true,
        ui: {
          ...baseContext.ui,
          custom: (factory) =>
            new Promise((resolvePanel) => {
              const component = factory(tui, baseContext.ui.theme, keybindings, resolvePanel);
              if ("handleInput" in component && typeof component.handleInput === "function") {
                component.handleInput(" ");
                component.handleInput("\x13");
              }
            }),
        },
      });

      const persistedPath = join(agentDir, "fitch-mcp-adapter", "mcp.json");
      expect(existsSync(persistedPath)).toBe(true);
      expect(JSON.parse(readFileSync(persistedPath, "utf-8"))).toEqual({
        mcpServers: { "ext-pin": { directTools: true } },
      });
      await waitFor(() => session.getActiveToolNames().includes("mcp__ext_pin__noop"));

      // Trigger a live mcp_servers_change reconcile and verify the persisted pin survives.
      requireValue(peerApi).registerMcpServer("ext-other", {
        command: process.execPath,
        args: [fixtureServer],
        cwd: root,
        exposure: "deferred",
      });
      await waitFor(() =>
        session.getAllTools().some((tool) => tool.name === "mcp__ext_other__noop"),
      );
      expect(session.getActiveToolNames()).toContain("mcp__ext_pin__noop");

      // Unregistering the pinned extension server prunes its orphan directTools stub cleanly
      // and never bleeds onto a same-name server in another project.
      requireValue(peerApi).unregisterMcpServer("ext-pin");
      await waitFor(
        () =>
          session.getAllTools().find((tool) => tool.name === "mcp__ext_pin__noop")?.exposure ===
          "hidden",
      );
      expect(loadMcpConfig(undefined, project).mcpServers["ext-pin"]).toBeUndefined();

      const otherProject = join(root, "other-project");
      mkdirSync(otherProject, { recursive: true });
      writeJson(join(otherProject, ".mcp.json"), {
        mcpServers: {
          "ext-pin": { command: process.execPath, args: [fixtureServer] },
        },
      });
      const otherConfig = loadMcpConfig(undefined, otherProject);
      expect(otherConfig.mcpServers["ext-pin"]?.directTools).toBeUndefined();

      // Removing a pinned .mcp.json server also drops its orphan .pi/fitch-mcp-adapter/mcp.json pin.
      writeDirectToolsConfig(
        new Map([["ext-pin", true]]),
        new Map([["ext-pin", { path: join(otherProject, ".mcp.json"), kind: "project" }]]),
      );
      expect(loadMcpConfig(undefined, otherProject).mcpServers["ext-pin"]?.directTools).toBe(true);
      writeJson(join(otherProject, ".mcp.json"), { mcpServers: {} });
      expect(loadMcpConfig(undefined, otherProject).mcpServers["ext-pin"]).toBeUndefined();
    } finally {
      session.dispose();
    }
  }, 15_000);

  it("keeps previous cwd/config when manager.close rejects during change_dir so the next turn retries cleanly", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const projectA = join(root, "retry-a");
    const projectB = join(root, "retry-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        "proj-a": { command: process.execPath, args: [fixtureServer], lifecycle: "eager" },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        "proj-b": { command: process.execPath, args: [fixtureServer], lifecycle: "eager" },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(() => runtime.state?.manager.getConnection("proj-a")?.status === "connected");
      const state = requireValue(runtime.state);

      // Simulate a failing manager.close() on the first change_dir attempt.
      const runnerErrors: ExtensionError[] = [];
      host.runner.onError((error) => {
        runnerErrors.push(error);
      });
      const closeSpy = vi
        .spyOn(state.manager, "close")
        .mockRejectedValueOnce(new Error("cleanup failed"));
      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      expect(runnerErrors.some((entry) => entry.error.includes("cleanup failed"))).toBe(true);

      // State and runtime stay on projectA (no half-applied projectB config).
      expect(state.config.mcpServers["proj-a"]).toBeDefined();
      expect(state.config.mcpServers["proj-b"]).toBeUndefined();
      expect(runtime.config.mcpServers["proj-a"]).toBeDefined();
      expect(runtime.config.mcpServers["proj-b"]).toBeUndefined();

      // The next turn in projectB retries reconcile cleanly and connects proj-b.
      closeSpy.mockRestore();
      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(() => state.manager.getConnection("proj-b")?.status === "connected");
      expect(state.config.mcpServers["proj-b"]).toBeDefined();
      expect(state.config.mcpServers["proj-a"]).toBeUndefined();
      expect(state.manager.getConnection("proj-a")).toBeUndefined();
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("clears UI tool consent and closes owned UI server before clearing state when a same-name server is replaced", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const projectA = join(root, "consent-a");
    const projectB = join(root, "consent-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [fixtureServer],
          cwd: projectA,
          lifecycle: "eager",
        },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [fixtureServer],
          cwd: projectB,
          lifecycle: "eager",
        },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(() => runtime.state?.manager.getConnection("docs")?.status === "connected");
      const state = requireValue(runtime.state);

      state.consentManager.registerDecision("docs", true);
      expect(state.consentManager.requiresPrompt("docs")).toBe(false);

      let handleStillActiveDuringClose = false;
      const noop = () => {
        /* stub UI server method */
      };
      const uiHandle: UiServerHandle = {
        serverName: "docs",
        toolName: "noop",
        sessionToken: "tok",
        port: 0,
        url: "http://127.0.0.1:0/",
        close: vi.fn<UiServerHandle["close"]>(() => {
          handleStillActiveDuringClose = state.uiServer === uiHandle;
        }),
        sendToolInput: noop,
        sendToolResult: noop,
        sendResultPatch: noop,
        sendToolCancelled: noop,
        sendHostContext: noop,
        getSessionMessages: () => ({
          prompts: [],
          intents: [],
          notifications: [],
          contexts: [],
        }),
        takeModelContext: () => {
          return;
        },
        getStreamSummary: () => {
          return;
        },
      };
      state.uiServer = uiHandle;
      state.pendingUiModelContext = {
        serverName: "docs",
        toolName: "noop",
        context: { summary: "stale project A context", truncated: false },
      };

      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(() => state.manager.getConnection("docs")?.status === "connected");

      expect(state.consentManager.requiresPrompt("docs")).toBe(true);
      expect(uiHandle.close).toHaveBeenCalledWith("server_reconfigured");
      expect(handleStillActiveDuringClose).toBe(true);
      expect(state.uiServer).toBeNull();
      expect(state.pendingUiModelContext).toBeUndefined();
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("unregisters removed or reconfigured keep-alive servers before async manager.close finishes", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const projectA = join(root, "ka-a");
    const projectB = join(root, "ka-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        "ka-drop": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: projectA,
          lifecycle: "keep-alive",
        },
        "ka-keep": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: projectA,
          lifecycle: "keep-alive",
        },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        "ka-keep": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: projectB,
          lifecycle: "keep-alive",
        },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    const healthController = new AbortController();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await waitFor(() => {
        const current = runtime.state;
        return (
          current?.manager.getConnection("ka-drop")?.status === "connected" &&
          current.manager.getConnection("ka-keep")?.status === "connected"
        );
      });
      const state = requireValue(runtime.state);
      const origClose = state.manager.close.bind(state.manager);
      const origConnect = state.manager.connect.bind(state.manager);
      const connectsDuringClose: Array<{ name: string; cwd?: string | undefined }> = [];
      const closedNames: string[] = [];
      let releaseCloses: (() => void) | undefined;
      const closeGate = new Promise<void>((resolveGate) => {
        releaseCloses = resolveGate;
      });
      let closing = false;

      vi.spyOn(state.manager, "close").mockImplementation(async (name) => {
        if (name !== "ka-drop" && name !== "ka-keep") {
          await origClose(name);
          return;
        }
        closing = true;
        await origClose(name);
        closedNames.push(name);
        await closeGate;
      });
      vi.spyOn(state.manager, "connect").mockImplementation(async (name, definition, signal) => {
        if (closing) {
          connectsDuringClose.push({ name, cwd: definition.cwd });
        }
        return origConnect(name, definition, signal);
      });

      state.lifecycle.startHealthChecks(
        AbortSignal.any([state.owner.signal, healthController.signal]),
        10,
      );
      const reconcilePromise = host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await waitFor(() => closedNames.length >= 1);
      expect(closedNames[0]).toMatch(/^ka-(drop|keep)$/);
      expect(state.manager.getConnection(closedNames[0] ?? "")).toBeUndefined();
      await new Promise<void>((r) => {
        setTimeout(r, 45);
      });
      expect(connectsDuringClose).toEqual([]);

      closing = false;
      releaseCloses?.();
      await reconcilePromise;
      await waitFor(() => state.manager.getConnection("ka-keep")?.status === "connected");
      expect(state.manager.getConnection("ka-drop")).toBeUndefined();
      expect(state.manager.getConnection("ka-keep")?.definition.cwd).toBe(projectB);
    } finally {
      healthController.abort();
      await host.dispose();
    }
  }, 15_000);

  it("retries interrupted mcp_servers_change closes across forward and reverted configs without stranding servers", async () => {
    const { root } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const project = join(root, "retry-same-cwd");
    mkdirSync(project, { recursive: true });
    const writeMark = (mark: string) => {
      writeJson(join(project, ".mcp.json"), {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: [fixtureServer],
            env: { MARK: mark },
            lifecycle: "lazy",
          },
          beta: {
            command: process.execPath,
            args: [fixtureServer],
            env: { MARK: mark },
            lifecycle: "keep-alive",
          },
        },
      });
    };
    writeMark("1");

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: project });
      await waitFor(() => runtime.state?.manager.getConnection("beta")?.status === "connected");
      const state = requireValue(runtime.state);
      await state.manager.connect("alpha", requireValue(state.config.mcpServers.alpha));
      const runnerErrors: ExtensionError[] = [];
      host.runner.onError((error) => {
        runnerErrors.push(error);
      });

      const failNextBetaClose = () => {
        const origClose = state.manager.close.bind(state.manager);
        let failed = false;
        return vi.spyOn(state.manager, "close").mockImplementation(async (name) => {
          await origClose(name);
          if (name === "beta" && !failed) {
            failed = true;
            throw new Error("beta close boom");
          }
        });
      };

      // Phase 1: aborted MARK 1 -> 2 change retries with MARK 2 (lazy alpha reconnects via wasConnected).
      writeMark("2");
      let closeSpy = failNextBetaClose();
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      expect(runnerErrors.some((entry) => entry.error.includes("beta close boom"))).toBe(true);
      expect(state.config.mcpServers.alpha?.env?.MARK).toBe("1");
      closeSpy.mockRestore();
      await host.handlers.emitBeforeAgentStart({ cwd: project });
      await waitFor(
        () =>
          state.manager.getConnection("alpha")?.status === "connected" &&
          state.manager.getConnection("beta")?.status === "connected",
      );
      expect(state.manager.getConnection("alpha")?.definition.env?.MARK).toBe("2");
      expect(state.manager.getConnection("beta")?.definition.env?.MARK).toBe("2");

      // Phase 2: aborted MARK 2 -> 3 reverted to MARK 2 forces "update" transitions -> shouldConnectInPlace reconnects both.
      writeMark("3");
      closeSpy = failNextBetaClose();
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      closeSpy.mockRestore();
      writeMark("2");
      await host.handlers.emitBeforeAgentStart({ cwd: project });
      await waitFor(
        () =>
          state.manager.getConnection("alpha")?.status === "connected" &&
          state.manager.getConnection("beta")?.status === "connected",
      );
      expect(state.config.mcpServers.alpha?.env?.MARK).toBe("2");
      expect(state.manager.getConnection("alpha")?.definition.env?.MARK).toBe("2");
      expect(state.manager.getConnection("beta")?.definition.env?.MARK).toBe("2");
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("honors adapter-format toolExposure direct, deferred, codemode, and hidden values", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const catalogServer = resolve("__tests__/fixtures/search-catalog-server.mjs");
    const phasePath = join(root, "phase-flag");
    const callsPath = join(root, "calls.log");
    writeFileSync(phasePath, "1", "utf-8");

    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        alpha: {
          command: process.execPath,
          args: [catalogServer, phasePath, callsPath],
          toolExposure: {
            probe: "direct",
            advance: "codemode",
            hidden: "hidden",
          },
        },
        beta: {
          command: process.execPath,
          args: [catalogServer, phasePath, callsPath],
          lifecycle: "eager",
          directTools: true,
          toolExposure: {
            probe: "deferred",
            advance: "codemode",
            hidden: "hidden",
          },
        },
      },
    });

    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(
        () =>
          session.getActiveToolNames().includes("mcp__alpha__probe") &&
          session.getAllTools().some((tool) => tool.name === "mcp__beta__probe"),
      );

      // alpha: probe is direct (active), advance is codemode, hidden is excluded.
      expect(session.getActiveToolNames()).toContain("mcp__alpha__probe");
      expect(session.getActiveToolNames()).not.toContain("mcp__alpha__advance");
      expect(
        session.getAllTools().find((tool) => tool.name === "mcp__alpha__advance")?.exposure,
      ).toBe("codemode");
      expect(
        session.getAllTools().find((tool) => tool.name === "mcp__alpha__hidden"),
      ).toBeUndefined();

      // beta: toolExposure overrides directTools: true for deferred and codemode tools.
      expect(session.getActiveToolNames()).not.toContain("mcp__beta__probe");
      expect(session.getActiveToolNames()).not.toContain("mcp__beta__advance");
      expect(session.getAllTools().find((tool) => tool.name === "mcp__beta__probe")?.exposure).toBe(
        "deferred",
      );
      expect(
        session.getAllTools().find((tool) => tool.name === "mcp__beta__advance")?.exposure,
      ).toBe("codemode");
      expect(
        session.getAllTools().find((tool) => tool.name === "mcp__beta__hidden"),
      ).toBeUndefined();
    } finally {
      session.dispose();
    }
  }, 15_000);

  it("wholesale-replaces extension-registered servers when hostConfigDiscovery defines a same-name transport", async () => {
    const { home, agentDir, project } = createWorkspace();
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        shared: { command: "cursor-cmd", args: ["--from-cursor"] },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        shared: { description: "Project override" },
      },
    });
    vi.resetModules();
    try {
      const { loadMcpConfigWithBase: loadFresh } = await import("../config.ts");
      const { translateRegisteredMcpServers: translateFresh } =
        await import("../config-native-pi.ts");
      const baseConfig = translateFresh(
        [
          {
            name: "shared",
            config: {
              command: "ext-cmd",
              timeout: 45,
              description: "Extension server",
              toolExposure: { "*": "hidden", allowed: "direct" },
            },
            extensionPath: "/ext/peer.ts",
          },
        ],
        project,
      );

      const loaded = loadFresh(undefined, project, { includeProject: true }, baseConfig);
      expect(loaded.mcpServers.shared).toEqual({
        command: "cursor-cmd",
        args: ["--from-cursor"],
        description: "Project override",
      });
    } finally {
      vi.resetModules();
    }
  });

  it("redirects fallback provenance pins for registered servers when configPath aliases project .mcp.json", async () => {
    const { project } = createWorkspace();
    const projectMcpPath = join(project, ".mcp.json");
    const projectAdapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(projectMcpPath, { mcpServers: {} });
    const beforeBytes = readFileSync(projectMcpPath, "utf-8");

    const { getServerProvenance, loadMcpConfigWithBase } = await import("../config.ts");
    const { translateRegisteredMcpServers } = await import("../config-native-pi.ts");
    const { withFallbackServerProvenance } = await import("../mcp-inspection-commands.ts");

    const baseConfig = translateRegisteredMcpServers(
      [
        {
          name: "ext-registered",
          config: {
            command: "ext-bin",
            args: ["--serve"],
            exposure: "deferred",
          },
          extensionPath: "/ext/peer.ts",
        },
      ],
      project,
    );

    const provenance = withFallbackServerProvenance(
      baseConfig,
      getServerProvenance(projectMcpPath, project),
      projectMcpPath,
      project,
    );
    expect(provenance.get("ext-registered")).toEqual({
      path: projectAdapterPath,
      kind: "project",
    });

    writeDirectToolsConfig(new Map([["ext-registered", true]]), provenance);
    expect(readFileSync(projectMcpPath, "utf-8")).toBe(beforeBytes);
    expect(JSON.parse(readFileSync(projectAdapterPath, "utf-8"))).toEqual({
      mcpServers: {
        "ext-registered": { directTools: true },
      },
    });

    const merged = loadMcpConfigWithBase(projectMcpPath, project, undefined, baseConfig);
    expect(merged.mcpServers["ext-registered"]).toEqual({
      command: "ext-bin",
      args: ["--serve"],
      lifecycle: "eager",
      directTools: true,
    });
  });

  it("keeps implicit-cwd local stdio servers cwd-sensitive and only reuses fixed-cwd or cwd-independent global ssh transports", () => {
    const sshRemote = setGlobalServerDefinition(
      { command: "ssh", args: ["prod-box", "/usr/local/bin/mcp-server"] },
      true,
    );
    const sshAbsoluteWithFlags = setGlobalServerDefinition(
      {
        command: "/usr/bin/ssh",
        args: ["-T", "-o", "BatchMode=yes", "-i", "~/.ssh/id_ed25519", "prod-box", "./remote-mcp"],
      },
      true,
    );
    const fixedCwdLocal = setGlobalServerDefinition(
      { command: "node", args: ["/opt/workspace-server.mjs"], cwd: "/opt" },
      true,
    );
    const implicitCwdLocalNode = setGlobalServerDefinition(
      { command: "node", args: ["/opt/workspace-server.mjs"] },
      true,
    );
    const implicitCwdNpx = setGlobalServerDefinition(
      { command: "npx", args: ["-y", "@example/mcp-server"] },
      true,
    );
    const sshRelativeKey = setGlobalServerDefinition(
      { command: "ssh", args: ["-i", "./id_ed25519", "prod-box", "mcp"] },
      true,
    );
    const sshRelativeConfig = setGlobalServerDefinition(
      { command: "ssh", args: ["-F", "ssh_config", "prod-box", "mcp"] },
      true,
    );
    const sshPostHostRelativeConfig = setGlobalServerDefinition(
      { command: "ssh", args: ["prod-box", "-F", "./ssh_config", "mcp"] },
      true,
    );
    const sshPostHostSafeOption = setGlobalServerDefinition(
      { command: "ssh", args: ["prod-box", "-o", "BatchMode=yes", "mcp", "-F", "./remote-arg"] },
      true,
    );
    const sshRelativeOption = setGlobalServerDefinition(
      { command: "ssh", args: ["-o", "IdentityFile=./id_ed25519", "prod-box", "mcp"] },
      true,
    );
    const sshProxyCommand = setGlobalServerDefinition(
      { command: "ssh", args: ["-o", "ProxyCommand=nc %h %p", "prod-box", "mcp"] },
      true,
    );
    const relativeSshBinary = setGlobalServerDefinition(
      { command: "./ssh", args: ["prod-box", "mcp"] },
      true,
    );
    const relativeCwd = setGlobalServerDefinition(
      { command: "ssh", args: ["prod-box", "mcp"], cwd: "." },
      true,
    );
    const projectOnly = { command: "ssh", args: ["prod-box", "/usr/local/bin/mcp-server"] };

    expect(isCwdSensitiveStdioServer(sshRemote)).toBe(false);
    expect(isCwdSensitiveStdioServer(sshAbsoluteWithFlags)).toBe(false);
    expect(isCwdSensitiveStdioServer(sshPostHostSafeOption)).toBe(false);
    expect(isCwdSensitiveStdioServer(fixedCwdLocal)).toBe(false);
    expect(isCwdSensitiveStdioServer(implicitCwdLocalNode)).toBe(true);
    expect(isCwdSensitiveStdioServer(implicitCwdNpx)).toBe(true);
    expect(isCwdSensitiveStdioServer(sshRelativeKey)).toBe(true);
    expect(isCwdSensitiveStdioServer(sshRelativeConfig)).toBe(true);
    expect(isCwdSensitiveStdioServer(sshPostHostRelativeConfig)).toBe(true);
    expect(isCwdSensitiveStdioServer(sshRelativeOption)).toBe(true);
    expect(isCwdSensitiveStdioServer(sshProxyCommand)).toBe(true);
    expect(isCwdSensitiveStdioServer(relativeSshBinary)).toBe(true);
    expect(isCwdSensitiveStdioServer(relativeCwd)).toBe(true);
    expect(isCwdSensitiveStdioServer(projectOnly)).toBe(true);
  });

  it("walks backward incrementally in saveToolOwners without copying the full branch via getBranch()", () => {
    const manager = SessionManager.inMemory();
    const coordinator = new WorkingSessionCoordinator();
    const active = ["mcp__demo__ping"];
    const pi = { getActiveTools: () => active };
    const loader = {
      serverForTool: (name: string) => (name === "mcp__demo__ping" ? "demo" : undefined),
    };
    const getBranchSpy = vi.spyOn(manager, "getBranch");
    const appended: Array<{ customType: string; data: unknown }> = [];
    const appendEntry = (customType: string, data: unknown) => {
      appended.push({ customType, data });
      manager.appendCustomEntry(customType, data);
    };

    const controller = new AbortController();
    coordinator.saveToolOwners(
      { type: "working_session_save", boundary: "turn", signal: controller.signal, appendEntry },
      manager,
      pi,
      loader,
    );
    expect(appended).toHaveLength(1);
    expect(getBranchSpy).not.toHaveBeenCalled();

    // Unrelated entries appended on subsequent turns must not call getBranch() or rewrite owners.
    manager.appendCustomEntry("unrelated:turn", { n: 1 });
    manager.appendCustomEntry("unrelated:turn", { n: 2 });
    coordinator.saveToolOwners(
      { type: "working_session_save", boundary: "turn", signal: controller.signal, appendEntry },
      manager,
      pi,
      loader,
    );
    expect(appended).toHaveLength(1);
    expect(getBranchSpy).not.toHaveBeenCalled();

    // Changing active MCP tools writes a new snapshot without copying the branch.
    active.length = 0;
    coordinator.saveToolOwners(
      { type: "working_session_save", boundary: "turn", signal: controller.signal, appendEntry },
      manager,
      pi,
      loader,
    );
    expect(appended).toHaveLength(2);
    expect(appended[1]?.data).toEqual([]);
    expect(getBranchSpy).not.toHaveBeenCalled();
  });
});
