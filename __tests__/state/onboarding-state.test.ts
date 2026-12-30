import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

describe("onboarding state", () => {
  const originalHome = process.env["HOME"];
  const originalAgentDir = process.env["PI_CODING_AGENT_DIR"];
  let home: string;

  beforeEach(() => {
    delete process.env["PI_CODING_AGENT_DIR"];
    home = mkdtempSync(join(tmpdir(), "pi-mcp-onboarding-home-"));
    process.env["HOME"] = home;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = originalHome;
    }
    if (originalAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = originalAgentDir;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("returns the default state when no file exists", async () => {
    const { loadOnboardingState, getOnboardingStatePath } =
      await import("../../onboarding-state.ts");

    expect(loadOnboardingState()).toEqual({
      version: 1,
      sharedConfigHintShown: false,
      setupCompleted: false,
    });
    expect(existsSync(getOnboardingStatePath())).toBe(false);
  });

  it("persists hint and setup completion state", async () => {
    const {
      markSharedConfigHintShown,
      markSetupCompleted,
      loadOnboardingState,
      getOnboardingStatePath,
    } = await import("../../onboarding-state.ts");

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

  it.skipIf(process.platform === "win32")(
    "writes private state in a private directory",
    async () => {
      const { markSetupCompleted, getOnboardingStatePath } =
        await import("../../onboarding-state.ts");

      markSetupCompleted();

      const statePath = getOnboardingStatePath();
      expect(statSync(dirname(statePath)).mode & 0o777).toBe(0o700);
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === "win32")(
    "tightens pre-existing directory permissions to 0o700 and state file to 0o600",
    async () => {
      const { markSetupCompleted, getOnboardingStatePath } =
        await import("../../onboarding-state.ts");
      const statePath = getOnboardingStatePath();
      const dir = dirname(statePath);
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      chmodSync(dir, 0o755);

      const previousUmask = process.umask(0o000);
      try {
        markSetupCompleted();
      } finally {
        process.umask(previousUmask);
      }

      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not follow a symlinked adapter directory when tightening directory permissions",
    async () => {
      const { markSetupCompleted, getOnboardingStatePath } =
        await import("../../onboarding-state.ts");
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
    },
  );

  it("rethrows a failed rename and removes the temporary state file", async () => {
    const { updateOnboardingState, getOnboardingStatePath } =
      await import("../../onboarding-state.ts");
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

  it("falls back to default state only on ENOENT or SyntaxError in updateOnboardingState", async () => {
    const { updateOnboardingState, getOnboardingStatePath, loadOnboardingState } =
      await import("../../onboarding-state.ts");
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
