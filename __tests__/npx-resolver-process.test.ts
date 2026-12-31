import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChildProcess, spawn as spawnNodeProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { npxFixture, useNpxFixtures, writeCachedPackage } from "./npx-resolver-fixture.ts";

useNpxFixtures();

describe("shared npm cache process lifetime", () => {
  it("shares signaled npm cache lookups while honoring independent waiter cancellation", async () => {
    const { npmCache } = npxFixture();
    vi.stubEnv("NPM_CONFIG_CACHE", undefined);

    writeCachedPackage(npmCache, "pkg-alpha", "1.0.0", "alpha");
    const binB = writeCachedPackage(npmCache, "pkg-beta", "1.0.0", "beta");
    const binC = writeCachedPackage(npmCache, "pkg-gamma", "1.0.0", "gamma");
    const configGate = Promise.withResolvers<undefined>();
    const child = new ChildProcess();
    const stdout = new PassThrough();
    child.stdout = stdout;
    const kill = vi.spyOn(child, "kill").mockImplementation(() => {
      child.emit("close", null, "SIGTERM");
      return true;
    });
    const spawn = vi.fn<() => ChildProcess>(() => {
      configGate.promise
        .then(() => {
          stdout.end(`${npmCache}\n`);
          child.emit("close", 0, null);
        })
        .catch(() => {
          // Test gate never rejects.
        });
      return child;
    });
    vi.doMock("cross-spawn", () => ({ spawn }));

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const firstController = new AbortController();
    const first = resolveNpxBinary("npx", ["-y", "pkg-alpha"], firstController.signal);
    const second = resolveNpxBinary("npx", ["-y", "pkg-beta"], new AbortController().signal);
    const third = resolveNpxBinary("npx", ["-y", "pkg-gamma"], new AbortController().signal);
    await expect.poll(() => spawn.mock.calls.length).toBe(1);
    firstController.abort(new Error("first waiter left"));
    await expect(first).rejects.toThrow("first waiter left");
    expect(kill).not.toHaveBeenCalled();
    expect(stdout.destroyed).toBe(false);

    configGate.resolve(undefined);
    const [resultB, resultC] = await Promise.all([second, third]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(resultB?.binPath).toBe(binB);
    expect(resultC?.binPath).toBe(binC);
  });

  it.runIf(process.platform !== "win32")(
    "terminates and closes the real npm config process when its last signal waiter cancels",
    async () => {
      npxFixture();
      vi.stubEnv("NPM_CONFIG_CACHE", undefined);

      let exited: Promise<void> | undefined;
      let closed: Promise<void> | undefined;
      const spawn = vi.fn<() => ChildProcess>(() => {
        const proc = spawnNodeProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: ["ignore", "pipe", "ignore"],
          detached: true,
        });
        exited = new Promise<void>((resolve) => {
          proc.once("exit", () => resolve());
        });
        closed = new Promise<void>((resolve) => {
          proc.once("close", () => resolve());
        });
        onTestFinished(async () => {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill("SIGKILL");
          }
          await closed;
        });
        return proc;
      });
      vi.doMock("cross-spawn", () => ({ spawn }));

      const { resolveNpxBinary } = await import("../npx-resolver.ts");

      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = resolveNpxBinary("npx", ["-y", "pkg-alpha"], firstController.signal);
      const second = resolveNpxBinary("npx", ["-y", "pkg-beta"], secondController.signal);
      await expect.poll(() => spawn.mock.calls.length).toBe(1);
      const child: unknown = spawn.mock.results[0]?.value;
      if (!(child instanceof ChildProcess)) {
        throw new Error("expected spawned npm config child");
      }
      let isClosed = false;
      child.once("close", () => {
        isClosed = true;
      });
      firstController.abort(new Error("first cancelled"));
      await expect(first).rejects.toThrow("first cancelled");
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      expect(child.killed).toBe(false);

      secondController.abort(new Error("last cancelled"));
      await expect(second).rejects.toThrow("last cancelled");
      expect(isClosed).toBe(true);
      await exited;
      await closed;
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    },
  );
});
