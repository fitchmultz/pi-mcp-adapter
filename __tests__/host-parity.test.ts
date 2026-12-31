import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createCodemodeExtension,
  createMcpExtension,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { createMcpAdapter } from "../index.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  createRealPiSession,
  FIXTURE_SEARCH_CATALOG_SERVER,
  FIXTURE_TOOLS_SERVER,
  HOST_PARITY_WAIT,
  readStartCount,
  useHostParityWorkspace,
  writeJson,
} from "./host-parity-harness.ts";

describe("Pi host parity integration", () => {
  const createWorkspace = useHostParityWorkspace();

  it.each([true, false])(
    "lists discovered MCP servers once with codemode first=%s and restores them when codemode is inactive",
    async (codemodeFirst) => {
      const workspace = createWorkspace();
      const adapter = createMcpAdapter({
        config: {
          mcpServers: {
            docs: {
              command: process.execPath,
              args: [FIXTURE_TOOLS_SERVER],
              lifecycle: "eager",
            },
            cold: { command: "unused" },
          },
        },
      });
      const codemode = createCodemodeExtension({ models: false });
      const { session, dispose } = await createRealPiSession({
        workspace,
        noExtensions: true,
        noTools: "builtin",
        mode: "headless",
        persistentSession: false,
        extensionFactories: codemodeFirst ? [codemode, adapter] : [adapter, codemode],
      });
      try {
        await vi.waitUntil(
          () =>
            session
              .getAllTools()
              .some((tool) => tool.name === "mcp__docs__noop" && tool.exposure === "deferred"),
          HOST_PARITY_WAIT,
        );
        const start = () =>
          session.extensionRunner.emitBeforeAgentStart(
            { messageType: "user", prompt: "Find the docs" },
            { cwd: workspace.project },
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
        await dispose();
      }
    },
  );

  it("consumes pi.getMcpServers() and reconciles mcp_servers_change add/update/remove without disrupting config servers", async () => {
    const workspace = createWorkspace();
    const { root, project } = workspace;
    const keepStartLog = join(root, "file-keep-starts.log");
    const fileOverrideLog = join(root, "file-override-starts.log");
    const extOverrideLog = join(root, "ext-override-starts.log");
    const extInitLog = join(root, "ext-init-starts.log");
    const extLateLog = join(root, "ext-late-starts.log");

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        "file-keep": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          cwd: root,
          env: { MCP_START_LOG_FILE: keepStartLog },
          lifecycle: "keep-alive",
        },
        overridden: {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          cwd: root,
          env: { MCP_START_LOG_FILE: fileOverrideLog },
          lifecycle: "eager",
          directTools: true,
        },
      },
    });

    let peerApi: ExtensionAPI | undefined;
    const { session, runnerErrors, dispose } = await createRealPiSession({
      workspace,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
        {
          name: "peer-mcp-registrar",
          factory: (pi) => {
            peerApi = pi;
            pi.registerMcpServer("ext-init", {
              command: process.execPath,
              args: [FIXTURE_TOOLS_SERVER],
              cwd: root,
              env: { MCP_START_LOG_FILE: extInitLog },
              exposure: "direct",
            });
            pi.registerMcpServer("overridden", {
              command: process.execPath,
              args: [FIXTURE_TOOLS_SERVER],
              cwd: root,
              env: { MCP_START_LOG_FILE: extOverrideLog },
              exposure: "direct",
            });
          },
        },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    try {
      await vi.waitUntil(
        () =>
          session.getActiveToolNames().includes("mcp__ext_init__noop") &&
          session.getActiveToolNames().includes("mcp__overridden__noop") &&
          readStartCount(keepStartLog) === 1,
        HOST_PARITY_WAIT,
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
        args: [FIXTURE_TOOLS_SERVER],
        cwd: root,
        env: { MCP_START_LOG_FILE: extLateLog },
        exposure: "deferred",
      });
      await vi.waitUntil(
        () => session.getAllTools().some((tool) => tool.name === "mcp__ext_late__noop"),
        HOST_PARITY_WAIT,
      );
      expect(
        session.getAllTools().find((tool) => tool.name === "mcp__ext_late__noop")?.exposure,
      ).toBe("deferred");
      expect(readStartCount(extLateLog)).toBe(1);
      expect(readStartCount(keepStartLog)).toBe(1);

      // Update the registered extension server to direct exposure.
      api.registerMcpServer("ext-late", {
        command: process.execPath,
        args: [FIXTURE_TOOLS_SERVER],
        cwd: root,
        env: { MCP_START_LOG_FILE: extLateLog },
        exposure: "direct",
      });
      await vi.waitUntil(
        () => session.getActiveToolNames().includes("mcp__ext_late__noop"),
        HOST_PARITY_WAIT,
      );
      expect(readStartCount(keepStartLog)).toBe(1);

      // Unregister the extension server and verify its tool is withdrawn while config servers stay up.
      api.unregisterMcpServer("ext-late");
      await vi.waitUntil(
        () =>
          session.getAllTools().find((tool) => tool.name === "mcp__ext_late__noop")?.exposure ===
          "hidden",
        HOST_PARITY_WAIT,
      );
      expect(readStartCount(keepStartLog)).toBe(1);
      expect(runnerErrors).toEqual([]);
    } finally {
      await dispose();
    }
  }, 15_000);

  it("skips global <agentDir>/mcp.json when inline createMcpExtension() coexists so global servers never start twice", async () => {
    const workspace = createWorkspace();
    const globalStartLog = join(workspace.root, "global-native-starts.log");
    writeJson(join(workspace.agentDir, "mcp.json"), {
      mcpServers: {
        "global-native": {
          command: process.execPath,
          args: [FIXTURE_TOOLS_SERVER],
          env: { MCP_START_LOG_FILE: globalStartLog },
          exposure: "direct",
        },
      },
    });

    const { session, dispose } = await createRealPiSession({
      workspace,
      extensionFactories: [createMcpExtension()],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    try {
      await vi.waitUntil(
        () => session.getActiveToolNames().includes("mcp__global_native__noop"),
        HOST_PARITY_WAIT,
      );
      expect(session.getAllTools().map((tool) => tool.name)).not.toContain("global_native_noop");
      expect(readStartCount(globalStartLog)).toBe(1);
    } finally {
      await dispose();
    }
  }, 15_000);

  it("registers a fallback pi.registerToolRenderer for unregistered MCP tools while deferring to next()", async () => {
    const workspace = createWorkspace();
    writeJson(join(workspace.project, ".mcp.json"), {
      mcpServers: {
        linear: { url: "https://mcp.linear.example.test/mcp", toolPrefix: "server" },
      },
    });
    const { session, dispose } = await createRealPiSession({
      workspace,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    try {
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
      await dispose();
    }
  });

  it("honors adapter-format toolExposure direct, deferred, codemode, and hidden values", async () => {
    const workspace = createWorkspace();
    const { root, project } = workspace;
    const phasePath = join(root, "phase-flag");
    const callsPath = join(root, "calls.log");
    writeFileSync(phasePath, "1", "utf-8");

    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        alpha: {
          command: process.execPath,
          args: [FIXTURE_SEARCH_CATALOG_SERVER, phasePath, callsPath],
          toolExposure: {
            probe: "direct",
            advance: "codemode",
            hidden: "hidden",
          },
        },
        beta: {
          command: process.execPath,
          args: [FIXTURE_SEARCH_CATALOG_SERVER, phasePath, callsPath],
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

    const { session, dispose } = await createRealPiSession({
      workspace,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    try {
      await vi.waitUntil(
        () =>
          session.getActiveToolNames().includes("mcp__alpha__probe") &&
          session.getAllTools().some((tool) => tool.name === "mcp__beta__probe"),
        HOST_PARITY_WAIT,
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
      await dispose();
    }
  }, 15_000);
});
