import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

describe("Codex config imports", () => {
  useIsolatedConfigEnvironment();

  it("imports Codex MCP servers from config.toml", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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

  it.each([
    { name: "absent", toml: undefined },
    { name: "malformed", toml: "[broken" },
  ])("uses Codex JSON when TOML is $name", async ({ toml }) => {
    const { home, project } = createConfigWorkspace();
    const fallback = join(home, ".codex", "config.json");
    writeJson(fallback, { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } });
    if (toml !== undefined) {
      writeFileSync(join(home, ".codex", "config.toml"), toml);
    }
    writeJson(join(project, ".mcp.json"), { imports: ["codex"], mcpServers: {} });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig, getMcpDiscoverySummary, getServerProvenance } =
      await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers).toEqual({
      docs: { url: "https://docs.example.test/mcp" },
    });
    expect(getMcpDiscoverySummary(undefined, project).imports).toContainEqual(
      expect.objectContaining({ kind: "codex", path: fallback, serverCount: 1 }),
    );
    expect(getServerProvenance(undefined, project).get("docs")).toMatchObject({
      importKind: "codex",
    });
    expect(warn.mock.calls.some(([message]) => String(message).includes("from codex:"))).toBe(
      toml !== undefined,
    );
  });

  it("prioritizes explicit Codex bearer credentials and explains unsupported chatgpt auth", async () => {
    const { root, home, project } = createConfigWorkspace();
    const codexDir = join(root, "codex");
    vi.stubEnv("CODEX_HOME", codexDir);
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "config.toml"),
      [
        "[mcp_servers.bearer]",
        'url = "https://bearer.example/mcp"',
        'auth = "chatgpt"',
        'bearer_token_env_var = "CODEX_TOKEN"',
        "",
        "[mcp_servers.session]",
        'url = "https://session.example/mcp"',
        'auth = "chatgpt"',
      ].join("\n"),
    );
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project, { includeProject: false });
    expect(config.mcpServers["bearer"]).toEqual({
      url: "https://bearer.example/mcp",
      auth: "bearer",
      bearerTokenEnv: "CODEX_TOKEN",
    });
    expect(config.mcpServers["session"]).toBeUndefined();
    expect(config.configErrors).toHaveLength(1);
    expect(config.configErrors?.[0]).toMatchObject({
      severity: "warning",
      kind: "invalid_server",
      serverName: "session",
    });
    expect(config.configErrors?.[0]?.message).toContain('auth "chatgpt"');
  });
});
