import * as childProcess from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionSecretCache } from "../connection-secrets.ts";
import { extractOAuthConfig } from "../mcp-auth-flow.ts";
import {
  getMissingEnvVars,
  interpolateEnvRecord,
  interpolateEnvVars,
  resolveBearerToken,
  resolveCommandSecret,
  resolveCommandSecretsRecord,
  resolveConfigPath,
  resolveServerUrl,
  terminateChildProcess as terminateOwnedChildProcess,
} from "../utils.ts";

describe("OpenCode environment interpolation", () => {
  const original = {
    MCP_TEST_VALUE: process.env["MCP_TEST_VALUE"],
    MCP_TEST_SECRET: process.env["MCP_TEST_SECRET"],
    MCP_TEST_URL: process.env["MCP_TEST_URL"],
    MCP_TEST_BEARER_TOKEN_ENV: process.env["MCP_TEST_BEARER_TOKEN_ENV"],
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it("supports {env:VAR} in env, headers, cwd, and OAuth fields", () => {
    process.env["MCP_TEST_VALUE"] = "interpolated";
    process.env["MCP_TEST_URL"] = "https://example.test/mcp";

    expect(interpolateEnvVars("prefix-{env:MCP_TEST_VALUE}")).toBe("prefix-interpolated");
    expect(interpolateEnvRecord({ Authorization: "Bearer {env:MCP_TEST_VALUE}" })).toEqual({
      Authorization: "Bearer interpolated",
    });
    expect(resolveConfigPath("{env:MCP_TEST_VALUE}/server")).toBe("interpolated/server");
    expect(
      extractOAuthConfig({
        url: "https://example.test/mcp",
        oauth: {
          clientId: "{env:MCP_TEST_VALUE}-client",
          clientSecret: "{env:MCP_TEST_VALUE}-secret",
          scope: "scope-{env:MCP_TEST_VALUE}",
        },
      }),
    ).toEqual({
      clientId: "interpolated-client",
      clientSecret: "interpolated-secret",
      scope: "scope-interpolated",
    });
  });

  it("resolves command secrets without executing cache-facing expressions", async () => {
    process.env["MCP_TEST_VALUE"] = "interpolated";
    process.env["MCP_TEST_BEARER_TOKEN_ENV"] = "!literal-token";
    const expression = `!node -e "process.stdout.write('  resolved  ')"`;

    expect(await resolveCommandSecret(expression, "test secret")).toBe("resolved");
    expect(await resolveCommandSecret("!!literal-{env:MCP_TEST_VALUE}", "test secret")).toBe(
      "!literal-interpolated",
    );
    expect(interpolateEnvRecord({ Secret: expression })).toEqual({ Secret: expression });
    expect(resolveBearerToken({ bearerTokenEnv: "MCP_TEST_BEARER_TOKEN_ENV" })).toBe(
      "!literal-token",
    );

    await expect(
      resolveCommandSecret(
        `!node -e "process.stderr.write('private-stderr'); process.exit(7)"`,
        "test secret",
      ),
    ).rejects.toThrow(/^Failed to resolve test secret: command exited with code 7$/);
    await expect(resolveCommandSecret(`!node -e ""`, "test secret")).rejects.toThrow(
      /^Failed to resolve test secret: command returned empty output$/,
    );
    await expect(resolveCommandSecret("!COMMAND_SECRET_SENTINEL\0", "test secret")).rejects.toThrow(
      /^Failed to resolve test secret: command failed to start$/,
    );
  });

  it("fails closed before URL resolution when a brace variable is missing", () => {
    delete process.env["MCP_TEST_URL"];
    expect(() => resolveServerUrl({ url: "https://{env:MCP_TEST_URL}/mcp" })).toThrow(
      "Missing environment variable in MCP server URL: MCP_TEST_URL",
    );
  });

  it("interpolates env variables in a single pass so substituted values are never re-expanded", () => {
    process.env["MCP_TEST_SECRET"] = "leaked-secret";
    process.env["MCP_TEST_VALUE"] = "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}";

    expect(interpolateEnvVars("${MCP_TEST_VALUE}")).toBe(
      "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}",
    );
    expect(interpolateEnvVars("$env:MCP_TEST_VALUE")).toBe(
      "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}",
    );
    expect(interpolateEnvVars("{env:MCP_TEST_VALUE}")).toBe(
      "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}",
    );
    expect(
      interpolateEnvVars("${MCP_TEST_SECRET}:$env:MCP_TEST_SECRET:{env:MCP_TEST_SECRET}"),
    ).toBe("leaked-secret:leaked-secret:leaked-secret");
    delete process.env["MCP_TEST_URL"];
    expect(getMissingEnvVars("${MCP_TEST_URL}-$env:MCP_TEST_URL-{env:MCP_TEST_URL}")).toEqual([
      "MCP_TEST_URL",
    ]);
  });

  it("returns early without scheduling timers or listeners when terminating an already-exited child", async () => {
    const child = childProcess.spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    await new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    expect(child.exitCode).toBe(0);

    const exitListenersBefore = child.listenerCount("exit");
    const closeListenersBefore = child.listenerCount("close");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      terminateOwnedChildProcess(child, false);
      terminateOwnedChildProcess(child, true);
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(child.listenerCount("exit")).toBe(exitListenersBefore);
      expect(child.listenerCount("close")).toBe(closeListenersBefore);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("shares command work until the last waiter leaves, without caching OAuth helper calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-waiters-"));
    const counter = join(dir, "count");
    const command = `!node -e "require('node:fs').appendFileSync(process.argv[1], 'x');setTimeout(()=>console.log('fresh'),50)" "${counter}"`;
    const cache = new ConnectionSecretCache();
    const scope = cache.forServer("remote", {
      url: "https://example.test",
      headers: { token: command },
    });
    if (!scope) {
      throw new Error("Expected command scope");
    }
    try {
      const controller = new AbortController();
      const first = scope.resolve(command, "header", controller.signal);
      const second = scope.resolve(command, "header");
      controller.abort(new Error("one left"));
      await expect(first).rejects.toThrow("one left");
      expect(await second).toBe("fresh");
      expect(await scope.resolve(command, "header")).toBe("fresh");
      expect(readFileSync(counter, "utf8")).toBe("x");
      await resolveCommandSecret(command, "OAuth");
      await resolveCommandSecret(command, "OAuth");
      expect(readFileSync(counter, "utf8")).toBe("xxx");
    } finally {
      cache.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves !command secrets concurrently without blocking the event loop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-secret-async-"));
    const readyA = join(dir, "a.ready");
    const readyB = join(dir, "b.ready");
    const tickFile = join(dir, "parent.ticked");
    const rendezvousScript = (own: string, peer: string, output: string): string => {
      const code = [
        `const fs = require("node:fs");`,
        `fs.writeFileSync(${JSON.stringify(own)}, "1");`,
        `const deadline = Date.now() + 5000;`,
        `const check = () => {`,
        `  if (fs.existsSync(${JSON.stringify(peer)}) && fs.existsSync(${JSON.stringify(tickFile)})) {`,
        `    process.stdout.write(${JSON.stringify(output)});`,
        `    return;`,
        `  }`,
        `  if (Date.now() > deadline) { process.exit(1); }`,
        `  setTimeout(check, 10);`,
        `};`,
        `check();`,
      ].join(" ");
      return `!${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    };

    try {
      const timer = setTimeout(() => {
        writeFileSync(tickFile, "1");
      }, 25);
      try {
        const resolved = await resolveCommandSecretsRecord(
          {
            FIRST: rendezvousScript(readyA, readyB, "secret-a"),
            SECOND: rendezvousScript(readyB, readyA, "secret-b"),
          },
          (key) => `header ${key}`,
        );
        expect(resolved).toEqual({ FIRST: "secret-a", SECOND: "secret-b" });
        expect(existsSync(tickFile)).toBe(true);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaps a helper holding stdout after a detached secret command exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-secret-exit-"));
    const marker = join(dir, "terminated");
    const helper = `
      require('node:fs').writeFileSync('${marker}', '');
      process.once('SIGTERM', () => {
        require('node:fs').writeFileSync('${marker}', 'SIGTERM');
        process.exit(0);
      });
      setTimeout(() => {}, 2500);
    `;
    // Have the parent exit only after its helper has inherited stdout and installed the handler.
    const parent = `
      const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: 'inherit' });
      const timer = setInterval(() => {
        if (require('node:fs').existsSync('${marker}')) {
          clearInterval(timer);
          console.log('resolved');
          process.exit(0);
        }
      }, 5);
    `;
    try {
      // Single-quote the Node program; unlike JSON quoting, this cannot expand shell syntax.
      const command = `!exec ${JSON.stringify(process.execPath)} -e '${parent.replaceAll("'", "'\\''")}'`;
      await expect(resolveCommandSecret(command, "self-exit test")).resolves.toBe("resolved");
      expect(readFileSync(marker, "utf8")).toBe("SIGTERM");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { stop: "abort", message: "secret cancelled" },
    {
      stop: "timeout",
      message: "Failed to resolve test secret: command timed out after 10 seconds",
    },
  ])("terminates the shell-launched credential helper on $stop", async ({ stop, message }) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-secret-stop-"));
    const pidFile = join(dir, "child.pid");
    const helper = join(dir, "helper.cjs");
    const controller = new AbortController();

    try {
      writeFileSync(
        helper,
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
         setTimeout(() => {}, 15_000);`,
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = resolveCommandSecret(
        `!"${process.execPath}" "${helper}"`,
        "test secret",
        controller.signal,
      );
      const settled = pending.catch((error: unknown) => error);
      await expect.poll(() => existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(process.kill(pid, 0)).toBe(true);

      if (stop === "abort") {
        controller.abort(new Error(message));
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
      }
      vi.useRealTimers();
      expect(await settled).toMatchObject({ message });
      await expect
        .poll(() => {
          try {
            return process.kill(pid, 0);
          } catch (error) {
            return error;
          }
        })
        .toMatchObject({ code: "ESRCH" });
    } finally {
      controller.abort();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it.each([
  {
    name: "absolute system root",
    systemRoot: String.raw`C:\Windows`,
    taskkill: true,
    fallback: false,
  },
  { name: "taskkill failure", systemRoot: String.raw`C:\Windows`, taskkill: true, fallback: true },
  { name: "relative system root", systemRoot: "relative/windows", taskkill: false, fallback: true },
  {
    name: "drive-relative system root",
    systemRoot: String.raw`C:Windows`,
    taskkill: false,
    fallback: true,
  },
  {
    name: "root-relative system root",
    systemRoot: String.raw`\Windows`,
    taskkill: false,
    fallback: true,
  },
  { name: "missing system root", systemRoot: undefined, taskkill: false, fallback: true },
])(
  "uses the Windows system executable or kills the owned child: $name",
  async ({ systemRoot, taskkill, fallback }) => {
    const child = new childProcess.ChildProcess();
    Object.defineProperty(child, "pid", { value: 12345 });
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    const execFile = vi.fn<
      (
        _file: string,
        _args: readonly string[],
        _options: childProcess.ExecFileOptions,
        done: (error: Error | null) => void,
      ) => childProcess.ChildProcess
    >((_file, _args, _options, done) => {
      done(fallback ? new Error("taskkill failed") : null);
      return child;
    });
    vi.resetModules();
    vi.stubEnv("SystemRoot", systemRoot);
    vi.doMock(import("node:os"), async (original) => ({
      ...(await original()),
      platform: () => "win32",
    }));
    vi.doMock("node:child_process", () => ({ ...childProcess, execFile }));

    try {
      const { terminateChildProcess } = await import("../utils.ts");
      terminateChildProcess(child, true);

      const taskkillCall = [
        String.raw`C:\Windows\System32\taskkill.exe`,
        ["/PID", "12345", "/T", "/F"],
        { windowsHide: true },
        expect.any(Function),
      ];
      expect(execFile.mock.calls).toEqual(taskkill ? [taskkillCall] : []);
      expect(kill.mock.calls).toEqual(fallback ? [["SIGKILL"]] : []);
    } finally {
      vi.doUnmock("node:os");
      vi.doUnmock("node:child_process");
      vi.unstubAllEnvs();
    }
  },
);
