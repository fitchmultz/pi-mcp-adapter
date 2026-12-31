import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeConfigTempDir, writeJson } from "../config-test-harness.ts";

export const cliPath = resolve("cli.js");

export function isolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
  delete env["XDG_CONFIG_HOME"];
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["CODEX_HOME"];
  return env;
}

interface CliFixture {
  root: string;
  home: string;
  cwd: string;
  agentDir: string;
  env: NodeJS.ProcessEnv;
  configPath: string;
  writeCursorConfig: () => void;
  run: (args: string[], entry?: string) => SpawnSyncReturns<string>;
}

export function cliFixture(customAgent = false): CliFixture {
  const root = makeConfigTempDir();
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home);
  mkdirSync(cwd);
  const agentDir = customAgent ? join(root, "agent") : join(home, ".pi", "agent");
  const env = isolatedEnv(home, { PI_CODING_AGENT_DIR: customAgent ? agentDir : undefined });
  return {
    root,
    home,
    cwd,
    agentDir,
    env,
    configPath: join(agentDir, "fitch-mcp-adapter", "mcp.json"),
    writeCursorConfig(): void {
      writeJson(join(home, ".cursor", "mcp.json"), {
        mcpServers: { cursorServer: { command: "cursor" } },
      });
    },
    run(args: string[], entry = cliPath): SpawnSyncReturns<string> {
      return spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: "utf8" });
    },
  };
}
