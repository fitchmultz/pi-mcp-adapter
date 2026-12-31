import { existsSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { cliFixture, cliPath } from "./cli-fixture.ts";

const cliUrl = pathToFileURL(cliPath).href;

describe("CLI launch and arguments", () => {
  it.each(["--help", "-h"])("init %s shows help without discovering or writing config", (flag) => {
    const f = cliFixture();
    f.writeCursorConfig();
    const result = f.run(["init", flag]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Fitch MCP Adapter helper");
    expect(result.stdout).not.toContain("Config discovery:");
    expect(existsSync(f.agentDir)).toBe(false);
  });

  it.each([
    { args: ["init", "--dryrun"], message: "Unknown init option: --dryrun" },
    { args: ["init", "junk"], message: "Unknown init option: junk" },
    { args: ["install"], message: "pi install npm:@fitchmultz/pi-mcp-adapter" },
  ])("gives actionable guidance for $args without writing config", ({ args, message }) => {
    const f = cliFixture();
    f.writeCursorConfig();
    const result = f.run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe("");
    expect(existsSync(f.configPath)).toBe(false);
  });

  it("can be imported when argv[1] does not name an existing file", () => {
    const f = cliFixture();
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `const { main } = await import(${JSON.stringify(cliUrl)}); process.exitCode = await main(["help"]);`,
        join(f.root, "absent-entrypoint"),
      ],
      { cwd: f.cwd, env: f.env, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Fitch MCP Adapter helper");
  });

  it("runs when invoked through a symlinked bin path", () => {
    const f = cliFixture();
    const link = join(f.root, "fitch-mcp-adapter");
    symlinkSync(cliPath, link);
    const result = f.run(["init", "--dry-run"], link);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Config discovery:");
    expect(result.stdout).toContain("No Pi config changes needed.");
  });

  it("prints native contract help through a symlinked script directory", () => {
    const f = cliFixture();
    const scripts = join(f.root, "scripts");
    symlinkSync(resolve("scripts"), scripts, "junction");
    const result = f.run(["--help"], join(scripts, "compat-native-tools.mjs"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage: node scripts/compat-native-tools.mjs");
  });
});
