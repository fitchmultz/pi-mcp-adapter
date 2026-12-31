import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type AgentSession,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionError,
} from "@earendil-works/pi-coding-agent";
import { McpHostRuntime } from "../host-runtime.ts";
import { createMcpAdapter } from "../index.ts";
import { CACHE_MAX_AGE_MS } from "../metadata-cache-constants.ts";
import type { ServerEntry } from "../config-types.ts";
import type { UiServerHandle } from "../ui-server-contracts.ts";
import { fixtureProvider } from "../scripts/native-compat/model.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  createStubUiServer,
  FIXTURE_SEARCH_CATALOG_SERVER,
  FIXTURE_TOOLS_SERVER,
  HOST_PARITY_WAIT,
  saveCachedCatalog,
  useHostParityWorkspace,
  writeJson,
} from "./host-parity-harness.ts";

describe("Pi host parity reconcile recovery and deselected pins", () => {
  const createWorkspace = useHostParityWorkspace();

  it("keeps previous cwd/config when manager.close rejects during change_dir so the next turn retries cleanly", async () => {
    const { root } = createWorkspace();
    const projectA = join(root, "retry-a");
    const projectB = join(root, "retry-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        "proj-a": { command: process.execPath, args: [FIXTURE_TOOLS_SERVER], lifecycle: "eager" },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        "proj-b": { command: process.execPath, args: [FIXTURE_TOOLS_SERVER], lifecycle: "eager" },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await vi.waitUntil(
        () => runtime.state?.manager.getConnection("proj-a")?.status === "connected",
        HOST_PARITY_WAIT,
      );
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
      await vi.waitUntil(
        () => state.manager.getConnection("proj-b")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      expect(state.config.mcpServers["proj-b"]).toBeDefined();
      expect(state.config.mcpServers["proj-a"]).toBeUndefined();
      expect(state.manager.getConnection("proj-a")).toBeUndefined();
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("clears UI tool consent and closes owned UI server before clearing state when a same-name server is replaced", async () => {
    const { root } = createWorkspace();
    const projectA = join(root, "consent-a");
    const projectB = join(root, "consent-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          cwd: projectA,
          lifecycle: "eager",
        },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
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
      await vi.waitUntil(
        () => runtime.state?.manager.getConnection("docs")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      const state = requireValue(runtime.state);

      state.consentManager.registerDecision("docs", true);
      expect(state.consentManager.requiresPrompt("docs")).toBe(false);

      let handleStillActiveDuringClose = false;
      const closeUi = vi.fn<UiServerHandle["close"]>(() => {
        handleStillActiveDuringClose = state.uiServer === uiHandle;
      });
      const uiHandle = createStubUiServer("docs", closeUi);
      state.uiServer = uiHandle;
      state.pendingUiModelContext = {
        serverName: "docs",
        toolName: "noop",
        context: { summary: "stale project A context", truncated: false },
      };

      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await vi.waitUntil(
        () => state.manager.getConnection("docs")?.status === "connected",
        HOST_PARITY_WAIT,
      );

      expect(state.consentManager.requiresPrompt("docs")).toBe(true);
      expect(closeUi).toHaveBeenCalledWith("server_reconfigured");
      expect(handleStillActiveDuringClose).toBe(true);
      expect(state.uiServer).toBeNull();
      expect(state.pendingUiModelContext).toBeUndefined();
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("unregisters removed or reconfigured keep-alive servers before async manager.close finishes", async () => {
    const { root } = createWorkspace();
    const projectA = join(root, "ka-a");
    const projectB = join(root, "ka-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        "ka-drop": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          cwd: projectA,
          lifecycle: "keep-alive",
        },
        "ka-keep": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          cwd: projectA,
          lifecycle: "keep-alive",
        },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        "ka-keep": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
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
      await vi.waitUntil(() => {
        const current = runtime.state;
        return (
          current?.manager.getConnection("ka-drop")?.status === "connected" &&
          current.manager.getConnection("ka-keep")?.status === "connected"
        );
      }, HOST_PARITY_WAIT);
      const state = requireValue(runtime.state);
      const origClose = state.manager.close.bind(state.manager);
      const origConnect = state.manager.connect.bind(state.manager);
      const connectsDuringClose: Array<{ name: string; cwd?: string | undefined }> = [];
      const closedNames: string[] = [];
      const closeGate = Promise.withResolvers<undefined>();
      let closing = false;

      vi.spyOn(state.manager, "close").mockImplementation(async (name) => {
        if (name !== "ka-drop" && name !== "ka-keep") {
          await origClose(name);
          return;
        }
        closing = true;
        await origClose(name);
        closedNames.push(name);
        await closeGate.promise;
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
      await vi.waitUntil(() => closedNames.length >= 1, HOST_PARITY_WAIT);
      expect(closedNames[0]).toMatch(/^ka-(drop|keep)$/);
      expect(state.manager.getConnection(closedNames[0] ?? "")).toBeUndefined();
      await new Promise<void>((resolveDelay) => {
        setTimeout(resolveDelay, 45);
      });
      expect(connectsDuringClose).toEqual([]);

      closing = false;
      closeGate.resolve(undefined);
      await reconcilePromise;
      await vi.waitUntil(
        () => state.manager.getConnection("ka-keep")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      expect(state.manager.getConnection("ka-drop")).toBeUndefined();
      expect(state.manager.getConnection("ka-keep")?.definition.cwd).toBe(projectB);
    } finally {
      healthController.abort();
      await host.dispose();
    }
  }, 15_000);

  it("retries interrupted mcp_servers_change closes across forward and reverted configs without stranding servers", async () => {
    const { root } = createWorkspace();
    const project = join(root, "retry-same-cwd");
    mkdirSync(project, { recursive: true });
    const writeMark = (mark: string) => {
      writeJson(join(project, ".mcp.json"), {
        mcpServers: {
          alpha: {
            command: process.execPath,
            args: [FIXTURE_TOOLS_SERVER],
            env: { MARK: mark },
            lifecycle: "lazy",
          },
          beta: {
            command: process.execPath,
            args: [FIXTURE_TOOLS_SERVER],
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
      await vi.waitUntil(
        () => runtime.state?.manager.getConnection("beta")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      const state = requireValue(runtime.state);
      await state.manager.connect("alpha", requireValue(state.config.mcpServers["alpha"]));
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
      expect(state.config.mcpServers["alpha"]?.env?.["MARK"]).toBe("1");
      closeSpy.mockRestore();
      await host.handlers.emitBeforeAgentStart({ cwd: project });
      await vi.waitUntil(
        () =>
          state.manager.getConnection("alpha")?.status === "connected" &&
          state.manager.getConnection("beta")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      expect(state.manager.getConnection("alpha")?.definition.env?.["MARK"]).toBe("2");
      expect(state.manager.getConnection("beta")?.definition.env?.["MARK"]).toBe("2");

      // Phase 2: aborted MARK 2 -> 3 reverted to MARK 2 forces "update" transitions -> shouldConnectInPlace reconnects both.
      writeMark("3");
      closeSpy = failNextBetaClose();
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      closeSpy.mockRestore();
      writeMark("2");
      await host.handlers.emitBeforeAgentStart({ cwd: project });
      await vi.waitUntil(
        () =>
          state.manager.getConnection("alpha")?.status === "connected" &&
          state.manager.getConnection("beta")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      expect(state.config.mcpServers["alpha"]?.env?.["MARK"]).toBe("2");
      expect(state.manager.getConnection("alpha")?.definition.env?.["MARK"]).toBe("2");
      expect(state.manager.getConnection("beta")?.definition.env?.["MARK"]).toBe("2");
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it.for(["recorded removal", "reload before a prompt", "working session", "-name"])(
    "respects deselected discovery tools and pins: %s",
    async (reason, { skip, onTestFinished }) => {
      const { root, agentDir, project } = createWorkspace();
      const demo: ServerEntry = {
        command: "unused",
        cwd: project,
        directTools: ["pin"],
        toolExposure: { script: "codemode" },
      };
      saveCachedCatalog({
        demo: { definition: demo, includePrompts: false, tools: ["pin", "search", "script"] },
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
          await Promise.try(() => session.dispose());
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

  it.each<{
    readonly cache: "missing" | "fresh" | "expired";
    readonly lifecycle: "eager" | "lazy";
    readonly freezeDirectTools: boolean;
  }>([
    { cache: "missing", lifecycle: "eager", freezeDirectTools: false },
    { cache: "fresh", lifecycle: "eager", freezeDirectTools: false },
    { cache: "expired", lifecycle: "eager", freezeDirectTools: false },
    { cache: "expired", lifecycle: "lazy", freezeDirectTools: false },
    { cache: "expired", lifecycle: "lazy", freezeDirectTools: true },
  ])(
    "keeps a removed pin off after $lifecycle discovery ($cache catalog, frozen=$freezeDirectTools)",
    async ({ cache, lifecycle, freezeDirectTools }) => {
      const { root, project } = createWorkspace();
      const definition: ServerEntry = {
        command: process.execPath,
        args: [FIXTURE_SEARCH_CATALOG_SERVER, join(root, "phase"), join(root, "calls")],
        cwd: project,
        lifecycle,
        directTools: true,
      };
      if (cache !== "missing") {
        saveCachedCatalog({
          demo: {
            definition,
            includePrompts: false,
            cachedAt: cache === "expired" ? Date.now() - CACHE_MAX_AGE_MS - 1 : Date.now(),
            tools: ["probe", "advance", "hidden"],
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
        await runtime.getToolState();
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
});
