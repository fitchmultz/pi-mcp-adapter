import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { Text } from "@earendil-works/pi-tui";
import { McpHostRuntime } from "../host-runtime.ts";
import { createMcpAdapter } from "../index.ts";
import { lazyConnect } from "../init-status.ts";
import { computeServerHash, saveMetadataCache, serializeTools } from "../metadata-cache.ts";
import { catalogAuthHash } from "../catalog-auth.ts";
import { disambiguateToolName, formatToolName } from "../tool-names.ts";
import type { ServerEntry } from "../config-types.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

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
  const originalHome = process.env["HOME"];
  const originalAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const originalCwd = process.cwd();
  const originalDirectTools = process.env["MCP_DIRECT_TOOLS"];
  const tempRoots: string[] = [];

  function createWorkspace(): { root: string; home: string; agentDir: string; project: string } {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-host-parity-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const project = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["MCP_DIRECT_TOOLS"];
    return { root, home, agentDir, project };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = originalHome;
    }
    if (originalAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = originalAgentDir;
    }
    if (originalDirectTools === undefined) {
      delete process.env["MCP_DIRECT_TOOLS"];
    } else {
      process.env["MCP_DIRECT_TOOLS"] = originalDirectTools;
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
        expect(active["codemode"]).toContain("- mcp_docs");
        expect(active["mcp_servers"]).toContain("- cold");
        expect(active["mcp_servers"]).not.toContain("- docs");

        session.setActiveToolsByName(activeTools);
        const inactive = (await start()).systemPromptOptions.sections;
        expect(inactive["codemode"]).toBeUndefined();
        expect(inactive["mcp_servers"]).toContain("- docs");
        expect(inactive["mcp_servers"]).toContain("- cold");
      } finally {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        await Promise.try(() => session.dispose());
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
      await Promise.try(() => session.dispose());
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
      await Promise.try(() => session.dispose());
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
      await Promise.try(() => session.dispose());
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
        scenario: "a saved owner with a colliding prefix and changed args",
        pending: [uncalled],
        other: "enabled",
        branch: recordSavedOwner,
        oldCache: true,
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
        expect(runtime.state).toBeNull();
        expect(runtime.initPromise).toBeNull();
        const select = () =>
          host.api
            .getAllTools()
            .map(({ name }) => name)
            .filter((name) => test.pending.includes(name));
        expect(select()).toEqual([]);
        const branch = vi.spyOn(manager, "getBranch");

        await host.handlers.emitBeforeAgentStart(context);
        expect(host.errors).toEqual([]);
        expect(runtime.state === null).toBe(test.skipConnect === true);
        expect([...(runtime.state?.manager.getAllConnections().keys() ?? [])]).toEqual(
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
          expect(host.errors).toEqual([]);
          expect(runtime.state === null).toBe(disabled);
          expect([...(runtime.state?.manager.getAllConnections().keys() ?? [])]).toEqual(
            disabled ? [] : [server],
          );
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
          expect(host.errors).toEqual([]);
          expect(runtime.state === null).toBe(ambiguous);
          expect([...(runtime.state?.manager.getAllConnections().keys() ?? [])]).toEqual(
            ambiguous ? [] : [server],
          );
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
          runtime: requireValue(runtime),
          connect: async (target: string) => {
            const current = requireValue(runtime);
            await current.getToolState();
            return lazyConnect(requireValue(current.state), target);
          },
          pending,
          errors,
          dispose: async () => {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
            await Promise.try(() => session.dispose());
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
        expect(await initial.connect(server)).toBe(true);
        if (navigate) {
          initial.session.setActiveToolsByName([base]);
          await initial.session.prompt("Record the natural name before the collision.");
          await capture(initial.session);
          baseLeaf = requireValue(initial.session.sessionManager.getLeafId());
          await initial.session.navigateTree(forkPoint);
          await initial.connect(collision);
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
        expect(restored.runtime.state).toBeNull();
        if (changeModel) {
          await restored.session.setModel(otherModel);
        }
        expect(exposure()).toBe(changeModel ? "hidden" : "deferred");
        expect(restored.session.getActiveToolNames().includes(base)).toBe(!changeModel);
        await restored.session.prompt("Restore the selected tool.");
        expect(restored.pending.map(({ names }) => names)).toEqual([[]]);
        expect(restored.errors).toEqual([]);
        const live = requireValue(restored.runtime.state);
        expect(live.manager.getConnection(server)?.status).toBe("connected");
        expect(live.manager.getConnection(collision)).toBeUndefined();
        expect(restored.session.getActiveToolNames()).toContain(base);
      }

      async function expectPendingRecovery(
        restored: Awaited<ReturnType<typeof open>>,
      ): Promise<void> {
        const setActiveTools = vi.spyOn(restored.api, "setActiveTools");
        if (navigate) {
          await restored.connect(server);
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
        const live = requireValue(restored.runtime.state);
        expect(live.manager.getConnection(server)?.status).toBe("connected");
        expect(live.manager.getConnection(collision)).toBeUndefined();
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
        expect(restored.runtime.state).toBeNull();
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

  it.each([
    { changed: false, saving: "none" },
    { changed: true, saving: "none" },
    { changed: true, saving: "before discovery" },
    { changed: true, saving: "after discovery" },
    { changed: true, saving: "during activation" },
  ])(
    "preserves frozen pins and resolves cached names on first live use (changed=$changed, saving=$saving)",
    async ({ changed, saving }) => {
      createWorkspace();
      const fixture = await createTestExtensionContext("builtin");
      const definition = { url: "https://example.invalid/mcp", directTools: ["pin"] };
      const runtime = new McpHostRuntime(fixture.api, {
        config: {
          settings: { freezeDirectTools: true, toolPrefix: "none" },
          mcpServers: { docs: definition },
        },
      });
      const cachedTool = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: "object" as const },
      });
      const cache = (updated: boolean) =>
        saveMetadataCache({
          version: 2,
          servers: {
            docs: {
              configHash: computeServerHash(definition),
              authContextHash: requireValue(catalogAuthHash("docs", definition)),
              cachedAt: Date.now(),
              resources: [],
              tools: serializeTools([
                cachedTool("pin", updated ? "Changed pin" : "Original pin"),
                cachedTool("read", "Read docs"),
                ...(updated ? [cachedTool("added", "New deferred tool")] : []),
              ]),
            },
          },
        });
      const hold = new AbortController();
      try {
        expect(cache(false)).toBe("saved");
        runtime.install();
        if (saving === "after discovery") {
          await fixture.runner.emitResourcesDiscover(fixture.context.cwd, "startup");
        }
        const save = async () => {
          const callbacks = fixture.resourceLoader
            .getExtensions()
            .extensions.flatMap((ext) => ext.handlers.get("working_session_save") ?? []);
          await requireValue(callbacks[0])(
            { type: "working_session_save", boundary: "settled", signal: hold.signal },
            fixture.context,
          );
        };
        const heldAtStart = saving === "before discovery" || saving === "after discovery";
        if (heldAtStart) {
          await save();
        }
        await fixture.runner.emit({ type: "session_start", reason: "startup" });
        expect(runtime.state).toBeNull();
        expect(fixture.api.getActiveTools().includes("pin")).toBe(!heldAtStart);
        if (heldAtStart) {
          hold.abort();
        }
        const active = fixture.api.getActiveTools();
        expect(active).toContain("pin");
        expect(runtime.directToolsFrozen).toBe(true);
        const publicName = disambiguateToolName("read", "docs\0read");
        expect(fixture.runner.getToolDefinition(publicName)?.exposure).toBe("deferred");
        if (changed) {
          assert.equal(cache(true), "saved");
        }
        if (saving === "during activation") {
          await save();
        }
        const register = vi.spyOn(fixture.api, "registerTool");
        const gateway = requireValue(fixture.runner.getToolDefinition("mcp"));
        const result = await gateway.execute(
          "describe",
          { action: "describe", tool: publicName },
          undefined,
          undefined,
          fixture.runner.createToolContext("describe", undefined),
        );
        if (saving === "during activation") {
          assert.equal(register.mock.calls.length, 0);
        }
        hold.abort();
        expect
          .soft(result.details)
          .toMatchObject({ server: "docs", tool: { name: publicName, originalName: "read" } });
        expect
          .soft(runtime.state?.toolMetadata.get("docs")?.map((tool) => tool.name))
          .toContain(publicName);
        expect(fixture.runner.getToolDefinition("added")?.exposure).toBe(
          changed ? "deferred" : undefined,
        );
        expect(fixture.api.getActiveTools()).toEqual(active);
        expect(fixture.runner.getToolDefinition("pin")?.description).toContain("Original pin");
        expect(register.mock.calls.map(([tool]) => tool.name)).not.toContain("pin");
      } finally {
        hold.abort();
        await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
        await fixture.dispose();
      }
    },
  );

  it.each<{
    scenario: string;
    toolsByServer: Record<string, string[]>;
    omitted: string;
    exposesGateway: boolean;
    definition?: ServerEntry;
    activePin?: string;
  }>([
    {
      scenario: "frozen active pin",
      toolsByServer: { docs: ["pin", "read"] },
      omitted: "docs",
      exposesGateway: false,
    },
    {
      scenario: "genuinely missing live pin with another working pin",
      toolsByServer: { working: ["pin"], missing: ["other"] },
      omitted: "missing",
      exposesGateway: true,
    },
    {
      scenario: "directTools array with a deferred override and all effective pins registered",
      definition: {
        url: "https://example.invalid/mcp",
        directTools: ["pin", "read"],
        toolExposure: { pin: "deferred" },
      },
      toolsByServer: { docs: ["read"] },
      omitted: "docs",
      exposesGateway: false,
      activePin: disambiguateToolName("read", "docs\0read"),
    },
    {
      scenario: "directTools array with a hidden override and all effective pins registered",
      definition: {
        url: "https://example.invalid/mcp",
        directTools: ["pin", "read"],
        toolExposure: { pin: "hidden" },
      },
      toolsByServer: { docs: ["read"] },
      omitted: "docs",
      exposesGateway: false,
      activePin: disambiguateToolName("read", "docs\0read"),
    },
    {
      scenario: "directTools array with a missing explicit direct override",
      definition: {
        url: "https://example.invalid/mcp",
        directTools: ["pin"],
        toolExposure: { other: "direct" },
      },
      toolsByServer: { docs: ["pin"] },
      omitted: "docs",
      exposesGateway: true,
    },
  ])(
    "keeps the gateway hidden only when a missing configured pin is registered ($scenario)",
    async ({
      toolsByServer,
      omitted,
      exposesGateway,
      definition: configuredDefinition,
      activePin = "pin",
    }) => {
      createWorkspace();
      const fixture = await createTestExtensionContext("builtin");
      const definition = configuredDefinition ?? {
        url: "https://example.invalid/mcp",
        directTools: ["pin"],
      };
      const servers = Object.keys(toolsByServer);
      const runtime = new McpHostRuntime(fixture.api, {
        config: {
          settings: { freezeDirectTools: true, disableProxyTool: true, toolPrefix: "none" },
          mcpServers: Object.fromEntries(servers.map((server) => [server, definition])),
        },
      });
      const cachedTool = (name: string) => ({
        name,
        description: name,
        inputSchema: { type: "object" as const },
      });
      expect(
        saveMetadataCache({
          version: 2,
          servers: Object.fromEntries(
            Object.entries(toolsByServer).map(([server, tools]) => [
              server,
              {
                configHash: computeServerHash(definition),
                authContextHash: requireValue(catalogAuthHash(server, definition)),
                cachedAt: Date.now(),
                resources: [],
                tools: serializeTools(tools.map(cachedTool)),
              },
            ]),
          ),
        }),
      ).toBe("saved");
      runtime.install();
      try {
        await fixture.runner.emit({ type: "session_start", reason: "startup" });
        expect(runtime.directToolsFrozen).toBe(true);
        expect(fixture.api.getActiveTools()).toContain(activePin);
        expect(fixture.api.getActiveTools()).not.toContain("mcp");
        await runtime.getToolState();
        const state = requireValue(runtime.state);
        state.toolMetadata.set(omitted, []);
        await requireValue(state.onToolMetadataUpdated)(omitted, "tools-list-changed");
        expect(fixture.api.getActiveTools()).toContain(activePin);
        expect(fixture.api.getActiveTools().includes("mcp")).toBe(exposesGateway);
        expect(fixture.runner.getToolDefinition("mcp")?.exposure).toBe(
          exposesGateway ? undefined : "hidden",
        );
      } finally {
        await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
        await fixture.dispose();
      }
    },
  );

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
});
