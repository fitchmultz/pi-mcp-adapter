import { afterEach, beforeEach, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

export function useIsolatedConfigEnvironment(): void {
  const originalHome = process.env["HOME"];
  const originalCwd = process.cwd();
  beforeEach(() => {
    // Each case supplies its own HOME; do not retain a runner's unrelated config env vars.
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.stubEnv("CODEX_HOME", undefined);
    vi.resetModules();
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = originalHome;
    }
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
  });
}
