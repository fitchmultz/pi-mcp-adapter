import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import childProcess, { spawnSync } from "node:child_process";
import crypto, { hash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AndroidKeystoreError, androidKeystoreStore } from "../../android-keystore.ts";
import { catalogGrantId, isTokenExpired } from "../../auth-record-types.ts";
import { catalogAuthHash, sharedCatalogEntry } from "../../catalog-auth.ts";
import {
  authSecretChunkSize,
  readSecureAuthPayloadFromStore,
  removeAuthEntryFromStore,
  writeSecureAuthEntryToStore,
} from "../../credential-payloads.ts";
import {
  formatOAuthCredentialStoreUnavailable,
  InvalidOAuthCredentialRecordError,
  OAuthCredentialStoreError,
} from "../../credential-store-errors.ts";
import {
  linuxKeyringRecoveryAuthSecretStore,
  shouldAttemptLinuxKeyringRecovery,
} from "../../keyring-recovery.ts";
import { getAuthLockDir, withAuthSecretLock, type AuthSecretStore } from "../../keyring-store.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
import { StorageLockBusyError } from "../../storage-lock.ts";

const server = "test";
const account = "account";
const staleAccount = `${account}.stale`;
const entry = { tokens: { accessToken: "test-token" } };
const missingEnv = "PI_MCP_TEST_CATALOG_MISSING_ENV";

function storeFixture() {
  const records = new Map<string, string>();
  const store = {
    read: (name: string) => Promise.resolve(records.get(name)),
    write: vi.fn<AuthSecretStore["write"]>((name, value) => {
      records.set(name, value);
      return Promise.resolve();
    }),
    remove: vi.fn<AuthSecretStore["remove"]>((name) => {
      records.delete(name);
      return Promise.resolve();
    }),
  } satisfies AuthSecretStore;
  return { records, store };
}

