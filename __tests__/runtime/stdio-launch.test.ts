import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type * as runtime from "../../connection-runtime.ts";
import type { createStdioConnection, StdioDiagnostics } from "../../connection-stdio.ts";
import { fixtureRoot, frame, mockPlatform } from "./fixtures/stdio-test-support.ts";

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.doUnmock("node:os");
  vi.doUnmock("node:child_process");
  vi.doUnmock("@modelcontextprotocol/client/stdio");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type StdioOptions = Parameters<typeof createStdioConnection>[3];

async function createStdio(
  args: string[],
  options: Partial<StdioOptions> = {},
  diagnostics?: StdioDiagnostics,
) {
  const connectionRuntime: typeof runtime = await import("../../connection-runtime.ts");
  const stdio = await import("../../connection-stdio.ts");
  const command = process.execPath;
  const defaults: StdioOptions = {
    name: "hardening",
    command,
    args,
    defaultCwd: undefined,
    signal: undefined,
    watchBrowserOAuth: false,
    createStdioTransport: undefined,
    secrets: undefined,
  };
  return stdio.createStdioConnection(
    connectionRuntime,
    { command, args },
    diagnostics ?? new stdio.StdioDiagnostics(),
    { ...defaults, ...options },
  );
}

it("rejects cancellation during the asynchronous SDK import without constructing a transport", async () => {
  const importing = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  let constructed = false;
  vi.doMock(import("@modelcontextprotocol/client/stdio"), async (original) => {
    importing.resolve(undefined);
    await release.promise;
    const sdk = await original();
    return {
      ...sdk,
      StdioClientTransport: class extends sdk.StdioClientTransport {
        constructor(...args: ConstructorParameters<typeof sdk.StdioClientTransport>) {
          super(...args);
          constructed = true;
        }
      },
    };
  });

  const controller = new AbortController();
  const reason = new Error("stdio launch aborted during SDK import");
  const pending = createStdio(["-e", "process.stdin.resume()"], { signal: controller.signal });
  const outcome = pending.catch((error: unknown) => error);
  try {
    await importing.promise;
    controller.abort(reason);
    release.resolve(undefined);
    await expect(outcome).resolves.toBe(reason);
    expect(constructed).toBe(false);
  } finally {
    release.resolve(undefined);
  }
});

it.skipIf(process.platform === "win32")(
  "rejects a backpressured write when the child closes stdin but stays alive",
  async () => {
    const { StdioDiagnostics: Diagnostics } = await import("../../connection-stdio.ts");
    const diagnostics = new Diagnostics();
    const transport = await createStdio(
      [
        "-e",
        'require("node:fs").closeSync(0); console.error("stdin closed"); setInterval(() => {}, 1000)',
      ],
      {},
      diagnostics,
    );
    const onerror = transport.onerror;
    const errors: Error[] = [];
    Object.assign(transport, {
      onerror(error: Error) {
        errors.push(error);
        onerror?.(error);
      },
    });
    const closed = vi.fn<() => void>();
    const onclose = transport.onclose;
    Object.assign(transport, {
      onclose() {
        closed();
        onclose?.();
      },
    });
    await transport.start();
    onTestFinished(() => transport.close());
    await expect.poll(() => diagnostics.getTail()).toBe("stdin closed");
    let failure: unknown;
    void transport
      .send({ ...frame("write"), params: { data: "x".repeat(512 * 1024) } })
      .catch((error: unknown) => {
        failure = error;
      });
    await expect.poll(() => errors[0]).toBeInstanceOf(Error);
    const error = errors[0];
    assert(error !== undefined && "code" in error);
    expect(error.code).toMatch(/^(?:EPIPE|ECONNRESET)$/);
    await expect.poll(() => failure).toBe(error);
    expect(closed).not.toHaveBeenCalled();
  },
);

it.each([
  { name: "an oversized Buffer", chunks: [Buffer.from(`x😀${"a".repeat(8190)}`)], suffix: 8190 },
  { name: "a UTF-16 truncation boundary", chunks: [`x😀${"a".repeat(8191)}`], suffix: 8191 },
  { name: "an encoded string byte boundary", chunks: [`😀${"a".repeat(8190)}`], suffix: 8190 },
  {
    name: "a UTF-8 sequence split across events",
    chunks: [
      Buffer.from([0xf0, 0x9f]),
      Buffer.concat([Buffer.from([0x98, 0x80]), Buffer.from("a".repeat(8190))]),
    ],
    suffix: 8190,
  },
])(
  "truncates $name without adding replacement characters to diagnostics",
  async ({ chunks, suffix }) => {
    const { StdioDiagnostics: Diagnostics } = await import("../../connection-stdio.ts");
    const diagnostics = new Diagnostics();
    for (const chunk of chunks) {
      diagnostics.append(chunk);
    }
    expect(diagnostics.report(new Error("failed"))).toHaveProperty(
      "message",
      `failed (${"a".repeat(suffix)})`,
    );
  },
);

