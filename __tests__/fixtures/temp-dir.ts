import { mkdtempDisposable, type DisposableTempDir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export function tempDir(prefix: string): Promise<DisposableTempDir> {
  return mkdtempDisposable(join(tmpdir(), prefix));
}

// Servers and file handles registered later must stop before their directory disappears.
export async function makeTempDir(prefix: string): Promise<string> {
  const directory = await tempDir(prefix);
  onTestFinished(() => directory.remove());
  return directory.path;
}
