import { onTestFinished } from "vitest";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export { writeJson as writeConfig } from "./config-test-harness.ts";

export const example = fileURLToPath(
  new URL("../examples/interactive-visualizer/", import.meta.url),
);
const disappearingConfig = fileURLToPath(
  new URL("./fixtures/interactive-visualizer-disappearing-config.mjs", import.meta.url),
);
export const server = join(example, "dist", "server.js");
export const serverName = "interactive-visualizer";
export const installedEntry = { command: process.execPath, args: [server], lifecycle: "lazy" };
export const initial = {
  settings: { unrelated: true },
  extra: [1, { preserved: "✓" }],
  mcpServers: { other: { command: "retained", args: ["space arg"] }, opaque: [null, 3] },
};

interface InstallOptions {
  disappearAt?: string;
  runCwd?: string;
}

interface InstallFixture {
  root: string;
  cwd: string;
  path: string;
  run: (script: "install" | "uninstall", options?: InstallOptions) => SpawnSyncReturns<string>;
}

export function fixture(configuredAgentDir: string | null = "agent"): InstallFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-example-install-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home);
  mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env["PI_CODING_AGENT_DIR"];
  if (configuredAgentDir !== null) {
    env["PI_CODING_AGENT_DIR"] = configuredAgentDir.replace("$ROOT", root);
  }
  return {
    root,
    cwd,
    path: join(cwd, "agent", "fitch-mcp-adapter", "mcp.json"),
    run(
      script: "install" | "uninstall",
      { disappearAt, runCwd = cwd }: InstallOptions = {},
    ): SpawnSyncReturns<string> {
      const preload = disappearAt === undefined ? [] : ["--import", disappearingConfig];
      return spawnSync(
        process.execPath,
        [...preload, join(example, "scripts", `${script}-local.mjs`)],
        {
          cwd: runCwd,
          env: { ...env, PI_MCP_EXAMPLE_DISAPPEAR_PATH: disappearAt },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
    },
  };
}

export function readConfig(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
