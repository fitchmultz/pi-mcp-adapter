import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { StorageLockBusyError, withAsyncStorageLock, withStorageLock } from "../storage-lock.ts";
import {
  ensureCompatibilityImports,
  writeSharedServerEntry,
  writeDirectToolsConfig,
} from "../config-writes.ts";
import { writeProjectServerDisabledOverride } from "../config-disabled.ts";
import { loadOnboardingState, markSetupCompleted } from "../onboarding-state.ts";
import { startWorker, storageRoot, workerPath } from "./storage-lock-fixture.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("synchronous storage locking", () => {
  it("keeps independent onboarding updates when another process has already read the state", async () => {
    storageRoot();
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
    const root = storageRoot();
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
    const root = storageRoot();
    const path = join(root, "read-lock.sqlite");
    const reader = startWorker("lock", path, "read");
    try {
      await reader.ready;
      expect(statSync(path).size).toBe(0);
      expect(() => withStorageLock(path, () => {}, "read")).not.toThrow();
      expect(() => withStorageLock(path, () => "write")).toThrow(StorageLockBusyError);
      reader.child.stdin.end("x");
      expect(await reader.exited, reader.stderr()).toEqual([0, null]);
      expect(() => withStorageLock(path, () => {})).not.toThrow();
    } finally {
      reader.child.kill("SIGKILL");
      await reader.exited;
    }
  });

  it("does not load SQLite when the cache modules are imported", () => {
    storageRoot();
    const imported = spawnSync(
      process.execPath,
      ["--no-experimental-sqlite", workerPath, "import"],
      { encoding: "utf8", env: process.env },
    );
    expect(imported.status, imported.stderr).toBe(0);
    expect(imported.stdout).toBe("imported\n");
  });

  it("rejects a competing process before running the operation and releases after SIGKILL", async () => {
    const root = storageRoot();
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

  it.skipIf(process.platform === "win32")(
    "creates private lock files, repairs loosened permissions, and preserves the inode",
    async () => {
      const root = storageRoot();
      const path = join(root, "private", "lock.sqlite");
      withStorageLock(path, () => expect(statSync(path).mode & 0o777).toBe(0o600));
      const inode = statSync(path).ino;
      expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);

      const restrictivePath = join(root, "private", "restrictive-umask.sqlite");
      const previousUmask = process.umask(0o222);
      try {
        withStorageLock(restrictivePath, () =>
          expect(statSync(restrictivePath).mode & 0o777).toBe(0o600),
        );
      } finally {
        process.umask(previousUmask);
      }
      await withAsyncStorageLock(path, () => Promise.resolve(), { timeoutMs: 0 });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      chmodSync(path, 0o644);
      await withAsyncStorageLock(path, () => Promise.resolve(), { timeoutMs: 0 });
      expect(statSync(path).ino).toBe(inode);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects non-file lock paths without changing their targets",
    async () => {
      const root = storageRoot();
      const target = join(root, "real.sqlite");
      const link = join(root, "link.sqlite");
      withStorageLock(target, () => {});
      chmodSync(target, 0o644);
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

  it("uses elapsed time for async contention and never waits on nonfinite timeouts", async () => {
    const root = storageRoot();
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
    const root = storageRoot();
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
    const root = storageRoot();
    const path = join(root, "lock.sqlite");
    const primary = new Error("operation failed");
    expect(() =>
      withStorageLock(path, () => {
        throw primary;
      }),
    ).toThrow(primary);
    expect(() => withStorageLock(path, () => {})).not.toThrow();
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
    const root = storageRoot();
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
    expect(() => withStorageLock(path, () => {})).not.toThrow();
  });
});
