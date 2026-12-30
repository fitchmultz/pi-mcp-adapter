import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ChildProcess, spawn as spawnNodeProcess } from "node:child_process";
import type * as childProcess from "node:child_process";
import { PassThrough } from "node:stream";

describe("npx-resolver", () => {
  const originalHome = process.env["HOME"];
  const originalAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const originalNpmCache = process.env["NPM_CONFIG_CACHE"];

  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("cross-spawn");
    vi.stubEnv("npm_config_cache", undefined);
  });

  afterEach(() => {
    vi.doUnmock("node:os");
    vi.doUnmock("node:fs");
    vi.doUnmock("node:child_process");
    vi.unstubAllEnvs();
    process.env["HOME"] = originalHome;
    if (originalAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = originalAgentDir;
    }
    if (originalNpmCache === undefined) {
      delete process.env["NPM_CONFIG_CACHE"];
    } else {
      process.env["NPM_CONFIG_CACHE"] = originalNpmCache;
    }
  });

  it("writes mcp-npx-cache.json to the owned root under PI_CODING_AGENT_DIR", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["NPM_CONFIG_CACHE"] = npmCache;

    writeCachedPackage(npmCache, "demo-pkg");

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "demo-pkg"]);

    expect(result).not.toBeNull();
    expect(existsSync(join(agentDir, "fitch-mcp-adapter", "mcp-npx-cache.json"))).toBe(true);
    expect(existsSync(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp-npx-cache.json"))).toBe(
      false,
    );
  });

  it("uses async cross-spawn to read npm's cache directory without sync blocking", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["NPM_CONFIG_CACHE"];

    const binPath = writeCachedPackage(npmCache, "demo-pkg");
    const spawn = vi.fn<() => ChildProcess>(() => fakeStdoutChild(`${npmCache}\n`));
    const spawnSync = vi.fn<() => void>();
    vi.doMock("cross-spawn", () => ({ spawn, spawnSync }));

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "demo-pkg"]);

    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledWith("npm", ["config", "get", "cache"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: process.platform !== "win32",
      cwd: process.cwd(),
      env: process.env,
    });
    expect(result?.binPath).toBe(binPath);
  });

  it.each([
    { shebang: "#!/usr/bin/env node", nodeArgs: [] },
    { shebang: "#!/usr/bin/node --enable-source-maps", nodeArgs: ["--enable-source-maps"] },
    { shebang: "#!/usr/bin/env bun", nodeArgs: null },
    { shebang: '#!/usr/bin/env -S node --require "./register hooks.cjs"', nodeArgs: null },
  ])(
    "rechecks the cached Windows CLI after replacement with $shebang",
    async ({ shebang, nodeArgs }) => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-windows-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
      process.env["NPM_CONFIG_CACHE"] = root;

      const entry = writeCachedPackage(root, "demo-pkg");
      writeFileSync(entry, "#!/usr/bin/env -S node --require ./register.cjs\nconsole.log('ok')\n");
      // Exercise Windows command selection without starting a Windows process.
      vi.doMock(import("node:os"), async (importOriginal) => ({
        ...(await importOriginal()),
        platform: () => "win32",
      }));
      const { resolveStdioCommand } = await import("../connection-stdio.ts");
      const args = ["-y", "demo-pkg", "--stdio"];
      const resolveCommand = () =>
        resolveStdioCommand("npx.cmd", args, { name: "demo", signal: undefined });
      await expect(resolveCommand()).resolves.toMatchObject({
        command: "node",
        args: ["--require", "./register.cjs", entry, "--stdio"],
      });
      const cacheText = readFileSync(
        join(root, "agent", "fitch-mcp-adapter", "mcp-npx-cache.json"),
        "utf8",
      );
      expect(cacheText).not.toContain("nodeArgs");

      writeFileSync(entry, `${shebang}\nconsole.log('ok')\n`);
      await expect(resolveCommand()).resolves.toMatchObject(
        nodeArgs === null
          ? { command: "npx.cmd", args }
          : { command: "node", args: [...nodeArgs, entry, "--stdio"] },
      );
    },
  );

  it.each(["native", "shim"] as const)(
    "refreshes a cached Windows %s launch when npm changes the manifest to a Node CLI",
    async (kind) => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-windows-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
      process.env["NPM_CONFIG_CACHE"] = root;
      const cli = writeCachedPackage(root, "demo-pkg");
      const packageDir = dirname(dirname(cli));
      const bin = kind === "native" ? "bin/demo.EXE" : "bin/demo";
      const entry = join(packageDir, bin);
      writeFileSync(entry, kind === "native" ? "MZ" : "#!/usr/bin/env bun\n");
      const manifest = (relativePath: string) =>
        writeFileSync(
          join(packageDir, "package.json"),
          JSON.stringify({ name: "demo-pkg", version: "1.0.0", bin: relativePath }),
        );
      manifest(bin);

      vi.doMock(import("node:os"), async (importOriginal) => ({
        ...(await importOriginal()),
        platform: () => "win32",
      }));
      const { resolveStdioCommand } = await import("../connection-stdio.ts");
      const resolveCommand = () =>
        resolveStdioCommand("npx.cmd", ["-y", "demo-pkg", "--stdio"], {
          name: "demo",
          signal: undefined,
        });
      const first =
        kind === "native"
          ? { command: entry, args: ["--stdio"] }
          : { command: "npx.cmd", args: ["-y", "demo-pkg", "--stdio"] };
      await expect(resolveCommand()).resolves.toMatchObject(first);
      await expect(resolveCommand()).resolves.toMatchObject(first);

      // npm can replace the manifest without removing the old binary or its shim.
      manifest("bin/cli.js");
      const updated = { command: "node", args: [cli, "--stdio"] };
      await expect(resolveCommand()).resolves.toMatchObject(updated);
      await expect(resolveCommand()).resolves.toMatchObject(updated);
    },
  );

  it("uses cross-spawn to populate npm's npx cache on the slow path", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["NPM_CONFIG_CACHE"];

    const spawn = vi.fn<(cmd: string, args: string[]) => ChildProcess>((_cmd, args) => {
      if (args[0] === "config") {
        return fakeStdoutChild(`${npmCache}\n`);
      }
      const proc = new ChildProcess();
      writeCachedPackage(npmCache, "demo-pkg");
      queueMicrotask(() => proc.emit("close", 0, null));
      return proc;
    });
    const spawnSync = vi.fn<() => void>();
    vi.doMock("cross-spawn", () => ({ spawn, spawnSync }));

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "demo-pkg"]);

    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledWith(
      "npm",
      ["exec", "--yes", "--package", "demo-pkg", "--", "node", "-e", "1"],
      {
        stdio: "ignore",
        windowsHide: true,
        detached: process.platform !== "win32",
        cwd: process.cwd(),
        env: process.env,
      },
    );
    expect(result).not.toBeNull();
  });

  it("delegates a Windows command shim whose ownership cannot be proved", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-windows-shim-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
    process.env["NPM_CONFIG_CACHE"] = root;
    const cli = writeCachedPackage(root, "demo-pkg");
    const shimDir = join(dirname(dirname(dirname(cli))), ".bin");
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, "demo-pkg.cmd"), "@some-other-command\r\n");
    vi.doMock(import("node:os"), async (original) => ({
      ...(await original()),
      platform: () => "win32",
    }));
    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    await expect(resolveNpxBinary("npx.cmd", ["-y", "demo-pkg"])).resolves.toBeNull();
  });

  it("cancels Windows npm config through taskkill and closes the inherited stdout pipe", async () => {
    const child = new ChildProcess();
    Object.defineProperty(child, "pid", { value: 321 });
    const pipe = new PassThrough();
    child.stdout = pipe;
    const start = Promise.withResolvers<null>();
    const spawn = vi.fn<() => ChildProcess>(() => {
      start.resolve(null);
      return child;
    });
    const execFile = vi.fn<() => ChildProcess>(() => {
      child.emit("close", null, "SIGTERM");
      return child;
    });
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.doMock("cross-spawn", () => ({ spawn }));
    vi.doMock("node:child_process", async (original) => ({
      ...(await original<typeof childProcess>()),
      execFile,
    }));
    vi.doMock(import("node:os"), async (original) => ({
      ...(await original()),
      platform: () => "win32",
    }));
    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const controller = new AbortController();
    const settled = resolveNpxBinary(
      "npm.cmd",
      ["exec", "--package", "demo-pkg", "--", "demo-pkg"],
      controller.signal,
      { env: {} },
    ).catch((error: unknown) => error);
    await start.promise;
    controller.abort(new Error("stop config"));
    expect(await settled).toMatchObject({ message: "stop config" });
    expect(pipe.destroyed).toBe(true);
    const callback: unknown = expect.any(Function);
    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      String.raw`C:\Windows\System32\taskkill.exe`,
      ["/PID", "321", "/T", "/F"],
      { windowsHide: true },
      callback,
    );
  });

  it.each([
    ["npm", ["exec", "--package", "typescript", "--package", "tsx", "--", "tsx", "server.ts"]],
    ["npx", ["-p", "typescript", "--package=tsx", "tsx", "server.ts"]],
    ["npm", ["exec", "stray-positional", "--package", "typescript", "--", "typescript"]],
    ["npx", ["-y", "file:../typescript"]],
    ["npx", ["-y", "./typescript"]],
    ["npx", ["-y", "../typescript"]],
    ["npx", ["-y", "typescript.tgz"]],
    ["npx", ["-y", "github:owner/typescript"]],
    ["npx", ["-y", "owner/typescript"]],
    ["npm", ["exec", "--package=git+https://example.org/owner/typescript.git", "--", "typescript"]],
    ["npx", ["-y", "typescript@npm:other"]],
    ["npx", ["-y", "https://example.org/typescript.tgz"]],
  ])(
    "delegates invocations outside the supported registry form unchanged: %s %j",
    async (command, args) => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-multi-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
      process.env["NPM_CONFIG_CACHE"] = root;
      writeCachedPackage(root, "typescript");

      const spawn = vi.fn<() => void>();
      vi.doMock("cross-spawn", () => ({ spawn }));
      const { resolveStdioCommand } = await import("../connection-stdio.ts");
      await expect(
        resolveStdioCommand(command, args, { name: "demo", signal: undefined }),
      ).resolves.toEqual({ command, args });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["npm", ["exec", "--package", "typescript", "--", "tsx", "server.ts"]],
    ["npx", ["-p", "typescript", "tsx", "server.ts"]],
  ])("delegates unmatched explicit binaries unchanged: %s %j", async (command, args) => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-bin-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
    process.env["NPM_CONFIG_CACHE"] = root;
    const cli = writeCachedPackage(root, "typescript");
    const manifest = join(dirname(dirname(cli)), "package.json");
    const writeBinMap = (bin: Record<string, string>) => {
      writeFileSync(manifest, JSON.stringify({ name: "typescript", bin }));
    };
    writeBinMap({ tsc: "bin/cli.js" });

    const spawn = vi.fn<() => void>();
    vi.doMock("cross-spawn", () => ({ spawn }));
    const { resolveStdioCommand } = await import("../connection-stdio.ts");
    const resolveCommand = () =>
      resolveStdioCommand(command, args, { name: "demo", signal: undefined, cwd: root });
    await expect(resolveCommand()).resolves.toEqual({ command, args });
    expect(spawn).not.toHaveBeenCalled();

    // A previously cached direct launch must not survive removal of its explicit bin.
    writeBinMap({ tsc: "bin/cli.js", tsx: "bin/cli.js" });
    await expect(resolveCommand()).resolves.toMatchObject({
      command: "node",
      args: [cli, "server.ts"],
    });
    writeBinMap({ tsc: "bin/cli.js" });
    await expect(resolveCommand()).resolves.toEqual({ command, args });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("matches libnpmexec bin rules and leaves ambiguous multi-bin packages to npx", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-multibin-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
    process.env["NPM_CONFIG_CACHE"] = root;

    const cliA = writeCachedPackage(root, "@scope/tool");
    const packageDir = dirname(dirname(cliA));
    const cliB = join(packageDir, "bin", "other.js");
    writeFileSync(cliB, "#!/usr/bin/env node\nconsole.log('other')\n", "utf-8");
    const manifest = join(packageDir, "package.json");
    const writeManifestBin = (bin: Record<string, string>) => {
      writeFileSync(manifest, JSON.stringify({ name: "@scope/tool", version: "1.0.0", bin }));
    };

    const spawn = vi.fn<() => void>();
    vi.doMock("cross-spawn", () => ({ spawn }));
    const { resolveStdioCommand } = await import("../connection-stdio.ts");
    const args = ["-y", "@scope/tool", "--flag"];
    const resolveCommand = () =>
      resolveStdioCommand("npx", args, { name: "demo", signal: undefined });

    // Distinct bins with neither matching the unscoped name (even if "<scope>-<name>" exists):
    // ambiguous per libnpmexec, so the original npx command runs without force-caching —
    // even if a pre-upgrade cache entry previously recorded the decoy binary.
    writeManifestBin({ "scope-tool": "./bin/cli.js", other: "./bin/other.js" });
    const cacheFile = join(root, "agent", "fitch-mcp-adapter", "mcp-npx-cache.json");
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(
      cacheFile,
      JSON.stringify({
        version: 1,
        entries: {
          [JSON.stringify(["npx", ...args])]: {
            resolvedBin: cliA,
            nodeArgs: null,
            packageVersion: "1.0.0",
            packageDir,
            resolvedAt: Date.now(),
          },
        },
      }),
    );
    await expect(resolveCommand()).resolves.toEqual({ command: "npx", args });
    expect(spawn).not.toHaveBeenCalled();

    // Multiple bins targeting the same normalized file resolve to that file.
    writeManifestBin({ alpha: "./bin/cli.js", beta: "bin/cli.js" });
    await expect(resolveCommand()).resolves.toMatchObject({
      command: "node",
      args: [cliA, "--flag"],
    });

    // Distinct bins with one matching the unscoped package name pick that exact entry.
    rmSync(join(root, "agent"), { recursive: true, force: true });
    writeManifestBin({ other: "./bin/cli.js", tool: "./bin/other.js" });
    await expect(resolveCommand()).resolves.toMatchObject({
      command: "node",
      args: [cliB, "--flag"],
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "ENOENT", "ENOTDIR"])(
    "tolerates an _npx directory scan failing with %s",
    async (code) => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-io-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const npmCache = realpathSync(root);
      process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
      process.env["NPM_CONFIG_CACHE"] = npmCache;
      vi.doMock(import("node:fs"), async (original) => {
        const fs = await original();
        return {
          ...fs,
          readdirSync() {
            throw Object.assign(new Error("cache unavailable"), { code });
          },
        };
      });
      const spawn = vi.fn<() => ChildProcess>(() => {
        const proc = new ChildProcess();
        queueMicrotask(() => proc.emit("close", 1, null));
        return proc;
      });
      vi.doMock("cross-spawn", () => ({ spawn }));
      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      await expect(resolveNpxBinary("npx", ["-y", "missing"])).resolves.toBeNull();
      expect(spawn).toHaveBeenCalledTimes(code === "ENOENT" ? 1 : 0);
    },
  );

  it("launches from npm's cache when the adapter cache parent is a regular file", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-file-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    process.env["PI_CODING_AGENT_DIR"] = join(root, "not-a-directory");
    process.env["NPM_CONFIG_CACHE"] = root;
    writeFileSync(process.env["PI_CODING_AGENT_DIR"], "leave intact");
    const binPath = writeCachedPackage(root, "demo-pkg");
    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    await expect(resolveNpxBinary("npx", ["-y", "demo-pkg"])).resolves.toMatchObject({ binPath });
    expect(readFileSync(process.env["PI_CODING_AGENT_DIR"], "utf8")).toBe("leave intact");
  });

  it("preserves npx separators for wrapper package arguments", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["NPM_CONFIG_CACHE"] = npmCache;

    writeCachedPackage(npmCache, "dotenv-cli");

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", [
      "--yes",
      "dotenv-cli",
      "--",
      "npx",
      "--yes",
      "@upstash/context7-mcp",
    ]);

    expect(result?.extraArgs).toEqual(["--", "npx", "--yes", "@upstash/context7-mcp"]);
  });

  it("does not add separators to npx invocations that did not include one", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["NPM_CONFIG_CACHE"] = npmCache;

    writeCachedPackage(npmCache, "dotenv-cli");

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", [
      "--yes",
      "dotenv-cli",
      "github-mcp-server",
      "stdio",
    ]);

    expect(result?.extraArgs).toEqual(["github-mcp-server", "stdio"]);
  });

  it("honors exact scoped package versions when a newer cache directory contains the wrong version", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["NPM_CONFIG_CACHE"] = npmCache;

    const correctBin = writeCachedPackage(npmCache, "@scope/pkg", "2.0.0", "correct");
    writeCachedPackage(npmCache, "@scope/pkg", "1.0.0", "old");
    const newer = new Date(Date.now() + 10_000);
    utimesSync(join(npmCache, "_npx", "old"), newer, newer);

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "@scope/pkg@2.0.0"]);

    expect(result?.binPath).toBe(correctBin);
  });

  it("honors exact unscoped package versions when a newer cache directory contains the wrong version", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["NPM_CONFIG_CACHE"] = npmCache;

    const correctBin = writeCachedPackage(npmCache, "plainpkg", "2.0.0", "correct");
    writeCachedPackage(npmCache, "plainpkg", "1.0.0", "old");
    const newer = new Date(Date.now() + 10_000);
    utimesSync(join(npmCache, "_npx", "old"), newer, newer);

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "plainpkg@2.0.0"]);

    expect(result?.binPath).toBe(correctBin);
  });

  it.each(["plainpkg@v2.0.0", "plainpkg@=2.0.0"])(
    "honors npm exact version spelling %s",
    async (packageSpec) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
      const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
      const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

      process.env["HOME"] = home;
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      process.env["NPM_CONFIG_CACHE"] = npmCache;

      const correctBin = writeCachedPackage(npmCache, "plainpkg", "2.0.0", "correct");
      writeCachedPackage(npmCache, "plainpkg", "1.0.0", "old");
      const newer = new Date(Date.now() + 10_000);
      utimesSync(join(npmCache, "_npx", "old"), newer, newer);

      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      const result = await resolveNpxBinary("npx", ["-y", packageSpec]);

      expect(result?.binPath).toBe(correctBin);
    },
  );

  it.each([
    ["npx", ["-y", "plainpkg@^2.0.0"], "plainpkg"],
    ["npm", ["exec", "--package", "plainpkg@~2.0.0", "--", "plainpkg"], "plainpkg"],
    ["npx", ["-y", "@scope/pkg@2.x"], "@scope/pkg"],
    ["npx", ["-y", "plainpkg@latest"], "plainpkg"],
  ])(
    "leaves %s %j to npm even with an incompatible cached binary",
    async (command, args, packageName) => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-npx-range-"));
      const agentDir = join(root, "agent");
      const npmCache = join(root, "npm");
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      process.env["NPM_CONFIG_CACHE"] = npmCache;

      try {
        const wrongBin = writeCachedPackage(npmCache, packageName, "1.0.0");
        const spawn = vi.fn<() => void>();
        const spawnSync = vi.fn<() => void>();
        vi.doMock("cross-spawn", () => ({ spawn, spawnSync }));
        const { resolveNpxBinary } = await import("../npx-resolver.ts");

        expect(await resolveNpxBinary(command, args)).toBeNull();

        // Old adapter versions may have persisted the incompatible resolution.
        mkdirSync(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
        writeFileSync(
          join(agentDir, "fitch-mcp-adapter", "mcp-npx-cache.json"),
          JSON.stringify({
            version: 1,
            entries: {
              [JSON.stringify([command, ...args])]: {
                resolvedBin: wrongBin,
                resolvedAt: Date.now(),
                packageVersion: "1.0.0",
                nodeArgs: [],
              },
            },
          }),
        );
        expect(await resolveNpxBinary(command, args)).toBeNull();
        expect(spawn).not.toHaveBeenCalled();
        expect(spawnSync).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("ignores poisoned persistent cache entries for exact version requests", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["NPM_CONFIG_CACHE"] = npmCache;

    const correctBin = writeCachedPackage(npmCache, "plainpkg", "2.0.0", "correct");
    const wrongBin = writeCachedPackage(npmCache, "plainpkg", "1.0.0", "old");
    const cacheKey = JSON.stringify([
      process.cwd(),
      realpathSync(npmCache),
      "npx",
      "-y",
      "plainpkg@2.0.0",
    ]);
    mkdirSync(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
    writeFileSync(
      join(agentDir, "fitch-mcp-adapter", "mcp-npx-cache.json"),
      JSON.stringify({
        version: 2,
        entries: {
          [cacheKey]: {
            resolvedBin: wrongBin,
            resolvedAt: Date.now(),
            packageDir: dirname(dirname(wrongBin)),
            packageVersion: "2.0.0",
          },
        },
      }),
      "utf-8",
    );

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "plainpkg@2.0.0"]);
    const cache: unknown = JSON.parse(
      readFileSync(join(agentDir, "fitch-mcp-adapter", "mcp-npx-cache.json"), "utf-8"),
    );

    expect(result?.binPath).toBe(correctBin);
    expect(cache).toMatchObject({
      entries: {
        [JSON.stringify([process.cwd(), realpathSync(npmCache), "npx", "-y", "plainpkg@2.0.0"])]: {
          packageVersion: "2.0.0",
        },
      },
    });
  });

  it("deduplicates concurrent npm config get cache lookups without calling spawnSync", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["NPM_CONFIG_CACHE"];

    const binA = writeCachedPackage(npmCache, "pkg-alpha", "1.0.0", "alpha");
    const binB = writeCachedPackage(npmCache, "pkg-beta", "1.0.0", "beta");
    let releaseConfig!: () => void;
    const configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const spawn = vi.fn<() => ChildProcess>(() => {
      const proc = new ChildProcess();
      const stdout = new PassThrough();
      proc.stdout = stdout;
      configGate
        .then(() => {
          stdout.end(`${npmCache}\n`);
          proc.emit("close", 0, null);
        })
        .catch(() => {
          // Test gate never rejects.
        });
      return proc;
    });
    const spawnSync = vi.fn<() => void>();
    vi.doMock("cross-spawn", () => ({ spawn, spawnSync }));

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const first = resolveNpxBinary("npx", ["-y", "pkg-alpha"]);
    const second = resolveNpxBinary("npx", ["-y", "pkg-beta"]);
    releaseConfig();
    const [resultA, resultB] = await Promise.all([first, second]);

    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(resultA?.binPath).toBe(binA);
    expect(resultB?.binPath).toBe(binB);
  });

  it("shares signaled npm cache lookups while honoring independent waiter cancellation", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
    const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));
    onTestFinished(() => {
      for (const dir of [home, agentDir, npmCache]) {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["NPM_CONFIG_CACHE"];

    writeCachedPackage(npmCache, "pkg-alpha", "1.0.0", "alpha");
    const binB = writeCachedPackage(npmCache, "pkg-beta", "1.0.0", "beta");
    const binC = writeCachedPackage(npmCache, "pkg-gamma", "1.0.0", "gamma");
    let releaseConfig!: () => void;
    const configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const child = new ChildProcess();
    const stdout = new PassThrough();
    child.stdout = stdout;
    const kill = vi.spyOn(child, "kill").mockImplementation(() => {
      child.emit("close", null, "SIGTERM");
      return true;
    });
    const spawn = vi.fn<() => ChildProcess>(() => {
      configGate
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

    releaseConfig();
    const [resultB, resultC] = await Promise.all([second, third]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(resultB?.binPath).toBe(binB);
    expect(resultC?.binPath).toBe(binC);
  });

  it.runIf(process.platform !== "win32")(
    "terminates and untracks the real npm config process when its last signal waiter cancels",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
      const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
      onTestFinished(() => {
        for (const dir of [home, agentDir]) {
          rmSync(dir, { recursive: true, force: true });
        }
      });
      process.env["HOME"] = home;
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      delete process.env["NPM_CONFIG_CACHE"];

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
      const existingExitListeners = process.listenerCount("exit");
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = resolveNpxBinary("npx", ["-y", "pkg-alpha"], firstController.signal);
      const second = resolveNpxBinary("npx", ["-y", "pkg-beta"], secondController.signal);
      await expect.poll(() => spawn.mock.calls.length).toBe(1);
      expect(process.listenerCount("exit")).toBe(existingExitListeners + 1);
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
      expect(process.listenerCount("exit")).toBe(existingExitListeners);
    },
  );

  it.each(["/usr/local/bin/npx", "/opt/homebrew/bin/npx"])(
    "resolves absolute npx executable path %s",
    async (npxPath) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
      const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
      const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

      process.env["HOME"] = home;
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      process.env["NPM_CONFIG_CACHE"] = npmCache;

      const binPath = writeCachedPackage(npmCache, "abs-pkg");
      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      const result = await resolveNpxBinary(npxPath, ["-y", "abs-pkg"]);

      expect(result?.binPath).toBe(binPath);
    },
  );

  it.each(["bunx", "/opt/homebrew/bin/bunx", "pnpx", "/usr/local/bin/pnpx"])(
    "leaves %s untouched without spawning npm",
    async (command) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
      const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
      const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

      process.env["HOME"] = home;
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      process.env["NPM_CONFIG_CACHE"] = npmCache;

      writeCachedPackage(npmCache, "demo-pkg");
      const spawn = vi.fn<() => void>();
      const spawnSync = vi.fn<() => void>();
      vi.doMock("cross-spawn", () => ({ spawn, spawnSync }));

      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      expect(await resolveNpxBinary(command, ["-y", "demo-pkg"])).toBeNull();
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.platform !== "win32")(
    "escalates hung forceNpxCache child processes from SIGTERM to SIGKILL",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-npx-home-"));
      const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-npx-agent-"));
      const npmCache = mkdtempSync(join(tmpdir(), "pi-mcp-npx-cache-"));

      process.env["HOME"] = home;
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      process.env["NPM_CONFIG_CACHE"] = npmCache;

      const proc = new ChildProcess();
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      vi.spyOn(proc, "kill").mockImplementation((sig) => {
        signals.push(sig);
        if (sig === "SIGKILL") {
          proc.emit("close", null, sig);
        }
        return true;
      });
      const spawn = vi.fn<() => ChildProcess>(() => proc);
      vi.doMock("cross-spawn", () => ({ spawn }));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { resolveNpxBinary } = await import("../npx-resolver.ts");
        const controller = new AbortController();
        const pending = resolveNpxBinary("npx", ["-y", "missing-pkg"], controller.signal);
        const settled = pending.catch((error: unknown) => error);
        await expect.poll(() => spawn.mock.calls.length).toBe(1);

        controller.abort(new Error("cancel npx"));
        await vi.advanceTimersByTimeAsync(0);
        expect(signals).toEqual(["SIGTERM"]);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(await settled).toMatchObject({ message: "cancel npx" });
        expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

function fakeStdoutChild(output: string): ChildProcess {
  const proc = new ChildProcess();
  const stdout = new PassThrough();
  proc.stdout = stdout;
  queueMicrotask(() => {
    stdout.end(output);
    proc.emit("close", 0, null);
  });
  return proc;
}

function writeCachedPackage(
  npmCache: string,
  packageName: string,
  version = "1.0.0",
  cacheId = "fixture",
): string {
  const packageDir = join(npmCache, "_npx", cacheId, "node_modules", packageName);
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: packageName, version, bin: "bin/cli.js" }),
    "utf-8",
  );
  const binPath = join(packageDir, "bin", "cli.js");
  writeFileSync(binPath, "#!/usr/bin/env node\nconsole.log('ok')\n", "utf-8");
  return realpathSync(binPath);
}
