import assert from "node:assert/strict";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { accessSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { fixtureRoot, mockPlatform } from "./fixtures/stdio-test-support.ts";

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.doUnmock("node:os");
  vi.doUnmock("node:fs");
  vi.doUnmock("cross-spawn");
  vi.unstubAllEnvs();
});

function npmFixture() {
  const root = fixtureRoot();
  const cache = join(root, "npm-cache");
  const dir = join(root, "agent", "fitch-mcp-adapter");
  vi.stubEnv("PI_CODING_AGENT_DIR", dirname(dir));
  const cwd = root;
  const env = { ...process.env, npm_config_cache: cache };
  const args = ["-y", "demo-pkg"];
  const key = JSON.stringify([cwd, cache, "npx", ...args]);
  const file = join(dir, "mcp-npx-cache.json");
  const install = (id: string) => {
    const packageDir = join(cache, "_npx", id, "node_modules", "demo-pkg");
    mkdirSync(packageDir, { recursive: true });
    const resolvedBin = join(packageDir, "cli.js");
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "demo-pkg", bin: "cli.js" }),
    );
    writeFileSync(resolvedBin, "#!/usr/bin/env node\n");
    return { packageDir, resolvedBin, resolvedAt: Date.now() };
  };
  return { root, dir, file, key, args, options: { cwd, env }, install };
}

it("ignores non-finite, negative, and future npx cache timestamps", async () => {
  const { dir, file, key, args, options, install } = npmFixture();
  const { loadCacheEntry } = await import("../../npx-resolution-cache.ts");
  const { resolveNpxBinary } = await import("../../npx-resolver.ts");
  mkdirSync(dir, { recursive: true });
  const old = install("old");
  const write = (timestamp: string) =>
    writeFileSync(
      file,
      JSON.stringify({ version: 2, entries: { [key]: old } }).replace(
        String(old.resolvedAt),
        timestamp,
      ),
    );
  write("1e999");
  expect(loadCacheEntry(key)).toBeUndefined();
  write("-1");
  expect(loadCacheEntry(key)).toBeUndefined();
  // A future timestamp would otherwise pin this older npm installation.
  const fresh = install("fresh");
  const { utimesSync } = await import("node:fs");
  utimesSync(join(old.packageDir, "..", ".."), new Date(0), new Date(0));
  write(String(Date.now() + 3600_000));
  await expect(resolveNpxBinary("npx", args, undefined, options)).resolves.toMatchObject({
    binPath: fresh.resolvedBin,
  });
});

it("prunes stale, malformed, and future npx cache entries without dropping fresh ones", async () => {
  const { dir, file, key, args, options, install } = npmFixture();
  const fresh = install("fixture");
  const stale = { ...fresh, resolvedAt: Date.now() - 25 * 3600_000 };
  const future = { ...fresh, resolvedAt: Date.now() + 3600_000 };
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ version: 2, entries: { fresh, stale, future, bad: { resolvedAt: 0 } } }),
  );
  const { resolveNpxBinary } = await import("../../npx-resolver.ts");
  await expect(resolveNpxBinary("npx", args, undefined, options)).resolves.toMatchObject({
    binPath: fresh.resolvedBin,
  });
  const { loadCacheEntry } = await import("../../npx-resolution-cache.ts");
  expect(loadCacheEntry("fresh")).toEqual(fresh);
  const saved = loadCacheEntry(key);
  expect(saved).toMatchObject({ resolvedBin: fresh.resolvedBin });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    version: 2,
    entries: { fresh, [key]: saved },
  });
});

