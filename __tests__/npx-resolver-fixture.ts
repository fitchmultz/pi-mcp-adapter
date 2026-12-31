import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, onTestFinished, vi } from "vitest";

export function useNpxFixtures(): void {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("npm_config_cache", undefined);
  });
  afterEach(() => {
    vi.doUnmock("cross-spawn");
    vi.doUnmock("node:os");
    vi.doUnmock("node:fs");
    vi.doUnmock("node:child_process");
    vi.unstubAllEnvs();
  });
}

export function npxFixture(): { root: string; home: string; agentDir: string; npmCache: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-npx-")));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const npmCache = join(root, "npm");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("NPM_CONFIG_CACHE", npmCache);
  return { root, home, agentDir, npmCache };
}

export function writeCachedPackage(
  npmCache: string,
  packageName: string,
  version = "1.0.0",
  cacheId = "fixture",
): string {
  const packageDir = join(npmCache, "_npx", cacheId, "node_modules", packageName);
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: packageName, version, bin: "bin/cli.js" }),
    "utf-8",
  );
  const binPath = join(packageDir, "bin", "cli.js");
  writeFileSync(binPath, "#!/usr/bin/env node\nconsole.log('ok')\n", "utf-8");
  return realpathSync(binPath);
}
