import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { StorageLockBusyError, withAsyncStorageLock, withStorageLock } from "../storage-lock.ts";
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
import {
  ensureCompatibilityImports,
  writeSharedServerEntry,
  writeDirectToolsConfig,
} from "../config-writes.ts";
import { writeProjectServerDisabledOverride } from "../config-disabled.ts";
import { loadOnboardingState, markSetupCompleted } from "../onboarding-state.ts";

let root: string;
const oldAgentDir = process.env["PI_CODING_AGENT_DIR"];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "storage-lock-")));
  process.env["PI_CODING_AGENT_DIR"] = root;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (oldAgentDir === undefined) {
    delete process.env["PI_CODING_AGENT_DIR"];
  } else {
    process.env["PI_CODING_AGENT_DIR"] = oldAgentDir;
  }
  rmSync(root, { recursive: true, force: true });
});

function startWorker(kind: string, argument = "", mode: "read" | "write" = "write") {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./fixtures/storage-lock-worker.ts", import.meta.url)),
      kind,
      argument,
      mode,
    ],
    { stdio: ["pipe", "pipe", "pipe"], env: process.env },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (data: string) => {
    stderr += data;
  });
  const exited = once(child, "exit");
  const ready = Promise.race([
    once(child.stdout, "data").then(([data]) => {
      expect(String(data)).toBe("locked\n");
      return true;
    }),
    exited.then(() => {
      throw new Error(`Storage worker exited before acquiring its lock: ${stderr}`);
    }),
  ]);
  return { child, ready, exited, stderr: () => stderr };
}

