#!/usr/bin/env node
/**
 * Purpose: Build generated dist output for GitHub/source installs even when Pi invokes npm install --omit=dev.
 * Responsibilities: Detect missing source-build dependencies via the local node_modules tree, install dev
 * dependencies with lifecycle scripts disabled, run the canonical build, then prune the dev tree so installs
 * keep a runtime-only footprint.
 * Scope: Package install lifecycle only; runtime behavior remains owned by scripts/build.mjs.
 * Usage: package.json prepare script.
 */

import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

// Checked as literal node_modules paths: require.resolve() is unusable here because
// several @earendil-works packages expose import-only "exports" maps and throw
// ERR_PACKAGE_PATH_NOT_EXPORTED even when installed.
const REQUIRED_SOURCE_BUILD_MODULES = [
  "esbuild",
  "typescript",
  "typebox",
  "@types/node",
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
];

function hasBuildDependencies() {
  return REQUIRED_SOURCE_BUILD_MODULES.every((moduleName) =>
    existsSync(join(process.cwd(), "node_modules", ...moduleName.split("/"), "package.json")),
  );
}

/** @param {string[]} args */
async function runNpm(args) {
  const npmExecPath = process.env["npm_execpath"];
  const lifecycle = npmExecPath !== undefined && npmExecPath !== "";
  // Windows npm.cmd cannot be launched by execFile without a shell.
  if (!lifecycle && process.platform === "win32") {
    throw new Error(
      'npm_execpath is not set; run "npm run prepare" instead of invoking Node directly.',
    );
  }
  // No shell: process.execPath runs npm's cli.js directly, which is safe for paths
  // containing spaces on every platform (shell:true concatenates args unescaped).
  await execFile(lifecycle ? process.execPath : "npm", lifecycle ? [npmExecPath, ...args] : args, {
    cwd: process.cwd(),
    maxBuffer: 20 * 1024 * 1024,
  });
}

async function runBuild() {
  const { stderr, stdout } = await execFile(
    process.execPath,
    [join(process.cwd(), "scripts", "build.mjs")],
    {
      cwd: process.cwd(),
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  // Forward build output on success too: install-time diagnostics such as the
  // concurrent-swap race-loss warning are otherwise swallowed.
  if (stdout !== "") {
    process.stdout.write(stdout);
  }
  if (stderr !== "") {
    process.stderr.write(stderr);
  }
}

async function pruneDevDependencies() {
  await runNpm(["prune", "--omit=dev", "--ignore-scripts", "--no-package-lock"]);
}

async function pruneQuietly() {
  try {
    await pruneDevDependencies();
  } catch (error) {
    console.warn(
      `npm prune failed after a failed build: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** @param {unknown} error */
function reportError(error) {
  if (error instanceof Error && "stdout" in error) {
    process.stdout.write(String(error.stdout));
  }
  if (error instanceof Error && "stderr" in error) {
    process.stderr.write(String(error.stderr));
  }
  console.error(error instanceof Error ? error.message : String(error));
}

async function main() {
  if (hasBuildDependencies()) {
    await runBuild();
    return;
  }
  const hasLockfile = existsSync(join(process.cwd(), "package-lock.json"));
  await runNpm(
    hasLockfile
      ? ["ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
      : ["install", "--include=dev", "--ignore-scripts", "--no-package-lock"],
  );
  try {
    await runBuild();
  } catch (buildError) {
    // Report the build first; cleanup can warn afterward but never mask it.
    reportError(buildError);
    await pruneQuietly();
    process.exitCode = 1;
    return;
  }
  // A prune failure after a successful build still fails the install.
  await pruneDevDependencies();
}

main().catch((/** @type {unknown} */ error) => {
  reportError(error);
  process.exitCode = 1;
});
