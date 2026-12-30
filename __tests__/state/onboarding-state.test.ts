import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

describe("onboarding state", () => {
  const originalHome = process.env.HOME;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  let home: string;

  beforeEach(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    home = mkdtempSync(join(tmpdir(), "pi-mcp-onboarding-home-"));
    process.env.HOME = home;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalAgentDir;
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

  it("rethrows a failed rename and removes the temporary state file", async () => {
    const { markSetupCompleted, getOnboardingStatePath } =
      await import("../../onboarding-state.ts");
    const statePath = getOnboardingStatePath();
    mkdirSync(statePath, { recursive: true });

    expect(markSetupCompleted).toThrow(/rename/);
    expect(statSync(statePath).isDirectory()).toBe(true);
    expect(readdirSync(dirname(statePath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
