import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { getAdapterPath } from "./agent-dir.ts";
import { withStorageLock } from "./storage-lock.ts";

export interface McpOnboardingState {
  version: 1;
  sharedConfigHintShown: boolean;
  setupCompleted: boolean;
}

const DEFAULT_STATE: McpOnboardingState = {
  version: 1,
  sharedConfigHintShown: false,
  setupCompleted: false,
};

export function getOnboardingStatePath(): string {
  return getAdapterPath("mcp-onboarding.json");
}

function parseOnboardingState(content: string): McpOnboardingState {
  const raw: unknown = JSON.parse(content);
  if (raw === null || typeof raw !== "object") {
    return { ...DEFAULT_STATE };
  }
  return {
    version: 1,
    sharedConfigHintShown: "sharedConfigHintShown" in raw && raw.sharedConfigHintShown === true,
    setupCompleted: "setupCompleted" in raw && raw.setupCompleted === true,
  };
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function loadOnboardingState(): McpOnboardingState {
  const path = getOnboardingStatePath();
  try {
    return parseOnboardingState(readFileSync(path, "utf-8"));
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function readOnboardingStateForUpdate(path: string): McpOnboardingState {
  try {
    return parseOnboardingState(readFileSync(path, "utf-8"));
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || error instanceof SyntaxError) {
      return { ...DEFAULT_STATE };
    }
    throw error;
  }
}

function tightenDirectoryPermissions(dir: string): void {
  if (process.platform === "win32") {
    return;
  }
  const stats = lstatSync(dir);
  if (!stats.isSymbolicLink() && stats.isDirectory() && (stats.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
  }
}

function writeOnboardingState(path: string, state: McpOnboardingState): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tightenDirectoryPermissions(dir);
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, path);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Preserve the original write or rename error.
    }
    throw error;
  }
}

export function updateOnboardingState(
  updater: (state: McpOnboardingState) => McpOnboardingState,
): McpOnboardingState {
  const path = getOnboardingStatePath();
  return withStorageLock(`${path}.lock.sqlite`, () => {
    const next = updater(readOnboardingStateForUpdate(path));
    writeOnboardingState(path, next);
    return next;
  });
}

export function markSharedConfigHintShown(): McpOnboardingState {
  return updateOnboardingState((state) => ({ ...state, sharedConfigHintShown: true }));
}

export function markSetupCompleted(): McpOnboardingState {
  return updateOnboardingState((state) => ({ ...state, setupCompleted: true }));
}
