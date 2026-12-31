import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { describe, expect, it } from "vitest";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

describe("config discovery reports", () => {
  useIsolatedConfigEnvironment();

  it("reloads a parent project config created after the previous discovery", async () => {
    const { project } = createConfigWorkspace();
    const nested = join(project, "nested");
    mkdirSync(nested);
    mkdirSync(join(project, ".git"));
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, nested).mcpServers).toEqual({});
    writeJson(join(project, ".mcp.json"), { mcpServers: { newServer: { command: "new" } } });
    expect(loadMcpConfig(undefined, nested).mcpServers).toEqual({ newServer: { command: "new" } });
  });

  it("follows canonical project ancestry when the cwd is a symlink", async () => {
    const { root, project } = createConfigWorkspace();
    const outer = join(root, "outer");
    const nested = join(project, "nested");
    mkdirSync(join(outer, ".git"), { recursive: true });
    mkdirSync(join(project, ".git"));
    mkdirSync(nested);
    const alias = join(outer, "link");
    symlinkSync(nested, alias, "dir");
    writeJson(join(outer, ".mcp.json"), { mcpServers: { outer: { command: "outer" } } });
    writeJson(join(project, ".mcp.json"), { mcpServers: { target: { command: "target" } } });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, alias).mcpServers).toEqual({ target: { command: "target" } });
  });

  it("keeps host discovery opt-in and reports active sources, precedence, conflicts, and provenance", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        hostOnly: { command: "cursor-server" },
        shared: {
          url: "https://host.example/mcp",
          headers: { Authorization: "Bearer host-secret" },
        },
      },
    });
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://shared.example/mcp" },
      },
    });

    const { getMcpDiscoverySummary, getServerProvenance, loadMcpConfig } =
      await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ shared: { url: "https://shared.example/mcp" } });
    expect(getMcpDiscoverySummary().hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: false, serverCount: 2 }),
    ]);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });

    const config = loadMcpConfig();
    expect(config.mcpServers["hostOnly"]).toEqual({ command: "cursor-server" });
    expect(config.mcpServers["shared"]).toEqual({ url: "https://shared.example/mcp" });
    expect(getMcpDiscoverySummary().hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: true, serverCount: 2 }),
    ]);
    expect(getMcpDiscoverySummary().conflicts).toEqual([
      expect.objectContaining({
        serverName: "shared",
        winner: { kind: "shared", path: join(home, ".config", "mcp", "mcp.json") },
      }),
    ]);
    expect(getServerProvenance().get("hostOnly")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "cursor",
    });
  });

  it("reports the deterministic winning host provenance for same-name servers", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { same: { command: "cursor-server" } },
    });
    writeJson(join(home, ".codex", "config.json"), {
      mcp_servers: { same: { command: "codex-server" } },
    });
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });

    const { getServerProvenance, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["same"]).toEqual({ command: "codex-server" });
    expect(getServerProvenance().get("same")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "codex",
    });
  });

  it("classifies project Pi overrides as Pi-owned conflict sources", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);

    const sharedPath = join(home, ".config", "mcp", "mcp.json");
    const projectPiPath = join(process.cwd(), ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(sharedPath, { mcpServers: { same: { command: "shared-server" } } });
    writeJson(projectPiPath, { mcpServers: { same: { command: "project-pi-server" } } });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["same"]).toEqual({ command: "project-pi-server" });
    expect(getMcpDiscoverySummary().conflicts).toEqual([
      {
        serverName: "same",
        sources: [
          { kind: "shared", path: sharedPath },
          { kind: "pi", path: projectPiPath },
        ],
        winner: { kind: "pi", path: projectPiPath },
      },
    ]);
  });

  it("summarizes discovery and detects RepoPrompt suggestions", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        sharedServer: { command: "shared" },
      },
    });

    writeJson(join(project, "package.json"), { name: "fixture" });
    writeJson(join(home, "RepoPrompt", "repoprompt_cli"), "#!/bin/sh\n");
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedServer: { command: "cursor" },
      },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    const summary = getMcpDiscoverySummary();

    expect(summary.hasSharedServers).toBe(true);
    expect(summary.sources.find((source) => source.id === "shared-global")?.serverCount).toBe(1);
    expect(summary.imports).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "cursor", serverCount: 1 })]),
    );
    expect(summary.repoPrompt).toMatchObject({
      configured: false,
      executablePath: join(home, "RepoPrompt", "repoprompt_cli"),
      targetPath: resolve(realProject, ".mcp.json"),
      serverName: "repoprompt",
    });
  });

  it("reports blocked project sources without listing global servers as blocked", async () => {
    const { home, project } = createConfigWorkspace();

    const globalShared = join(home, ".config", "mcp", "mcp.json");
    const projectShared = join(project, ".mcp.json");
    const projectPi = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(globalShared, {
      mcpServers: { sharedSrv: { url: "https://shared.example.test/mcp" } },
    });
    writeJson(projectShared, {
      mcpServers: { projSrv: { command: "node", args: ["proj.js"] } },
    });
    writeJson(projectPi, {
      mcpServers: { sharedSrv: { disabled: true }, projSrv: { directTools: true } },
    });

    const { inspectMcpConfigSnapshot } = await import("../config.ts");
    const untrusted = inspectMcpConfigSnapshot(undefined, project, { includeProject: false });
    expect(Object.keys(untrusted.config.mcpServers)).toEqual(["sharedSrv"]);
    // Globally defined sharedSrv must not appear as blocked when overridden only in an untrusted project.
    expect(untrusted.blockedServers).toEqual([
      expect.objectContaining({
        name: "projSrv",
        sourcePath: projectShared,
        reason: "Project is not trusted",
      }),
    ]);
    expect(untrusted.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: projectShared,
          status: "blocked",
          blockedReason: "Project is not trusted",
        }),
      ]),
    );
  });

  it("marks existing native Pi configs as excluded when disabled by host and skips OpenCode enabled: false without warnings", async () => {
    const { home, project, agentDir } = createConfigWorkspace();

    const nativeUserPath = join(agentDir, "mcp.json");
    writeJson(nativeUserPath, {
      mcpServers: { nativeSrv: { command: "echo" } },
    });
    const cursorPath = join(home, ".cursor", "mcp.json");
    writeJson(cursorPath, {
      mcpServers: { cursorSrv: { command: "echo" } },
    });
    const openCodePath = join(project, "opencode.json");
    writeJson(openCodePath, {
      mcp: {
        disabledSrv: { type: "local", command: ["echo"], enabled: false },
        activeSrv: { type: "local", command: ["echo"], enabled: true },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });

    const { inspectMcpConfigSnapshot } = await import("../config.ts");
    const snapshot = inspectMcpConfigSnapshot(undefined, project, { includeNativePi: false });

    expect(snapshot.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: nativeUserPath,
          status: "excluded",
          excludedReason: "Native Pi user config disabled",
        }),
        expect.objectContaining({
          path: cursorPath,
          kind: "import",
          importKind: "cursor",
          status: "excluded",
          excludedReason: "Host config discovery is off",
        }),
      ]),
    );
    expect(snapshot.errors.filter((error) => error.serverName === "disabledSrv")).toEqual([]);
    expect(snapshot.config.mcpServers["activeSrv"]).toBeDefined();
    expect(snapshot.config.mcpServers["disabledSrv"]).toBeUndefined();
    expect(snapshot.config.mcpServers["cursorSrv"]).toBeUndefined();
  });

  it("reports project scope for project-local imports and global scope for user-global imports in source reports", async () => {
    const { home, project } = createConfigWorkspace();

    const cursorPath = join(home, ".cursor", "mcp.json");
    const vscodePath = join(project, ".vscode", "mcp.json");
    const openCodePath = join(project, "opencode.json");
    writeJson(cursorPath, {
      mcpServers: { cursorSrv: { command: "echo" } },
    });
    writeJson(vscodePath, {
      servers: { vscodeSrv: { command: "echo" } },
    });
    writeJson(openCodePath, {
      mcp: { openCodeSrv: { type: "local", command: ["echo"] } },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["vscode", "opencode"],
      mcpServers: {},
    });

    const { inspectMcpConfigSnapshot } = await import("../config.ts");
    const snapshot = inspectMcpConfigSnapshot(undefined, project, { includeProject: true });

    expect(snapshot.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "import-cursor",
          kind: "import",
          importKind: "cursor",
          scope: "global",
        }),
        expect.objectContaining({
          id: "import-vscode",
          kind: "import",
          importKind: "vscode",
          scope: "project",
        }),
        expect.objectContaining({
          id: "import-opencode",
          kind: "import",
          importKind: "opencode",
          scope: "project",
        }),
      ]),
    );
  });

  it("derives active host imports and conflict winners from effective imports", async () => {
    const { home, project } = createConfigWorkspace();
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { shared: { command: "cursor" } },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["cursor"],
      mcpServers: { shared: { command: "project" } },
    });
    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["shared"]).toEqual({ command: "project" });
    const summary = getMcpDiscoverySummary(undefined, project);
    expect(summary.hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: true }),
    ]);
    expect(summary.conflicts).toEqual([
      expect.objectContaining({
        serverName: "shared",
        winner: { kind: "shared", path: join(project, ".mcp.json") },
      }),
    ]);
  });
});