it("shares npm exec across waiters and only the last cancellation kills it", async () => {
  const { args, options, install } = npmFixture();
  const signalChild = vi.fn<() => void>();
  const startNpm = vi.fn<() => ChildProcess>(() => {
    const child = new ChildProcess();
    vi.spyOn(child, "kill").mockImplementation(() => {
      signalChild();
      queueMicrotask(() => child.emit("close", null, "SIGTERM"));
      return true;
    });
    return child;
  });
  vi.doMock("cross-spawn", () => ({ spawn: startNpm }));
  const { resolveNpxBinary } = await import("../../npx-resolver.ts");
  const first = new AbortController();
  const second = new AbortController();
  const load = (controller: AbortController) =>
    resolveNpxBinary("npx", args, controller.signal, options).catch((error: unknown) => error);
  const a = load(first);
  const b = load(second);
  await setImmediate();
  try {
    expect(startNpm).toHaveBeenCalledOnce();
    first.abort(new Error("left"));
    expect(await a).toMatchObject({ message: "left" });
    expect(signalChild).not.toHaveBeenCalled();
    second.abort(new Error("last"));
    expect(await b).toMatchObject({ message: "last" });
    expect(signalChild).toHaveBeenCalledTimes(1);

    const survivor = new AbortController();
    const other = new AbortController();
    const fresh = load(survivor);
    const cancelled = load(other);
    await setImmediate();
    const replacement: unknown = startNpm.mock.results[1]?.value;
    assert(replacement instanceof ChildProcess);
    expect(startNpm).toHaveBeenCalledTimes(2);
    other.abort(new Error("cancelled"));
    expect(await cancelled).toMatchObject({ message: "cancelled" });
    expect(signalChild).toHaveBeenCalledTimes(1);
    const entry = install("fixture");
    replacement.emit("close", 0, null);
    expect(await fresh).toMatchObject({ binPath: entry.resolvedBin });
  } finally {
    first.abort();
    second.abort();
    for (const { value } of startNpm.mock.results) {
      if (value instanceof ChildProcess) {
        value.emit("close", 0, null);
      }
    }
  }
});

