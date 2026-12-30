import assert from "node:assert/strict";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { serializeMessage } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as runtime from "../../connection-runtime.ts";
import type { createStdioConnection, StdioDiagnostics } from "../../connection-stdio.ts";

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.doUnmock("node:net");
  vi.doUnmock("node:os");
  vi.doUnmock("node:fs");
  vi.doUnmock("node:child_process");
  vi.doUnmock("cross-spawn");
  vi.doUnmock("@modelcontextprotocol/client/stdio");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixtureRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-stdio-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const frame = (method: string) => ({ jsonrpc: "2.0" as const, method });

async function unixSockets() {
  const path = join(fixtureRoot(), "mcp.sock");
  const server = createServer({ allowHalfOpen: true });
  const peers = new Set<Socket>();
  server.on("connection", (socket) => peers.add(socket));
  onTestFinished(async () => {
    for (const peer of peers) {
      peer.destroy();
    }
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  });
  const listening = once(server, "listening");
  server.listen(path);
  await listening;
  const { UnixSocketClientTransport } = await import("../../unix-socket-transport.ts");
  const transport = new UnixSocketClientTransport(path);
  const accept = () =>
    new Promise<Socket>((done) => {
      server.once("connection", done);
    });
  const connect = async () => {
    const accepted = accept();
    await transport.start();
    return accepted;
  };
  return { transport, connect, accept };
}

describe.skipIf(process.platform === "win32")("Unix transport lifecycle", () => {
  it("R01-01 ignores data and errors from the socket once close begins", async () => {
    let client: Socket | undefined;
    vi.doMock("node:net", () => ({
      createConnection: (path: string) => {
        client = createConnection(path);
        return client;
      },
    }));
    const { transport, connect } = await unixSockets();
    const onerror = vi.fn<(error: Error) => void>();
    const onmessage = vi.fn<(message: unknown) => void>();
    Object.assign(transport, { onerror, onmessage });
    const peer = await connect();
    assert(client !== undefined);
    const closing = transport.close();
    client.emit("data", Buffer.from(serializeMessage(frame("retired"))));
    client.emit("error", new Error("retired"));
    peer.end();
    await closing;
    expect(onmessage).not.toHaveBeenCalled();
    expect(onerror).not.toHaveBeenCalled();
  });

  it("R01-02 shares pending close, blocks restart until close, and starts with a fresh frame buffer", async () => {
    const { transport, connect } = await unixSockets();
    const onclose = vi.fn<() => void>();
    const onmessage = vi.fn<(message: unknown) => void>();
    Object.assign(transport, { onclose, onmessage });
    const peer = await connect();
    peer.write(`${serializeMessage(frame("first"))}{"jsonrpc":`);
    await expect.poll(() => onmessage.mock.calls.length).toBe(1);
    const closing = transport.close();
    expect(transport.close()).toBe(closing);
    await expect(transport.start()).rejects.toThrow(/already started|closing/i);
    expect(onclose).not.toHaveBeenCalled();
    peer.end();
    await closing;
    expect(onclose).toHaveBeenCalledOnce();

    const nextPeer = await connect();
    nextPeer.end(serializeMessage(frame("second")));
    await expect.poll(() => onclose.mock.calls.length).toBe(2);
    expect(onmessage.mock.calls.map(([message]: unknown[]) => message)).toEqual([
      frame("first"),
      frame("second"),
    ]);
  });

  it("R01-02 can start again synchronously inside the explicit close callback", async () => {
    const { transport, connect, accept } = await unixSockets();
    const peer = await connect();
    const accepted = accept();
    let restarted: Promise<void> | undefined;
    const onmessage = vi.fn<(message: unknown) => void>();
    Object.assign(transport, {
      onclose() {
        if (restarted === undefined) {
          restarted = transport.start();
          restarted.catch(() => undefined);
        }
      },
      onmessage,
    });
    const closing = transport.close();
    peer.end();
    await closing;
    assert(restarted !== undefined);
    await expect(restarted).resolves.toBeUndefined();

    const replacement = await accepted;
    replacement.end(serializeMessage(frame("replacement")));
    await expect.poll(() => onmessage.mock.calls).toEqual([[frame("replacement")]]);
  });

  it("R01-03 reports a consumer error and keeps draining frames without disconnecting", async () => {
    const { transport, connect } = await unixSockets();
    const error = new Error("consumer failed");
    const onerror = vi.fn<(error: Error) => void>();
    const onmessage = vi.fn<(message: unknown) => void>().mockImplementationOnce(() => {
      throw error;
    });
    Object.assign(transport, { onerror, onmessage });
    const peer = await connect();
    peer.write(serializeMessage(frame("first")) + serializeMessage(frame("second")));
    await expect.poll(() => onmessage.mock.calls.length).toBe(2);
    expect(onerror).toHaveBeenCalledExactlyOnceWith(error);
    const echoed = once(peer, "data");
    await transport.send(frame("third"));
    const data: unknown[] = await echoed;
    expect(data[0]).toEqual(Buffer.from(serializeMessage(frame("third"))));
  });

  it.each([
    { final: JSON.stringify(frame("last")), expected: [frame("first"), frame("last"), "close"] },
    { final: '{"jsonrpc":', expected: [frame("first"), "close"] },
    { final: '{"invalid":true}', expected: [frame("first"), "close"] },
  ])(
    "R01-04 drains valid unterminated frames before close and ignores $final when invalid",
    async ({ final, expected }) => {
      const { transport, connect } = await unixSockets();
      const events: unknown[] = [];
      const onerror = vi.fn<(error: Error) => void>();
      Object.assign(transport, {
        onmessage: (message: unknown) => events.push(message),
        onclose: () => events.push("close"),
        onerror,
      });
      const peer = await connect();
      peer.end(serializeMessage(frame("first")) + final);
      await expect.poll(() => events.at(-1)).toBe("close");
      expect(events).toEqual(expected);
      expect(onerror).not.toHaveBeenCalled();
    },
  );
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
    Object.defineProperties(defaults, Object.getOwnPropertyDescriptors(options)),
  );
}

