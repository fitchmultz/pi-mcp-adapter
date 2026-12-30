import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempBase = process.platform === "darwin" ? "/tmp" : tmpdir();

export default function setup(): () => void {
  const runRoot = mkdtempSync(join(tempBase, "p-"));
  process.env["PI_MCP_VITEST_TMP_ROOT"] = runRoot;
  return () => {
    delete process.env["PI_MCP_VITEST_TMP_ROOT"];
    rmSync(runRoot, { recursive: true, force: true });
  };
}
