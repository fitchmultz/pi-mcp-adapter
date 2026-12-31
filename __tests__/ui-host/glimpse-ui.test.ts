import type * as NodeChildProcess from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const platform = vi.fn<() => NodeJS.Platform>(() => "darwin");
  const execFileAsync =
    vi.fn<
      (
        file: string,
        args: readonly string[],
        options: { encoding: string; timeout: number },
      ) => Promise<{ stdout: string; stderr: string }>
    >();
  const execFile = Object.assign(vi.fn<(...args: unknown[]) => void>(), {
    [Symbol.for("nodejs.util.promisify.custom")]: execFileAsync,
  });
  return { platform, execFile, execFileAsync };
});

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOs>()),
  platform: mocks.platform,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeChildProcess>()),
  execFile: mocks.execFile,
}));

async function loadFreshGlimpseUi() {
  vi.resetModules();
  return import("../../glimpse-ui.ts");
}

afterEach(() => {
  vi.unstubAllEnvs();
  mocks.platform.mockReset().mockReturnValue("darwin");
  mocks.execFile.mockReset();
  mocks.execFileAsync.mockReset();
});

describe("glimpse-ui async availability detection", () => {
  it("opens with the document and can close even when the WebView never announces readiness", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-glimpse-open-"));
    try {
      const binary = join(dir, "glimpse");
      await writeFile(binary, "");
      await writeFile(
        join(dir, "glimpse.mjs"),
        `import { EventEmitter } from "node:events";
         export function open(html) {
           if (html !== "<main>App</main>") throw new Error("Missing initial HTML");
           return Object.assign(new EventEmitter(), { close() { this.emit("closed"); } });
         }`,
      );
      vi.stubEnv("GLIMPSE_BINARY", binary);
      const { openGlimpseWindow } = await loadFreshGlimpseUi();
      const onClosed = vi.fn<() => void>();
      const window = await openGlimpseWindow("<main>App</main>", { title: "App", onClosed });
      window.close();
      expect(onClosed).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("short-circuits to false on non-darwin platforms without probing npm", async () => {
    mocks.platform.mockReturnValue("linux");
    const { isGlimpseAvailable } = await loadFreshGlimpseUi();

    await expect(isGlimpseAvailable()).resolves.toBe(false);
    expect(mocks.execFileAsync).not.toHaveBeenCalled();
  });

  it("does not permanently cache missing probes, coalesces concurrent probes, caches hits, and re-checks after removal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-glimpse-probe-"));
    try {
      const globalRoot = join(dir, "global-node-modules");
      await mkdir(globalRoot, { recursive: true });
      vi.stubEnv("PI_CODING_AGENT_DIR", dir);
      vi.stubEnv("GLIMPSE_BINARY", "");
      mocks.execFileAsync.mockResolvedValue({ stdout: `${globalRoot}\n`, stderr: "" });
      const { isGlimpseAvailable } = await loadFreshGlimpseUi();

      // Coalesce concurrent negative probes into one single-flight npm root -g call.
      const probeStarted = Promise.withResolvers<undefined>();
      const probe = Promise.withResolvers<{ stdout: string; stderr: string }>();
      mocks.execFileAsync.mockImplementationOnce(() => {
        probeStarted.resolve(undefined);
        return probe.promise;
      });
      const inflight = Promise.all([isGlimpseAvailable(), isGlimpseAvailable()]);
      await probeStarted.promise;
      probe.resolve({ stdout: `${globalRoot}\n`, stderr: "" });
      await expect(inflight).resolves.toEqual([false, false]);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

      // The cached npm root is still checked for the binary on every probe.
      await expect(isGlimpseAvailable()).resolves.toBe(false);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

      // Installing glimpseui under the global root is picked up and then positively cached.
      const globalBinary = join(globalRoot, "glimpseui", "src", "glimpse");
      await mkdir(join(globalRoot, "glimpseui", "src"), { recursive: true });
      await writeFile(globalBinary, "#!/bin/sh\nexit 0\n");
      await expect(isGlimpseAvailable()).resolves.toBe(true);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

      await expect(isGlimpseAvailable()).resolves.toBe(true);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

      // Removing the cached binary invalidates the positive cache; GLIMPSE_BINARY override is then picked up.
      await rm(globalBinary);
      await expect(isGlimpseAvailable()).resolves.toBe(false);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

      const overrideBinary = join(dir, "glimpse-override");
      await writeFile(overrideBinary, "#!/bin/sh\nexit 0\n");
      vi.stubEnv("GLIMPSE_BINARY", overrideBinary);
      await expect(isGlimpseAvailable()).resolves.toBe(true);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
