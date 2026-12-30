#!/usr/bin/env node
"use strict";

const { createRequire } = require("node:module");
const path = require("node:path");

const requireFromHere = createRequire(__filename);

/** @param {unknown} error @returns {unknown} */
function errorMessage(error) {
  if (
    error !== null &&
    (typeof error === "object" || typeof error === "function") &&
    "message" in error
  ) {
    return error.message;
  }
  return;
}

function loadKeyringEntryClass() {
  try {
    return require("@napi-rs/keyring").Entry;
  } catch (loaderError) {
    const suffixes = getNativeBindingSuffixes(process.platform, process.arch);
    let lastError;
    for (const suffix of suffixes) {
      try {
        const packageJsonPath = requireFromHere.resolve(`@napi-rs/keyring-${suffix}/package.json`);
        return /** @type {Pick<typeof import("@napi-rs/keyring"), "Entry">} */ (
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-018: the resolved native binary exports the published Entry declaration.
          requireFromHere(path.join(path.dirname(packageJsonPath), `keyring.${suffix}.node`))
        ).Entry;
      } catch (error) {
        lastError = error;
      }
    }
    const error = new Error(
      `Failed to load @napi-rs/keyring in recovery helper: ${String(errorMessage(lastError) ?? errorMessage(loaderError))}`,
    );
    error.cause = loaderError;
    throw error;
  }
}

/** @param {string} platform @param {string} arch */
function getNativeBindingSuffixes(platform, arch) {
  if (platform === "linux") {
    if (arch === "arm64") {
      return ["linux-arm64-gnu", "linux-arm64-musl"];
    }
    if (arch === "arm") {
      return ["linux-arm-gnueabihf"];
    }
    if (arch === "riscv64") {
      return ["linux-riscv64-gnu"];
    }
    if (arch === "x64") {
      return ["linux-x64-gnu", "linux-x64-musl"];
    }
  }
  return [];
}

const MAX_REQUEST_BYTES = 1024 * 1024;

/** @param {unknown} chunk @returns {Buffer} */
function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(String(chunk));
}

/** @returns {Promise<string>} */
async function readStdin() {
  /** @type {Buffer[]} */
  const chunks = [];
  let byteLength = 0;

  for await (const chunk of process.stdin) {
    const buf = toBuffer(chunk);
    byteLength += buf.length;
    if (byteLength > MAX_REQUEST_BYTES) {
      throw new Error("request too large");
    }
    chunks.push(buf);
  }

  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, byteLength));
}

/** @param {unknown} response */
function writeResponse(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

/** @param {unknown} value @param {string} field */
function requiredString(value, field) {
  if (typeof value !== "string" || value === "") {
    throw new Error(`invalid ${field}`);
  }
  return value;
}

/** @param {unknown} request */
function parseRequest(request) {
  if (request === null || typeof request !== "object") {
    throw new Error("invalid request");
  }
  const operation = "operation" in request ? request.operation : undefined;
  const service = "service" in request ? request.service : undefined;
  const account = "account" in request ? request.account : undefined;
  const payload = "payload" in request ? request.payload : undefined;
  if (operation !== "read" && operation !== "write" && operation !== "remove") {
    throw new Error("invalid operation");
  }
  return {
    operation,
    service: requiredString(service, "service"),
    account: requiredString(account, "account"),
    payload,
  };
}

async function main() {
  const request = parseRequest(JSON.parse(await readStdin()));
  const Entry = loadKeyringEntryClass();
  const entry = new Entry(request.service, request.account);

  if (request.operation === "read") {
    const value = entry.getPassword();
    writeResponse(value === null ? { ok: true, found: false } : { ok: true, found: true, value });
    return;
  }
  if (request.operation === "write") {
    if (typeof request.payload !== "string") {
      throw new Error("invalid payload");
    }
    entry.setPassword(request.payload);
    writeResponse({ ok: true });
    return;
  }

  entry.deleteCredential();
  writeResponse({ ok: true });
}

main().catch(
  /** @param {unknown} error */ (error) => {
    writeResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
  },
);
