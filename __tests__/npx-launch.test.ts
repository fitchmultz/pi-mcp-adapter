import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveStdioCommand } from "../connection-stdio.ts";
import { resolveNpxBinary } from "../npx-resolver.ts";
import { McpServerManager } from "../server-manager.ts";
import { terminateChildProcess } from "../utils.ts";

const serverFixture = new URL("./fixtures/tools-only-server.mjs", import.meta.url).href;
const pkg = "pi-audit-test-bin";

function fixtureRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "npx-launch-")));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function packageEntry(prefix: string, version: string, body: string): string {
  const packageDir = join(prefix, "node_modules", pkg);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: pkg, version, bin: "cli.mjs" }),
  );
  const cli = join(packageDir, "cli.mjs");
  writeFileSync(cli, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  writeBin(prefix, pkg, cli);
  return cli;
}

function writeBin(prefix: string, bin: string, target: string): void {
  const binDir = join(prefix, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(target, join(binDir, bin));
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  return execFileSync(command, args, { cwd, env, encoding: "utf8" }).trim();
}

// npm's Unix .bin symlinks and POSIX process groups are exercised on the actual host.
describe.runIf(process.platform !== "win32")("npm launch boundary", () => {
  it.each([
    [pkg, "--"],
    ["--", pkg, "--"],
    [pkg, "--", "--flag"],
  ])("forwards the same argv as native npx: %j %j %j", async (...args: string[]) => {
    const root = fixtureRoot();
    const cwd = join(root, "project", "nested");
    mkdirSync(cwd, { recursive: true });
    packageEntry(dirname(cwd), "1.0.0", "console.log(JSON.stringify(process.argv.slice(2)));");
    const env = {
      ...process.env,
      npm_config_cache: join(root, "cache"),
      npm_config_offline: "true",
    };
    const direct = await resolveNpxBinary("npx", args, undefined, { cwd, env });
    assert(direct !== null && direct.nodeArgs !== null);
    const native = run("npx", args, cwd, env);
    expect(native).toBe(JSON.stringify(args.slice(args.indexOf(pkg) + 1)));
    expect(
      run(process.execPath, [...direct.nodeArgs, direct.binPath, ...direct.extraArgs], cwd, env),
    ).toBe(native);
  });

  it.each(["npm", "npx"])(
    "lets %s use PATH when the installed package has no shim",
    async (command) => {
      const cwd = fixtureRoot();
      const bin = `${pkg}-command`;
      const packageDir = join(cwd, "node_modules", pkg);
      const pathBin = join(cwd, "path-bin");
      mkdirSync(packageDir, { recursive: true });
      mkdirSync(pathBin);
      writeFileSync(join(cwd, "package.json"), "{}");
      writeFileSync(
        join(packageDir, "package.json"),
        JSON.stringify({ name: pkg, version: "1.0.0", bin: { [bin]: "cli.mjs" } }),
      );
      writeFileSync(
        join(packageDir, "cli.mjs"),
        "#!/usr/bin/env node\nconsole.log('manifest');\n",
        {
          mode: 0o755,
        },
      );
      writeFileSync(join(pathBin, bin), "#!/bin/sh\nprintf 'PATH: %s\\n' \"$1\"\n", {
        mode: 0o755,
      });
      const env = {
        ...process.env,
        PATH: [pathBin, process.env["PATH"]].join(delimiter),
        npm_config_cache: join(cwd, "cache"),
        npm_config_offline: "true",
      };
      const args = [
        ...(command === "npm" ? ["exec"] : []),
        "--package",
        pkg,
        "--",
        bin,
        "argument",
      ];
      const native = run(command, args, cwd, env);
      expect(native).toBe("PATH: argument");
      const launch = await resolveStdioCommand(command, args, {
        name: pkg,
        signal: undefined,
        cwd,
        env,
      });
      expect(run(launch.command, launch.args, cwd, env)).toBe(native);
      expect(launch).toEqual({ command, args });
    },
  );

  it("uses configured/default cwd and env, prefers installed packages, and preserves sibling CLIs at the stdio boundary", async () => {
    const root = fixtureRoot();
    const project = join(root, "project");
    const cwd = join(project, "a", "b");
    const cache = join(root, "config-cache");
    const conflictingCache = join(root, "inherited-cache");
    const cachedPrefix = join(cache, "_npx", "cached");
    const seen = join(root, "launches");
    mkdirSync(cwd, { recursive: true });
    writeBin(project, "audit-cwd-helper", process.execPath);
    writeBin(cachedPrefix, "audit-package-helper", process.execPath);
    const decoy = join(root, "decoy-helper.sh");
    writeFileSync(decoy, "#!/bin/sh\nprintf 99\n", { mode: 0o755 });
    writeBin(join(cache, "_npx"), "audit-cwd-helper", decoy);
    writeBin(project, "audit-install-helper", decoy);
    writeBin(cachedPrefix, "audit-install-helper", process.execPath);
    const body = (source: string, helpers: string[]) => `
      import { execFileSync } from 'node:child_process';
      import { appendFileSync } from 'node:fs';
      const helpers = ${JSON.stringify(helpers)}.map(name => execFileSync(name, ['-p', '42'], {encoding:'utf8'}).trim());
      appendFileSync(process.env.AUDIT_LAUNCHES, JSON.stringify([${JSON.stringify(source)}, process.cwd(), helpers]) + '\\n');
      await import(${JSON.stringify(serverFixture)});
    `;
    packageEntry(project, "1.0.0", body("local", ["audit-cwd-helper"]));
    packageEntry(
      cachedPrefix,
      "2.0.0",
      body("configured cache", [
        "audit-cwd-helper",
        "audit-package-helper",
        "audit-install-helper",
      ]),
    );
    packageEntry(
      join(conflictingCache, "_npx", "wrong"),
      "3.0.0",
      "throw Error('wrong npm cache');",
    );
    vi.stubEnv("NPM_CONFIG_CACHE", conflictingCache);
    const env = { NPM_CONFIG_CACHE: cache, AUDIT_LAUNCHES: seen };
    const manager = new McpServerManager(cwd);
    try {
      // Prime the adapter's persistent resolution before exercising the project.
      assert((await resolveNpxBinary("npx", ["-y", pkg], undefined, { cwd: root, env })) !== null);
      await manager.connect("local", { command: "npx", args: ["-y", pkg], env });
      rmSync(join(project, "node_modules", ".bin", pkg));
      rmSync(join(project, "node_modules", pkg), { recursive: true });
      await manager.connect("cached", { command: "npx", args: ["-y", pkg], cwd, env });
      expect(
        readFileSync(seen, "utf8")
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([
        ["local", cwd, ["42"]],
        ["configured cache", cwd, ["42", "42", "42"]],
      ]);
    } finally {
      await manager.closeAll();
    }
  });

  it("does not reuse a binary across changed project .npmrc, per-server npm caches or unresolved local versions", async () => {
    const root = fixtureRoot();
    const cwdA = join(root, "project-a");
    const cwdB = join(root, "project-b");
    const cacheA = join(root, "cache-a");
    const cacheB = join(root, "cache-b");
    const a = packageEntry(join(cacheA, "_npx", "fixture"), "2.0.0", "");
    const b = packageEntry(join(cacheB, "_npx", "fixture"), "2.0.0", "");
    for (const [cwd, cache] of [
      [cwdA, cacheA],
      [cwdB, cacheB],
    ] as const) {
      mkdirSync(cwd);
      writeFileSync(join(cwd, "package.json"), "{}");
      writeFileSync(join(cwd, ".npmrc"), `cache=${cache}\n`);
    }
    const args = ["-y", `${pkg}@2.0.0`];
    const find = (cwd: string, env?: NodeJS.ProcessEnv) =>
      resolveNpxBinary("npx", args, undefined, { cwd, env });
    const env = { PATH: process.env["PATH"], HOME: root };
    await expect(find(cwdA, env)).resolves.toMatchObject({ binPath: a });
    await expect(find(cwdB, env)).resolves.toMatchObject({ binPath: b });
    writeFileSync(join(cwdA, ".npmrc"), `cache=${cacheB}\n`);
    await expect(find(cwdA, env)).resolves.toMatchObject({ binPath: b });
    await expect(find(cwdA, { ...env, npm_config_cache: cacheA })).resolves.toMatchObject({
      binPath: a,
    });
    const local = packageEntry(cwdA, "1.0.0", "");
    await expect(find(cwdA, env)).resolves.toBeNull();
    await expect(
      resolveNpxBinary("npx", ["-y", `${pkg}@1.0.0`], undefined, { cwd: cwdA, env }),
    ).resolves.toMatchObject({ binPath: local });
  });

  it.each([false, true])("reads npm config and populates a cache miss: %s", async (miss) => {
    const root = fixtureRoot();
    const cache = join(root, "cache");
    const install = join(cache, "_npx", "fixture");
    const seed = miss ? join(root, "seed") : install;
    packageEntry(seed, "1.0.0", "");
    const shim = join(seed, "node_modules", ".bin", pkg);
    rmSync(shim);
    symlinkSync(`../${pkg}/cli.mjs`, shim);
    mkdirSync(join(cache, "_npx"), { recursive: true });
    const receipt = join(root, "npm-commands");
    const program = join(root, "npm");
    writeFileSync(
      program,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(receipt)}, args[0] + '\\n');
if (args.join(' ') === 'config get cache') {
  console.log(${JSON.stringify(cache)});
} else if (args[0] === 'exec' && args[args.indexOf('--package') + 1] === ${JSON.stringify(pkg)}) {
  fs.renameSync(${JSON.stringify(seed)}, ${JSON.stringify(install)});
} else {
  process.exitCode = 1;
}
`,
      { mode: 0o755 },
    );
    const result = await resolveNpxBinary(
      program,
      ["exec", "--package", pkg, "--", pkg],
      undefined,
      {
        cwd: root,
        env: { PATH: process.env["PATH"], HOME: root },
      },
    );
    expect(result?.binPath).toBe(join(install, "node_modules", pkg, "cli.mjs"));
    expect(readFileSync(receipt, "utf8")).toBe(miss ? "config\nexec\n" : "config\n");
  });

  it.each([
    "directory",
    "non-executable",
    "outside-target",
    "foreign-shim",
    "missing-target",
    "directories.bin",
    "no-bin",
  ])("delegates an installed %s without running a population command", async (damage) => {
    const root = fixtureRoot();
    const cache = join(root, "cache");
    const prefix = join(cache, "_npx", "fixture");
    const cli = packageEntry(prefix, "1.0.0", "");
    const shim = join(prefix, "node_modules", ".bin", pkg);
    const manifest = join(dirname(cli), "package.json");
    const outside = join(root, "foreign.mjs");
    writeFileSync(outside, "", { mode: 0o755 });
    if (damage === "foreign-shim") {
      rmSync(shim);
      symlinkSync(outside, shim);
    } else if (damage === "directories.bin" || damage === "no-bin") {
      writeFileSync(
        manifest,
        JSON.stringify({
          name: pkg,
          ...(damage === "directories.bin"
            ? { directories: { bin: "tools" }, bin: "cli.mjs" }
            : {}),
        }),
      );
    } else {
      rmSync(cli);
      if (damage === "directory") {
        mkdirSync(cli);
      } else if (damage === "outside-target") {
        symlinkSync(outside, cli);
      } else if (damage === "non-executable") {
        writeFileSync(join(dirname(cli), "cli"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
        rmSync(shim);
        symlinkSync(join(dirname(cli), "cli"), shim);
        writeFileSync(manifest, JSON.stringify({ name: pkg, bin: "cli" }));
      }
    }
    const marker = join(root, "npm-ran");
    writeFileSync(join(root, "npm"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    const resolve = (cwd: string) =>
      resolveNpxBinary(join(root, "npm"), ["exec", "--package", pkg, "--", pkg], undefined, {
        cwd,
        env: { ...process.env, NPM_CONFIG_CACHE: cache },
      });
    await expect(resolve(root)).resolves.toBeNull();
    await expect(resolve(prefix)).resolves.toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it("escalates against the group after its leader exits and a grandchild holds the pipes", async () => {
    const { program, ready, stopped } = npmTree();
    const parent = spawn(program, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(parent, "close");
    try {
      await expect.poll(() => existsSync(ready)).toBe(true);
      terminateChildProcess(parent, true);
      await expect(closed).resolves.toEqual([null, "SIGTERM"]);
      expect(readFileSync(stopped, "utf8")).toBe("TERM");
    } finally {
      killGroup(parent.pid);
    }
  }, 7000);

  it.each(["npm config", "npm population"])(
    "kills a resistant grandchild after cancelling %s",
    async (phase) => {
      const { root, program, ready, stopped } = npmTree();
      const env =
        phase === "npm config"
          ? { PATH: process.env["PATH"] }
          : { PATH: process.env["PATH"], npm_config_cache: join(root, "empty") };
      const controller = new AbortController();
      const settled = resolveNpxBinary(
        program,
        ["exec", "--package", pkg, "--", pkg],
        controller.signal,
        { cwd: root, env },
      ).catch((error: unknown) => error);
      try {
        await expect.poll(() => existsSync(ready)).toBe(true);
        controller.abort(new Error("cancel npm wrapper"));
        expect(await settled).toMatchObject({ message: "cancel npm wrapper" });
        await expect.poll(() => existsSync(stopped)).toBe(true);
        // A grandchild reparented to PID 1 may be a zombie briefly.
        const pid = Number(readFileSync(ready, "utf8"));
        await expect.poll(() => isRunning(pid), { timeout: 3500 }).toBe(false);
      } finally {
        controller.abort();
        await settled;
        killRecordedChild(ready);
      }
    },
    7000,
  );
});

function npmTree() {
  const root = fixtureRoot();
  const ready = join(root, "ready");
  const stopped = join(root, "stopped");
  const childCode = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(stopped)}, 'TERM'));
    fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const program = join(root, "npm");
  writeFileSync(
    program,
    `#!${process.execPath}\nrequire('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'inherit' });\n`,
    { mode: 0o755 },
  );
  return { root, program, ready, stopped };
}

function killRecordedChild(ready: string): void {
  if (existsSync(ready)) {
    const pid = Number(readFileSync(ready, "utf8"));
    if (isRunning(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
}

function killGroup(pid: number | undefined): void {
  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already reaped.
    }
  }
}

function isRunning(pid: number): boolean {
  try {
    return !run("ps", ["-p", String(pid), "-o", "stat="], process.cwd(), process.env).startsWith(
      "Z",
    );
  } catch {
    return false;
  }
}
