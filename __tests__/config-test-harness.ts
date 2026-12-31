import { afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

export function useIsolatedConfigEnvironment(): void {
  const originalCwd = process.cwd();
  beforeEach(() => {
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.stubEnv("CODEX_HOME", undefined);
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
  });
}

export function makeConfigTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-config-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function createConfigWorkspace(): {
  root: string;
  home: string;
  project: string;
  agentDir: string;
} {
  const root = makeConfigTempDir();
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const project = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(project);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  return { root, home, project, agentDir };
}
