import type * as keyring from "@napi-rs/keyring";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { access, constants } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { hash } from "node:crypto";
import { withAsyncStorageLock } from "./storage-lock.ts";
import { OAuthCredentialStoreError } from "./credential-store-errors.ts";

const require = createRequire(import.meta.url);
const TEST_AUTH_STORE_ENV = "PI_MCP_ADAPTER_TEST_AUTH_STORE";
// Bounds async SQLite lock waits for short local Keychain/libsecret IPC reads and writes (~5-200ms each)
// across ~8-10 concurrent Pi sessions without blocking the event loop or hanging past interactive thresholds.
const AUTH_SECRET_LOCK_TIMEOUT_MS = 2500;
const AUTH_SECRET_LOCK_INITIAL_POLL_MS = 10;
const AUTH_SECRET_LOCK_MAX_POLL_MS = 50;

type KeyringEntryConstructor = typeof keyring.AsyncEntry;
type KeyringModule = Pick<typeof keyring, "AsyncEntry">;

export interface AuthSecretStore {
  readonly singleRecord?: true;
  read: (account: string) => Promise<string | undefined>;
  write: (account: string, payload: string) => Promise<void>;
  remove: (account: string) => Promise<void>;
}

let KeyringEntryClass: KeyringEntryConstructor | undefined;
const memoryAuthEntries = new Map<string, string>();

export function isProcessLocalAuthStore(): boolean {
  const backend = process.env[TEST_AUTH_STORE_ENV];
  return backend === "memory" || backend === "unavailable" || backend === "keyrevoked";
}

export function getAuthLockDir(): string {
  return join(homedir(), ".fitch-mcp-adapter", "locks");
}

function ensureAuthLockDirectory(path: string, onlyIfOwned = false): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`OAuth credential lock directory must be a regular directory: ${path}`);
  }
  if (
    process.platform !== "win32" &&
    (!onlyIfOwned || stats.uid === process.getuid?.()) &&
    (stats.mode & 0o7777) !== 0o700
  ) {
    chmodSync(path, 0o700);
  }
}

/** Each URL-scoped credential account uses its own OS-user SQLite lock. */
export async function withAuthSecretLock<T>(
  service: string,
  account: string,
  action: OAuthCredentialStoreError["operation"],
  operation: () => Promise<T>,
): Promise<T> {
  if (isProcessLocalAuthStore()) {
    // These stores are process-local; they share no keyring records with other processes.
    return await operation();
  }
  const key = hash("sha256", JSON.stringify([service, account]), "hex");
  const lockDir = getAuthLockDir();
  const lockPath = join(lockDir, `${key}.sqlite`);
  const run = { entered: false, completed: false };
  try {
    ensureAuthLockDirectory(dirname(lockDir), true);
    ensureAuthLockDirectory(lockDir);
    return await withAsyncStorageLock(
      lockPath,
      async () => {
        run.entered = true;
        const result = await operation();
        run.completed = true;
        return result;
      },
      {
        mode: action === "read" ? "read" : "write",
        timeoutMs: AUTH_SECRET_LOCK_TIMEOUT_MS,
        initialPollMs: AUTH_SECRET_LOCK_INITIAL_POLL_MS,
        maxPollMs: AUTH_SECRET_LOCK_MAX_POLL_MS,
      },
    );
  } catch (error) {
    if (run.entered && !(run.completed && error instanceof AggregateError)) {
      throw error;
    }
    throw new OAuthCredentialStoreError(
      run.completed
        ? "Failed to release the shared OAuth credential lock"
        : "Failed to acquire the shared OAuth credential lock",
      action,
      error,
    );
  }
}

function memoryAuthSecretStore(service: string): AuthSecretStore {
  return {
    async read(account) {
      return memoryAuthEntries.get(`${service}\0${account}`);
    },
    async write(account, payload) {
      memoryAuthEntries.set(`${service}\0${account}`, payload);
    },
    async remove(account) {
      memoryAuthEntries.delete(`${service}\0${account}`);
    },
  };
}

function keyringUnavailable(cause: unknown): Error {
  return new Error(
    "OAuth secure credential storage is unavailable. Configure the OS credential store and retry authentication.",
    { cause },
  );
}

function keyringAuthSecretStore(service: string, Entry: KeyringEntryConstructor): AuthSecretStore {
  function entry(account: string): keyring.AsyncEntry {
    try {
      return new Entry(service, account);
    } catch (error) {
      throw keyringUnavailable(error);
    }
  }
  return {
    async read(account) {
      return (await entry(account).getPassword()) ?? undefined;
    },
    async write(account, payload) {
      await entry(account).setPassword(payload);
    },
    async remove(account) {
      await entry(account).deleteCredential();
    },
  };
}

function unavailableAuthSecretStore(error: Error): AuthSecretStore {
  async function fail(): Promise<never> {
    throw error;
  }
  return { read: fail, write: fail, remove: fail };
}

