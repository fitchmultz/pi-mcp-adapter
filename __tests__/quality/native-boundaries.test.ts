import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it("fails closed when the installed Oxlint cannot find its type-aware backend", () => {
  const missingBackendRoot = mkdtempSync(join(tmpdir(), "adapter-missing-backend-"));
  roots.push(missingBackendRoot);
  for (const config of [".oxlintrc.json", "tsconfig.json", "package.json"]) {
    copyFileSync(resolve(config), join(missingBackendRoot, config));
  }
  mkdirSync(join(missingBackendRoot, "node_modules"), { recursive: true });
  symlinkSync(
    resolve("node_modules/oxlint"),
    join(missingBackendRoot, "node_modules/oxlint"),
    "junction",
  );
  symlinkSync(
    resolve("node_modules/@oxlint"),
    join(missingBackendRoot, "node_modules/@oxlint"),
    "junction",
  );
  symlinkSync(
    resolve("node_modules/@types"),
    join(missingBackendRoot, "node_modules/@types"),
    "junction",
  );
  writeFileSync(join(missingBackendRoot, "probe.ts"), "export const value = 1;\n");
  const envWithoutBackend: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: dirname(process.execPath),
  };
  delete envWithoutBackend["OXLINT_TSGOLINT_PATH"];
  const missingBackend = spawnSync(
    process.execPath,
    [join(missingBackendRoot, "node_modules/oxlint/bin/oxlint"), "--deny-warnings", "."],
    { cwd: missingBackendRoot, encoding: "utf8", env: envWithoutBackend },
  );
  expect(missingBackend.status, `${missingBackend.stdout}\n${missingBackend.stderr}`).toBe(1);
  expect(`${missingBackend.stdout}\n${missingBackend.stderr}`).toContain(
    "Failed to find type-aware linter executable",
  );
});
