import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hash } from "node:crypto";
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import {
  getAuthEntryAccount,
  readSecureAuthPayloadFromStore,
  removeAuthEntryFromStore,
  writeSecureAuthEntryToStore,
} from "../../credential-payloads.ts";
import { androidKeystoreStore } from "../../android-keystore.ts";
import { getAuthSecretStore, type AuthSecretStore } from "../../keyring-store.ts";
import {
  clearAllCredentials,
  formatOAuthCredentialStoreUnavailable,
  getAuthEntry,
  inspectAuthForUrl,
  OAuthCredentialStoreError,
  saveAuthEntry,
} from "../../mcp-auth.ts";

function createRecoveryHarness(): { harnessDir: string; storePath: string } {
  const harnessDir = mkdtempSync(join(tmpdir(), "pi-mcp-keyring-recovery-"));
  const keyctlPath = join(harnessDir, "keyctl");
  const helperPath = join(harnessDir, "helper.cjs");
  const storePath = join(harnessDir, "store.json");

  writeFileSync(
    keyctlPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" != "session" ] || [ "$2" != "-" ]; then exit 64; fi
shift 2
exec "$@"
`,
    { mode: 0o755 },
  );
  copyFileSync(new URL("../fixtures/file-keyring.cjs", import.meta.url), helperPath);

  process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"] = "keyrevoked";
  process.env["PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY"] = "1";
  process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL"] = keyctlPath;
  process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE"] = process.execPath;
  process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER"] = helperPath;
  process.env["PI_MCP_ADAPTER_FAKE_KEYRING_STORE"] = storePath;
  return { harnessDir, storePath };
}

function readRecoveryStore(storePath: string): Record<string, string> {
  return z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(storePath, "utf8")));
}

describe("cross-process credential locking", () => {
  let home: string;
  let store: string;
  const firstUrl = "https://first.invalid/mcp";
  const secondUrl = "https://second.invalid/mcp";
  const worker = fileURLToPath(new URL("../fixtures/credential-lock-worker.ts", import.meta.url));
  const busy =
    "OAuth credential storage is busy in another process. Retry after its operation finishes.";
  const original = {
    tokens: { accessToken: "x".repeat(5000), refreshToken: "refresh" },
    clientInfo: { clientId: "first-client" },
    codeVerifier: "verifier",
    oauthState: "state",
    futureMetadata: { kept: true },
    serverUrl: firstUrl,
  };
  const other = {
    tokens: { accessToken: "second-token" },
    clientInfo: { clientId: "second-client" },
    serverUrl: secondUrl,
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "credential-lock-"));
    store = join(home, "keyring.json");
    writeFileSync(store, "{}");
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function environment() {
    return {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: join(home, "agent"),
      PI_MCP_ADAPTER_FAKE_NATIVE_KEYRING: store,
    };
  }

  function lockPathFor(url = firstUrl): string {
    const account = getAuthEntryAccount({ serverName: "shared-credential-name", serverUrl: url });
    const key = hash("sha256", JSON.stringify(["fitch-mcp-adapter.oauth", account]), "hex");
    return join(home, ".fitch-mcp-adapter", "locks", `${key}.sqlite`);
  }

  function run(action: string, url = firstUrl) {
    return spawnSync(process.execPath, [worker, action, url], {
      env: {
        ...environment(),
        // The lock must not depend on which Pi or legacy-import directory is selected.
        PI_CODING_AGENT_DIR: join(home, "other-agent"),
        FITCH_MCP_OAUTH_DIR: join(home, "other-oauth"),
      },
      encoding: "utf8",
    });
  }

  async function runAsync(
    action: string,
    url = firstUrl,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [worker, action, url], {
        env: {
          ...environment(),
          PI_CODING_AGENT_DIR: join(home, "other-agent"),
          FITCH_MCP_OAUTH_DIR: join(home, "other-oauth"),
        },
        encoding: "utf8",
      });
      return { status: 0, stdout, stderr };
    } catch (error) {
      const stdout = error instanceof Error && "stdout" in error ? String(error.stdout) : "";
      const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
      const status =
        error instanceof Error && "code" in error && typeof error.code === "number"
          ? error.code
          : 1;
      return { status, stdout, stderr };
    }
  }

  function successful(action: string) {
    const result = run(action);
    expect(result.status, result.stderr).toBe(0);
    return z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout));
  }

  it(
    "serves OAuth HTTP handshakes and tool calls while another process reads the same credential",
    { timeout: 15_000 },
    async () => {
      const http = spawn(process.execPath, [worker, "http"], {
        env: environment(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let httpOutput = "";
      let httpError = "";
      http.stdout.setEncoding("utf8");
      http.stderr.setEncoding("utf8");
      http.stdout.on("data", (data: string) => {
        httpOutput += data;
      });
      http.stderr.on("data", (data: string) => {
        httpError += data;
      });
      const httpClosed = once(http, "close");
      const announcement: unknown = await once(http.stdout, "data");
      const [line] = z.tuple([z.string()]).parse(announcement);
      const { url } = z.object({ url: z.string() }).parse(JSON.parse(line));
      const reader = spawn(process.execPath, [worker, "read", url], {
        env: { ...environment(), PI_MCP_ADAPTER_PAUSE_CHUNK_READ: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let readOutput = "";
      reader.stdout.setEncoding("utf8");
      reader.stdout.on("data", (data: string) => {
        readOutput += data;
      });
      const readerClosed = once(reader, "close");
      try {
        const ready: unknown = await once(reader.stdout, "data");
        expect(ready).toEqual(["reading-chunk\n"]);
        http.stdin.end("x");
        expect(await httpClosed, httpError).toEqual([0, null]);
        const result: unknown = JSON.parse(httpOutput.slice(line.length));
        expect(result).toMatchObject({
          first: { content: [{ type: "text", text: "authorized" }] },
          second: { content: [{ type: "text", text: "authorized" }] },
        });
        const { methods } = z.object({ methods: z.array(z.string()) }).parse(result);
        expect(methods.filter((method) => method === "tools/call")).toHaveLength(2);
        expect(run("clear", url).status).toBe(1);
        reader.stdin.end("x");
        expect(await readerClosed).toEqual([0, null]);
        const readback: unknown = JSON.parse(readOutput.slice("reading-chunk\n".length));
        expect(readback).toMatchObject({ entry: { tokens: { accessToken: "x".repeat(5000) } } });
      } finally {
        http.kill("SIGKILL");
        reader.kill("SIGKILL");
        await httpClosed;
        await readerClosed;
      }
    },
  );

  it(
    "protects a chunked read from field updates and logout, then permits updates after release",
    { timeout: 30_000 },
    async () => {
      expect(successful("seed")).toEqual({ entry: original, other });
      const before = readFileSync(store, "utf8");
      expect(Object.keys(readRecoveryStore(store)).some((key) => key.includes(".chunk."))).toBe(
        true,
      );
      const reader = spawn(process.execPath, [worker, "read"], {
        env: { ...environment(), PI_MCP_ADAPTER_PAUSE_CHUNK_READ: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      reader.stdout.setEncoding("utf8");
      reader.stderr.setEncoding("utf8");
      reader.stdout.on("data", (data: string) => {
        stdout += data;
      });
      reader.stderr.on("data", (data: string) => {
        stderr += data;
      });
      const closed = once(reader, "close");
      try {
        const ready: unknown = await Promise.race([
          once(reader.stdout, "data"),
          closed.then(() => {
            throw new Error(`Credential reader exited before pausing: ${stderr}`);
          }),
        ]);
        expect(ready).toEqual(["reading-chunk\n"]);
        const attempts = [
          { action: "update", url: firstUrl, operation: "write" },
          { action: "clear", url: firstUrl, operation: "write" },
          { action: "client", url: firstUrl, operation: "write" },
          { action: "logout", url: firstUrl, operation: "remove" },
        ];
        const results = await Promise.all(
          attempts.map(async (attempt) => ({
            attempt,
            result: await runAsync(attempt.action, attempt.url),
          })),
        );
        for (const { attempt, result } of results) {
          expect(result.status, result.stderr).toBe(1);
          const receipt: unknown = JSON.parse(result.stdout);
          expect(receipt).toEqual({
            error: {
              code: "OAUTH_CREDENTIAL_STORE_UNAVAILABLE",
              operation: attempt.operation,
              message: busy,
            },
          });
          expect(readFileSync(store, "utf8")).toBe(before);
        }
        expect(successful("inspect")).toEqual({ status: "present", entry: original });
        expect(successful("read")).toEqual({ entry: original, other });
        reader.stdin.end("x");
        expect(await closed, stderr).toEqual([0, null]);
        const readback: unknown = JSON.parse(stdout.slice("reading-chunk\n".length));
        expect(readback).toEqual({ entry: original, other });
        expect(readFileSync(store, "utf8")).toBe(before);
      } finally {
        reader.kill("SIGKILL");
        await closed;
      }
      const { codeVerifier: _removed, ...cleared } = original;
      expect(successful("clear")).toEqual({ entry: cleared, other });
      const updated = successful("update");
      const updatedTokens = z
        .object({
          entry: z.object({
            tokens: z
              .object({
                accessToken: z.literal("updated-token"),
                catalogGrantId: z.string().min(1),
              })
              .strict(),
          }),
        })
        .parse(updated).entry.tokens;
      expect(updated).toEqual({
        entry: { ...cleared, tokens: updatedTokens },
        other,
      });
      expect(Object.keys(readRecoveryStore(store)).some((key) => key.includes(".chunk."))).toBe(
        false,
      );
    },
  );

  it(
    "waits for a brief concurrent reader via SQLite busy_timeout and skips write locks on absent reads",
    { timeout: 15_000 },
    async () => {
      successful("seed");
      const lockPath = lockPathFor(firstUrl);
      const holder = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../fixtures/storage-lock-worker.ts", import.meta.url)),
          "lock",
          lockPath,
          "read",
        ],
        { env: environment(), stdio: ["pipe", "pipe", "pipe"] },
      );
      holder.stdout.setEncoding("utf8");
      const closed = once(holder, "close");
      try {
        expect(await once(holder.stdout, "data")).toEqual(["locked\n"]);
        // An absent URL read must NOT escalate to an exclusive write lock while a reader holds the lock.
        const absentRead = await runAsync("read", "https://absent.invalid/mcp");
        expect(absentRead.status, absentRead.stderr).toBe(0);
        // A writer waits briefly (busy_timeout) and succeeds once the reader releases within 2.5s.
        const pendingWrite = runAsync("update", firstUrl);
        setTimeout(() => {
          holder.stdin.end("x");
        }, 200);
        const writeResult = await pendingWrite;
        expect(writeResult.status, writeResult.stderr).toBe(0);
        expect(await closed).toEqual([0, null]);
        expect(JSON.parse(writeResult.stdout)).toMatchObject({
          entry: { tokens: { accessToken: "updated-token" } },
        });
      } finally {
        holder.kill("SIGKILL");
        await closed;
      }
    },
  );

  it(
    "waits for a concurrent writer under 2.5s instead of aborting credential reads on SQLITE_BUSY",
    { timeout: 15_000 },
    async () => {
      successful("seed");
      const lockPath = lockPathFor(firstUrl);
      const holder = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../fixtures/storage-lock-worker.ts", import.meta.url)),
          "lock",
          lockPath,
          "write",
        ],
        { env: environment(), stdio: ["pipe", "pipe", "pipe"] },
      );
      holder.stdout.setEncoding("utf8");
      const closed = once(holder, "close");
      try {
        expect(await once(holder.stdout, "data")).toEqual(["locked\n"]);
        const pendingRead = runAsync("read", firstUrl);
        setTimeout(() => {
          holder.stdin.end("x");
        }, 350);
        const readResult = await pendingRead;
        expect(readResult.status, readResult.stderr).toBe(0);
        expect(await closed).toEqual([0, null]);
        expect(JSON.parse(readResult.stdout)).toMatchObject({
          entry: original,
          other,
        });
      } finally {
        holder.kill("SIGKILL");
        await closed;
      }
    },
  );

  it(
    "does not keep Node alive when waiting on a contended async storage lock",
    { timeout: 10_000 },
    async () => {
      const lockPath = join(home, ".fitch-mcp-adapter", "locks", "unref-wait.sqlite");
      const holder = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../fixtures/storage-lock-worker.ts", import.meta.url)),
          "lock",
          lockPath,
          "write",
        ],
        { env: environment(), stdio: ["pipe", "pipe", "pipe"] },
      );
      holder.stdout.setEncoding("utf8");
      const holderClosed = once(holder, "close");
      try {
        expect(await once(holder.stdout, "data")).toEqual(["locked\n"]);
        const waiterCode = [
          `import { withAsyncStorageLock } from ${JSON.stringify(new URL("../../storage-lock.ts", import.meta.url).href)};`,
          `void withAsyncStorageLock(${JSON.stringify(lockPath)}, async () => {}, { mode: "write", timeoutMs: 15_000, initialPollMs: 50, maxPollMs: 250, ref: false });`,
        ].join("\n");
        const startedAt = Date.now();
        const waiter = spawn(process.execPath, ["--input-type=module", "-e", waiterCode], {
          env: environment(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        const closed = await once(waiter, "close");
        const elapsedMs = Date.now() - startedAt;
        expect(closed).toEqual([0, null]);
        expect(elapsedMs).toBeLessThan(3_000);
      } finally {
        holder.kill("SIGKILL");
        await holderClosed;
      }
    },
  );
});

describe("Android OAuth storage with Termux:API", () => {
  const worker = resolve("__tests__/fixtures/android-keystore-worker.ts");
  const cli = readFileSync(new URL("../fixtures/termux-keystore.cjs", import.meta.url), "utf8");
  let home: string;
  let keys: string;
  let records: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pi-mcp-android-keystore-"));
    keys = join(home, "keys");
    records = join(home, ".fitch-mcp-adapter", "android");
    mkdirSync(keys);
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "termux-keystore"), `#!${process.execPath}\n${cli}`, {
      mode: 0o700,
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  type Damage = "tampered" | "lost-key";
  function run(phase: "seed" | "read-and-logout" | Damage | "short-signature"): void {
    const result = spawnSync(process.execPath, [worker, phase], {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PREFIX: home,
        PATH: home,
        TMPDIR: home,
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
      },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  }

  it(
    "persists encrypted records across processes and logs out only the exact URL",
    { timeout: 15_000 },
    () => {
      run("seed");
      const [file] = z.tuple([z.string().regex(/^[a-f0-9]{64}\.v1$/)]).parse(readdirSync(records));
      const path = join(records, file);
      expect(statSync(records).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path).includes("synthetic-token-")).toBe(false);
      expect(readdirSync(keys)).toHaveLength(1);

      run("read-and-logout");
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(keys)).toHaveLength(1);
    },
  );

  it.each<Damage>(["tampered", "lost-key"])(
    "reports an unavailable credential and recovers through OAuth logout: %s",
    { timeout: 15_000 },
    (phase) => {
      run(phase);
      expect(readdirSync(keys)).toHaveLength(1);
      expect(readdirSync(records)).toHaveLength(1);
    },
  );

  it("rejects a truncated signature before saving any credential", () => {
    writeFileSync(join(home, "bin", "short-signature"), "");
    run("short-signature");
    expect(existsSync(records) ? readdirSync(records) : []).toEqual([]);
  });

  it("regenerates a missing keystore alias on write even when a stale .v1 file remains", async () => {
    const previousHome = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const store = androidKeystoreStore(
        "fitch-mcp-adapter.oauth",
        join(home, "bin", "termux-keystore"),
      );
      await store.write("account-1", JSON.stringify({ tokens: { accessToken: "first" } }));
      expect(readdirSync(keys)).toHaveLength(1);
      expect(readdirSync(records)).toHaveLength(1);

      // Simulate losing the Android Keystore alias while the encrypted .v1 file remains on disk.
      const [keyFile] = z.tuple([z.string()]).parse(readdirSync(keys));
      rmSync(join(keys, keyFile));
      expect(readdirSync(keys)).toEqual([]);

      await store.write("account-1", JSON.stringify({ tokens: { accessToken: "recovered" } }));
      expect(readdirSync(keys)).toHaveLength(1);
      expect(await store.read("account-1")).toBe(
        JSON.stringify({ tokens: { accessToken: "recovered" } }),
      );
    } finally {
      if (previousHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previousHome;
      }
    }
  });
});

