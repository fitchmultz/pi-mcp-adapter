import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logger } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";

const DIRECTORY_PREFIX = "pi-mcp-output-";
const STALE_DIRECTORY_AGE_MS = 3_600_000;
// Async artifacts share in-flight creation; synchronous history can use a ready path immediately.
const directories = new Map<string, string | Promise<string>>();
let sweptTempDirectory = false;

function beginDirectoryCreation(parent: string, useDefault: boolean): Promise<string> {
  const pending = createDirectory(parent, useDefault).finally(() => {
    if (directories.get(parent) === pending) {
      directories.delete(parent);
    }
  });
  directories.set(parent, pending);
  return pending;
}

async function outputDirectoryFor(parent: string, useDefault: boolean): Promise<string> {
  const path = await (directories.get(parent) ?? beginDirectoryCreation(parent, useDefault));
  sweepDefaultParent(parent, path, useDefault);
  return path;
}

async function createDirectory(parent: string, useDefault: boolean): Promise<string> {
  if (!useDefault) {
    await mkdir(parent, { recursive: true, mode: 0o700 });
  }
  const ready = directories.get(parent);
  if (typeof ready === "string") {
    return ready;
  }
  const path = await mkdtemp(join(parent, DIRECTORY_PREFIX));
  // A synchronous history append may have created the shared dir during mkdtemp.
  const current = directories.get(parent);
  if (typeof current === "string") {
    await removeEmptyDirectory(path);
    return current;
  }
  directories.set(parent, path);
  return path;
}

function outputDirectoryForSync(parent: string, useDefault: boolean): string {
  let path = directories.get(parent);
  if (typeof path !== "string") {
    if (!useDefault) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    path = mkdtempSync(join(parent, DIRECTORY_PREFIX));
    directories.set(parent, path);
  }
  sweepDefaultParent(parent, path, useDefault);
  return path;
}

function outputArtifactPath(directory: string, kind: string, extension: string): string {
  return join(directory, `${kind}-${randomBytes(8).toString("hex")}.${extension}`);
}

export async function writeOutputArtifact(
  text: string | Uint8Array,
  options: { outputDirectory: string | undefined; kind: string; extension: string },
): Promise<string> {
  const { outputDirectory, kind, extension } = options;
  const parent = resolve(outputDirectory ?? tmpdir());
  for (let attempt = 0; ; attempt++) {
    const dir = await outputDirectoryFor(parent, outputDirectory === undefined);
    const path = outputArtifactPath(dir, kind, extension);
    try {
      await writeFile(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return path;
    } catch (error) {
      if (!invalidateMissingOutputDirectory(parent, dir, error) || attempt > 0) {
        throw error;
      }
    }
  }
}

export function createEmptyOutputFileSync(outputDirectory: string | undefined): string {
  const parent = resolve(outputDirectory ?? tmpdir());
  for (let attempt = 0; ; attempt++) {
    const dir = outputDirectoryForSync(parent, outputDirectory === undefined);
    const path = outputArtifactPath(dir, "output", "txt");
    try {
      writeFileSync(path, "", { mode: 0o600, flag: "wx" });
      return path;
    } catch (error) {
      if (!invalidateMissingOutputDirectory(parent, dir, error) || attempt > 0) {
        throw error;
      }
    }
  }
}

/** Only invalidate the directory that failed; a concurrent write may have replaced it. */
function invalidateMissingOutputDirectory(parent: string, path: string, error: unknown): boolean {
  if (filesystemErrorCode(error) !== "ENOENT") {
    return false;
  }
  if (directories.get(parent) === path) {
    directories.delete(parent);
  }
  return true;
}

function filesystemErrorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function sweepDefaultParent(parent: string, ownDirectory: string, useDefault: boolean): void {
  if (!useDefault || sweptTempDirectory) {
    return;
  }
  sweptTempDirectory = true;
  sweepStaleDirectories(parent, ownDirectory).catch(logCleanupFailure);
}

async function sweepStaleDirectories(parent: string, ownDirectory: string): Promise<void> {
  const cutoff = Date.now() - STALE_DIRECTORY_AGE_MS;
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(DIRECTORY_PREFIX)) {
      continue;
    }
    const path = join(parent, entry.name);
    if (path !== ownDirectory) {
      await removeEmptyDirectory(path, cutoff);
    }
  }
}

async function removeEmptyDirectory(path: string, cutoff?: number): Promise<void> {
  try {
    if (cutoff === undefined || (await lstat(path)).mtimeMs < cutoff) {
      await rmdir(path);
    }
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code !== "ENOTEMPTY" && code !== "ENOENT" && code !== "EACCES") {
      logCleanupFailure(error);
    }
  }
}

function logCleanupFailure(error: unknown): void {
  logger.debug(`MCP: Output directory cleanup failed: ${formatTerminalError(error)}`);
}
