import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import * as metadataCache from "../metadata-cache.ts";
import { getMetadataCachePath, loadMetadataCache, saveMetadataCache } from "../metadata-cache.ts";
import { loadCacheEntry, saveCacheEntry } from "../npx-resolution-cache.ts";
import {
  MetadataCacheUpdates,
  flushMetadataCache,
  getMetadataCacheUpdates,
} from "../init-metadata.ts";
import { connectStartupServers } from "../init-startup.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { resolveNpxBinary } from "../npx-resolver.ts";
import { logger } from "../logger.ts";
import { createCallbackHttpFixture } from "./runtime/fixtures/callback-http.ts";
import { startWorker, storageRoot } from "./storage-lock-fixture.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const cacheEntry = () => ({
  configHash: "storage-lock",
  cachedAt: Date.now(),
  tools: [{ name: "search", inputSchema: { type: "object" as const } }],
  resources: [],
});

describe("cache read/merge/write exclusion", () => {
  it("returns a resolved npx binary while its optional cache is busy", async () => {
    const root = storageRoot();
    const packageDir = join(root, "npm", "_npx", "fixture", "node_modules", "lock-demo");
    const binPath = join(packageDir, "cli.js");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "lock-demo", version: "1.0.0", bin: "cli.js" }),
    );
    writeFileSync(binPath, "#!/usr/bin/env node\n");
    vi.stubEnv("NPM_CONFIG_CACHE", join(root, "npm"));
    const warning = vi.spyOn(logger, "warn");
    const worker = startWorker(
      "lock",
      join(root, "fitch-mcp-adapter", "mcp-npx-cache.json.lock.sqlite"),
    );
    try {
      await worker.ready;
      const cacheKey = JSON.stringify([process.cwd(), join(root, "npm"), "npx", "-y", "lock-demo"]);
      await expect(resolveNpxBinary("npx", ["-y", "lock-demo"])).resolves.toMatchObject({
        binPath,
        extraArgs: [],
        nodeArgs: [],
      });
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("npx cache not saved"));
      expect(loadCacheEntry(cacheKey)).toBeUndefined();
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      await expect(resolveNpxBinary("npx", ["-y", "lock-demo"])).resolves.toMatchObject({
        binPath,
      });
      expect(loadCacheEntry(cacheKey)?.resolvedBin).toBe(binPath);
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("surfaces nonbusy write failures without clearing the pending metadata batch", async () => {
    storageRoot();
    const state = createTestState({ metadataCacheEnabled: true });
    const pending = new MetadataCacheUpdates();
    const record = cacheEntry();
    pending.entries.set("pending", record);
    const cachePath = getMetadataCachePath();
    mkdirSync(cachePath, { recursive: true });
    try {
      expect(() => pending.save(state)).toThrow(expect.objectContaining({ code: "EISDIR" }));
      expect(loadMetadataCache()).toBeNull();
      rmSync(cachePath, { recursive: true });
      pending.save(state);
      expect(pending.entries.size).toBe(0);
      expect(loadMetadataCache()?.servers["pending"]).toEqual(record);
    } finally {
      await state.owner.stop("test complete");
      await state.manager.closeAll();
    }
  });

  it("persists a synchronous update delivered at the async save completion boundary", async () => {
    storageRoot();
    const state = createTestState({ metadataCacheEnabled: true });
    const pending = new MetadataCacheUpdates();
    const record = cacheEntry();
    pending.entries.set("initial", record);
    const completed = Promise.withResolvers<"saved" | "busy" | "disabled">();
    const written = Promise.withResolvers<"saved" | "busy" | "disabled">();
    const actual = metadataCache.saveMetadataCacheAsync;
    const write = vi
      .spyOn(metadataCache, "saveMetadataCacheAsync")
      .mockImplementationOnce((...args) => {
        void actual(...args).then(written.resolve, written.reject);
        return completed.promise;
      });
    try {
      const saving = pending.saveAsync(state);
      completed.resolve(await written.promise);
      queueMicrotask(() => {
        pending.entries.set("late", record);
        pending.save(state);
      });
      await saving;
      expect(loadMetadataCache()?.servers).toEqual({ initial: record, late: record });
      expect(pending.entries.size).toBe(0);
    } finally {
      write.mockRestore();
      await state.owner.stop();
    }
  });

  it("drains an update requested during a failed async write while surfacing the failure", async () => {
    storageRoot();
    const state = createTestState({ metadataCacheEnabled: true });
    const pending = new MetadataCacheUpdates();
    const record = cacheEntry();
    pending.entries.set("initial", record);
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const failure = new Error("async rename failed");
    const rename = vi.spyOn(fsPromises, "rename").mockImplementationOnce(async () => {
      started.resolve(undefined);
      await release.promise;
      throw failure;
    });
    syncBuiltinESMExports();
    try {
      const saving = pending.saveAsync(state);
      const outcome = saving.catch((error: unknown) => error);
      await Promise.race([started.promise, outcome]);
      pending.entries.set("late", record);
      pending.save(state);
      release.resolve(undefined);
      expect(await outcome).toBe(failure);
      expect(loadMetadataCache()?.servers).toEqual({ initial: record, late: record });
      expect(pending.entries.size).toBe(0);
    } finally {
      release.resolve(undefined);
      rename.mockRestore();
      syncBuiltinESMExports();
      await state.owner.stop();
    }
  });

  it("retains pending metadata when busy and saves it at the next save boundary", async () => {
    storageRoot();
    const state = createTestState({ metadataCacheEnabled: true });
    const pending = new MetadataCacheUpdates();
    const record = cacheEntry();
    pending.entries.set("pending", record);
    const warning = vi.spyOn(logger, "warn");
    const worker = startWorker("lock", `${getMetadataCachePath()}.lock.sqlite`);
    try {
      await worker.ready;
      pending.save(state);
      expect(pending.entries.get("pending")).toEqual(record);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("metadata cache not saved"));
      warning.mockClear();
      const asyncSave = pending.saveAsync(state);
      pending.save(state);
      await asyncSave;
      expect(warning).toHaveBeenCalledTimes(1);
      expect(loadMetadataCache()).toBeNull();
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      pending.save(state);
      expect(pending.entries.size).toBe(0);
      expect(loadMetadataCache()?.servers["pending"]).toEqual(record);
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
      await state.owner.stop("test complete");
      await state.manager.closeAll();
    }
  });

  it("reports startup failures and accepts remaining results while metadata saving is busy", async () => {
    const root = storageRoot();
    const host = await createTestExtensionContext();
    const first = await createCallbackHttpFixture(root, { legacy: true });
    const last = await createCallbackHttpFixture(root, { legacy: true });
    const state = createTestState({
      metadataCacheEnabled: true,
      ui: host.context.ui,
      config: {
        mcpServers: {
          first: first.definition,
          broken: { command: process.execPath, args: ["-e", "process.exit(1)"] },
          last: last.definition,
        },
      },
    });
    const notify = vi.spyOn(host.context.ui, "notify");
    const worker = startWorker("lock", `${getMetadataCachePath()}.lock.sqlite`);
    try {
      await worker.ready;
      const { completion } = connectStartupServers(state, Object.entries(state.config.mcpServers), {
        initial: undefined,
        runtime: undefined,
        isCurrent: state.owner.isActive,
      });
      await completion;
      expect(state.failureMessages.get("broken")).toBeDefined();
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Failed to connect to broken"),
        "error",
      );
      expect(state.toolMetadata.has("last")).toBe(true);
      const pending = getMetadataCacheUpdates(state);
      expect(loadMetadataCache()).toBeNull();
      await pending.saveAsync(state);
      await state.manager.close("first");
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      flushMetadataCache(state);
      expect(pending.entries.size).toBe(0);
      expect(Object.keys(loadMetadataCache()?.servers ?? {}).sort()).toEqual(["first", "last"]);
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
      await state.owner.stop("test complete");
      await state.manager.closeAll();
      await first.close();
      await last.close();
      await host.dispose();
    }
  });

  it("rejects a metadata merge during another process's read/write window and retains both later writes", async () => {
    storageRoot();
    saveMetadataCache({ version: 2, servers: { initial: cacheEntry() } });
    const worker = startWorker(
      "metadata",
      JSON.stringify({ version: 2, servers: { external: cacheEntry() } }),
    );
    try {
      await worker.ready;
      const before = readFileSync(getMetadataCachePath(), "utf8");
      expect(saveMetadataCache({ version: 2, servers: { competing: cacheEntry() } })).toBe("busy");
      expect(readFileSync(getMetadataCachePath(), "utf8")).toBe(before);
      expect(Object.keys(loadMetadataCache()?.servers ?? {})).toEqual(["initial"]);
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      expect(saveMetadataCache({ version: 2, servers: { competing: cacheEntry() } })).toBe("saved");
      expect(Object.keys(loadMetadataCache()?.servers ?? {}).sort()).toEqual([
        "competing",
        "external",
        "initial",
      ]);
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("rejects an npx merge during another process's read/write window and retains both later writes", async () => {
    storageRoot();
    const initial = { resolvedBin: "initial.js", resolvedAt: Date.now(), packageDir: "initial" };
    const competing = { ...initial, resolvedBin: "competing.js" };
    saveCacheEntry("initial", initial);
    const worker = startWorker("npx");
    try {
      await worker.ready;
      expect(saveCacheEntry("competing", competing)).toBe("busy");
      expect(loadCacheEntry("initial")).toEqual(initial);
      expect(loadCacheEntry("competing")).toBeUndefined();
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      expect(saveCacheEntry("competing", competing)).toBe("saved");
      expect(loadCacheEntry("initial")).toEqual(initial);
      expect(loadCacheEntry("external")?.resolvedBin).toBe("external.js");
      expect(loadCacheEntry("competing")).toEqual(competing);
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });
});
