import { describe, expect, it, vi } from "vitest";
import { ChildProcess } from "node:child_process";
import type * as childProcess from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { npxFixture, useNpxFixtures, writeCachedPackage } from "./npx-resolver-fixture.ts";

useNpxFixtures();

function useWindows() {
  vi.doMock(import("node:os"), async (original) => ({
    ...(await original()),
    platform: () => "win32",
  }));
}

describe("npx Windows command selection and shutdown", () => {
  it.each([
    { shebang: "#!/usr/bin/env node", nodeArgs: [] },
    { shebang: "#!/usr/bin/node --enable-source-maps", nodeArgs: ["--enable-source-maps"] },
    { shebang: "#!/usr/bin/env bun", nodeArgs: null },
    { shebang: '#!/usr/bin/env -S node --require "./register hooks.cjs"', nodeArgs: null },
  ])(
    "rechecks the cached Windows CLI after replacement with $shebang",
    async ({ shebang, nodeArgs }) => {
      const { npmCache } = npxFixture();

      const entry = writeCachedPackage(npmCache, "demo-pkg");
      writeFileSync(entry, "#!/usr/bin/env -S node --require ./register.cjs\nconsole.log('ok')\n");
      // Exercise Windows command selection without starting a Windows process.
      useWindows();
      const { resolveStdioCommand } = await import("../connection-stdio.ts");
      const args = ["-y", "demo-pkg", "--stdio"];
      const resolveCommand = () =>
        resolveStdioCommand("npx.cmd", args, { name: "demo", signal: undefined });
      await expect(resolveCommand()).resolves.toMatchObject({
        command: "node",
        args: ["--require", "./register.cjs", entry, "--stdio"],
      });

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
      const { npmCache } = npxFixture();
      const cli = writeCachedPackage(npmCache, "demo-pkg");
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

      useWindows();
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

      // npm can replace the manifest without removing the old binary or its shim.
      manifest("bin/cli.js");
      const updated = { command: "node", args: [cli, "--stdio"] };
      await expect(resolveCommand()).resolves.toMatchObject(updated);
    },
  );

  it("delegates a Windows command shim whose ownership cannot be proved", async () => {
    const { npmCache } = npxFixture();
    const cli = writeCachedPackage(npmCache, "demo-pkg");
    const shimDir = join(dirname(dirname(dirname(cli))), ".bin");
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, "demo-pkg.cmd"), "@some-other-command\r\n");
    useWindows();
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
    useWindows();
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
});
