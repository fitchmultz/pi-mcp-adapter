import { randomUUID } from "node:crypto";
import {
  existsSync,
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

export function loadOnboardingState(): McpOnboardingState {
  const path = getOnboardingStatePath();
  if (!existsSync(path)) {
    return { ...DEFAULT_STATE };
  }

  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (raw === null || typeof raw !== "object") {
      return { ...DEFAULT_STATE };
    }
    return {
      version: 1,
      sharedConfigHintShown: "sharedConfigHintShown" in raw && raw.sharedConfigHintShown === true,
      setupCompleted: "setupCompleted" in raw && raw.setupCompleted === true,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function writeOnboardingState(path: string, state: McpOnboardingState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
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
    const next = updater(loadOnboardingState());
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
