const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const keys = path.join(__dirname, "..", "keys");
const [, , command, alias, ...options] = process.argv;
if (command === "list") {
  const entries = readdirSync(keys).map((name) => ({ alias: name, algorithm: "RSA", size: 2048 }));
  console.log(JSON.stringify(entries));
} else {
  assert(alias !== undefined && /^fitch-mcp-[\w-]+$/.test(alias));
  const keyPath = path.join(keys, alias);
  if (command === "generate") {
    assert.deepEqual(options, ["-a", "RSA", "-s", "2048"]);
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }), {
      flag: "wx",
      mode: 0o600,
    });
  } else if (command === "sign") {
    assert.deepEqual(options, ["SHA256withRSA"]);
    const signature = sign("sha256", readFileSync(0), readFileSync(keyPath));
    const short = existsSync(path.join(__dirname, "short-signature"));
    process.stdout.write(short ? signature.subarray(0, -1) : signature);
  } else {
    assert.equal(command, "delete");
    rmSync(keyPath, { force: true });
  }
}