describe("OAuth credential chunks", () => {
  it("fits Windows Credential Manager's UTF-16 limit without slicing surrogate pairs", async () => {
    const { records, store } = storeFixture();
    const accessToken = `${"x".repeat(1173)}💡${"🔑".repeat(1000)}`;
    const payload = JSON.stringify({ tokens: { accessToken } });
    expect(authSecretChunkSize("win32")).toBe(1200);
    expect(authSecretChunkSize("linux")).toBe(1800);
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    let written: Promise<void>;
    try {
      written = writeSecureAuthEntryToStore(store, server, account, { tokens: { accessToken } });
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
    await written;
    const chunks = [...records].filter(([key]) => key.startsWith(`${account}.chunk.`));
    expect(chunks.map(([, value]) => value.length)).toEqual([1199, 1200, payload.length - 2399]);
    for (const [, value] of chunks) {
      expect(Buffer.byteLength(value, "utf16le")).toBeLessThanOrEqual(2560);
      expect(value.isWellFormed()).toBe(true);
    }
    await expect(readSecureAuthPayloadFromStore(store, server, account)).resolves.toMatchObject({
      payload,
    });
  });

  it.each(["not JSON", '{"__piMcpAdapterOAuthStaleChunks":1,"staleChunks":[]}'])(
    "discards empty stale bookkeeping only after commit (%s)",
    async (stale) => {
      const { records, store } = storeFixture();
      records.set(staleAccount, stale);
      store.write.mockRejectedValueOnce(new Error("commit failed"));
      await expect(
        writeSecureAuthEntryToStore(store, server, account, entry),
      ).rejects.toBeInstanceOf(OAuthCredentialStoreError);
      expect(records.get(staleAccount)).toBe(stale);
      store.remove.mockRejectedValueOnce(new Error("cleanup failed"));
      await writeSecureAuthEntryToStore(store, server, account, entry);
      expect(records.get(account)).toBe(JSON.stringify(entry));
      expect(records.get(staleAccount)).toBe(stale);
      await writeSecureAuthEntryToStore(store, server, account, entry);
      expect(records.has(staleAccount)).toBe(false);
    },
  );

  const chunkDigest = "0000000000000000";
  const chunkAccount = (index: number) => `${account}.chunk.${chunkDigest}.${index}`;

  it("attempts later chunks even when more than one deletion fails", async () => {
    const { records, store } = storeFixture();
    records.set(
      account,
      JSON.stringify({ __piMcpAdapterOAuthChunked: 1, chunkDigest, chunkCount: 3 }),
    );
    records.set(chunkAccount(2), "last chunk");
    const first = new Error("first failed");
    const second = new Error("second failed");
    store.remove.mockRejectedValueOnce(first).mockRejectedValueOnce(second);
    const result = removeAuthEntryFromStore(store, server, account);
    await expect(result).rejects.toMatchObject({ cause: { errors: [first, second] } });
    await expect(result).rejects.toHaveProperty("cause", expect.any(AggregateError));
    expect(records.has(chunkAccount(2))).toBe(false);
    expect(records.has(account)).toBe(true);
  });

  it("keeps live chunks away from stale cleanup even when the counts differ", async () => {
    const { records, store } = storeFixture();
    records.set(
      account,
      JSON.stringify({ __piMcpAdapterOAuthChunked: 1, chunkDigest, chunkCount: 1 }),
    );
    records.set(
      staleAccount,
      JSON.stringify({
        __piMcpAdapterOAuthStaleChunks: 1,
        staleChunks: [{ chunkDigest, chunkCount: 2 }],
      }),
    );
    records.set(chunkAccount(0), "live");
    const failed = new Error("stale bookkeeping deletion failed");
    store.remove.mockImplementationOnce((key) =>
      Promise.reject(key === staleAccount ? failed : new Error("attempted to remove a live chunk")),
    );
    await expect(removeAuthEntryFromStore(store, server, account)).rejects.toMatchObject({
      cause: failed,
    });
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(staleAccount);
    expect(records.get(chunkAccount(0))).toBe("live");
  });

  it.each([undefined, "damaged token"])(
    "diagnoses damaged chunks (%s) without altering the error",
    async (chunk) => {
      const { records, store } = storeFixture();
      records.set(
        account,
        JSON.stringify({ __piMcpAdapterOAuthChunked: 1, chunkDigest, chunkCount: 1 }),
      );
      if (chunk !== undefined) {
        records.set(chunkAccount(0), chunk);
      }
      const error: unknown = await readSecureAuthPayloadFromStore(store, server, account).catch(
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(OAuthCredentialStoreError);
      if (!(error instanceof OAuthCredentialStoreError)) {
        throw new Error("Expected an OAuth store error");
      }
      const cause = error.cause;
      expect(formatOAuthCredentialStoreUnavailable(error)).toBe(
        "OAuth credential record is incomplete or corrupted. Run /mcp logout <server> and sign in again.",
      );
      expect(error).toMatchObject({
        code: "OAUTH_CREDENTIAL_STORE_UNAVAILABLE",
        operation: "read",
      });
      expect(error.cause).toBe(cause);
    },
  );
});

describe("OAuth credential diagnostics", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("identifies typed busy errors without relying on the native error text", () => {
    const busy = new StorageLockBusyError("credentials.sqlite", new Error("native error"));
    const failure = new OAuthCredentialStoreError("read failed", "read", busy);
    expect(formatOAuthCredentialStoreUnavailable(failure)).toContain("busy in another process");
  });

  it("does not classify phrases from server names as store failures", () => {
    vi.stubEnv("PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY", "1");
    vi.stubEnv("PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY", undefined);
    const failure = new OAuthCredentialStoreError(
      "Server name: SQLITE_BUSY KeyRevoked Missing OAuth credential chunk test",
      "read",
      new Error("unrelated error"),
    );
    expect(formatOAuthCredentialStoreUnavailable(failure)).toContain("Configure or unlock");
    expect(shouldAttemptLinuxKeyringRecovery(failure)).toBe(false);
    expect(
      shouldAttemptLinuxKeyringRecovery(
        new InvalidOAuthCredentialRecordError("Invalid credential for KeyRevoked"),
      ),
    ).toBe(false);
    expect(
      shouldAttemptLinuxKeyringRecovery(
        new OAuthCredentialStoreError(
          "read",
          "read",
          new InvalidOAuthCredentialRecordError("KeyRevoked"),
        ),
      ),
    ).toBe(false);
    expect(
      shouldAttemptLinuxKeyringRecovery(
        new OAuthCredentialStoreError("read", "read", new Error("key has been revoked")),
      ),
    ).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("OS credential storage boundaries", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pi-mcp-credentials-hardening-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  });

  function executable(name: string, source: string): string {
    const path = join(home, `${name}.cjs`);
    writeFileSync(path, `#!${process.execPath}\n${source}`, { mode: 0o700 });
    return path;
  }

  function recovery(source: string): AuthSecretStore {
    vi.stubEnv("PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL", executable("keyctl", source));
    return linuxKeyringRecoveryAuthSecretStore("test");
  }

  it("tightens only the adapter-owned OAuth lock directories", async () => {
    const adapter = join(home, ".fitch-mcp-adapter");
    const locks = getAuthLockDir();
    chmodSync(home, 0o755);
    mkdirSync(locks, { recursive: true, mode: 0o755 });
    chmodSync(adapter, 0o755);
    chmodSync(locks, 0o755);
    await withAuthSecretLock("test", account, "write", () => Promise.resolve());
    expect(statSync(locks).mode & 0o777).toBe(0o700);
    expect(statSync(adapter).mode & 0o777).toBe(0o700);
    expect(statSync(home).mode & 0o777).toBe(0o755);
  });

  it("wraps a release-only lock error and preserves an operation's own AggregateError", async () => {
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    const release = new Error("rollback failed");
    const result = withAuthSecretLock("test", account, "write", () => {
      exec.mockImplementationOnce(() => {
        throw release;
      });
      return Promise.resolve();
    });
    await expect(result).rejects.toBeInstanceOf(OAuthCredentialStoreError);
    await expect(result).rejects.toMatchObject({
      operation: "write",
      cause: { errors: [release] },
    });
    const operation = new AggregateError([new Error("operation failed")]);
    await expect(
      withAuthSecretLock("test", account, "write", () => Promise.reject(operation)),
    ).rejects.toBe(operation);
  });

  it.each([
    [
      'process.stdout.write(Buffer.concat([Buffer.from(\'{"ok":true,"found":true,"value":"\'), Buffer.from([0xff]), Buffer.from(\'"}\')]));',
      "invalid UTF-8",
    ],
    ["process.stdout.write(Buffer.alloc(1024 * 1024 + 1));", "output exceeded 1 MiB"],
    ['process.kill(process.pid, "SIGTERM");', "terminated by SIGTERM"],
    ["process.stdout.write('{\"ok\":true}');", "invalid read response"],
    ['process.stdout.write(\'{"ok":true,"found":"false"}\');', "invalid read response"],
    ['process.stdout.write(\'{"ok":false,"error":{}}\');', "Linux keyring recovery helper failed"],
    [
      'process.stdout.write(\'{"ok":false,"error":"   "}\');',
      "Linux keyring recovery helper failed",
    ],
  ])("validates the recovery subprocess response (%s)", async (source, message) => {
    await expect(recovery(source).read(account)).rejects.toHaveProperty(
      "message",
      expect.stringContaining(message),
    );
  });

  it("returns an explicit absence and accepts a meaningful helper error", async () => {
    await expect(
      recovery('process.stdout.write(\'{"ok":true,"found":false}\');').read(account),
    ).resolves.toBeUndefined();
    await expect(
      recovery('process.stdout.write(\'{"ok":false,"error":"missing keyring"}\');').read(account),
    ).rejects.toThrow("missing keyring");
  });

  it.each([
    [Buffer.from(`{"operation":"invalid","data":"${"é".repeat(530_000)}"}`), "request too large"],
    [
      Buffer.concat([
        Buffer.from('{"operation":"invalid","data":"'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
      "encoded data",
    ],
  ])("handles malformed helper stdin without failing the process (%#)", (input, expected) => {
    const helper = fileURLToPath(new URL("../../mcp-keyring-helper.cjs", import.meta.url));
    const result = spawnSync(process.execPath, [helper], { input, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const response: unknown = JSON.parse(result.stdout);
    expect(response).toHaveProperty("ok", false);
    expect(response).toHaveProperty("error", expect.stringContaining(expected));
  });

  it.each([
    ["keyring", "Linux keyring recovery helper timed out"],
    [
      "android",
      "Android Keystore credential storage failed. Check Termux:API and termux-keystore.",
    ],
  ])("stops an unresponsive %s subprocess after a grace period", async (backend, message) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const marker = join(home, "signal");
    vi.stubEnv("PI_MCP_TEST_SIGNAL_MARKER", marker);
    const source = `
      const { writeFileSync } = require("node:fs");
      const marker = process.env.PI_MCP_TEST_SIGNAL_MARKER;
      process.on("SIGTERM", () => writeFileSync(marker, "SIGTERM"));
      setInterval(() => {}, 1000);
      writeFileSync(marker, "ready");
    `;
    const exec = vi.spyOn(childProcess, "execFile");
    syncBuiltinESMExports();
    const result =
      backend === "keyring"
        ? recovery(source).read(account)
        : androidKeystoreStore("test", executable("termux", source)).remove(account);
    const failure: Promise<unknown> = result.catch((error: unknown) => error);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
    const child: unknown = exec.mock.results[0]?.value;
    expect(child).toBeInstanceOf(childProcess.ChildProcess);
    if (!(child instanceof childProcess.ChildProcess)) {
      throw new Error("Expected credential subprocess");
    }
    try {
      await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("ready"));
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("SIGTERM"));
      expect(child.signalCode).toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"));
      expect(await failure).toHaveProperty("message", message);
    } finally {
      child.kill("SIGKILL");
      await failure;
    }
  });

  function android() {
    const source = readFileSync(
      new URL("../fixtures/termux-keystore.cjs", import.meta.url),
      "utf8",
    );
    mkdirSync(join(home, "keys"));
    const command = join(home, "bin", "termux-keystore");
    mkdirSync(join(home, "bin"));
    writeFileSync(command, `#!${process.execPath}\n${source}`, { mode: 0o700 });
    return androidKeystoreStore("test", command);
  }

  it("durably replaces Android records, restricts directories, and wipes both derived keys", async () => {
    const store = android();
    const parent = join(home, ".fitch-mcp-adapter");
    const directory = join(parent, "android");
    mkdirSync(directory, { recursive: true });
    chmodSync(parent, 0o755);
    chmodSync(directory, 0o755);
    const events: string[] = [];
    const open = fsPromises.open;
    vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(() => {
        events.push(flags === "wx" ? "sync file" : "sync directory");
        return sync();
      });
      return handle;
    });
    const rename = fsPromises.rename;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (source, target) => {
      await rename(source, target);
      events.push("rename");
    });
    const rm = vi.spyOn(fsPromises, "rm");
    const cipher = vi.spyOn(crypto, "createCipheriv");
    const decipher = vi.spyOn(crypto, "createDecipheriv");
    syncBuiltinESMExports();

    await store.write(account, "test credential");
    expect(events).toEqual(["sync file", "rename", "sync directory"]);
    expect(statSync(parent).mode & 0o777).toBe(0o700);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(rm).not.toHaveBeenCalled();
    await expect(store.read(account)).resolves.toBe("test credential");
    expect(cipher.mock.calls[0]?.[1]).toEqual(Buffer.alloc(32));
    expect(decipher.mock.calls[0]?.[1]).toEqual(Buffer.alloc(32));
  });

  it("does not use a symlinked Android record directory", async () => {
    const store = android();
    const target = join(home, "other");
    const parent = join(home, ".fitch-mcp-adapter");
    mkdirSync(target);
    chmodSync(target, 0o755);
    mkdirSync(parent);
    symlinkSync(target, join(parent, "android"), "dir");
    await expect(store.write(account, "test credential")).rejects.toBeInstanceOf(
      AndroidKeystoreError,
    );
    expect(readdirSync(target)).toEqual([]);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  it("retains the Android record if the keystore refuses alias deletion", async () => {
    const store = android();
    await store.write(account, "test credential");
    const failing = executable(
      "delete-fails",
      `if (process.argv[2] === "delete") process.exit(2);`,
    );
    await expect(androidKeystoreStore("test", failing).remove(account)).rejects.toBeInstanceOf(
      AndroidKeystoreError,
    );
    await expect(store.read(account)).resolves.toBe("test credential");
    await store.remove(account);
    await expect(store.read(account)).resolves.toBeUndefined();
  });
});

describe("catalog authentication binding", () => {
  const url = "https://example.test/mcp";

  afterEach(() => vi.unstubAllEnvs());

  it("orders header names by code units, independent of insertion order", () => {
    const expected = hash(
      "sha256",
      JSON.stringify([
        server,
        url,
        [
          ["Z", "one"],
          ["a", "two"],
        ],
        null,
        null,
        null,
      ]),
    );
    expect(catalogAuthHash(server, { url, headers: { a: "two", Z: "one" } })).toBe(expected);
    expect(catalogAuthHash(server, { url, headers: { Z: "one", a: "two" } })).toBe(expected);
  });

  it.each([
    { headers: { "X-Key": "!secret-command" } },
    { bearerToken: "!secret-command" },
    { headers: { "X-Key": `\${${missingEnv}}` } },
  ])("does not bind or reuse a private catalog when a secret is unresolved: %o", (auth) => {
    vi.stubEnv(missingEnv, undefined);
    const definition = { url, ...auth };
    expect(catalogAuthHash(server, definition)).toBeUndefined();
    expect(
      sharedCatalogEntry(server, definition, {
        configHash: "a",
        cachedAt: 0,
        tools: [],
        resources: [],
      }),
    ).toBeUndefined();
    setLiteralSecretFields(definition, { bearerToken: true, headers: ["X-Key"] });
    expect(catalogAuthHash(server, definition)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("treats an empty grant as legacy and isolates distinct legacy credentials", () => {
    expect(catalogGrantId({ accessToken: "a", catalogGrantId: "" })).toBe(
      catalogGrantId({ accessToken: "a" }),
    );
    expect(catalogGrantId({ accessToken: "b", catalogGrantId: "" })).not.toBe(
      catalogGrantId({ accessToken: "a" }),
    );
    expect(catalogGrantId({ accessToken: "a", refreshToken: "refresh", catalogGrantId: "" })).toBe(
      hash("sha256", "refresh"),
    );
    expect(catalogGrantId({ accessToken: "a", catalogGrantId: "issued" })).toBe("issued");
  });

  it("expires non-finite timestamps without changing the zero or absent sentinel", () => {
    for (const expiresAt of [NaN, Infinity, -Infinity]) {
      expect(isTokenExpired({ expiresAt }, 100)).toBe(true);
    }
    expect(isTokenExpired({}, 100)).toBe(false);
    expect(isTokenExpired({ expiresAt: 0 }, 100)).toBe(false);
    expect(isTokenExpired({ expiresAt: 101 }, 100)).toBe(false);
    expect(isTokenExpired({ expiresAt: 100 }, 100)).toBe(true);
  });
});
