import { createConfigWorkspace, useIsolatedConfigEnvironment } from "./config-test-harness.ts";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ServerCacheEntry } from "../types.ts";
import {
  bindServerWorkingDirectories,
  computeServerHash,
  getMetadataCachePath,
  getServerDefaultCwd,
  saveMetadataCache,
  saveMetadataCacheAsync,
} from "../metadata-cache.ts";

describe("config-dependent metadata caching", () => {
  useIsolatedConfigEnvironment();

  it("enforces private metadata cache directory and file permissions", async () => {
    const { root } = createConfigWorkspace();
    const agentDir = join(root, "agent");
    const cacheDir = dirname(getMetadataCachePath(agentDir));
    const cachePath = getMetadataCachePath(agentDir);
    const definition = { command: "synthetic-server" };
    const cacheEntry = (): ServerCacheEntry => ({
      configHash: computeServerHash(definition),
      cachedAt: Date.now(),
      tools: [],
      resources: [],
    });
    const cache = { version: 2 as const, servers: { demo: cacheEntry() } };
    saveMetadataCache(cache, true, [], undefined, agentDir);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);

    chmodSync(cacheDir, 0o755);
    chmodSync(cachePath, 0o644);
    saveMetadataCache(cache, true, [], undefined, agentDir);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);

    cache.servers.demo = { ...cacheEntry(), instructions: "async" };
    await saveMetadataCacheAsync(cache, true, [], { agentDir });
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it("resolves relative and empty stdio cwd against the workspace but hashes missing variables literally", () => {
    const { project } = createConfigWorkspace();
    const workspaceA = join(project, "a");
    const workspaceB = join(project, "b");
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });
    const childFor = (rootDir: string, cwd: string) => {
      const child = { command: "node", args: ["server.mjs"], cwd };
      bindServerWorkingDirectories({ mcpServers: { child } }, rootDir);
      return child;
    };
    const fixed = join(project, "fixed");
    expect(getServerDefaultCwd(childFor(workspaceA, fixed))).toBe(
      getServerDefaultCwd(childFor(workspaceB, fixed)),
    );
    const relativeA = childFor(workspaceA, "./tools");
    const relativeB = childFor(workspaceB, "./tools");
    expect(computeServerHash(relativeA)).not.toBe(computeServerHash(relativeB));
    expect(computeServerHash(relativeA)).toBe(
      computeServerHash({ ...relativeA, cwd: join(workspaceA, "tools") }),
    );

    const emptyA = childFor(workspaceA, "");
    const emptyB = childFor(workspaceB, "");
    expect(computeServerHash(emptyA)).not.toBe(computeServerHash(emptyB));
    expect(computeServerHash(emptyA)).toBe(computeServerHash({ ...emptyA, cwd: workspaceA }));

    const unresolved = computeServerHash(childFor(workspaceA, "${CODEX_HOME}"));
    expect(unresolved).not.toBe(computeServerHash(emptyA));
    expect(unresolved).not.toBe(computeServerHash(childFor(workspaceA, "${CLAUDE_CONFIG_DIR}")));
  });
});
