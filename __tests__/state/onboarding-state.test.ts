import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  getOnboardingStatePath,
  loadOnboardingState,
  markSetupCompleted,
  markSharedConfigHintShown,
  updateOnboardingState,
} from "../../onboarding-state.ts";

function withTempHome<T>(run: (home: string) => T): T {
  const home = mkdtempSync(join(tmpdir(), "pi-mcp-onboarding-home-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  try {
    return run(home);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("onboarding state", () => {
  it("returns the default state when no file exists", () => {
    withTempHome(() => {
      expect(loadOnboardingState()).toEqual({
        version: 1,
        sharedConfigHintShown: false,
        setupCompleted: false,
      });
      expect(existsSync(getOnboardingStatePath())).toBe(false);
    });
  });

  it("persists hint and setup completion state", () => {
    withTempHome(() => {
      markSharedConfigHintShown();
      markSetupCompleted();

      expect(loadOnboardingState()).toEqual({
        version: 1,
        sharedConfigHintShown: true,
        setupCompleted: true,
      });

      const raw: unknown = JSON.parse(readFileSync(getOnboardingStatePath(), "utf-8"));
      expect(raw).toMatchObject({ sharedConfigHintShown: true, setupCompleted: true });
    });
  });

  it.skipIf(process.platform === "win32").each([
    { label: "fresh private directory", precreate: false },
    { label: "pre-existing 0o755 directory under umask 0", precreate: true },
  ])("enforces 0o700 directory and 0o600 state file permissions ($label)", ({ precreate }) => {
    withTempHome(() => {
      const statePath = getOnboardingStatePath();
      const dir = dirname(statePath);
      if (precreate) {
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        chmodSync(dir, 0o755);
      }

      const previousUmask = precreate ? process.umask(0o000) : undefined;
      try {
        markSetupCompleted();
      } finally {
        if (previousUmask !== undefined) {
          process.umask(previousUmask);
        }
      }

      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
    });
  });

  it.skipIf(process.platform === "win32")(
    "does not follow a symlinked adapter directory when tightening directory permissions",
    () => {
      withTempHome((home) => {
        const statePath = getOnboardingStatePath();
        const adapterDir = dirname(statePath);
        const targetDir = join(home, "symlink-target");
        mkdirSync(targetDir, { recursive: true, mode: 0o755 });
        chmodSync(targetDir, 0o755);
        mkdirSync(dirname(adapterDir), { recursive: true });
        symlinkSync(targetDir, adapterDir);

        markSetupCompleted();

        expect(statSync(targetDir).mode & 0o777).toBe(0o755);
        expect(statSync(statePath).mode & 0o777).toBe(0o600);
      });
    },
  );

  it("rethrows a failed rename and removes the temporary state file", () => {
    withTempHome(() => {
      const statePath = getOnboardingStatePath();

      expect(() =>
        updateOnboardingState((state) => {
          mkdirSync(statePath, { recursive: true });
          return { ...state, setupCompleted: true };
        }),
      ).toThrow(/rename/);
      expect(statSync(statePath).isDirectory()).toBe(true);
      expect(readdirSync(dirname(statePath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });
  });

  it("falls back to default state only on ENOENT or SyntaxError in updateOnboardingState", () => {
    withTempHome(() => {
      const statePath = getOnboardingStatePath();
      mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
      writeFileSync(statePath, "{not-valid-json", "utf-8");

      const repaired = updateOnboardingState((state) => ({
        ...state,
        sharedConfigHintShown: true,
      }));
      expect(repaired).toEqual({
        version: 1,
        sharedConfigHintShown: true,
        setupCompleted: false,
      });
      expect(loadOnboardingState()).toEqual(repaired);

      rmSync(statePath, { force: true });
      mkdirSync(statePath, { recursive: true });
      const updater = vi.fn<(state: typeof repaired) => typeof repaired>((state) => ({
        ...state,
        setupCompleted: true,
      }));
      expect(() => updateOnboardingState(updater)).toThrow(/EISDIR/);
      expect(updater).not.toHaveBeenCalled();
    });
  });
});
