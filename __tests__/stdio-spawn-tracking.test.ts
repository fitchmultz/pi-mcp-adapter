import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, it } from "vitest";
import * as runtime from "../connection-runtime.ts";
import {
  createStdioConnection,
  StdioDiagnostics,
  withStdioProcessGroup,
} from "../connection-stdio.ts";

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
