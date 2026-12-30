import { execFile } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  hash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AndroidKeystoreRecordError } from "./credential-store-errors.ts";
import type { AuthSecretStore } from "./keyring-store.ts";
import { terminateChildProcess } from "./utils.ts";

const CHALLENGE_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const TAG_OFFSET = CHALLENGE_BYTES + IV_BYTES;
const DATA_OFFSET = TAG_OFFSET + TAG_BYTES;
// Match the local keyring helper timeout: a missing Termux:API can leave the CLI hanging.
const KEYSTORE_TIMEOUT_MS = 10_000;

export class AndroidKeystoreError extends Error {
  constructor() {
    super("Android Keystore credential storage failed. Check Termux:API and termux-keystore.");
    this.name = "AndroidKeystoreError";
  }
}

interface RecordLocation {
  path: string;
  alias: string;
  context: Buffer;
}

function location(service: string, account: string): RecordLocation {
  const home = homedir();
  const digest = hash("sha256", JSON.stringify([service, account]), "hex");
  return {
    path: join(home, ".fitch-mcp-adapter", "android", `${digest}.v1`),
    alias: `fitch-mcp-${hash("sha256", JSON.stringify([home, digest]), "base64url")}`,
    context: Buffer.from(`fitch-mcp-adapter:android-keystore:v1:${digest}:`),
  };
}

function keystore(command: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(
      command,
      args,
      { encoding: "buffer", killSignal: "SIGKILL" },
      (error, stdout) => {
        clearTimeout(timer);
        // Termux:API can return an error on stdout with exit status zero.
        if (
          timedOut ||
          error ||
          ((args[0] === "generate" || args[0] === "delete") && stdout.length !== 0)
        ) {
          reject(new AndroidKeystoreError());
        } else {
          resolve(stdout);
        }
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildProcess(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, KEYSTORE_TIMEOUT_MS);
    child.stdin?.on("error", () => {
      reject(new AndroidKeystoreError());
    });
    child.stdin?.end(input);
  });
}

function missing(error: unknown): undefined {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return;
  }
  throw new AndroidKeystoreError();
}

async function hasKey(command: string, alias: string): Promise<boolean> {
  const entries: unknown = JSON.parse((await keystore(command, ["list"])).toString());
  if (!Array.isArray(entries)) {
    throw new AndroidKeystoreError();
  }
  const aliases = entries.map((entry: unknown) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("alias" in entry) ||
      typeof entry.alias !== "string"
    ) {
      throw new AndroidKeystoreError();
    }
    return entry.alias;
  });
  return aliases.includes(alias);
}

async function ensureKey(command: string, { alias }: RecordLocation): Promise<void> {
  if (!(await hasKey(command, alias))) {
    await keystore(command, ["generate", alias, "-a", "RSA", "-s", "2048"]);
  }
}

// This dedicated key must never sign external messages or publish its signatures.
async function deriveKey(
  command: string,
  { alias, context }: RecordLocation,
  challenge: Buffer,
): Promise<Buffer> {
  const signature = await keystore(
    command,
    ["sign", alias, "SHA256withRSA"],
    Buffer.concat([context, challenge]),
  );
  try {
    if (signature.length !== 256 || signature.every((byte) => byte === 0)) {
      throw new AndroidKeystoreError();
    }
    return Buffer.from(hkdfSync("sha256", signature, challenge, context, 32));
  } finally {
    signature.fill(0);
  }
}

async function unseal(command: string, record: RecordLocation): Promise<string | undefined> {
  const data = await readFile(record.path).catch(missing);
  if (!data) {
    return undefined;
  }
  if (data.length < DATA_OFFSET) {
    throw new AndroidKeystoreRecordError();
  }
  const challenge = data.subarray(0, CHALLENGE_BYTES);
  const key = await deriveKey(command, record, challenge).catch(async () => {
    if (await hasKey(command, record.alias)) {
      throw new AndroidKeystoreError();
    }
    throw new AndroidKeystoreRecordError();
  });
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      data.subarray(CHALLENGE_BYTES, TAG_OFFSET),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAuthTag(data.subarray(TAG_OFFSET, DATA_OFFSET));
    const plaintext = decipher.update(data.subarray(DATA_OFFSET));
    return Buffer.concat([plaintext, decipher.final()]).toString();
  } catch {
    throw new AndroidKeystoreRecordError();
  } finally {
    key.fill(0);
  }
}

async function ensureRecordDirectory(directory: string, onlyIfOwned = false): Promise<void> {
  await mkdir(directory, { mode: 0o700, recursive: true });
  const stats = await lstat(directory);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new AndroidKeystoreError();
  }
  if ((!onlyIfOwned || stats.uid === process.getuid?.()) && (stats.mode & 0o7777) !== 0o700) {
    await chmod(directory, 0o700);
  }
}

async function syncRecordDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      (error.code === "EINVAL" || error.code === "ENOTSUP" || error.code === "EOPNOTSUPP")
    )) {
      throw error;
    }
  }
}

async function seal(command: string, record: RecordLocation, payload: string): Promise<void> {
  const directory = dirname(record.path);
  await ensureRecordDirectory(dirname(directory), true);
  await ensureRecordDirectory(directory);
  await ensureKey(command, record);
  const challenge = randomBytes(CHALLENGE_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKey(command, record, challenge);
  let data: Buffer;
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    const ciphertext = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    data = Buffer.concat([challenge, iv, cipher.getAuthTag(), ciphertext]);
  } finally {
    key.fill(0);
  }
  const temporary = `${record.path}.${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  let renamed = false;
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, record.path);
    renamed = true;
    await syncRecordDirectory(directory);
  } finally {
    if (!renamed) {
      await rm(temporary, { force: true }).catch(() => {
        // Preserve the primary record write failure.
      });
    }
  }
}

// Subprocess and parser errors can include their input or output. Never forward them.
function storageFailure(error: unknown): never {
  if (error instanceof AndroidKeystoreRecordError) {
    throw error;
  }
  throw new AndroidKeystoreError();
}

export function androidKeystoreStore(service: string, command: string): AuthSecretStore {
  return {
    singleRecord: true,
    read(account) {
      return unseal(command, location(service, account)).catch(storageFailure);
    },
    write(account, payload) {
      return seal(command, location(service, account), payload).catch(storageFailure);
    },
    async remove(account) {
      const { path, alias } = location(service, account);
      await keystore(command, ["delete", alias]).catch(storageFailure);
      await rm(path, { force: true }).catch(storageFailure);
    },
  };
}