describe("OAuth credential-store diagnostics", () => {
  // Real adapter + published loader, simulated platform only; never an OS keychain.
  it.each(["missing", "unloadable", "working"])("diagnoses Android binding: %s", (mode) => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-android-loader-"));
    try {
      writeFileSync(join(home, "package.json"), '{"type":"module"}');
      for (const file of [
        "mcp-auth.ts",
        "auth-record-types.ts",
        "credential-payloads.ts",
        "credential-store-errors.ts",
        "keyring-store.ts",
        "android-keystore.ts",
        "storage-lock.ts",
        "keyring-recovery.ts",
        "agent-dir.ts",
        "config.ts",
        "config-contracts.ts",
        "config-diagnostics.ts",
        "config-disabled.ts",
        "config-discovery.ts",
        "config-file.ts",
        "config-imports.ts",
        "config-merge.ts",
        "config-native-pi.ts",
        "config-native-pi-exposure.ts",
        "config-native-pi-oauth.ts",
        "config-opencode.ts",
        "config-paths.ts",
        "config-protocol.ts",
        "config-server-scope.ts",
        "config-snapshot.ts",
        "config-types.ts",
        "config-validation.ts",
        "config-validation-hints.ts",
        "config-writes.ts",
        "types.ts",
        "ui-stream-constants.ts",
        "ui-stream-types.ts",
        "abort.ts",
        "utils.ts",
        "literal-secrets.ts",
        "metadata-freeze.ts",
        "logger.ts",
        "mcp-output-values.ts",
      ]) {
        cpSync(resolve(file), join(home, file));
      }
      mkdirSync(join(home, "roam"));
      cpSync(resolve("roam/terminal-text.ts"), join(home, "roam", "terminal-text.ts"));
      const modules = join(home, "node_modules");
      cpSync(resolve("node_modules/@napi-rs/keyring"), join(modules, "@napi-rs/keyring"), {
        recursive: true,
      });
      for (const dependency of ["smol-toml", "strip-json-comments", "zod"]) {
        symlinkSync(resolve("node_modules", dependency), join(modules, dependency), "dir");
      }
      if (mode !== "missing") {
        const binding = join(modules, "@napi-rs/keyring-android-arm64");
        mkdirSync(binding);
        writeFileSync(join(binding, "package.json"), '{"version":"2.1.0","main":"index.cjs"}');
        if (mode === "unloadable") {
          writeFileSync(
            join(binding, "index.cjs"),
            'throw new Error("synthetic binding cannot load");',
          );
        } else {
          copyFileSync(
            new URL("../fixtures/android-keyring-test-binding.cjs", import.meta.url),
            join(binding, "index.cjs"),
          );
        }
      }
      const result = spawnSync(
        process.execPath,
        [resolve("__tests__/fixtures/android-keyring-probe.mjs"), mode],
        {
          cwd: home,
          env: {
            HOME: home,
            PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
            PATH: dirname(process.execPath),
            TMPDIR: home,
          },
          encoding: "utf8",
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const receipt: unknown = JSON.parse(result.stdout);
      expect(receipt).toMatchObject({
        platform: "android",
        arch: "arm64",
        execPath: process.execPath,
        version: process.version,
        mode,
        passed: true,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    ["native error name", new Error("errSecInteractionNotAllowed")],
    ["native error message", new Error("User interaction is not allowed.")],
    ["OSStatus in the message", new Error("Security framework error: -25308")],
    ["numeric error code", Object.assign(new Error("Keychain access failed"), { code: -25308 })],
  ])("recognizes macOS Keychain interaction denial from the %s", (_label, nativeError) => {
    const bindingError = new Error("Couldn't access platform storage", { cause: nativeError });
    const error = new OAuthCredentialStoreError("write failed", "write", bindingError);
    const guidance =
      process.platform === "darwin"
        ? /macOS Keychain.*same session.*security unlock-keychain/
        : undefined;

    expect(error.message).toMatch(guidance ?? /^write failed$/);
    expect(formatOAuthCredentialStoreUnavailable(error)).toMatch(
      guidance ??
        /^OAuth credential store unavailable\. Configure or unlock the OS credential store and retry\.$/,
    );
  });

  it("recognizes a revoked Linux keyring through the error cause chain", () => {
    const nativeError = new Error("Couldn't access platform storage: KeyRevoked", {
      cause: new Error("KeyRevoked"),
    });
    const error = new OAuthCredentialStoreError("read failed", "read", nativeError);

    const message = formatOAuthCredentialStoreUnavailable(error);
    const expected =
      process.platform === "linux"
        ? ["Linux session keyring may be revoked", "fresh login/keyring session"]
        : ["OAuth credential store unavailable"];
    for (const text of expected) {
      expect(message).toContain(text);
    }
  });
});

describe("mcp-auth storage paths", () => {
  const originalEnv = {
    PI_MCP_ADAPTER_TEST_AUTH_STORE: process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"],
    PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY:
      process.env["PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY"],
    PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL: process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL"],
    PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE: process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE"],
    PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER: process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER"],
    PI_MCP_ADAPTER_FAKE_KEYRING_STORE: process.env["PI_MCP_ADAPTER_FAKE_KEYRING_STORE"],
    PI_MCP_ADAPTER_FAKE_KEYRING_FAIL: process.env["PI_MCP_ADAPTER_FAKE_KEYRING_FAIL"],
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("round-trips arbitrary configured server names in URL-scoped storage", async () => {
    const names = ["Cloudflare Workers", "сервер", "../escape", "@scope/name", ""];

    for (const [index, name] of names.entries()) {
      const token = `token-${index}`;
      await saveAuthEntry(
        { serverName: name, serverUrl: "https://example.com/mcp" },
        { tokens: { accessToken: token } },
      );

      expect(
        (await getAuthEntry({ serverName: name, serverUrl: "https://example.com/mcp" }))?.tokens
          ?.accessToken,
      ).toBe(token);
    }
  });

  it.each([
    { name: "tokens", payload: { tokens: { accessToken: 17 } } },
    { name: "client", payload: { clientInfo: { clientId: 17 } } },
    { name: "record", payload: [] },
  ])("rejects malformed stored $name data", async ({ name, payload }) => {
    const serverName = `invalid-${name}`;
    const identity = { serverName, serverUrl: "https://example.com/mcp" };
    const account = getAuthEntryAccount(identity);
    const store = await getAuthSecretStore("fitch-mcp-adapter.oauth");
    await store.write(account, JSON.stringify(payload));
    try {
      await expect(getAuthEntry(identity)).rejects.toThrow(/Invalid OAuth credential record/);
    } finally {
      await store.remove(account);
    }
    expect(await getAuthEntry(identity)).toBeUndefined();
  });

  it("preserves future JSON fields across secure writes and reads", async () => {
    const entry = {
      tokens: { accessToken: "stored-token", futureTokenMetadata: { version: 1 } },
      serverUrl: "https://example.com/mcp",
      futureEntryMetadata: { origin: "future" },
    };
    const identity = { serverName: "future-fields", serverUrl: "https://example.com/mcp" };
    await saveAuthEntry(identity, entry);
    expect(await getAuthEntry(identity)).toEqual(entry);
  });

  it("round-trips large secure-store entries", async () => {
    const accessToken = "x".repeat(5000);
    await saveAuthEntry(
      { serverName: "large-entry", serverUrl: "https://example.com/mcp" },
      { tokens: { accessToken } },
    );
    expect(
      (await getAuthEntry({ serverName: "large-entry", serverUrl: "https://example.com/mcp" }))
        ?.tokens?.accessToken,
    ).toBe(accessToken);
  });

  describe("Linux keyring recovery helper", () => {
    let harnessDir: string;
    let storePath: string;

    beforeEach(() => {
      ({ harnessDir, storePath } = createRecoveryHarness());
    });

    afterEach(() => {
      rmSync(harnessDir, { recursive: true, force: true });
    });

    it("routes revoked keyring operations through the helper", async () => {
      await saveAuthEntry(
        { serverName: "recovered", serverUrl: "https://example.com/mcp" },
        { tokens: { accessToken: "token" } },
      );
      expect(
        (await getAuthEntry({ serverName: "recovered", serverUrl: "https://example.com/mcp" }))
          ?.tokens?.accessToken,
      ).toBe("token");
      await clearAllCredentials({ serverName: "recovered", serverUrl: "https://example.com/mcp" });
      expect(readRecoveryStore(storePath)).toEqual({});
    });

    it("chunks large entries within the secure-store payload limit", async () => {
      const accessToken = "x".repeat(5000);
      await saveAuthEntry(
        { serverName: "large", serverUrl: "https://example.com/mcp" },
        { tokens: { accessToken } },
      );
      expect(
        (await getAuthEntry({ serverName: "large", serverUrl: "https://example.com/mcp" }))?.tokens
          ?.accessToken,
      ).toBe(accessToken);

      const store = readRecoveryStore(storePath);
      const chunkEntries = Object.entries(store).filter(([account]) => account.includes(".chunk."));
      const manifestPayload = Object.entries(store).find(
        ([account]) => !account.includes(".chunk."),
      )?.[1];
      expect(manifestPayload).toBeDefined();
      const manifest = z
        .object({ __piMcpAdapterOAuthChunked: z.number(), chunkCount: z.number() })
        .parse(JSON.parse(z.string().parse(manifestPayload)));
      expect(manifest.__piMcpAdapterOAuthChunked).toBe(1);
      expect(chunkEntries).toHaveLength(manifest.chunkCount);
      expect(chunkEntries.every(([, payload]) => payload.length <= 1800)).toBe(true);
    });

    it("keeps the committed chunks readable after an identical rewrite fails midway", async () => {
      const identity = { serverName: "rewrite", serverUrl: "https://example.com/mcp" };
      const entry = { tokens: { accessToken: "x".repeat(5000) } };
      await saveAuthEntry(identity, entry);
      const before = readRecoveryStore(storePath);
      const chunk = z.string().parse(Object.keys(before).find((key) => key.endsWith(".1")));
      process.env["PI_MCP_ADAPTER_FAKE_KEYRING_FAIL"] = `write:${chunk}`;
      await expect(saveAuthEntry(identity, entry)).rejects.toThrow(OAuthCredentialStoreError);
      expect(readRecoveryStore(storePath)).toEqual(before);
      expect((await getAuthEntry(identity))?.tokens).toEqual(entry.tokens);
    });

    it("removes obsolete chunks on logout after replacement cleanup failed", async () => {
      const identity = { serverName: "stale", serverUrl: "https://example.com/mcp" };
      await saveAuthEntry(identity, { tokens: { accessToken: "x".repeat(5000) } });
      const chunk = z
        .string()
        .parse(Object.keys(readRecoveryStore(storePath)).find((key) => key.endsWith(".1")));
      process.env["PI_MCP_ADAPTER_FAKE_KEYRING_FAIL"] = `remove:${chunk}`;
      await saveAuthEntry(identity, { tokens: { accessToken: "replacement" } });
      expect((await getAuthEntry(identity))?.tokens?.accessToken).toBe("replacement");
      expect(readRecoveryStore(storePath)[chunk]).toBeDefined();

      delete process.env["PI_MCP_ADAPTER_FAKE_KEYRING_FAIL"];
      await clearAllCredentials(identity);
      expect(readRecoveryStore(storePath)).toEqual({});
    });

    it("reports unavailable status when a chunk is missing", async () => {
      const serverUrl = "https://example.com/mcp";
      await saveAuthEntry(
        { serverName: "corrupt", serverUrl },
        { tokens: { accessToken: "x".repeat(5000) } },
      );
      const store = readRecoveryStore(storePath);
      const missingChunk = z
        .string()
        .parse(Object.keys(store).find((account) => account.includes(".chunk.")));
      delete store[missingChunk];
      writeFileSync(storePath, JSON.stringify(store));
      expect((await inspectAuthForUrl({ serverName: "corrupt", serverUrl })).status).toBe(
        "unavailable",
      );
    });

    it("cleans stale chunks when a large entry is replaced", async () => {
      await saveAuthEntry(
        { serverName: "shrinking", serverUrl: "https://example.com/mcp" },
        { tokens: { accessToken: "x".repeat(5000) } },
      );
      await saveAuthEntry(
        { serverName: "shrinking", serverUrl: "https://example.com/mcp" },
        { tokens: { accessToken: "small" } },
      );

      expect(
        (await getAuthEntry({ serverName: "shrinking", serverUrl: "https://example.com/mcp" }))
          ?.tokens?.accessToken,
      ).toBe("small");
      const accounts = Object.keys(readRecoveryStore(storePath));
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).not.toContain(".chunk.");
    });

    it("removes chunk payloads when credentials are cleared", async () => {
      await saveAuthEntry(
        { serverName: "removing", serverUrl: "https://example.com/mcp" },
        { tokens: { accessToken: "x".repeat(5000) } },
      );
      expect(
        Object.keys(readRecoveryStore(storePath)).some((account) => account.includes(".chunk.")),
      ).toBe(true);
      await clearAllCredentials({ serverName: "removing", serverUrl: "https://example.com/mcp" });
      expect(readRecoveryStore(storePath)).toEqual({});
    });

    it("runs keyctl recovery asynchronously without blocking the event loop", async () => {
      const marker = join(harnessDir, "event-loop-ticked");
      const keyctlPath = process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL"];
      expect(keyctlPath).toBeDefined();
      writeFileSync(
        z.string().parse(keyctlPath),
        `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" != "session" ] || [ "$2" != "-" ]; then exit 64; fi
for _ in $(seq 1 200); do
  if [ -f "${marker}" ]; then break; fi
  sleep 0.01
done
if [ ! -f "${marker}" ]; then exit 77; fi
shift 2
exec "$@"
`,
        { mode: 0o755 },
      );
      const timer = setTimeout(() => {
        writeFileSync(marker, "ticked");
      }, 25);
      try {
        await saveAuthEntry(
          { serverName: "async-recovery", serverUrl: "https://example.com/mcp" },
          { tokens: { accessToken: "non-blocking-token" } },
        );
        expect(existsSync(marker)).toBe(true);
        expect(
          (
            await getAuthEntry({
              serverName: "async-recovery",
              serverUrl: "https://example.com/mcp",
            })
          )?.tokens?.accessToken,
        ).toBe("non-blocking-token");
      } finally {
        clearTimeout(timer);
      }
    });

    it("reports packaged helper failures as structured JSON with exit code zero", () => {
      const result = spawnSync(process.execPath, [resolve("mcp-keyring-helper.cjs")], {
        input: '{"operation":"invalid"}\n',
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const response: unknown = JSON.parse(result.stdout);
      expect(response).toEqual({ ok: false, error: "invalid operation" });
    });
  });

  it("does not use the recovery helper for generic secure-store failures", async () => {
    const harnessDir = mkdtempSync(join(tmpdir(), "pi-mcp-keyring-no-recovery-"));
    const keyctlPath = join(harnessDir, "keyctl");
    const storePath = join(harnessDir, "store.json");
    writeFileSync(keyctlPath, "#!/usr/bin/env bash\nexit 99\n", { mode: 0o755 });

    process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"] = "unavailable";
    process.env["PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY"] = "1";
    process.env["PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL"] = keyctlPath;
    process.env["PI_MCP_ADAPTER_FAKE_KEYRING_STORE"] = storePath;

    await expect(
      getAuthEntry({ serverName: "generic-unavailable", serverUrl: "https://example.com/mcp" }),
    ).rejects.toThrow(/OS secure credential store/);
    expect(existsSync(storePath)).toBe(false);
    rmSync(harnessDir, { recursive: true, force: true });
  });

  it("skips oversized stale chunk bookkeeping during logout instead of looping indefinitely", async () => {
    const account = getAuthEntryAccount({
      serverName: "oversized-stale",
      serverUrl: "https://example.com/mcp",
    });
    const staleAccount = `${account}.stale`;
    const records = new Map<string, string>([
      [account, JSON.stringify({ tokens: { accessToken: "live-token" } })],
      [
        staleAccount,
        JSON.stringify({
          __piMcpAdapterOAuthStaleChunks: 1,
          staleChunks: [{ chunkCount: 1e20, chunkDigest: "0123456789abcdef" }],
        }),
      ],
    ]);
    const removed: string[] = [];
    const store: AuthSecretStore = {
      read: async (key) => records.get(key),
      write: async (key, value) => {
        records.set(key, value);
      },
      remove: async (key) => {
        removed.push(key);
        records.delete(key);
      },
    };

    await removeAuthEntryFromStore(store, "oversized-stale", account);

    expect(removed).toEqual([staleAccount, account]);
    expect(records.size).toBe(0);
  });

  it("rejects stale bookkeeping exceeding total chunk budget and oversized writes symmetrically", async () => {
    const account = getAuthEntryAccount({
      serverName: "budget-limit",
      serverUrl: "https://example.com/mcp",
    });
    const staleAccount = `${account}.stale`;
    const records = new Map<string, string>([
      [account, JSON.stringify({ tokens: { accessToken: "live-token" } })],
      [
        staleAccount,
        JSON.stringify({
          __piMcpAdapterOAuthStaleChunks: 1,
          staleChunks: [
            { chunkCount: 1024, chunkDigest: "0123456789abcde0" },
            { chunkCount: 1024, chunkDigest: "0123456789abcde1" },
            { chunkCount: 1024, chunkDigest: "0123456789abcde2" },
            { chunkCount: 1024, chunkDigest: "0123456789abcde3" },
            { chunkCount: 1, chunkDigest: "0123456789abcde4" },
          ],
        }),
      ],
    ]);
    const removed: string[] = [];
    const writes: string[] = [];
    const store: AuthSecretStore = {
      read: async (key) => records.get(key),
      write: async (key, value) => {
        writes.push(key);
        records.set(key, value);
      },
      remove: async (key) => {
        removed.push(key);
        records.delete(key);
      },
    };

    await removeAuthEntryFromStore(store, "budget-limit", account);
    expect(removed).toEqual([staleAccount, account]);
    expect(records.size).toBe(0);

    await expect(
      writeSecureAuthEntryToStore(store, "budget-limit", account, {
        tokens: { accessToken: "x".repeat(1800 * 1025) },
      }),
    ).rejects.toThrow(/OS secure credential store/);
    expect(writes).toEqual([]);
  });

  it("drains old stale refs before rotation at budget limit and fails cleanly if draining fails", async () => {
    const account = getAuthEntryAccount({
      serverName: "drain-before-rotate",
      serverUrl: "https://example.com/mcp",
    });
    const staleAccount = `${account}.stale`;
    const previousPayload = JSON.stringify({ tokens: { accessToken: "a".repeat(2000) } });
    const previousManifest = {
      __piMcpAdapterOAuthChunked: 1,
      chunkCount: 2,
      chunkDigest: hash("sha256", previousPayload, "hex").slice(0, 16),
    };
    const existingStale = [
      { chunkCount: 1024, chunkDigest: "0123456789abcde0" },
      { chunkCount: 1024, chunkDigest: "0123456789abcde1" },
      { chunkCount: 1024, chunkDigest: "0123456789abcde2" },
      { chunkCount: 1024, chunkDigest: "0123456789abcde3" },
    ];
    const records = new Map<string, string>([
      [account, JSON.stringify(previousManifest)],
      [
        staleAccount,
        JSON.stringify({ __piMcpAdapterOAuthStaleChunks: 1, staleChunks: existingStale }),
      ],
    ]);
    let failRemoves = true;
    const writes: string[] = [];
    const removedDigests = new Set<string>();
    const store: AuthSecretStore = {
      read: async (key) => records.get(key),
      write: async (key, value) => {
        writes.push(key);
        records.set(key, value);
      },
      remove: async (key) => {
        if (failRemoves) {
          throw new Error("keyring busy");
        }
        const match = /\.chunk\.([a-f0-9]{16})\./.exec(key);
        if (match?.[1] !== undefined) {
          removedDigests.add(match[1]);
        }
        records.delete(key);
      },
    };

    await expect(
      writeSecureAuthEntryToStore(store, "drain-before-rotate", account, {
        tokens: { accessToken: "b".repeat(2000) },
      }),
    ).rejects.toThrow(/OS secure credential store/);
    expect(writes).toEqual([]);
    expect(JSON.parse(records.get(staleAccount) ?? "{}")).toEqual({
      __piMcpAdapterOAuthStaleChunks: 1,
      staleChunks: existingStale,
    });

    failRemoves = false;
    await writeSecureAuthEntryToStore(store, "drain-before-rotate", account, {
      tokens: { accessToken: "b".repeat(2000) },
    });
    expect(removedDigests.has("0123456789abcde0")).toBe(true);
    expect(records.has(staleAccount)).toBe(false);
  });

  it("protects live chunks by digest when pre-commit draining encounters a colliding stale count", async () => {
    const account = getAuthEntryAccount({
      serverName: "digest-overlap",
      serverUrl: "https://example.com/mcp",
    });
    const staleAccount = `${account}.stale`;
    const livePayload = JSON.stringify({ tokens: { accessToken: "a".repeat(2000) } });
    const liveDigest = hash("sha256", livePayload, "hex").slice(0, 16);
    const liveManifest = {
      __piMcpAdapterOAuthChunked: 1,
      chunkCount: 2,
      chunkDigest: liveDigest,
    };
    const chunk0 = `${account}.chunk.${liveDigest}.0`;
    const chunk1 = `${account}.chunk.${liveDigest}.1`;
    const records = new Map<string, string>([
      [account, JSON.stringify(liveManifest)],
      [chunk0, livePayload.slice(0, 1800)],
      [chunk1, livePayload.slice(1800)],
      [
        staleAccount,
        JSON.stringify({
          __piMcpAdapterOAuthStaleChunks: 1,
          staleChunks: [
            { chunkCount: 1024, chunkDigest: liveDigest },
            { chunkCount: 1024, chunkDigest: "0123456789abcde1" },
            { chunkCount: 1024, chunkDigest: "0123456789abcde2" },
            { chunkCount: 1024, chunkDigest: "0123456789abcde3" },
          ],
        }),
      ],
    ]);
    const removedKeys: string[] = [];
    const store: AuthSecretStore = {
      read: async (key) => records.get(key),
      write: async (key, value) => {
        if (key.includes(".chunk.")) {
          throw new Error("chunk write failed");
        }
        records.set(key, value);
      },
      remove: async (key) => {
        removedKeys.push(key);
        records.delete(key);
      },
    };

    await expect(
      writeSecureAuthEntryToStore(store, "digest-overlap", account, {
        tokens: { accessToken: "b".repeat(2000) },
      }),
    ).rejects.toThrow(/OS secure credential store/);

    expect(removedKeys.some((key) => key.includes(`.chunk.${liveDigest}.`))).toBe(false);
    expect(records.get(chunk0)).toBe(livePayload.slice(0, 1800));
    expect(records.get(chunk1)).toBe(livePayload.slice(1800));
  });

  it("does not split UTF-16 surrogate pairs across chunk boundaries during UTF-8 round-trip", async () => {
    const account = getAuthEntryAccount({
      serverName: "surrogate-boundary",
      serverUrl: "https://example.com/mcp",
    });
    const records = new Map<string, string>();
    // Simulate real OS keyrings that encode/decode each chunk as UTF-8 (replacing lone surrogates with U+FFFD).
    const utf8Store: AuthSecretStore = {
      read: async (key) => records.get(key),
      write: async (key, value) => {
        records.set(key, Buffer.from(value, "utf8").toString("utf8"));
      },
      remove: async (key) => {
        records.delete(key);
      },
    };

    const prefix = JSON.stringify({ tokens: { accessToken: "" } });
    const prefixBeforeValue = prefix.indexOf('""') + 1;
    // Place a surrogate pair ("😀", 2 UTF-16 code units) so its high surrogate lands at index 1799
    // and its low surrogate lands at index 1800, with total serialized length equal to 3600 (2 * 1800)
    // so stepping back forces a 3rd chunk.
    const padBeforeEmoji = 1799 - prefixBeforeValue;
    const padAfterEmoji = 3600 - (prefix.length + padBeforeEmoji + 2);
    const accessToken = `${"a".repeat(padBeforeEmoji)}😀${"b".repeat(padAfterEmoji)}`;
    const entry = { tokens: { accessToken } };
    expect(JSON.stringify(entry)).toHaveLength(3600);

    await writeSecureAuthEntryToStore(utf8Store, "surrogate-boundary", account, entry);

    const chunkEntries = [...records.entries()].filter(([key]) => key.includes(".chunk."));
    expect(chunkEntries).toHaveLength(3);
    for (const [, chunk] of chunkEntries) {
      expect(chunk.length).toBeLessThanOrEqual(1800);
      expect(chunk).not.toContain("\uFFFD");
    }
    const readback = await readSecureAuthPayloadFromStore(utf8Store, "surrogate-boundary", account);
    expect(readback?.payload).toBe(JSON.stringify(entry));
  });

  it("throws OAuthCredentialStoreError on chunk digest mismatch when a chunk is tampered", async () => {
    const account = getAuthEntryAccount({
      serverName: "chunk-digest-mismatch",
      serverUrl: "https://example.com/mcp",
    });
    const records = new Map<string, string>();
    const store: AuthSecretStore = {
      read: async (key) => records.get(key),
      write: async (key, value) => {
        records.set(key, value);
      },
      remove: async (key) => {
        records.delete(key);
      },
    };

    await writeSecureAuthEntryToStore(store, "chunk-digest-mismatch", account, {
      tokens: { accessToken: "a".repeat(2500) },
    });
    const chunk0Key = z.string().parse([...records.keys()].find((key) => key.endsWith(".0")));
    const originalChunk0 = z.string().parse(records.get(chunk0Key));
    records.set(chunk0Key, originalChunk0.replace("aaaa", "bbbb"));

    await expect(
      readSecureAuthPayloadFromStore(store, "chunk-digest-mismatch", account),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof OAuthCredentialStoreError &&
        error.operation === "read" &&
        error.cause instanceof Error &&
        /digest mismatch/.test(error.cause.message),
    );
  });
});