it("isolates concurrent npm exec calls with different registry environments", async () => {
  const { args, options, install, key } = npmFixture();
  const denied = "https://registry-denied.example.test";
  const allowed = "https://registry-allowed.example.test";
  const deniedChild = new ChildProcess();
  const allowedChild = new ChildProcess();
  const startNpm = vi.fn<
    (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ChildProcess
  >((_, __, { env }) => {
    return env["npm_config_registry"] === denied ? deniedChild : allowedChild;
  });
  vi.doMock("cross-spawn", () => ({ spawn: startNpm }));
  const { resolveNpxBinary } = await import("../../npx-resolver.ts");
  const lookup = (registry: string) =>
    resolveNpxBinary("npx", args, undefined, {
      ...options,
      env: { ...options.env, npm_config_registry: registry },
    });
  const deniedLookup = lookup(denied);
  const allowedLookup = lookup(allowed);
  try {
    await setImmediate();
    expect(
      startNpm.mock.calls.map(([command, [action], { env }]) => [
        command,
        action,
        env["npm_config_registry"],
      ]),
    ).toEqual([
      ["npm", "exec", denied],
      ["npm", "exec", allowed],
    ]);
    deniedChild.emit("close", 1, null);
    await expect(deniedLookup).resolves.toBeNull();
    const entry = install("fixture");
    allowedChild.emit("close", 0, null);
    await expect(allowedLookup).resolves.toMatchObject({ binPath: entry.resolvedBin });
    const { loadCacheEntry } = await import("../../npx-resolution-cache.ts");
    expect(loadCacheEntry(key)).toMatchObject({ resolvedBin: entry.resolvedBin });
  } finally {
    deniedChild.emit("close", 1, null);
    allowedChild.emit("close", 1, null);
  }
});

function failedNpmChild(): ChildProcess {
  const child = new ChildProcess();
  queueMicrotask(() => child.emit("close", 1, null));
  return child;
}

it
  .skipIf(process.platform === "win32")
  .each(["directory", "non-executable", "executable"] as const)(
  "validates a sibling npm that is %s",
  async (kind) => {
    mockPlatform("darwin");
    const { options, args } = npmFixture();
    const sibling = join(options.cwd, "npm");
    if (kind === "directory") {
      mkdirSync(sibling);
    } else {
      writeFileSync(sibling, "#!/bin/sh\n", { mode: kind === "executable" ? 0o700 : 0o600 });
    }
    const startNpm = vi.fn<(command: string) => ChildProcess>(failedNpmChild);
    vi.doMock("cross-spawn", () => ({ spawn: startNpm }));
    const { resolveNpxBinary } = await import("../../npx-resolver.ts");
    await expect(
      resolveNpxBinary(join(options.cwd, "npx"), args, undefined, options),
    ).resolves.toBeNull();
    expect(startNpm).toHaveBeenCalledExactlyOnceWith(
      kind === "executable" ? sibling : "npm",
      expect.arrayContaining(["exec"]),
      expect.any(Object),
    );
  },
);

it("requires readable sibling npm command files on Windows", async () => {
  mockPlatform("win32");
  const { options, args } = npmFixture();
  const sibling = join(options.cwd, "npm.cmd");
  writeFileSync(sibling, "@echo off\r\n");
  let readable = false;
  const access = vi.fn<typeof accessSync>((path, mode) => {
    if (path === sibling && !readable) {
      throw new Error("Access denied");
    }
    accessSync(path, mode);
  });
  const startNpm = vi.fn<(command: string) => ChildProcess>(failedNpmChild);
  vi.doMock(import("node:fs"), async (original) => ({
    ...(await original()),
    accessSync: access,
  }));
  vi.doMock("cross-spawn", () => ({ spawn: startNpm }));
  const { resolveNpxBinary } = await import("../../npx-resolver.ts");
  const command = join(options.cwd, "npx.cmd");
  await resolveNpxBinary(command, args, undefined, options);
  readable = true;
  await resolveNpxBinary(command, args, undefined, options);
  expect(startNpm.mock.calls.map(([executable]) => executable)).toEqual(["npm", sibling]);
});

it.skipIf(process.platform === "win32")(
  "terminates active detached npm children when the actual host exits",
  async () => {
    const { root, options } = npmFixture();
    const ready = join(root, "npm.pid");
    const npm = join(root, "npm");
    writeFileSync(
      npm,
      `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nrequire("node:fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );
    const resolver = pathToFileURL(resolve("npx-resolver.ts")).href;
    const code = `
    import { existsSync } from "node:fs";
    import { resolveNpxBinary } from ${JSON.stringify(resolver)};
    void resolveNpxBinary(${JSON.stringify(npm)}, ["exec", "--package", "demo-pkg", "--", "demo-pkg"], undefined, { cwd: ${JSON.stringify(root)} });
    setInterval(() => {
      if (existsSync(${JSON.stringify(ready)})) process.exit(0);
    }, 10);
  `;
    const host = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: options.env,
      stdio: "ignore",
    });
    const closed = once(host, "close");
    onTestFinished(async () => {
      host.kill("SIGKILL");
      await closed;
      if (existsSync(ready)) {
        try {
          process.kill(-Number(readFileSync(ready, "utf8")), "SIGKILL");
        } catch {
          // Already reaped.
        }
      }
    });
    await expect(once(host, "close", { signal: AbortSignal.timeout(4000) })).resolves.toEqual([
      0,
      null,
    ]);
    const pid = readFileSync(ready, "utf8");
    await expect
      .poll(() => {
        const status = spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" });
        return status.status === 0 && !status.stdout.trim().startsWith("Z");
      })
      .toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "creates the adapter npx cache directory privately under a permissive umask",
  async () => {
    const { dir, file, args, options, install } = npmFixture();
    install("fixture");
    const { statSync } = await import("node:fs");
    const { resolveNpxBinary } = await import("../../npx-resolver.ts");
    const umask = process.umask(0);
    try {
      await expect(resolveNpxBinary("npx", args, undefined, options)).resolves.not.toBeNull();
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  },
);

it.each(["darwin", "win32"] as const)(
  "classifies executable case correctly on %s",
  async (platform) => {
    mockPlatform(platform);
    const { classifyNpxCommand } = await import("../../npx-invocation.ts");
    expect(classifyNpxCommand("/Tools/NPX")).toBe(platform === "win32" ? "npx" : null);
    expect(classifyNpxCommand("NPM.CMD")).toBe(platform === "win32" ? "npm" : null);
    expect(classifyNpxCommand("/Tools/npx")).toBe("npx");
    expect(classifyNpxCommand("npm.cmd")).toBe("npm");
  },
);
