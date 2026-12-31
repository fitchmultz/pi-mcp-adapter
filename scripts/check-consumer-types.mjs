#!/usr/bin/env node
// Check the declarations in a separate consumer's production tarball install.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const hostPeers = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];
const installPath = process.argv[2];
assert.ok(
  installPath !== undefined && installPath !== "",
  "Usage: node scripts/check-consumer-types.mjs <production-install>",
);
const installed = realpathSync(installPath);
const consumer = resolve(installed, "../../..");
const modules = join(consumer, "node_modules");
if (installed !== join(modules, "@fitchmultz/pi-mcp-adapter")) {
  throw new Error(`Expected an external npm install of @fitchmultz/pi-mcp-adapter: ${installed}`);
}
for (const name of [
  ...hostPeers,
  "@earendil-works/chord",
  "@earendil-works/pi-durable",
  "@earendil-works/pi-roam",
  "typescript",
]) {
  for (const nodeModules of [modules, join(installed, "node_modules")]) {
    assert.ok(!existsSync(join(nodeModules, name)), `${name} must be pruned from ${nodeModules}`);
  }
}

const fixtures = mkdtempSync(join(consumer, ".adapter-type-consumer-"));
const checkoutNodeTypes = join(repo, "node_modules/@types/node/index.d.ts");

/**
 * @param {string} fixture
 * @param {string} nodeTypes
 * @param {{ lib?: string[] }} [options]
 */
function check(fixture, nodeTypes, options = {}) {
  const project = join(fixtures, "tsconfig.json");
  copyFileSync(join(repo, "__tests__/fixtures", fixture), join(fixtures, fixture));
  writeFileSync(
    project,
    JSON.stringify({
      extends: join(repo, "tsconfig.json"),
      compilerOptions: {
        skipLibCheck: false,
        exactOptionalPropertyTypes: true,
        paths: {},
        // Supply Node globals without automatically loading the checkout's @types packages.
        types: [],
        typeRoots: [],
        ...options,
      },
      include: [],
      files: [fixture, nodeTypes],
    }),
  );
  execFileSync(process.execPath, [join(repo, "scripts/tsc.mjs"), "--project", project], {
    cwd: repo,
    stdio: "inherit",
  });
}

/** @type {string[]} */
const links = [];
try {
  check("published-pi-free-consumer.test-d.mts", checkoutNodeTypes, {
    lib: ["ES2025", "ESNext.Disposable"],
  });

  // Mirror Pi's runtime package links, leaving resolution to NodeNext and package exports.
  for (const name of hostPeers) {
    const target = join(modules, name);
    symlinkSync(realpathSync(join(repo, "node_modules", name)), target, "junction");
    links.push(target);
  }
  const hostAgentDir = realpathSync(join(modules, "@earendil-works/pi-coding-agent"));
  const hostNodeTypes = resolve(hostAgentDir, "../../@types/node/index.d.ts");
  check(
    "published-types-consumer.test-d.mts",
    existsSync(hostNodeTypes) ? hostNodeTypes : checkoutNodeTypes,
  );
} finally {
  for (const link of links) {
    rmSync(link);
  }
  rmSync(fixtures, { recursive: true, force: true });
}
