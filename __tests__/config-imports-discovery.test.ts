import { useIsolatedConfigEnvironment, writeJson } from "./config-test-harness.ts";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import type { ServerEntry } from "../config-types.ts";
import { describe, expect, it, vi } from "vitest";
import fs, { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

describe("config imports and discovery", () => {
  useIsolatedConfigEnvironment();

  it("shares project probes only within one discovery and observes new configs on the next", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-snapshot-"));
    process.env["HOME"] = join(root, "home");
    const repo = join(root, "repo");
    const nested = join(repo, "nested");
    const git = join(repo, ".git");
    mkdirSync(nested, { recursive: true });
    mkdirSync(git);
    const { loadMcpConfig } = await import("../config.ts");
    const exists = vi.spyOn(fs, "existsSync");
    syncBuiltinESMExports();
    try {
      expect(loadMcpConfig(undefined, nested).mcpServers).toEqual({});
      expect(exists.mock.calls.filter(([path]) => path === git)).toHaveLength(1);
      writeJson(join(repo, ".mcp.json"), { mcpServers: { newServer: { command: "new" } } });
      expect(loadMcpConfig(undefined, nested).mcpServers["newServer"]).toMatchObject({
        command: "new",
      });
      expect(loadMcpConfig(undefined, nested, { includeProject: false }).mcpServers).toEqual({});
    } finally {
      exists.mockRestore();
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("omits malformed imported entries without dropping valid neighbors or rewriting disk", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-invalid-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-invalid-import-project-"));
    process.env["HOME"] = home;
    const imported = join(home, ".cursor", "mcp.json");
    const entry = { command: "node", extension: { retained: true } };
    const nullable = {
      command: null,
      socket: null,
      disabled: true,
      url: "https://example.test/mcp",
      extension: { retained: true },
    } satisfies ServerEntry & { extension: { retained: boolean } };
    writeJson(imported, {
      mcpServers: { valid: entry, nullable, invalid: { args: [42] }, primitive: "node" },
    });
    writeJson(join(project, ".mcp.json"), { imports: ["cursor"], mcpServers: {} });
    const before = readFileSync(imported, "utf-8");
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers).toEqual({ valid: entry, nullable });
    expect(readFileSync(imported, "utf-8")).toBe(before);
  });

  it("loads JSONC MCP config files with comments and trailing commas", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    mkdirSync(join(home, ".pi", "agent", "fitch-mcp-adapter"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      `{
        // Import editor configs with documented servers.
        "imports": ["vscode",],
        "mcpServers": {
          "global": {
            "command": "global-server",
          },
        },
      }`,
      "utf-8",
    );

    mkdirSync(join(project, ".vscode"), { recursive: true });
    writeFileSync(
      join(project, ".vscode", "mcp.json"),
      `{
        "mcpServers": {
          /* Common team server. */
          "editor": {
            "command": "editor-server",
          },
        },
      }`,
      "utf-8",
    );

    writeFileSync(
      join(project, ".mcp.json"),
      `{
        "mcpServers": {
          "project": {
            "command": "project-server",
          },
        },
      }`,
      "utf-8",
    );

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");

    expect(loadMcpConfig().mcpServers).toMatchObject({
      global: { command: "global-server" },
      editor: { command: "editor-server" },
      project: { command: "project-server" },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "vscode",
        path: resolve(realProject, ".vscode", "mcp.json"),
        serverCount: 1,
      }),
    ]);
  });

  it("prefers modern Claude Code config detection over legacy paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-import-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".claude", "mcp.json"), { mcpServers: { modern: { command: "modern" } } });
    writeJson(join(home, ".claude.json"), { mcpServers: { old: { command: "old" } } });
    writeJson(join(project, ".vscode", "mcp.json"), {
      mcpServers: { editor: { command: "code" } },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    expect(getMcpDiscoverySummary().imports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "claude-code", path: join(home, ".claude", "mcp.json") }),
        expect.objectContaining({
          kind: "vscode",
          path: resolve(realProject, ".vscode", "mcp.json"),
        }),
      ]),
    );
  });

  it("keeps host discovery opt-in and reports active sources, precedence, conflicts, and provenance", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-host-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-host-discovery-project-"));
    process.env["HOME"] = home;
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
    assert(config.mcpServers["shared"] !== undefined);
    expect(config.mcpServers["shared"].headers).toBeUndefined();
  });

  it("reports the deterministic winning host provenance for same-name servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-host-collision-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-host-collision-project-"));
    process.env["HOME"] = home;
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
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-project-pi-conflict-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-project-pi-conflict-project-"));
    process.env["HOME"] = home;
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

  it("imports Codex MCP servers from config.toml", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-toml-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-toml-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.context7]",
        'url = "https://mcp.context7.com/mcp"',
        "",
        "[mcp_servers.serena]",
        'command = "uvx"',
        'args = ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"]',
      ].join("\n"),
    );

    const { loadMcpConfig, getMcpDiscoverySummary, getServerProvenance } =
      await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers).toEqual({
      context7: { url: "https://mcp.context7.com/mcp" },
      serena: {
        command: "uvx",
        args: ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"],
      },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "codex",
        path: join(home, ".codex", "config.toml"),
        serverCount: 2,
      }),
    ]);
    expect(getServerProvenance().get("context7")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "codex",
    });
  });

  it("maps Codex HTTP authentication fields to adapter fields", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-http-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-http-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.remote]",
        'url = "https://mcp.example.com/mcp"',
        'bearer_token_env_var = "CODEX_TOKEN"',
        'http_headers = { "X-API-Key" = "literal-key" }',
        'env_http_headers = { "X-Trace-ID" = "CODEX_TRACE_ID" }',
      ].join("\n"),
    );

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["remote"]).toEqual({
      url: "https://mcp.example.com/mcp",
      auth: "bearer",
      bearerTokenEnv: "CODEX_TOKEN",
      headers: {
        "X-API-Key": "literal-key",
        "X-Trace-ID": "$env:CODEX_TRACE_ID",
      },
    });
  });

  it("preserves invalid TOML warnings and JSON fallback in provenance", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-provenance-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-provenance-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected parse warnings; their delivery is asserted below.
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.exa\\nurl = \\"broken\\"\\n');
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { getServerProvenance } = await import("../config.ts");
    expect(getServerProvenance().get("exa")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "codex",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to inspect imported MCP config from codex:"),
      expect.anything(),
    );
  });

  it("reports invalid TOML warnings while discovering the JSON fallback", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-discovery-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected parse warnings; their delivery is asserted below.
    });

    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.exa\\nurl = \\"broken\\"\\n');
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "codex",
        path: join(home, ".codex", "config.json"),
        serverCount: 1,
      }),
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to inspect imported MCP config from codex:"),
      expect.anything(),
    );
  });

  it("keeps Codex JSON imports working when config.toml is absent", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-json-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-json-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ exa: { url: "https://mcp.exa.ai/mcp" } });
  });

  it("summarizes discovery and detects RepoPrompt suggestions", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-summary-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-summary-project-"));
    process.env["HOME"] = home;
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

  it("imports OpenCode servers from the global V1 config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-global-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-global-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        local: {
          type: "local",
          command: ["node", "server.js"],
          environment: { TOKEN: "global" },
          cwd: "./servers",
        },
        remote: {
          type: "remote",
          url: "https://example.test/mcp",
          headers: { Authorization: "Bearer global" },
        },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      local: { command: "node", args: ["server.js"], env: { TOKEN: "global" }, cwd: "./servers" },
      remote: { url: "https://example.test/mcp", headers: { Authorization: "Bearer global" } },
    });
  });

  it("does not load OpenCode files without an explicit import", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-explicit-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-explicit-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { shouldNotLoad: { type: "local", command: ["unexpected"] } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
  });

  it("imports OpenCode servers from the project V1 config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-project-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-project-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { projectOnly: { type: "local", command: ["npx", "project-server"] } },
    });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["projectOnly"]).toEqual({
      command: "npx",
      args: ["project-server"],
    });
    expect(getMcpDiscoverySummary().imports).toContainEqual(
      expect.objectContaining({
        kind: "opencode",
        path: resolve(realpathSync(project), "opencode.json"),
      }),
    );
  });

  it("merges OpenCode global and project servers with nested project precedence", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-merge-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-merge-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        shared: {
          type: "remote",
          url: "https://global.test/mcp",
          headers: { "X-Global": "global", "X-Shared": "global" },
          oauth: { clientId: "global-client", scope: "global-scope" },
        },
        globalOnly: { type: "local", command: ["global"] },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        shared: {
          headers: { "X-Project": "project", "X-Shared": "project" },
          oauth: { scope: "project-scope", clientSecret: "project-secret" },
        },
        projectOnly: { type: "local", command: ["project"] },
        oauthFalse: { type: "remote", url: "https://false.test/mcp", oauth: false },
        oauthEmpty: { type: "remote", url: "https://empty.test/mcp", oauth: {} },
        disabled: { type: "local", command: ["disabled"], enabled: false },
        malformed: { type: "local", command: "not-an-array" },
        malformedArgs: { type: "local", command: ["node", 42] },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    const config = loadMcpConfig();
    expect(config.mcpServers).toEqual({
      shared: {
        url: "https://global.test/mcp",
        headers: { "X-Global": "global", "X-Shared": "project", "X-Project": "project" },
        auth: "oauth",
        oauth: {
          clientId: "global-client",
          redirectUri: "http://127.0.0.1:19876/mcp/oauth/callback",
          scope: "project-scope",
          clientSecret: "project-secret",
        },
      },
      globalOnly: { command: "global", args: [] },
      projectOnly: { command: "project", args: [] },
      oauthFalse: { url: "https://false.test/mcp", oauth: false },
      oauthEmpty: { url: "https://empty.test/mcp", auth: "oauth", oauth: {} },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "opencode",
        path: resolve(realpathSync(project), "opencode.json"),
        serverCount: 5,
      }),
    ]);
  });

  it("finds the nearest OpenCode project config from a nested Git worktree directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-nested-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-nested-project-"));
    const nested = join(project, "packages", "app");
    process.env["HOME"] = home;
    mkdirSync(join(project, ".git"));
    mkdirSync(nested, { recursive: true });
    process.chdir(nested);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { projectRoot: { type: "local", command: ["root-server"] } },
    });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["projectRoot"]).toEqual({ command: "root-server", args: [] });
    expect(getMcpDiscoverySummary().imports).toContainEqual(
      expect.objectContaining({
        kind: "opencode",
        path: resolve(realpathSync(project), "opencode.json"),
      }),
    );
  });

  it("reports the highest-precedence OpenCode file that parsed successfully", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-malformed-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-malformed-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    const globalPath = join(home, ".config", "opencode", "opencode.json");
    writeJson(globalPath, {
      mcp: { globalOnly: { type: "local", command: ["global"] } },
    });
    writeFileSync(join(project, "opencode.json"), "{ malformed", "utf-8");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected parse warnings; their delivery is asserted below.
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["globalOnly"]).toEqual({ command: "global", args: [] });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "opencode", path: globalPath, serverCount: 1 }),
    ]);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("updates provenance when higher-precedence project imports override lower-precedence global servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-prov-override-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-prov-override-proj-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const projectAdapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://global.example.test/mcp" },
        direct: { url: "https://global-direct.example.test/mcp" },
      },
    });
    writeJson(join(project, ".vscode", "mcp.json"), {
      servers: {
        shared: { url: "https://vscode.example.test/mcp" },
        direct: { url: "https://vscode-direct.example.test/mcp" },
      },
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://cursor.example.test/mcp" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["vscode", "cursor"],
      mcpServers: {
        direct: { url: "https://project-direct.example.test/mcp" },
      },
    });

    const { getServerProvenance, loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["shared"]?.url).toBe("https://vscode.example.test/mcp");
    expect(config.mcpServers["direct"]?.url).toBe("https://project-direct.example.test/mcp");

    const provenance = getServerProvenance(undefined, project);
    expect(provenance.get("shared")).toEqual({
      path: projectAdapterPath,
      kind: "project",
      importKind: "vscode",
    });
    expect(provenance.get("direct")).toEqual({
      path: projectAdapterPath,
      kind: "project",
    });
  });

  it("resolves relative stdio cwd for project-scoped imported servers while preserving env refs, empty strings, absolute paths, and global OpenCode cwd", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-import-cwd-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-import-cwd-proj-"));
    const nested = join(project, "packages", "app");
    process.env["HOME"] = home;
    mkdirSync(join(project, ".git"));
    mkdirSync(nested, { recursive: true });
    process.chdir(nested);
    const canonicalProject = realpathSync(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode", "vscode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        globalOpenCode: {
          type: "local",
          command: ["node", "global.js"],
          cwd: "./global-scripts",
        },
      },
    });
    writeJson(join(project, ".opencode", "opencode.json"), {
      mcp: {
        projectOpenCode: {
          type: "local",
          command: ["node", "proj.js"],
          cwd: "./scripts",
        },
        envRefOpenCode: {
          type: "local",
          command: ["node", "env.js"],
          cwd: "${WORK_DIR}/scripts",
        },
        emptyCwdOpenCode: {
          type: "local",
          command: ["node", "empty.js"],
          cwd: "",
        },
        absCwdOpenCode: {
          type: "local",
          command: ["node", "abs.js"],
          cwd: "/var/abs-dir",
        },
      },
    });
    writeJson(join(nested, ".vscode", "mcp.json"), {
      servers: {
        vscodeRel: { command: "node", args: ["vs.js"], cwd: "./tools" },
        vscodeEnv: { command: "node", args: ["vs-env.js"], cwd: "$env:WORK_DIR" },
      },
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        cursorImportedByProject: { command: "node", args: ["cur.js"], cwd: "./cursor-sub" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["cursor"],
      mcpServers: {},
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, nested);
    expect(config.mcpServers["globalOpenCode"]?.cwd).toBe("./global-scripts");
    expect(config.mcpServers["projectOpenCode"]?.cwd).toBe(join(canonicalProject, "scripts"));
    expect(config.mcpServers["envRefOpenCode"]?.cwd).toBe("${WORK_DIR}/scripts");
    expect(config.mcpServers["emptyCwdOpenCode"]?.cwd).toBe("");
    expect(config.mcpServers["absCwdOpenCode"]?.cwd).toBe("/var/abs-dir");
    expect(config.mcpServers["vscodeRel"]?.cwd).toBe(join(resolve(nested), "tools"));
    expect(config.mcpServers["vscodeEnv"]?.cwd).toBe("$env:WORK_DIR");
    expect(config.mcpServers["cursorImportedByProject"]?.cwd).toBe(join(project, "cursor-sub"));
  });

  it("warns when an imported config root is not an object while preserving fallback behavior", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-nonobj-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-nonobj-import-proj-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected import root warnings; asserted below.
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["claude-code", "opencode"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "mcp.json"), "[]", "utf-8");
    writeJson(join(home, ".claude.json"), {
      mcpServers: { fallbackClaude: { url: "https://claude-fallback.example.test/mcp" } },
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { globalOpenCode: { type: "local", command: ["node", "oc.js"] } },
    });
    writeFileSync(join(project, "opencode.json"), '"not-an-object"', "utf-8");

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["fallbackClaude"]).toEqual({
      url: "https://claude-fallback.example.test/mcp",
    });
    expect(config.mcpServers["globalOpenCode"]).toEqual({
      command: "node",
      args: ["oc.js"],
    });
    const claudeWarn = warnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("Failed to import MCP config from claude-code:"),
    );
    expect(claudeWarn?.[1]).toBeInstanceOf(Error);
    expect(claudeWarn?.[1] instanceof Error ? claudeWarn[1].message : "").toContain(
      "expected an object",
    );
    const openCodeWarn = warnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("Failed to import MCP config from opencode:"),
    );
    expect(openCodeWarn?.[1]).toBeInstanceOf(Error);
    expect(openCodeWarn?.[1] instanceof Error ? openCodeWarn[1].message : "").toContain(
      "expected an object",
    );
  });
});