describe("synchronous storage locking", () => {
  it("keeps independent onboarding updates when another process has already read the state", async () => {
    const worker = startWorker("onboarding");
    try {
      await worker.ready;
      expect(() => markSetupCompleted()).toThrow(StorageLockBusyError);
      expect(loadOnboardingState()).toEqual({
        version: 1,
        sharedConfigHintShown: false,
        setupCompleted: false,
      });
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      markSetupCompleted();
      expect(loadOnboardingState()).toEqual({
        version: 1,
        sharedConfigHintShown: true,
        setupCompleted: true,
      });
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("owns the config read-modify-write window across processes and every override writer", async () => {
    const path = join(root, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(join(root, ".pi", "fitch-mcp-adapter"), { recursive: true });
    writeFileSync(path, '{"mcpServers":{"existing":{"command":"retained"}},"extra":true}\n');
    const worker = startWorker("config", path);
    try {
      await worker.ready;
      expect(() => writeSharedServerEntry(path, "local", { command: "local" })).toThrow(
        StorageLockBusyError,
      );
      expect(() => ensureCompatibilityImports(["cursor"], path)).toThrow(StorageLockBusyError);
      expect(() =>
        writeDirectToolsConfig(
          new Map([["existing", true]]),
          new Map([["existing", { path, kind: "project" }]]),
        ),
      ).toThrow(StorageLockBusyError);
      expect(() => writeProjectServerDisabledOverride(undefined, root, "existing", true)).toThrow(
        StorageLockBusyError,
      );
      worker.child.stdin.end("x");
      expect(await worker.exited, worker.stderr()).toEqual([0, null]);
      writeSharedServerEntry(path, "local", { command: "local" });
      const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
      expect(raw).toEqual({
        mcpServers: {
          existing: { command: "retained" },
          external: { command: "external-command" },
          local: { command: "local" },
        },
        extra: true,
      });
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("shares reads on a zero-byte database while excluding writers until release", async () => {
    const path = join(root, "read-lock.sqlite");
    const reader = startWorker("lock", path, "read");
    try {
      await reader.ready;
      expect(statSync(path).size).toBe(0);
      expect(withStorageLock(path, () => "shared", "read")).toBe("shared");
      expect(() => withStorageLock(path, () => "write")).toThrow(StorageLockBusyError);
      reader.child.stdin.end("x");
      expect(await reader.exited, reader.stderr()).toEqual([0, null]);
      expect(withStorageLock(path, () => "exclusive")).toBe("exclusive");
    } finally {
      reader.child.kill("SIGKILL");
      await reader.exited;
    }
  });

  it("does not load SQLite when the cache modules are imported", () => {
    const imported = spawnSync(
      process.execPath,
      [
        "--no-experimental-sqlite",
        fileURLToPath(new URL("./fixtures/storage-lock-worker.ts", import.meta.url)),
        "import",
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(imported.status, imported.stderr).toBe(0);
    expect(imported.stdout).toBe("imported\n");
  });

  it("rejects a competing process before running the operation and releases after SIGKILL", async () => {
    const path = join(root, "lock.sqlite");
    const worker = startWorker("lock", path);
    try {
      await worker.ready;
      let ran = false;
      let failure: unknown;
      try {
        withStorageLock(path, () => {
          ran = true;
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(StorageLockBusyError);
      expect(failure).toMatchObject({ cause: { code: "ERR_SQLITE_ERROR", errcode: 5 } });
      expect(() => withStorageLock(path, () => "read", "read")).toThrow(StorageLockBusyError);
      expect(ran).toBe(false);
      expect(worker.child.kill("SIGKILL")).toBe(true);
      await worker.exited;
      expect(withStorageLock(path, () => "reacquired")).toBe("reacquired");
      expect(statSync(path).isFile()).toBe(true);
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("creates a private persistent sidecar", () => {
    const path = join(root, "private", "lock.sqlite");
    withStorageLock(path, () => 42);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === "win32")(
    "rejects non-file lock paths without changing their targets",
    async () => {
      const target = join(root, "real.sqlite");
      const link = join(root, "link.sqlite");
      withStorageLock(target, () => {});
      fs.chmodSync(target, 0o644);
      symlinkSync(target, link);
      const operation = vi.fn<() => Promise<void>>(() => Promise.resolve());
      await expect(withAsyncStorageLock(link, operation, { timeoutMs: 0 })).rejects.toThrow(
        "Storage lock path must be a regular file",
      );
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(() => withStorageLock(root, operation)).toThrow(
        "Storage lock path must be a regular file",
      );
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(operation).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a private SQLite inode untouched across acquisitions",
    async () => {
      const path = join(root, "private.sqlite");
      const chmod = vi.spyOn(fs, "chmodSync");
      const open = vi.spyOn(fs, "openSync");
      syncBuiltinESMExports();
      try {
        withStorageLock(path, () => expect(statSync(path).mode & 0o777).toBe(0o600));
        const exclusive =
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_WRONLY |
          ("O_NOFOLLOW" in fs.constants ? fs.constants.O_NOFOLLOW : 0);
        expect(open).toHaveBeenCalledExactlyOnceWith(path, exclusive, 0o600);
        open.mockClear();
        const inode = statSync(path).ino;
        await withAsyncStorageLock(path, () => Promise.resolve(), { timeoutMs: 0 });
        expect(open).not.toHaveBeenCalled();
        expect(chmod).not.toHaveBeenCalled();

        // Another participant may create the lock after the initial missing-file stat.
        const stat = vi.spyOn(fs, "lstatSync").mockReturnValueOnce(undefined);
        syncBuiltinESMExports();
        try {
          await withAsyncStorageLock(path, () => Promise.resolve(), { timeoutMs: 0 });
          expect(open).toHaveBeenCalledExactlyOnceWith(path, exclusive, 0o600);
          expect(open.mock.results[0]).toMatchObject({ type: "throw", value: { code: "EEXIST" } });
          expect(chmod).not.toHaveBeenCalled();
        } finally {
          stat.mockRestore();
          syncBuiltinESMExports();
        }

        fs.chmodSync(path, 0o644);
        chmod.mockClear();
        await withAsyncStorageLock(path, () => Promise.resolve(), { timeoutMs: 0 });
        expect(chmod).toHaveBeenCalledExactlyOnceWith(path, 0o600);
        expect(statSync(path).ino).toBe(inode);
        expect(statSync(path).mode & 0o777).toBe(0o600);

        const restrictivePath = join(root, "restrictive-umask.sqlite");
        const previousUmask = process.umask(0o222);
        chmod.mockClear();
        try {
          withStorageLock(restrictivePath, () =>
            expect(statSync(restrictivePath).mode & 0o777).toBe(0o600),
          );
          expect(chmod).toHaveBeenCalledExactlyOnceWith(restrictivePath, 0o600);
        } finally {
          process.umask(previousUmask);
        }
      } finally {
        open.mockRestore();
        chmod.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it("uses elapsed time for async contention and never waits on nonfinite timeouts", async () => {
    const path = join(root, "async-lock.sqlite");
    const worker = startWorker("lock", path);
    try {
      await worker.ready;
      const operation = vi.fn<() => Promise<void>>(() => Promise.resolve());
      const signal = AbortSignal.timeout(500);
      for (const timeoutMs of [NaN, Infinity]) {
        await expect(
          withAsyncStorageLock(path, operation, { timeoutMs, signal }),
        ).rejects.toBeInstanceOf(StorageLockBusyError);
      }

      const clock = vi.spyOn(Date, "now");
      const now = Date.now();
      clock.mockReturnValueOnce(now).mockReturnValue(now + 60_000);
      const startedAt = performance.now();
      try {
        await expect(
          withAsyncStorageLock(path, operation, { timeoutMs: 40, signal }),
        ).rejects.toBeInstanceOf(StorageLockBusyError);
      } finally {
        clock.mockRestore();
      }
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(40);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("preserves the SQLite cause when the deadline passes during a busy acquisition", async () => {
    const path = join(root, "deadline.sqlite");
    const worker = startWorker("lock", path);
    try {
      await worker.ready;
      vi.spyOn(performance, "now")
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(9)
        .mockReturnValue(11);
      await expect(
        withAsyncStorageLock(path, () => Promise.resolve(), { timeoutMs: 10 }),
      ).rejects.toMatchObject({
        name: "StorageLockBusyError",
        cause: { code: "ERR_SQLITE_ERROR", errcode: 5 },
      });
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
    }
  });

  it("preserves the operation failure and releases after it throws", () => {
    const path = join(root, "lock.sqlite");
    const primary = new Error("operation failed");
    expect(() =>
      withStorageLock(path, () => {
        throw primary;
      }),
    ).toThrow(primary);
    expect(withStorageLock(path, () => 42)).toBe(42);
    const competing = new DatabaseSync(path);
    try {
      expect(() => withStorageLock(path, () => competing.exec("BEGIN IMMEDIATE"))).toThrow(
        expect.objectContaining({ code: "ERR_SQLITE_ERROR", errcode: 5 }),
      );
    } finally {
      competing.close();
    }
  });

  it("retains the operation and rollback failures while still closing and releasing the database", () => {
    const path = join(root, "lock.sqlite");
    const primary = new Error("operation failed");
    const rollback = new Error("rollback failed");
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    expect(() =>
      withStorageLock(path, () => {
        exec.mockImplementation(() => {
          throw rollback;
        });
        throw primary;
      }),
    ).toThrow(
      expect.objectContaining({
        errors: [primary, rollback],
        cause: primary,
      }),
    );
    exec.mockRestore();
    expect(withStorageLock(path, () => "closed")).toBe("closed");
  });
});

const cacheEntry = () => ({
  configHash: "storage-lock",
  cachedAt: Date.now(),
  tools: [{ name: "search", inputSchema: { type: "object" as const } }],
  resources: [],
});

describe("cache read/merge/write exclusion", () => {
  it("returns a resolved npx binary while its optional cache is busy", async () => {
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
      const cachePath = join(root, "fitch-mcp-adapter", "mcp-npx-cache.json");
      rmSync(cachePath);
      mkdirSync(`${cachePath}.${process.pid}.tmp`);
      await expect(resolveNpxBinary("npx", ["-y", "lock-demo"])).resolves.toMatchObject({
        binPath,
      });
      expect(loadCacheEntry(cacheKey)).toBeUndefined();
    } finally {
      worker.child.kill("SIGKILL");
      await worker.exited;
      vi.unstubAllEnvs();
    }
  });

  it("surfaces nonbusy write failures without clearing the pending metadata batch", async () => {
    const state = createTestState({ metadataCacheEnabled: true });
    const pending = new MetadataCacheUpdates();
    const record = cacheEntry();
    pending.entries.set("pending", record);
    const tempPath = `${getMetadataCachePath()}.${process.pid}.tmp`;
    mkdirSync(tempPath, { recursive: true });
    try {
      expect(() => pending.save(state)).toThrow(expect.objectContaining({ code: "EISDIR" }));
      expect(pending.entries.get("pending")).toEqual(record);
      expect(loadMetadataCache()).toBeNull();
      rmSync(tempPath, { recursive: true });
      pending.save(state);
      expect(pending.entries.size).toBe(0);
      expect(loadMetadataCache()?.servers["pending"]).toEqual(record);
    } finally {
      await state.owner.stop("test complete");
      await state.manager.closeAll();
    }
  });

  it("persists a synchronous update delivered at the async save completion boundary", async () => {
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
      expect(write).toHaveBeenCalledWith(
        { version: 2, servers: { initial: record } },
        true,
        [],
        expect.objectContaining({ agentDir: state.agentDir }),
      );
    } finally {
      write.mockRestore();
      await state.owner.stop();
    }
  });

  it("drains an update requested during a failed async write while surfacing the failure", async () => {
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
      expect([...pending.entries.keys()].sort()).toEqual(["first", "last"]);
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