function createKeyRevokedTestError(): Error {
  return new Error("Couldn't access platform storage: KeyRevoked", {
    cause: new Error("KeyRevoked"),
  });
}

async function termuxKeystoreCommand(): Promise<string | undefined> {
  const prefix = process.env["PREFIX"] ?? "";
  const customBinding = process.env["NAPI_RS_NATIVE_LIBRARY_PATH"] ?? "";
  if (process.platform !== "android" || customBinding !== "" || !isAbsolute(prefix)) {
    return undefined;
  }
  const command = join(prefix, "bin", "termux-keystore");
  try {
    await access(command, constants.X_OK);
    return command;
  } catch {
    return undefined;
  }
}

export async function getAuthSecretStore(service: string): Promise<AuthSecretStore> {
  if (process.env[TEST_AUTH_STORE_ENV] === "memory") {
    return memoryAuthSecretStore(service);
  }
  if (process.env[TEST_AUTH_STORE_ENV] === "unavailable") {
    return unavailableAuthSecretStore(new Error("simulated secure credential store unavailable"));
  }
  if (process.env[TEST_AUTH_STORE_ENV] === "keyrevoked") {
    return unavailableAuthSecretStore(createKeyRevokedTestError());
  }
  try {
    KeyringEntryClass ??= await loadKeyringEntryClass();
  } catch (error) {
    const command = await termuxKeystoreCommand();
    if (command !== undefined) {
      const { androidKeystoreStore } = await import("./android-keystore.ts");
      return androidKeystoreStore(service, command);
    }
    // Let the payload layer attach the server and operation to the original loader failure.
    return unavailableAuthSecretStore(keyringUnavailable(error));
  }
  return keyringAuthSecretStore(service, KeyringEntryClass);
}

async function loadKeyringEntryClass(): Promise<KeyringEntryConstructor> {
  try {
    const mod = await import("@napi-rs/keyring");
    return mod.AsyncEntry;
  } catch (loaderError) {
    const fallback = tryLoadKeyringNativeBindingFallback(process.platform, process.arch);
    if (fallback.ok) {
      return fallback.value.AsyncEntry;
    }
    throw new Error(
      `Failed to load @napi-rs/keyring; absolute-path native binding fallback also failed: ${formatErrorMessage(fallback.error)}`,
      { cause: loaderError },
    );
  }
}

function isKeyringModule(value: unknown): value is KeyringModule {
  if (
    typeof value !== "object" ||
    value === null ||
    !("AsyncEntry" in value) ||
    typeof value.AsyncEntry !== "function"
  ) {
    return false;
  }
  const prototype: unknown = value.AsyncEntry.prototype;
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    "getPassword" in prototype &&
    typeof prototype.getPassword === "function" &&
    "setPassword" in prototype &&
    typeof prototype.setPassword === "function" &&
    "deleteCredential" in prototype &&
    typeof prototype.deleteCredential === "function"
  );
}

function tryLoadKeyringNativeBindingFallback(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): { ok: true; value: KeyringModule } | { ok: false; error: unknown } {
  const targets = getKeyringNativeBindingTargets(platform, arch);
  if (targets.length === 0) {
    return {
      ok: false,
      error: new Error(`Unsupported @napi-rs/keyring native binding target: ${platform}-${arch}`),
    };
  }

  let lastError: unknown;
  for (const target of targets) {
    try {
      const packageJsonPath = require.resolve(`${target.packageName}/package.json`);
      const binding: unknown = require(join(dirname(packageJsonPath), target.bindingFile));
      if (isKeyringModule(binding)) {
        return { ok: true, value: binding };
      }
      lastError = new Error(`${target.packageName} does not export the native AsyncEntry class`);
    } catch (error) {
      lastError = error;
    }
  }

  return { ok: false, error: lastError };
}

function getKeyringNativeBindingTargets(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): { packageName: string; bindingFile: string }[] {
  return getKeyringNativeBindingSuffixes(platform, arch).map((suffix) => ({
    packageName: `@napi-rs/keyring-${suffix}`,
    bindingFile: `keyring.${suffix}.node`,
  }));
}

const nativeSuffixes: Partial<
  Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, readonly string[]>>>
> = {
  darwin: { arm64: ["darwin-arm64"] },
  win32: { arm64: ["win32-arm64-msvc"], x64: ["win32-x64-msvc"], ia32: ["win32-ia32-msvc"] },
  linux: {
    arm: ["linux-arm-gnueabihf"],
    arm64: ["linux-arm64-gnu", "linux-arm64-musl"],
    riscv64: ["linux-riscv64-gnu"],
    x64: ["linux-x64-gnu", "linux-x64-musl"],
  },
};

function getKeyringNativeBindingSuffixes(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): readonly string[] {
  return nativeSuffixes[platform]?.[arch] ?? [];
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
