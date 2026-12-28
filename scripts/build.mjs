#!/usr/bin/env node
/**
 * Purpose: Produce the compiled runtime files that the Pi extension manifest loads.
 * Responsibilities: Emit declarations and split ESM into staging, copy runtime assets (including the committed browser
 * bridge bundle) that modules resolve as dist-relative siblings, then atomically swap it into dist/
 * so a failed TypeScript emit never destroys a previously working dist.
 * Usage: `npm run build`; also invoked by scripts/prepare.mjs during install lifecycles.
 * Invariants/Assumptions: `node_modules` provides `typescript` and `esbuild`; deleting `dist/` is safe generated output.
 */

import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const execFile = promisify(execFileCallback);
const RM_OPTIONS = { force: true, maxRetries: 5, recursive: true, retryDelay: 100 };
const RENAME_RETRY_LIMIT = 50;
const RENAME_RETRY_MS = 50;
const tscPath = fileURLToPath(new URL("./tsc.mjs", import.meta.url));
// Runtime siblings resolved relative to the compiled module directory
// (mcp-auth.ts, ui-server.ts). `npm run build:bridge` regenerates the bridge bundle.
const RUNTIME_ASSETS = ["mcp-keyring-helper.cjs", "app-bridge.bundle.js", "host-browser.bundle.js"];

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Best-effort staging cleanup; never masks the error that matters.
 *
 * @param {string} path
 * @returns {Promise<void>}
 */
async function discardStaging(path) {
  try {
    await rm(path, RM_OPTIONS);
  } catch (error) {
    // Cleanup is always best-effort: it must not turn a successful race loss
    // into failure or replace the compiler/publish error that matters.
    console.warn(`could not remove staging ${path}: ${errorMessage(error)}`);
  }
}

/** @param {number} pid */
function isOwnerGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

/** @param {string} path */
async function hasPublishedDist(path) {
  try {
    return (await readdir(path)).length > 0;
  } catch {
    return false;
  }
}

/** @param {string} cwd */
async function reapStrandedStaging(cwd) {
  // Signal 0 proves only that the owner was gone at probe time. Pid reuse
  // between this probe and removal is inherent to pid-based reaping.
  for (const entry of await readdir(cwd, { withFileTypes: true })) {
    const match = /^dist\.staging\.(\d+)$/.exec(entry.name);
    if (!match || !entry.isDirectory()) {
      continue;
    }
    const ownerPid = Number(match[1]);
    if (ownerPid === process.pid || !isOwnerGone(ownerPid)) {
      continue;
    }
    await discardStaging(join(cwd, entry.name));
  }
}

/** @param {string} stagingDir */
async function bundleRuntime(stagingDir) {
  // After an in-place update, newly loaded flows and calls must still share the
  // running session's OAuth state and the gateway's untruncated result registry.
  const owners = [
    "mcp-oauth-runtime.ts",
    "mcp-callback-server.ts",
    "mcp-oauth-callback-config.ts",
    "mcp-script-output.ts",
  ];
  const options = /** @satisfies {import("esbuild").BuildOptions} */ ({
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    packages: "external",
    splitting: true,
    outdir: stagingDir,
    plugins: [
      {
        name: "bundle-typebox-compile",
        setup(builder) {
          // Standalone @fitchmultz/pi-mcp-adapter/durable and Pi Roam hosts do not install
          // the optional typebox peer; inline only the pure-JS metadata-cache compiler.
          const compileEntry = fileURLToPath(import.meta.resolve("typebox/compile"));
          builder.onResolve({ filter: /^typebox\/compile$/ }, () => ({
            path: compileEntry,
            external: false,
          }));
        },
      },
      {
        name: "native-session-owners",
        setup(builder) {
          builder.onResolve({ filter: /^\.\/mcp-.*\.ts$/ }, ({ path, kind }) => {
            if (kind !== "entry-point" && owners.includes(path.slice(2))) {
              return { path: path.replace(/\.ts$/, ".js"), external: true };
            }
            return;
          });
        },
      },
    ],
  });
  // An in-place update must not strand a running session's first import of a
  // deferred module. Give every dynamic entry its stable source name too.
  const { metafile } = await build({
    ...options,
    entryPoints: [
      "index.ts",
      "public-runtime.ts",
      "public-types.ts",
      "durable.ts",
      "config-file.ts",
      ...owners,
    ],
    write: false,
    metafile: true,
  });
  const entryPoints = Object.values(metafile.outputs).flatMap((file) => file.entryPoint ?? []);
  await build({ ...options, entryPoints });
}

/**
 * @param {string} cwd
 * @param {string} stagingDir
 * @returns {Promise<void>}
 */
async function compileToStaging(cwd, stagingDir) {
  try {
    const { stderr, stdout } = await execFile(
      process.execPath,
      [tscPath, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", stagingDir],
      { cwd, maxBuffer: 10 * 1024 * 1024 },
    );
    if (stdout !== "") {
      process.stdout.write(stdout);
    }
    if (stderr !== "") {
      process.stderr.write(stderr);
    }
    await bundleRuntime(stagingDir);
    await mkdir(join(stagingDir, "docs"), { recursive: true });
    await copyFile(
      join(cwd, "docs/client-metadata.json"),
      join(stagingDir, "docs/client-metadata.json"),
    );
    for (const asset of RUNTIME_ASSETS) {
      await copyFile(join(cwd, asset), join(stagingDir, asset));
    }
  } catch (error) {
    if (error instanceof Error && "stdout" in error) {
      process.stdout.write(String(error.stdout));
    }
    if (error instanceof Error && "stderr" in error) {
      process.stderr.write(String(error.stderr));
    }
    await discardStaging(stagingDir);
    throw error;
  }
}

/**
 * @param {string} stagingDir
 * @param {string} distDir
 * @returns {Promise<void>}
 */
async function publishStaging(stagingDir, distDir) {
  try {
    // A failed dist removal must fail loudly; keep it outside the retry loop.
    // Remove dist exactly once so retries never delete a concurrent winner.
    await rm(distDir, RM_OPTIONS);
    await renameStaging(stagingDir, distDir);
  } finally {
    // Safe after success too: rename moved stagingDir, so force makes this a no-op.
    await discardStaging(stagingDir);
  }
}

/** @param {string} stagingDir @param {string} distDir */
async function renameStaging(stagingDir, distDir) {
  for (let retry = 0; ; retry++) {
    try {
      await rename(stagingDir, distDir);
      return;
    } catch (error) {
      // A completed staged build is non-empty; a bare directory is not proof
      // that a concurrent publisher won the race.
      if (await hasPublishedDist(distDir)) {
        console.warn(
          "dist/ was published by a concurrent build; discarding this build's staging tree.",
        );
        return;
      }
      // At most 50 retries (~2.5s) keep persistent filesystem errors bounded.
      if (existsSync(stagingDir) && retry < RENAME_RETRY_LIMIT) {
        await delay(RENAME_RETRY_MS);
        continue;
      }
      throw error;
    }
  }
}

async function main() {
  const cwd = process.cwd();
  await reapStrandedStaging(cwd);
  // Pid-scoped staging isolates concurrent emits; only a complete tree publishes.
  const stagingDir = join(cwd, `dist.staging.${process.pid}`);
  await rm(stagingDir, RM_OPTIONS);
  await compileToStaging(cwd, stagingDir);
  await publishStaging(stagingDir, join(cwd, "dist"));
}

main().catch((/** @type {unknown} */ error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
