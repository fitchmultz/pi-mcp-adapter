import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

assert.equal(process.env.PREFIX, process.env.HOME);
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
} else if (phase === "recover") {
  await auth.saveAuthEntry(identity, { tokens });
  const path = onlyFile(records);
  const original = readFileSync(path);
  const tampered = Buffer.from(original);
  tampered[tampered.length - 1] = tampered.readUInt8(tampered.length - 1) ^ 1;
  writeFileSync(path, tampered);
  assert.equal((await auth.inspectAuthForUrl(identity)).status, "unavailable");

  writeFileSync(path, original);
  rmSync(onlyFile("keys"));
  assert.equal((await auth.inspectAuthForUrl(identity)).status, "unavailable");
  assert.deepEqual(readdirSync("keys"), []);
  assert.deepEqual(readFileSync(path), original);

  await auth.clearAllCredentials(identity);
  assert.equal(existsSync(path), false);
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
  });
}
