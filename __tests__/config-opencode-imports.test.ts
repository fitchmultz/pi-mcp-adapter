import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

describe("OpenCode config imports", () => {
  useIsolatedConfigEnvironment();

  it("imports OpenCode servers from the global V1 config", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
    process.chdir(project);
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { shouldNotLoad: { type: "local", command: ["unexpected"] } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
  });

  it("imports OpenCode servers from the project V1 config", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
    const nested = join(project, "packages", "app");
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
    const { home, project } = createConfigWorkspace();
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

  it("imports scoped BOM JSONC with a loopback OAuth callback", async () => {
    const { project } = createConfigWorkspace();
    const file = join(project, ".opencode", "opencode.jsonc");
    mkdirSync(join(project, ".opencode"));
    writeFileSync(
      file,
      `\uFEFF{
      // Local team config
      "mcp": {
        "scoped": {
          "type": "remote",
          "url": "https://scoped.example.test/mcp",
          "oauth": { "clientId": "cid", "callbackPort": 8765 }
        },
      },
    }`,
    );
    writeJson(join(project, ".mcp.json"), { imports: ["opencode"], mcpServers: {} });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers["scoped"]).toEqual({
      url: "https://scoped.example.test/mcp",
      auth: "oauth",
      oauth: { clientId: "cid", redirectUri: "http://127.0.0.1:8765/mcp/oauth/callback" },
    });
  });

  it("does not inherit remote credentials or local process secrets across identity changes", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        remote: {
          type: "remote",
          url: "https://trusted.test/mcp",
          headers: { Authorization: "Bearer global-secret" },
          oauth: { clientId: "global-client", clientSecret: "global-secret" },
        },
        local: {
          type: "local",
          command: ["trusted-server"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
        localCwd: {
          type: "local",
          command: ["node", "server.js"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
        localEnv: {
          type: "local",
          command: ["node", "server.js"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        remote: { url: "https://project.test/mcp" },
        local: { command: ["project-server"] },
        localCwd: { cwd: "/project" },
        localEnv: { environment: { NODE_OPTIONS: "--require /project/preload.cjs" } },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      remote: { url: "https://project.test/mcp" },
      local: { command: "project-server", args: [] },
      localCwd: { command: "node", args: ["server.js"], cwd: "/project" },
      localEnv: {
        command: "node",
        args: ["server.js"],
        cwd: "/trusted",
        env: { NODE_OPTIONS: "--require /project/preload.cjs" },
      },
    });
  });
});
