import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logger } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";

const DIRECTORY_PREFIX = "pi-mcp-output-";
const STALE_DIRECTORY_AGE_MS = 3_600_000;
const directories = new Map<string, string>();
let sweptTempDirectory = false;

export function resolveOutputDirectory(outputDirectory: string | undefined, cwd = ""): string {
  return resolve(cwd, outputDirectory ?? tmpdir());
}

function outputDirectoryFor(parent: string, useDefault: boolean): string {
  let path = directories.get(parent);
  if (path === undefined) {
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

export type ArtifactContents = string | Uint8Array | Iterable<string> | AsyncIterable<string>;

export async function writeOutputArtifact(
  text: ArtifactContents,
  options: { outputDirectory: string | undefined; kind: string; extension: string },
): Promise<string> {
  const { outputDirectory, kind, extension } = options;
  const parent = resolveOutputDirectory(outputDirectory);
  for (let attempt = 0; ; attempt++) {
    const dir = outputDirectoryFor(parent, outputDirectory === undefined);
    const path = outputArtifactPath(dir, kind, extension);
    const file = await open(path, "wx", 0o600).catch((error: unknown) => {
      if (attempt === 0 && invalidateMissingOutputDirectory(parent, dir, error)) {
        return null;
      }
      throw error;
    });
    if (file === null) {
      continue;
    }
    try {
      try {
        await file.writeFile(text);
      } finally {
        await file.close();
      }
      return path;
    } catch (error) {
      await unlink(path).catch(logCleanupFailure);
      throw error;
    }
  }
}

export function createEmptyOutputFileSync(outputDirectory: string | undefined): string {
  const parent = resolveOutputDirectory(outputDirectory);
  for (let attempt = 0; ; attempt++) {
    const dir = outputDirectoryFor(parent, outputDirectory === undefined);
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

async function removeEmptyDirectory(path: string, cutoff: number): Promise<void> {
  try {
    if ((await lstat(path)).mtimeMs < cutoff) {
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
