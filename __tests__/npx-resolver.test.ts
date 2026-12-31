import { describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ChildProcess } from "node:child_process";
import { npxFixture, useNpxFixtures, writeCachedPackage } from "./npx-resolver-fixture.ts";

useNpxFixtures();

describe("npx package resolution", () => {
  it("writes mcp-npx-cache.json to the owned root under PI_CODING_AGENT_DIR", async () => {
    const { home, agentDir, npmCache } = npxFixture();

    writeCachedPackage(npmCache, "demo-pkg");

    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    const result = await resolveNpxBinary("npx", ["-y", "demo-pkg"]);

    expect(result).not.toBeNull();
    expect(existsSync(join(agentDir, "fitch-mcp-adapter", "mcp-npx-cache.json"))).toBe(true);
    expect(existsSync(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp-npx-cache.json"))).toBe(
      false,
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
      const { npmCache } = npxFixture();
      writeCachedPackage(npmCache, "typescript");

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
    const { root, npmCache } = npxFixture();
    const cli = writeCachedPackage(npmCache, "typescript");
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
    const { npmCache } = npxFixture();
    const cliA = writeCachedPackage(npmCache, "@scope/tool");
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

    // A scope-prefixed name does not resolve an otherwise ambiguous bin map.
    writeManifestBin({ "scope-tool": "./bin/cli.js", other: "./bin/other.js" });
    await expect(resolveCommand()).resolves.toEqual({ command: "npx", args });
    expect(spawn).not.toHaveBeenCalled();

    // Multiple bins targeting the same normalized file resolve to that file.
    writeManifestBin({ alpha: "./bin/cli.js", beta: "bin/cli.js" });
    await expect(resolveCommand()).resolves.toMatchObject({
      command: "node",
      args: [cliA, "--flag"],
    });

    // Distinct bins with one matching the unscoped package name pick that exact entry.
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
      npxFixture();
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
    const { root, npmCache } = npxFixture();
    const blocked = join(root, "not-a-directory");
    vi.stubEnv("PI_CODING_AGENT_DIR", blocked);
    writeFileSync(blocked, "leave intact");
    const binPath = writeCachedPackage(npmCache, "demo-pkg");
    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    await expect(resolveNpxBinary("npx", ["-y", "demo-pkg"])).resolves.toMatchObject({ binPath });
    expect(readFileSync(blocked, "utf8")).toBe("leave intact");
  });

  it.each([
    { extraArgs: ["--", "npx", "--yes", "wrapped-package"] },
    { extraArgs: ["github-mcp-server", "stdio"] },
  ])("preserves wrapper arguments $extraArgs", async ({ extraArgs }) => {
    const { npmCache } = npxFixture();
    writeCachedPackage(npmCache, "dotenv-cli");
    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    await expect(
      resolveNpxBinary("npx", ["--yes", "dotenv-cli", ...extraArgs]),
    ).resolves.toMatchObject({ extraArgs });
  });

  it.each([
    ["@scope/pkg", "2.0.0"],
    ["plainpkg", "2.0.0"],
    ["plainpkg", "v2.0.0"],
    ["plainpkg", "=2.0.0"],
  ])("chooses %s@%s over a newer cache directory with the wrong version", async (name, version) => {
    const { npmCache } = npxFixture();
    const correctBin = writeCachedPackage(npmCache, name, "2.0.0", "correct");
    writeCachedPackage(npmCache, name, "1.0.0", "old");
    const newer = new Date(Date.now() + 10_000);
    utimesSync(join(npmCache, "_npx", "old"), newer, newer);
    const { resolveNpxBinary } = await import("../npx-resolver.ts");
    await expect(resolveNpxBinary("npx", ["-y", `${name}@${version}`])).resolves.toMatchObject({
      binPath: correctBin,
    });
  });

  it.each([
    ["npx", ["-y", "plainpkg@^2.0.0"], "plainpkg"],
    ["npm", ["exec", "--package", "plainpkg@~2.0.0", "--", "plainpkg"], "plainpkg"],
    ["npx", ["-y", "@scope/pkg@2.x"], "@scope/pkg"],
    ["npx", ["-y", "plainpkg@latest"], "plainpkg"],
  ])(
    "leaves %s %j to npm even with an incompatible cached binary",
    async (command, args, packageName) => {
      const { npmCache } = npxFixture();
      writeCachedPackage(npmCache, packageName, "1.0.0");
      const spawn = vi.fn<() => void>();
      vi.doMock("cross-spawn", () => ({ spawn }));
      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      await expect(resolveNpxBinary(command, args)).resolves.toBeNull();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("ignores poisoned persistent cache entries for exact version requests", async () => {
    const { agentDir, npmCache } = npxFixture();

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
        [cacheKey]: {
          resolvedBin: correctBin,
        },
      },
    });
  });

  it.each(["/usr/local/bin/npx", "/opt/homebrew/bin/npx"])(
    "resolves absolute npx executable path %s",
    async (npxPath) => {
      const { npmCache } = npxFixture();

      const binPath = writeCachedPackage(npmCache, "abs-pkg");
      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      const result = await resolveNpxBinary(npxPath, ["-y", "abs-pkg"]);

      expect(result?.binPath).toBe(binPath);
    },
  );

  it.each(["bunx", "/opt/homebrew/bin/bunx", "pnpx", "/usr/local/bin/pnpx"])(
    "leaves %s untouched without spawning npm",
    async (command) => {
      const { npmCache } = npxFixture();

      writeCachedPackage(npmCache, "demo-pkg");
      const spawn = vi.fn<() => void>();
      vi.doMock("cross-spawn", () => ({ spawn }));

      const { resolveNpxBinary } = await import("../npx-resolver.ts");
      expect(await resolveNpxBinary(command, ["-y", "demo-pkg"])).toBeNull();
      expect(spawn).not.toHaveBeenCalled();
    },
  );
});
