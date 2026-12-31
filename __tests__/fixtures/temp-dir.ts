import { mkdtempDisposableSync, type DisposableTempDir as SyncTempDir } from "node:fs";
import { mkdtempDisposable, type DisposableTempDir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export function tempDir(prefix: string): Promise<DisposableTempDir> {
  return mkdtempDisposable(join(tmpdir(), prefix));
}

// Servers and file handles registered later must stop before their directory disappears.
function keepUntilTestEnds(directory: DisposableTempDir | SyncTempDir): string {
  onTestFinished(() => directory.remove());
  return directory.path;
}

export async function makeTempDir(prefix: string): Promise<string> {
  return keepUntilTestEnds(await tempDir(prefix));
}

export function makeTempDirSync(prefix: string): string {
  return keepUntilTestEnds(mkdtempDisposableSync(join(tmpdir(), prefix)));
}
