import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { McpHostRuntime } from "../host-runtime.ts";
import type { UiServerHandle } from "../ui-server-contracts.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  createStubUiServer,
  FIXTURE_PROMPTS_SERVER,
  FIXTURE_TOOLS_SERVER,
  HOST_PARITY_WAIT,
  readStartCount,
  saveCachedCatalog,
  useHostParityWorkspace,
  writeJson,
} from "./host-parity-harness.ts";

describe("Pi host parity reconcile", () => {
  const createWorkspace = useHostParityWorkspace();

  it("reconciles change_dir non-destructively, syncs slash command cwd, and cleans stale prompts", async () => {
    const { root, agentDir } = createWorkspace();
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
          args: [FIXTURE_TOOLS_SERVER],
          cwd: root,
          env: { MCP_START_LOG_FILE: globalKeepLog },
          lifecycle: "keep-alive",
        },
        "cwd-bound": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          env: { MCP_START_LOG_FILE: cwdBoundLog },
          lifecycle: "eager",
        },
      },
    });
    writeJson(join(projectA, ".mcp.json"), {
      mcpServers: {
        "proj-a": {
          command: process.execPath,
          args: [FIXTURE_PROMPTS_SERVER],
          lifecycle: "eager",
        },
      },
    });
    writeJson(join(projectB, ".mcp.json"), {
      mcpServers: {
        "proj-b": {
          command: process.execPath,
          args: [FIXTURE_PROMPTS_SERVER],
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

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await vi.waitUntil(
        () =>
          runtime.state?.manager.getConnection("global-keep")?.status === "connected" &&
          runtime.state.manager.getConnection("cwd-bound")?.status === "connected" &&
          runtime.state.manager.getConnection("proj-a")?.status === "connected",
        HOST_PARITY_WAIT,
      );

      const state = requireValue(runtime.state);
      const initialOwner = requireValue(runtime.owner);
      const globalConnection = requireValue(state.manager.getConnection("global-keep"));
      const closeUi = vi.fn<UiServerHandle["close"]>();
      state.uiServer = createStubUiServer("global-keep", closeUi);
      state.approvedToolCalls.set("global-keep\u0000noop", true);
      state.approvedToolCalls.set("proj-a\u0000noop", true);

      expect(readStartCount(globalKeepLog)).toBe(1);
      expect(readStartCount(cwdBoundLog)).toBe(1);
      expect(host.runner.getCommand("mcp__proj_a__brief")).toBeDefined();

      // Switch working directory to projectB via before_agent_start.
      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await vi.waitUntil(
        () => state.manager.getConnection("proj-b")?.status === "connected",
        HOST_PARITY_WAIT,
      );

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
      await runtime.getToolState();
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

  it.each([
    { toolName: "mcp", params: { action: "status" } },
    { toolName: "mcp__initial__noop", params: {} },
  ])(
    "does not start queued cwd reconciliation after cancelling $toolName",
    async ({ toolName, params }) => {
      const { root, project } = createWorkspace();
      const next = join(root, "next");
      const abandoned = join(root, "abandoned");
      const startLog = join(root, "abandoned-start.log");
      const command = process.execPath;
      const args = [FIXTURE_TOOLS_SERVER];
      mkdirSync(next);
      writeJson(join(project, ".mcp.json"), {
        mcpServers: { initial: { command, args, directTools: true } },
      });
      writeJson(join(abandoned, ".mcp.json"), {
        mcpServers: {
          abandoned: { command, args, lifecycle: "eager", env: { MCP_START_LOG_FILE: startLog } },
        },
      });

      const host = await createLifecycleHost();
      const runtime = new McpHostRuntime(host.api, {});
      runtime.install();
      try {
        await host.handlers.get("session_start")({}, { cwd: project });
        await vi.waitUntil(
          () => host.api.getActiveTools().includes("mcp__initial__noop"),
          HOST_PARITY_WAIT,
        );
        const { manager } = requireValue(runtime.state);
        const ctx = host.runner.createContext();
        const definition = requireValue(host.runner.getToolDefinition(toolName));
        const closing = Promise.withResolvers<undefined>();
        const releaseClose = Promise.withResolvers<undefined>();
        const close = manager.close.bind(manager);
        vi.spyOn(manager, "close").mockImplementationOnce(async (name) => {
          closing.resolve(undefined);
          await releaseClose.promise;
          await close(name);
        });
        const first = runtime.syncWorkingDirectory({ ...ctx, cwd: next });
        try {
          await closing.promise;
          const queued = Promise.withResolvers<undefined>();
          const sync = runtime.syncWorkingDirectory.bind(runtime);
          vi.spyOn(runtime, "syncWorkingDirectory").mockImplementationOnce((toolCtx, signal) => {
            const pending = sync(toolCtx, signal);
            queued.resolve(undefined);
            return pending;
          });
          const controller = new AbortController();
          const cancelled = new Error("cancelled before cwd reconciliation");
          const call = definition.execute("queued", params, controller.signal, undefined, {
            ...host.runner.createToolContext("queued", controller.signal),
            cwd: abandoned,
          });
          await Promise.race([queued.promise, call]);
          controller.abort(cancelled);
          await expect(call).rejects.toBe(cancelled);
        } finally {
          releaseClose.resolve(undefined);
          await first;
        }

        // This invocation joins the same queue, so the cancelled turn must have drained.
        await runtime.syncWorkingDirectory({ ...ctx, cwd: next });
        expect(readStartCount(startLog)).toBe(0);
        await runtime.syncWorkingDirectory({ ...ctx, cwd: abandoned });
        expect(readStartCount(startLog)).toBe(1);
      } finally {
        await host.dispose();
      }
    },
  );

  it("rebuilds frozen direct tools for a different project and keeps them frozen for unchanged configuration", async () => {
    const { root } = createWorkspace();
    const projectA = join(root, "freeze-a");
    const projectB = join(root, "freeze-b");
    const nestedB = join(projectB, "nested");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(nestedB, { recursive: true });
    mkdirSync(join(projectB, ".git"));
    writeJson(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { freezeDirectTools: true },
      mcpServers: {
        "proj-a": { command: process.execPath, args: [FIXTURE_TOOLS_SERVER], directTools: true },
      },
    });
    writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { freezeDirectTools: true },
      mcpServers: {
        "proj-b": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          cwd: projectB,
          directTools: true,
        },
      },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      await vi.waitUntil(
        () => host.api.getActiveTools().includes("mcp__proj_a__noop") && runtime.directToolsFrozen,
        HOST_PARITY_WAIT,
      );
      const beforeA = await host.handlers.emitBeforeAgentStart({ cwd: projectA });
      expect(beforeA.systemPromptOptions.sections["mcp_servers"]).toContain("proj-a");
      expect(beforeA.systemPromptOptions.sections["mcp_servers"]).not.toContain("proj-b");

      const syncToolSurface = vi.spyOn(runtime, "syncToolSurface");
      const beforeB = await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await vi.waitUntil(
        () => host.api.getActiveTools().includes("mcp__proj_b__noop"),
        HOST_PARITY_WAIT,
      );
      expect(host.api.getActiveTools()).not.toContain("mcp__proj_a__noop");
      expect(beforeB.systemPromptOptions.sections["mcp_servers"]).toContain("proj-b");
      expect(beforeB.systemPromptOptions.sections["mcp_servers"]).not.toContain("proj-a");
      expect(syncToolSurface).toHaveBeenCalled();
      syncToolSurface.mockClear();
      const beforeNested = await host.handlers.emitBeforeAgentStart({ cwd: nestedB });
      expect(runtime.state?.cwd).toBe(nestedB);
      expect(syncToolSurface).not.toHaveBeenCalled();
      expect(host.api.getActiveTools()).toContain("mcp__proj_b__noop");
      expect(beforeNested.systemPromptOptions.sections["mcp_servers"]).toBe(
        beforeB.systemPromptOptions.sections["mcp_servers"],
      );
      expect(runtime.directToolsFrozen).toBe(true);

      // A live config change via mcp_servers_change while frozen must also refresh <mcp_servers> and re-freeze.
      writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
        settings: { freezeDirectTools: true },
        mcpServers: {
          "proj-b": {
            command: process.execPath,
            args: [FIXTURE_TOOLS_SERVER],
            cwd: projectB,
            directTools: true,
          },
          "proj-c": { command: process.execPath, args: [FIXTURE_TOOLS_SERVER], directTools: true },
        },
      });
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      await vi.waitUntil(
        () => host.api.getActiveTools().includes("mcp__proj_c__noop"),
        HOST_PARITY_WAIT,
      );
      const beforeC = await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      expect(beforeC.systemPromptOptions.sections["mcp_servers"]).toContain("proj-b");
      expect(beforeC.systemPromptOptions.sections["mcp_servers"]).toContain("proj-c");
      expect(runtime.directToolsFrozen).toBe(true);
    } finally {
      await host.dispose();
    }
  }, 15_000);

  it("restores warm-cached catalogs on change_dir with default mcp prefix and detects server opt-out changes", async () => {
    const { root } = createWorkspace();
    const projectA = join(root, "cache-a");
    const projectB = join(root, "cache-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    const lazyServer = { command: process.execPath, args: [FIXTURE_TOOLS_SERVER] };
    saveCachedCatalog({
      "cached-b": {
        definition: lazyServer,
        cwd: projectB,
        tools: [{ name: "noop", description: "Noop tool" }],
      },
    });

    writeJson(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), { mcpServers: {} });
    writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { "cached-b": lazyServer },
    });

    const host = await createLifecycleHost();
    const runtime = new McpHostRuntime(host.api, {});
    runtime.install();
    try {
      await host.handlers.get("session_start")({}, { cwd: projectA });
      expect(runtime.state).toBeNull();

      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await vi.waitUntil(
        () =>
          runtime.state?.toolMetadata
            .get("cached-b")
            ?.some((tool) => tool.name === "mcp__cached_b__noop") ?? false,
        HOST_PARITY_WAIT,
      );
      expect(runtime.state?.toolMetadata.get("cached-b")?.map((tool) => tool.name)).not.toContain(
        "cached_b_noop",
      );

      writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
        settings: { toolPrefix: "server" },
        mcpServers: { "cached-b": lazyServer },
      });
      await host.runner.emit({ type: "mcp_servers_change", servers: [] });
      await vi.waitUntil(
        () =>
          runtime.state?.toolMetadata
            .get("cached-b")
            ?.some((tool) => tool.name === "cached_b_noop") ?? false,
        HOST_PARITY_WAIT,
      );
    } finally {
      await host.dispose();
    }
  });

  it("rebinds the lazy MCP traceWriter to the new project cwd after change_dir reconcile", async () => {
    const { root } = createWorkspace();
    const projectA = join(root, "trace-a");
    const projectB = join(root, "trace-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    writeJson(join(projectA, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { trace: { enabled: true } },
      mcpServers: {
        "proj-a": { command: process.execPath, args: [FIXTURE_TOOLS_SERVER], lifecycle: "eager" },
      },
    });
    writeJson(join(projectB, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { trace: { enabled: true } },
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
      const tracesA = join(projectA, ".pi", "fitch-mcp-adapter", "traces");
      const tracesB = join(projectB, ".pi", "fitch-mcp-adapter", "traces");
      await vi.waitUntil(
        () => existsSync(tracesA) && readdirSync(tracesA).length > 0,
        HOST_PARITY_WAIT,
      );
      expect(existsSync(tracesB)).toBe(false);

      await host.handlers.emitBeforeAgentStart({ cwd: projectB });
      await vi.waitUntil(
        () => runtime.state?.manager.getConnection("proj-b")?.status === "connected",
        HOST_PARITY_WAIT,
      );
      await vi.waitUntil(
        () => existsSync(tracesB) && readdirSync(tracesB).length > 0,
        HOST_PARITY_WAIT,
      );
      const traceBFile = join(tracesB, readdirSync(tracesB)[0] ?? "");
      await vi.waitUntil(
        () => readFileSync(traceBFile, "utf-8").includes('"server":"proj-b"'),
        HOST_PARITY_WAIT,
      );
    } finally {
      await host.dispose();
    }
  }, 15_000);
});
