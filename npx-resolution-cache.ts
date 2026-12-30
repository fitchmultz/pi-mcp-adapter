import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { asObjectRecord } from "./mcp-output-values.ts";
import { getAdapterPath } from "./agent-dir.ts";
import { StorageLockBusyError, withStorageLock } from "./storage-lock.ts";

const CACHE_VERSION = 2;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface NpxCacheEntry {
  resolvedBin: string;
  packageDir: string;
  resolvedAt: number;
  packageVersion?: string;
}

export function isFreshNpxCacheEntry(entry: NpxCacheEntry, now: number): boolean {
  return entry.resolvedAt <= now && now - entry.resolvedAt < CACHE_TTL_MS;
}

function readEntries(path: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    const envelope = asObjectRecord(raw);
    const entries = asObjectRecord(envelope?.["entries"]);
    if (envelope?.["version"] === CACHE_VERSION && entries && !Array.isArray(envelope["entries"])) {
      return entries;
    }
  } catch (error) {
    if (!isCacheMiss(error)) {
      throw error;
    }
  }
  return {};
}

function isCacheMiss(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (error instanceof Error && "code" in error && error.code === "ENOENT")
  );
}

export function loadCacheEntry(key: string): NpxCacheEntry | undefined {
  try {
    const entries = readEntries(getAdapterPath("mcp-npx-cache.json"));
    return parseEntry(entries[key]);
  } catch {
    // An unreadable adapter cache is a miss; never overwrite entries we couldn't read.
    return undefined;
  }
}

function parseEntry(raw: unknown): NpxCacheEntry | undefined {
  const entry = asObjectRecord(raw);
  if (
    !entry ||
    typeof entry["resolvedBin"] !== "string" ||
    typeof entry["resolvedAt"] !== "number" ||
    !Number.isFinite(entry["resolvedAt"]) ||
    entry["resolvedAt"] < 0 ||
    typeof entry["packageDir"] !== "string"
  ) {
    return undefined;
  }
  if (entry["packageVersion"] !== undefined && typeof entry["packageVersion"] !== "string") {
    return undefined;
  }
  return {
    resolvedBin: entry["resolvedBin"],
    resolvedAt: entry["resolvedAt"],
    packageDir: entry["packageDir"],
    ...(entry["packageVersion"] !== undefined ? { packageVersion: entry["packageVersion"] } : {}),
  };
}

export function saveCacheEntry(
  key: string,
  entry: NpxCacheEntry,
): "saved" | "busy" | "unavailable" {
  try {
    const cachePath = getAdapterPath("mcp-npx-cache.json");
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
    withStorageLock(`${cachePath}.lock.sqlite`, () => {
      const now = Date.now();
      const kept = new Map<string, NpxCacheEntry>();
      for (const [cacheKey, raw] of Object.entries(readEntries(cachePath))) {
        const cached = parseEntry(raw);
        if (cached !== undefined && isFreshNpxCacheEntry(cached, now)) {
          kept.set(cacheKey, cached);
        }
      }
      kept.set(key, entry);
      const entries = Object.fromEntries(kept);
      const tmpPath = `${cachePath}.${process.pid}.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify({ version: CACHE_VERSION, entries }, null, 2), {
          mode: 0o600,
        });
        renameSync(tmpPath, cachePath);
      } finally {
        rmSync(tmpPath, { force: true });
      }
    });
    return "saved";
  } catch (error) {
    // An unavailable adapter cache must not prevent a launch.
    return error instanceof StorageLockBusyError ? "busy" : "unavailable";
  }
}
