import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

it("fails closed when the installed Oxlint cannot find its type-aware backend", () => {
  const missingBackendRoot = mkdtempSync(join(tmpdir(), "adapter-missing-backend-"));
  try {
    for (const config of [".oxlintrc.json", "tsconfig.json", "package.json"]) {
      copyFileSync(resolve(config), join(missingBackendRoot, config));
    }
    mkdirSync(join(missingBackendRoot, "node_modules"), { recursive: true });
    for (const pkg of ["oxlint", "@oxlint", "@types"]) {
      symlinkSync(
        resolve(`node_modules/${pkg}`),
        join(missingBackendRoot, `node_modules/${pkg}`),
        "junction",
      );
    }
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
  } finally {
    rmSync(missingBackendRoot, { recursive: true, force: true });
  }
});
