import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createMcpExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { isCwdSensitiveStdioServer } from "../host-reconcile.ts";
import { setGlobalServerDefinition } from "../config-server-scope.ts";
import {
  getProjectConfigPath,
  getProjectNativePiConfigPath,
  getProjectPiConfigPath,
  getServerProvenance,
  loadMcpConfig,
  loadMcpConfigWithBase,
  writeDirectToolsConfig,
} from "../config.ts";
import { translateRegisteredMcpServers } from "../config-native-pi.ts";
import { withFallbackServerProvenance } from "../mcp-inspection-commands.ts";
import type { ServerEntry } from "../config-types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  createRealPiSession,
  FIXTURE_TOOLS_SERVER,
  HOST_PARITY_WAIT,
  useHostParityWorkspace,
  writeJson,
} from "./host-parity-harness.ts";

describe("Pi host parity config precedence and provenance", () => {
  const createWorkspace = useHostParityWorkspace();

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
    expect(fromNested.mcpServers["repoShared"]).toEqual({
      command: "repo-shared",
      cwd: resolve(repo, "scripts"),
    });
    expect(fromNested.mcpServers["repoNative"]).toEqual({
      command: "repo-native",
      cwd: resolve(repo, "scripts"),
    });
    expect(fromNested.mcpServers["repoPi"]).toEqual({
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
    expect(fromOverride.mcpServers["cwdOverride"]).toEqual({ command: "cwd-only" });
    expect(fromOverride.mcpServers["repoShared"]).toBeUndefined();

    // Nested git repository stops the walk and does not inherit the outer repo's .mcp.json.
    const nestedRepo = join(repo, "subrepo");
    mkdirSync(join(nestedRepo, ".git"), { recursive: true });
    expect(loadMcpConfig(undefined, nestedRepo).mcpServers["repoShared"]).toBeUndefined();

    // Home directory boundary prevents picking up ~/.mcp.json from ~/scratch/sub.
    writeJson(join(home, ".mcp.json"), {
      mcpServers: { homeLeak: { command: "should-not-load" } },
    });
    const homeChild = join(home, "scratch", "sub");
    mkdirSync(homeChild, { recursive: true });
    expect(loadMcpConfig(undefined, homeChild).mcpServers["homeLeak"]).toBeUndefined();

    // Outside any Git repository, ancestor configs (e.g., /tmp/.mcp.json) are never read or targeted.
    const nonGitOuter = join(root, "non-git-outer");
    const nonGitNested = join(nonGitOuter, "project", "sub");
    mkdirSync(nonGitNested, { recursive: true });
    writeJson(join(nonGitOuter, ".mcp.json"), {
      mcpServers: { outerLeak: { command: "should-not-load" } },
    });
    expect(loadMcpConfig(undefined, nonGitNested).mcpServers["outerLeak"]).toBeUndefined();
    expect(getProjectConfigPath(nonGitNested)).toBe(resolve(nonGitNested, ".mcp.json"));
    expect(getProjectPiConfigPath(nonGitNested)).toBe(
      resolve(nonGitNested, ".pi", "fitch-mcp-adapter", "mcp.json"),
    );
  });

  it("persists /mcp direct-tool pins for extension-registered servers across reconciles", async () => {
    const workspace = createWorkspace();
    const { root, agentDir, project } = workspace;
    let peerApi: ExtensionAPI | undefined;
    const { session, dispose } = await createRealPiSession({
      workspace,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
        {
          name: "peer-mcp-pin",
          factory: (pi) => {
            peerApi = pi;
            pi.registerMcpServer("ext-pin", {
              command: process.execPath,
              args: [FIXTURE_TOOLS_SERVER],
              cwd: root,
              exposure: "deferred",
            });
          },
        },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    try {
      await vi.waitUntil(
        () => session.getAllTools().some((tool) => tool.name === "mcp__ext_pin__noop"),
        HOST_PARITY_WAIT,
      );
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
      await vi.waitUntil(
        () => session.getActiveToolNames().includes("mcp__ext_pin__noop"),
        HOST_PARITY_WAIT,
      );

      // Trigger a live mcp_servers_change reconcile and verify the persisted pin survives.
      requireValue(peerApi).registerMcpServer("ext-other", {
        command: process.execPath,
        args: [FIXTURE_TOOLS_SERVER],
        cwd: root,
        exposure: "deferred",
      });
      await vi.waitUntil(
        () => session.getAllTools().some((tool) => tool.name === "mcp__ext_other__noop"),
        HOST_PARITY_WAIT,
      );
      expect(session.getActiveToolNames()).toContain("mcp__ext_pin__noop");

      // Unregistering the pinned extension server prunes its orphan directTools stub cleanly
      // and never bleeds onto a same-name server in another project.
      requireValue(peerApi).unregisterMcpServer("ext-pin");
      await vi.waitUntil(
        () =>
          session.getAllTools().find((tool) => tool.name === "mcp__ext_pin__noop")?.exposure ===
          "hidden",
        HOST_PARITY_WAIT,
      );
      expect(loadMcpConfig(undefined, project).mcpServers["ext-pin"]).toBeUndefined();

      const otherProject = join(root, "other-project");
      mkdirSync(otherProject, { recursive: true });
      writeJson(join(otherProject, ".mcp.json"), {
        mcpServers: {
          "ext-pin": { command: process.execPath, args: [FIXTURE_TOOLS_SERVER] },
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
      await dispose();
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
      expect(loaded.mcpServers["shared"]).toEqual({
        command: "cursor-cmd",
        args: ["--from-cursor"],
        description: "Project override",
      });
    } finally {
      vi.resetModules();
    }
  });

  it("redirects fallback provenance pins for registered servers when configPath aliases project .mcp.json", () => {
    const { project } = createWorkspace();
    const projectMcpPath = join(project, ".mcp.json");
    const projectAdapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(projectMcpPath, { mcpServers: {} });
    const beforeBytes = readFileSync(projectMcpPath, "utf-8");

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

  it.each<{
    readonly scenario: string;
    readonly definition: ServerEntry;
    readonly expected: boolean;
  }>([
    {
      scenario: "global local stdio with fixed absolute cwd",
      definition: setGlobalServerDefinition(
        { command: "node", args: ["/opt/workspace-server.mjs"], cwd: "/opt" },
        true,
      ),
      expected: false,
    },
    {
      scenario: "global ssh with safe post-host option and remote -F arg",
      definition: setGlobalServerDefinition(
        {
          command: "ssh",
          args: ["prod-box", "-o", "BatchMode=yes", "mcp", "-F", "./remote-arg"],
        },
        true,
      ),
      expected: false,
    },
    {
      scenario: "global ssh with post-host relative -F config",
      definition: setGlobalServerDefinition(
        { command: "ssh", args: ["prod-box", "-F", "./ssh_config", "mcp"] },
        true,
      ),
      expected: true,
    },
    {
      scenario: "global relative ssh binary path",
      definition: setGlobalServerDefinition({ command: "./ssh", args: ["prod-box", "mcp"] }, true),
      expected: true,
    },
    {
      scenario: "global ssh with relative cwd",
      definition: setGlobalServerDefinition(
        { command: "ssh", args: ["prod-box", "mcp"], cwd: "." },
        true,
      ),
      expected: true,
    },
  ])("classifies $scenario as cwdSensitive=$expected", ({ definition, expected }) => {
    expect(isCwdSensitiveStdioServer(definition)).toBe(expected);
  });
});
