import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeConfigTempDir, writeJson } from "../config-test-harness.ts";
import { cliFixture, cliPath, isolatedEnv } from "./cli-fixture.ts";

describe("CLI init discovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("discovers a TOML-only Codex config without writing during dry-run", () => {
    const f = cliFixture();
    const codexConfig = join(f.home, ".codex", "config.toml");
    mkdirSync(dirname(codexConfig));
    writeFileSync(codexConfig, '[mcp_servers.docs]\nurl = "https://example.test/mcp"\n');
    const result = f.run(["init", "--dry-run"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`codex: ${codexConfig}`);
    expect(result.stdout).toContain(`Dry run: would update ${f.configPath}`);
    expect(existsSync(f.configPath)).toBe(false);
  });

  it.each([undefined, "~/custom-agent"])(
    "discovers and writes to live paths after import (%s)",
    (override) => {
      const f = cliFixture();
      const oldHome = join(f.root, "old-home");
      const oldAgentDir = join(oldHome, "old-agent");
      const agentDir = override === undefined ? f.agentDir : join(f.home, "custom-agent");
      const config = join(agentDir, "fitch-mcp-adapter", "mcp.json");
      f.writeCursorConfig();
      const script = `
      const { main } = await import(${JSON.stringify(pathToFileURL(cliPath).href)});
      process.env.HOME = ${JSON.stringify(f.home)};
      process.env.USERPROFILE = process.env.HOME;
      ${override === undefined ? "delete process.env.PI_CODING_AGENT_DIR;" : `process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(override)};`}
      process.exitCode = await main(["init"]);
    `;
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
        cwd: f.cwd,
        env: { ...f.env, HOME: oldHome, USERPROFILE: oldHome, PI_CODING_AGENT_DIR: oldAgentDir },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
        mcpServers: {},
        imports: ["cursor"],
      });
      expect(existsSync(oldHome)).toBe(false);
      const userPaths = {
        "native Pi MCP": join(agentDir, "mcp.json"),
        "standard MCP": join(f.home, ".config", "mcp", "mcp.json"),
        ".agents MCP": join(f.home, ".agents", "mcp.json"),
        ".agents nested MCP": join(f.home, ".agents", "mcp", "mcp.json"),
      };
      for (const [label, path] of Object.entries(userPaths)) {
        expect(result.stdout).toContain(`User-global ${label}: ${path}`);
      }
    },
  );

  it.each([".", "packages"])("finds native Pi configs and %s/opencode.json", (dir) => {
    const root = makeConfigTempDir();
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

    const result = spawnSync(process.execPath, [cliPath, "init", "--dry-run"], {
      cwd: nestedCwd,
      env: isolatedEnv(home, {
        PI_CODING_AGENT_DIR: agentDir,
        APPDATA: join(home, "AppData", "Roaming"),
      }),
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
      const root = realpathSync(makeConfigTempDir());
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
    const root = realpathSync(makeConfigTempDir());
    const actualHome = join(root, "actual-home");
    const home = join(root, "home");
    const cwd = join(actualHome, "nested");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(actualHome, ".git"));
    symlinkSync(actualHome, home, "junction");
    const homeConfig = join(actualHome, ".pi", "mcp.json");
    writeJson(homeConfig, { mcpServers: {} });

    const result = spawnSync(process.execPath, [cliPath, "init", "--dry-run"], {
      cwd,
      env: isolatedEnv(home, { PI_CODING_AGENT_DIR: join(home, "agent") }),
      encoding: "utf-8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(homeConfig);
    expect(result.stdout).toContain(`- Project native Pi MCP: ${join(cwd, ".pi", "mcp.json")}`);
  });
});
