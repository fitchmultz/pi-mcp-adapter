import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, expect, vi, type Mock } from "vitest";
import { createOAuthRecoveryFixture, type RecoveryEra } from "./fixtures/oauth-recovery.ts";

export type BrowserOpenMock = Mock<(_url: string) => Promise<void>>;

export type RecoveryFixture = Awaited<ReturnType<typeof createOAuthRecoveryFixture>> & {
  signIn: () => BrowserOpenMock;
};

export interface RecoveryHarness {
  fixture: (era?: RecoveryEra, name?: string) => Promise<RecoveryFixture>;
  addCleanup: (fn: () => Promise<void>) => void;
  prependCleanup: (fn: () => Promise<void>) => void;
}

export function useRecoveryHarness(browserOpen: BrowserOpenMock): RecoveryHarness {
  const cleanups: Array<() => Promise<void>> = [];

  browserOpen.mockResolvedValue();

  beforeAll(() => {
    initTheme();
  });

  afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
      await cleanup();
    }
    cleanups.length = 0;
    vi.restoreAllMocks();
    browserOpen.mockReset().mockResolvedValue();
  });

  return {
    async fixture(
      era: RecoveryEra = "legacy",
      name = `recovery-${crypto.randomUUID()}`,
    ): Promise<RecoveryFixture> {
      const f = await createOAuthRecoveryFixture(era, name);
      cleanups.push(f.dispose);
      return {
        ...f,
        signIn: () =>
          browserOpen.mockImplementation(async (url: string) => {
            const response = await fetch(await f.authorize(url));
            expect(response.status).toBe(200);
          }),
      };
    },
    addCleanup(fn: () => Promise<void>): void {
      cleanups.push(fn);
    },
    prependCleanup(fn: () => Promise<void>): void {
      cleanups.unshift(fn);
    },
  };
}
