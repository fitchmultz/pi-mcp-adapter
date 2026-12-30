import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

interface WriteOptions {
  mode?: number;
  exclusive?: boolean;
}

const unsupportedDirectorySync = new Set([
  "EINVAL",
  "EPERM",
  "EISDIR",
  "EBADF",
  "ENOTSUP",
  "EOPNOTSUPP",
]);

function isUnsupportedDirectorySync(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    unsupportedDirectorySync.has(error.code)
  );
}

export function syncDirectorySync(path: string): void {
  try {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (!isUnsupportedDirectorySync(error)) {
      throw error;
    }
  }
}

export function writeFileAtomicSync(
  path: string,
  content: string | Uint8Array,
  { mode = 0o600, exclusive = false }: WriteOptions = {},
): void {
  const parent = dirname(path);
  const temporary = join(parent, `.mcp-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", mode);
  try {
    try {
      writeFileSync(fd, content);
      if (process.platform !== "win32") {
        fchmodSync(fd, mode);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) {
      // Link atomically without replacing an existing path.
      linkSync(temporary, path);
      unlinkSync(temporary);
    } else {
      renameSync(temporary, path);
    }
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Preserve the primary failure.
    }
    throw error;
  }
  syncDirectorySync(parent);
}