it.skipIf(process.platform === "win32")(
  "R01-05 rejects a backpressured write when the child closes stdin but stays alive",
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
  "R01-06 truncates $name without adding replacement characters to diagnostics",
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

it("R01-07 finds a pipe error inside nested aggregates and causes, including cycles", async () => {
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

function mockPlatform(platform: NodeJS.Platform, home?: string): void {
  vi.doMock(import("node:os"), async (original) => ({
    ...(await original()),
    platform: () => platform,
    ...(home === undefined ? {} : { homedir: () => home }),
  }));
}

it("R01-08 respects mixed-case Windows mcp-remote config and literal override keys", async () => {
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
  "R01-09 falls back to the direct child when %s tree termination fails",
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

it("R01-10 skips the SDK import when launch was cancelled", async () => {
  const imported = vi.fn<() => void>();
  vi.doMock(import("@modelcontextprotocol/client/stdio"), async (original) => {
    imported();
    return original();
  });
  const controller = new AbortController();
  const reason = new Error("aborted before import");
  let preparing = true;
  await expect(
    createStdio([], {
      signal: controller.signal,
      get watchBrowserOAuth() {
        // The first read copies launch options into the command resolver.
        if (!preparing) {
          controller.abort(reason);
        }
        preparing = false;
        return false;
      },
    }),
  ).rejects.toBe(reason);
  expect(imported).not.toHaveBeenCalled();
});

it("R01-10 does not construct a transport when cancelled during the SDK import", async () => {
  const importing = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const constructed = vi.fn<() => void>();
  vi.doMock(import("@modelcontextprotocol/client/stdio"), async (original) => {
    importing.resolve(undefined);
    await release.promise;
    const sdk = await original();
    return {
      ...sdk,
      StdioClientTransport: class extends sdk.StdioClientTransport {
        constructor(...args: ConstructorParameters<typeof sdk.StdioClientTransport>) {
          super(...args);
          constructed();
        }
      },
    };
  });
  const controller = new AbortController();
  const reason = new Error("aborted during import");
  const result = createStdio([], { signal: controller.signal }).catch((error: unknown) => error);
  await importing.promise;
  controller.abort(reason);
  release.resolve(undefined);
  expect(await result).toBe(reason);
  expect(constructed).not.toHaveBeenCalled();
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

it("R01-11 ignores non-finite, negative, and future npx cache timestamps", async () => {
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

it("R01-12 prunes stale, malformed, and future npx cache entries without dropping fresh ones", async () => {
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

it("R01-13 shares npm exec across waiters and only the last cancellation kills it", async () => {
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

it("R01-13 isolates concurrent npm exec calls with different registry environments", async () => {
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
  "R01-14 validates a sibling npm that is %s",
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

it("R01-14 requires readable sibling npm command files on Windows", async () => {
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
  expect(access.mock.calls.filter(([path]) => path === sibling)).toEqual([
    [sibling, constants.R_OK],
    [sibling, constants.R_OK],
  ]);
});

it.skipIf(process.platform === "win32")(
  "R01-15 terminates active detached npm children when the actual host exits",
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
    const before = process.listenerCount("exit");
    void resolveNpxBinary(${JSON.stringify(npm)}, ["exec", "--package", "demo-pkg", "--", "demo-pkg"], undefined, { cwd: ${JSON.stringify(root)} });
    setInterval(() => {
      if (existsSync(${JSON.stringify(ready)})) process.exit(process.listenerCount("exit") - before === 1 ? 0 : 2);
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
  "R01-16 creates the adapter npx cache directory privately under a permissive umask",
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

it("R01-17 keeps cwd for explicit SSH configs and includes, even at absolute paths", async () => {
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

it.each(["darwin", "win32"] as const)(
  "R01-18 classifies executable case correctly on %s",
  async (platform) => {
    mockPlatform(platform);
    const { classifyNpxCommand } = await import("../../npx-invocation.ts");
    expect(classifyNpxCommand("/Tools/NPX")).toBe(platform === "win32" ? "npx" : null);
    expect(classifyNpxCommand("NPM.CMD")).toBe(platform === "win32" ? "npm" : null);
    expect(classifyNpxCommand("/Tools/npx")).toBe("npx");
    expect(classifyNpxCommand("npm.cmd")).toBe("npm");
  },
);
