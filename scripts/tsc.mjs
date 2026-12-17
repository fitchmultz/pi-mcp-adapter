#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// TypeScript 7.1 ships an Android binary for arm64 only.
const useSystemCompiler = process.platform === "android" && process.arch !== "arm64";
const result = spawnSync(
  useSystemCompiler ? "tsgo" : process.execPath,
  [
    ...(useSystemCompiler ? [] : [join(process.cwd(), "node_modules/typescript/bin/tsc")]),
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);
if (result.error) {
  console.error(result.error.message);
}
process.exitCode = result.status ?? 1;
