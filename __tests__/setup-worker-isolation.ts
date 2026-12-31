import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, inject } from "vitest";

const tempEnvNames =
  process.platform === "win32" ? (["TEMP", "TMP"] as const) : (["TMPDIR"] as const);
const originalEnv: Record<string, string | undefined> = {
  PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
};
for (const name of tempEnvNames) {
  originalEnv[name] = process.env[name];
}

const workerRoot = mkdtempSync(join(inject("tempRoot"), "w-"));
const workerAgentDir = join(workerRoot, "agent");
mkdirSync(workerAgentDir);
for (const name of tempEnvNames) {
  process.env[name] = workerRoot;
}
process.env["PI_CODING_AGENT_DIR"] = workerAgentDir;

afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  rmSync(workerRoot, { recursive: true, force: true });
});
