import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

assert.equal(process.env["PREFIX"], process.env["HOME"]);
Object.defineProperty(process, "platform", { value: "android" });
Object.defineProperty(process, "arch", { value: "arm64" });
process.dlopen = () => {
  throw new Error("Native credential access forbidden in the Android storage fixture");
};

const auth = await import("../../mcp-auth.ts");
const phase = process.argv[2];
const identity = { serverName: "android-test", serverUrl: "https://example.invalid/mcp" };
const tokens = { accessToken: "synthetic-token-".repeat(320) };
const records = join(".fitch-mcp-adapter", "android");

function onlyFile(directory: string): string {
  const files = readdirSync(directory);
  assert.equal(files.length, 1);
  const [file] = files;
  assert(file !== undefined);
  return join(directory, file);
}

if (phase === "seed") {
  await auth.saveAuthEntry(identity, { tokens });
} else if (phase === "read-and-logout") {
  const other = { ...identity, serverUrl: `${identity.serverUrl}/` };
  const otherTokens = { accessToken: "other-token" };
  await auth.saveAuthEntry(other, { tokens: otherTokens });
  assert.equal(readdirSync("keys").length, 2);
  assert.equal(readdirSync(records).length, 2);
  assert.deepEqual(await auth.getAuthEntry(identity), { serverUrl: identity.serverUrl, tokens });
  await auth.clearAllCredentials(identity);
  assert.deepEqual(await auth.inspectAuthForUrl(identity), { status: "absent" });
  assert.deepEqual(await auth.getAuthEntry(other), {
    serverUrl: other.serverUrl,
    tokens: otherTokens,
  });
} else if (phase === "tampered" || phase === "lost-key") {
  await auth.saveAuthEntry(identity, { tokens });
  const path = onlyFile(records);
  const record = readFileSync(path);
  if (phase === "tampered") {
    record[record.length - 1] = record.readUInt8(record.length - 1) ^ 1;
    writeFileSync(path, record);
  } else {
    rmSync(onlyFile("keys"));
  }

  const status = await auth.inspectAuthForUrl(identity);
  assert(status.status === "unavailable");
  assert.doesNotMatch(status.message, /synthetic-token-/);
  if (phase === "tampered") {
    assert.match(status.message, /\/mcp logout/);
  } else {
    assert.deepEqual(readdirSync("keys"), []);
  }
  assert.deepEqual(readFileSync(path), record);

  const { createOAuthRuntime, removeAuth, shutdownOAuth } = await import("../../mcp-auth-flow.ts");
  const runtime = createOAuthRuntime();
  try {
    await removeAuth(identity, { runtime });
  } finally {
    await shutdownOAuth(runtime);
  }
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync("keys"), []);
  const replacement = { accessToken: "replacement-token" };
  await auth.saveAuthEntry(identity, { tokens: replacement });
  assert.deepEqual(await auth.getAuthEntry(identity), {
    serverUrl: identity.serverUrl,
    tokens: replacement,
  });
} else {
  assert.equal(phase, "short-signature");
  await assert.rejects(auth.saveAuthEntry(identity, { tokens }), {
    code: "OAUTH_CREDENTIAL_STORE_UNAVAILABLE",
    operation: "write",
    message: /termux-keystore list/i,
  });
}