it("finds a pipe error inside nested aggregates and causes, including cycles", async () => {
  const { appendStderrToError } = await import("../../connection-stdio.ts");
  const connection = {
    status: "connected" as const,
    getStderrTail: () => "server stopped reading",
  };
  const cycle = new Error("cycle");
  cycle.cause = cycle;
  const businessFailure = new AggregateError([cycle, new Error("invalid input")], "call failed");
  expect(appendStderrToError(businessFailure, connection)).toBeUndefined();
  const pipe = Object.assign(new Error("pipe fault"), { code: "EPIPE" });
  const transportFailure = new AggregateError(
    [cycle, new AggregateError([new Error("write failed", { cause: pipe })])],
    "call failed",
  );
  expect(appendStderrToError(transportFailure, connection)).toHaveProperty(
    "message",
    "call failed\n\nRecent server stderr:\nserver stopped reading",
  );
});

it("respects mixed-case Windows mcp-remote config and literal override keys", async () => {
  const home = fixtureRoot();
  mockPlatform("win32", home);
  vi.stubEnv("MCP_REMOTE_CONFIG_DIR", undefined);
  vi.stubEnv("TOKEN_ROOT", "interpolated");
  const url = "https://example.test/mcp";
  const literal = "${TOKEN_ROOT}";
  for (const directory of [literal, ".mcp-auth"]) {
    const tokens = join(home, directory, "mcp-remote-v1");
    mkdirSync(tokens, { recursive: true });
    writeFileSync(
      join(tokens, `${hash("md5", url)}_tokens.json`),
      JSON.stringify({ access_token: "fixture", token_type: "Bearer" }),
    );
  }
  const { hasMcpRemoteAccessToken } = await import("../../connection-stdio.ts");
  const { setLiteralSecretFields } = await import("../../literal-secrets.ts");
  const check = (definition: Parameters<typeof hasMcpRemoteAccessToken>[1]["definition"]) =>
    hasMcpRemoteAccessToken(url, { definition, defaultCwd: home, signal: undefined });
  const key = "Mcp_Remote_Config_Dir";
  const definition = { env: { [key]: literal } };
  await expect(check(definition)).resolves.toBe(false);
  await expect(check(setLiteralSecretFields(definition, { env: [key] }))).resolves.toBe(true);
  for (const env of [{ Home: "custom" }, { UserProfile: "custom" }]) {
    await expect(check({ env })).resolves.toBe(false);
  }
  await expect(check({})).resolves.toBe(true);
});

it.each(["darwin", "win32"] as const)(
  "falls back to the direct child when %s tree termination fails",
  async (platform) => {
    mockPlatform(platform);
    vi.stubEnv("SystemRoot", "C:\\Windows");
    const taskkill = vi.fn<(...args: unknown[]) => never>(() => {
      throw new Error("taskkill failed");
    });
    vi.doMock(import("node:child_process"), async (original) => ({
      ...(await original()),
      execFileSync: taskkill,
    }));
    const kill = process.kill.bind(process);
    const groupKill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0) {
        throw new Error("missing group");
      }
      return kill(pid, signal);
    });
    const existing = process.listeners("exit");
    const transport = await createStdio(["-e", "process.stdin.resume()"]);
    const { withStdioProcessGroup } = await import("../../connection-stdio.ts");
    const child = withStdioProcessGroup(transport, () =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
    );
    const closed = once(child, "close");
    onTestFinished(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    await once(child, "spawn");
    const cleanup = process.listeners("exit").find((listener) => !existing.includes(listener));
    assert(cleanup !== undefined);
    cleanup.call(process, 0);
    expect(taskkill.mock.calls).toEqual(
      platform === "win32"
        ? [
            [
              "C:\\Windows\\System32\\taskkill.exe",
              ["/PID", String(child.pid), "/T", "/F"],
              { stdio: "ignore", windowsHide: true },
            ],
          ]
        : [],
    );
    expect(groupKill.mock.calls.filter(([pid]) => pid < 0)).toEqual(
      platform === "win32" ? [] : [[-Number(child.pid), "SIGKILL"]],
    );
    await expect(Promise.race([closed, setTimeout(750, "alive", { ref: false })])).resolves.toEqual(
      [null, "SIGKILL"],
    );
  },
);

it("keeps cwd when SSH may read explicit configs or includes", async () => {
  const { hasCwdSafeSshArgs } = await import("../../stdio-cwd.ts");
  const env = { SSH_AUTH_SOCK: "" };
  for (const flags of [
    ["-F", "/tmp/custom.conf"],
    ["-F/tmp/custom.conf"],
    ["-o", "Include=/tmp/custom.conf"],
    ["-oInclude /tmp/custom.conf"],
  ]) {
    expect(hasCwdSafeSshArgs([...flags, "host", "mcp"], env)).toBe(false);
  }
  expect(hasCwdSafeSshArgs(["-F", "none", "host"], env)).toBe(true);
});
