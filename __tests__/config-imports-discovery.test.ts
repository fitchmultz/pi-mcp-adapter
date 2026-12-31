import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../config-types.ts";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

describe("config imports", () => {
  useIsolatedConfigEnvironment();

  it("omits malformed imported entries without dropping valid neighbors or rewriting disk", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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

  it.each([
    { host: "claude-code", variable: "CLAUDE_CONFIG_DIR", filename: "mcp.json" },
    { host: "opencode", variable: "XDG_CONFIG_HOME", filename: "opencode/opencode.json" },
  ])("finds $host config in its environment override", async ({ host, variable, filename }) => {
    const { root, project } = createConfigWorkspace();
    const custom = join(root, "custom");
    vi.stubEnv(variable, custom);
    writeJson(join(project, ".mcp.json"), { imports: [host], mcpServers: {} });
    writeJson(
      join(custom, filename),
      host === "opencode"
        ? { mcp: { custom: { type: "local", command: ["echo"] } } }
        : { mcpServers: { custom: { command: "echo" } } },
    );
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers["custom"]).toMatchObject({
      command: "echo",
    });
  });

  it("imports VS Code's servers instead of its fallback mcpServers field", async () => {
    const { project } = createConfigWorkspace();
    writeJson(join(project, ".vscode", "mcp.json"), {
      servers: { editor: { type: "stdio", command: "node", args: ["vscode.mjs"] } },
      mcpServers: { fallback: { command: "fallback" } },
    });
    writeJson(join(project, ".mcp.json"), { imports: ["vscode"], mcpServers: {} });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers).toEqual({
      editor: { type: "stdio", command: "node", args: ["vscode.mjs"] },
    });
  });

  it.each([
    [".codeium/windsurf/mcp_config.json", ".codeium/windsurf-next/mcp_config.json"],
    [".codeium/windsurf-next/mcp_config.json", ".windsurf/mcp.json"],
  ])("prefers Windsurf config %s over %s", async (preferred, fallback) => {
    const { home, project } = createConfigWorkspace();
    writeJson(join(home, preferred), { mcpServers: { windsurf: { command: "preferred" } } });
    writeJson(join(home, fallback), { mcpServers: { windsurf: { command: "fallback" } } });
    writeJson(join(project, ".mcp.json"), { imports: ["windsurf"], mcpServers: {} });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers["windsurf"]).toEqual({
      command: "preferred",
    });
  });

  it("updates provenance when higher-precedence project imports override lower-precedence global servers", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
    const nested = join(project, "packages", "app");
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
    const { home, project } = createConfigWorkspace();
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
