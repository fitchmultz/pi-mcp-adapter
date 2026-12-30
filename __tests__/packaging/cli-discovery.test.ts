import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isolatedEnv(
  home: string,
  agentDir: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agentDir,
    ...extra,
  };
  delete env["XDG_CONFIG_HOME"];
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["CODEX_HOME"];
  return env;
}

describe("CLI init discovery", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["--help", "-h"])("init %s shows help without discovering or writing config", (flag) => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-help-"));
    tempRoots.push(home);
    const agentDir = join(home, ".pi", "agent");
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: { demo: { command: "echo" } } });

    const result = spawnSync(process.execPath, [resolve("cli.js"), "init", flag], {
      cwd: home,
      env: isolatedEnv(home, agentDir),
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(agentDir)).toBe(false);
    expect(result.stdout).toContain("Fitch MCP Adapter helper");
    expect(result.stdout).not.toContain("Config discovery:");
  });

  it.each([".", "packages"])("finds native Pi configs and %s/opencode.json", (dir) => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-cli-discovery-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const outerDir = join(root, "outer");
    const repoRoot = join(outerDir, "repo");
    const nestedCwd = join(repoRoot, "packages", "web");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });

    execFileSync("git", ["init", "-q"], { cwd: repoRoot });

    writeJson(join(agentDir, "mcp.json"), { mcpServers: { globalNative: { command: "echo" } } });
    writeJson(join(repoRoot, ".pi", "mcp.json"), {
      mcpServers: { projNative: { command: "echo" } },
    });
    writeJson(join(repoRoot, "opencode.json"), {
      mcp: { repoOpenCode: { type: "local", command: ["echo", "hi"] } },
    });
    const globalOpenCode = join(home, ".config", "opencode", "opencode.json");
    if (dir !== ".") {
      writeJson(globalOpenCode, { mcp: { globalOpenCode: { type: "local", command: ["echo"] } } });
      writeJson(join(repoRoot, dir, "opencode.json"), {
        mcp: { packageOpenCode: { type: "local", command: ["echo", "package"] } },
      });
    }
    // Above the .git boundary: should NOT be walked into!
    writeJson(join(outerDir, "opencode.json"), {
      mcp: { outerOpenCode: { type: "local", command: ["echo", "outer"] } },
    });

    const result = spawnSync(process.execPath, [resolve("cli.js"), "init", "--dry-run"], {
      cwd: nestedCwd,
      env: isolatedEnv(home, agentDir, { APPDATA: join(home, "AppData", "Roaming") }),
      encoding: "utf8",
    });

    const realRepoRoot = realpathSync(repoRoot);
    const realOuterDir = realpathSync(outerDir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`User-global native Pi MCP: ${join(agentDir, "mcp.json")}`);
    expect(result.stdout).toContain(
      `Project native Pi MCP: ${join(realRepoRoot, ".pi", "mcp.json")}`,
    );
    const expectedPaths = dir === "." ? [] : [globalOpenCode];
    expectedPaths.push(join(realRepoRoot, dir, "opencode.json"));
    expect(result.stdout.split("\n").filter((line) => line.startsWith("✓ opencode: "))).toEqual(
      expectedPaths.map((path) => `✓ opencode: ${path}`),
    );
    expect(result.stdout).toMatch(/^Detected host configs to import into Pi: opencode$/m);
    expect(result.stdout).not.toContain(join(realOuterDir, "opencode.json"));
  });

  it.each(["", "missing"])(
    "follows canonical project ancestry from a symlinked cwd (%s)",
    async (leaf) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-cli-symlink-cwd-")));
      tempRoots.push(root);
      const home = join(root, "home");
      const repo = join(root, "repo");
      const nested = join(repo, "nested");
      const alias = join(root, "checkout");
      mkdirSync(home);
      mkdirSync(nested, { recursive: true });
      mkdirSync(join(repo, ".git"));
      symlinkSync(nested, alias, "junction");
      const nativeConfig = join(repo, ".pi", "mcp.json");
      const openCode = join(repo, "opencode.json");
      writeJson(nativeConfig, { mcpServers: {} });
      writeJson(openCode, { mcp: {} });

      vi.stubEnv("HOME", home);
      vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
      const { main } = await import("../../cli.js");
      vi.spyOn(process, "cwd").mockReturnValue(join(alias, leaf));
      const logs: string[] = [];
      expect(await main(["init", "--dry-run"], (line) => logs.push(line))).toBe(0);

      expect(logs).toContain(`✓ Project native Pi MCP: ${nativeConfig}`);
      expect(logs).toContain(`- Project standard MCP: ${join(repo, ".mcp.json")}`);
      expect(logs).toContain(`✓ opencode: ${openCode}`);
    },
  );

  it("does not look above the canonical home boundary for project configs", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-cli-symlink-home-")));
    tempRoots.push(root);
    const actualHome = join(root, "actual-home");
    const home = join(root, "home");
    const cwd = join(actualHome, "nested");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(actualHome, ".git"));
    symlinkSync(actualHome, home, "junction");
    const homeConfig = join(actualHome, ".pi", "mcp.json");
    writeJson(homeConfig, { mcpServers: {} });

    const result = spawnSync(process.execPath, [resolve("cli.js"), "init", "--dry-run"], {
      cwd,
      env: isolatedEnv(home, join(home, "agent")),
      encoding: "utf-8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(homeConfig);
    expect(result.stdout).toContain(`- Project native Pi MCP: ${join(cwd, ".pi", "mcp.json")}`);
  });
});
