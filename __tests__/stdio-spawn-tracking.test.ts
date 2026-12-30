import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, it } from "vitest";
import * as runtime from "../connection-runtime.ts";
import {
  createStdioConnection,
  StdioDiagnostics,
  withStdioProcessGroup,
} from "../connection-stdio.ts";
import { asObjectRecord } from "../mcp-output-values.ts";

async function createTransport(command: string) {
  const args = ["-e", "process.stdin.resume()"];
  return createStdioConnection(runtime, { command, args }, new StdioDiagnostics(), {
    name: "tracked",
    defaultCwd: undefined,
    signal: undefined,
    watchBrowserOAuth: false,
    createStdioTransport: undefined,
    secrets: undefined,
    command,
    args,
  });
}

it("tracks a real SDK child until the transport closes", async () => {
  const transport = await createTransport(process.execPath);
  assert(transport instanceof StdioClientTransport);
  const before = process.listenerCount("exit");
  try {
    await transport.start();
    const { pid } = transport;
    assert(pid !== null);
    expect(process.listenerCount("exit")).toBe(before + 1);
    expect(process.kill(process.platform === "win32" ? pid : -pid, 0)).toBe(true);
  } finally {
    await transport.close();
  }
  expect(process.listenerCount("exit")).toBe(before);
});

it("tracks a different executable during launch only on Windows, where shells rewrite commands", async () => {
  const transport = await createTransport("server.cmd");
  const before = process.listenerCount("exit");
  const child = withStdioProcessGroup(transport, () =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"]),
  );
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    expect(process.listenerCount("exit")).toBe(before + (process.platform === "win32" ? 1 : 0));
  } finally {
    child.stdin.end();
    await closed;
    await transport.close();
  }
  expect(process.listenerCount("exit")).toBe(before);
});

it.skipIf(process.platform === "win32")(
  "unrefs the stdio exit grace timer so a torn-down host exits immediately while still terminating grandchildren",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-stdio-unref-"));
    const grandchildPidFile = join(dir, "grandchild.pid");
    const resultFile = join(dir, "result.json");
    const connectionStdioUrl = pathToFileURL(resolve("connection-stdio.ts")).href;
    const connectionRuntimeUrl = pathToFileURL(resolve("connection-runtime.ts")).href;

    const grandchildScript = `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
    process.send?.("ready");
    setInterval(() => {}, 10_000);
  `;
    const leaderScript = `
    import { spawn } from "node:child_process";
    const grandchild = spawn(
      process.execPath,
      ["--input-type=module", "-e", ${JSON.stringify(grandchildScript)}],
      { stdio: ["inherit", "inherit", "inherit", "ipc"] },
    );
    grandchild.once("message", () => {
      grandchild.disconnect();
      process.exit(0);
    });
  `;
    const hostScript = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { performance } from "node:perf_hooks";
    import * as runtime from ${JSON.stringify(connectionRuntimeUrl)};
    import {
      createStdioConnection,
      StdioDiagnostics,
      withStdioProcessGroup,
    } from ${JSON.stringify(connectionStdioUrl)};

    const args = ["--input-type=module", "-e", ${JSON.stringify(leaderScript)}];
    const transport = await createStdioConnection(
      runtime,
      { command: process.execPath, args },
      new StdioDiagnostics(),
      {
        name: "unref-check",
        defaultCwd: undefined,
        signal: undefined,
        watchBrowserOAuth: false,
        createStdioTransport: undefined,
        secrets: undefined,
        command: process.execPath,
        args,
      },
    );
    const child = withStdioProcessGroup(transport, () =>
      spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] }),
    );
    let exitAt = 0;
    let closeFired = false;
    child.once("close", () => {
      closeFired = true;
    });
    child.once("exit", () => {
      exitAt = performance.now();
      child.stdout?.unref();
      child.stderr?.unref();
      child.unref();
    });
    process.on("exit", () => {
      writeFileSync(
        ${JSON.stringify(resultFile)},
        JSON.stringify({ elapsedMs: exitAt > 0 ? performance.now() - exitAt : -1, closeFired }),
      );
    });
  `;

    try {
      const host = spawn(process.execPath, ["--input-type=module", "-e", hostScript], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      host.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const closed: unknown[] = await once(host, "close");
      assert.equal(
        closed[0],
        0,
        `host exited with code=${String(closed[0])} signal=${String(closed[1])} stderr=${stderr}`,
      );
      const parsed = asObjectRecord(JSON.parse(readFileSync(resultFile, "utf8")));
      assert(parsed !== undefined);
      const elapsedMs = parsed["elapsedMs"];
      const closeFired = parsed["closeFired"];
      assert.equal(typeof elapsedMs, "number");
      assert.equal(closeFired, false);
      expect(elapsedMs).toBeGreaterThanOrEqual(0);
      expect(elapsedMs).toBeLessThan(400);

      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8"));
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      await expect
        .poll(
          () => {
            try {
              process.kill(grandchildPid, 0);
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 2000 },
        )
        .toBe(false);
    } finally {
      try {
        const pid = Number(readFileSync(grandchildPidFile, "utf8"));
        if (Number.isInteger(pid) && pid > 0) {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        // Already terminated.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
