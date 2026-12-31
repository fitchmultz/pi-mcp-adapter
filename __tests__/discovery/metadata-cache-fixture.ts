import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { computeServerHash, getMetadataCachePath } from "../../metadata-cache.ts";
import type { ServerCacheEntry } from "../../types.ts";

export const week = 7 * 86_400_000;
export const definition = { command: "synthetic-server" };

export function entry(cachedAt = Date.now()): ServerCacheEntry {
  return {
    configHash: computeServerHash(definition),
    cachedAt,
    tools: [{ name: "search", inputSchema: { type: "object" } }],
    resources: [],
  };
}

export function createCacheWorkspace(): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "mcp-cache-lifetime-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  const path = getMetadataCachePath(root);
  mkdirSync(dirname(path), { recursive: true });
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, path };
}
