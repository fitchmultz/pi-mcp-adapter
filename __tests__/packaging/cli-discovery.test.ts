import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
  delete env.XDG_CONFIG_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return env;
}

describe("CLI init discovery", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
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
});
