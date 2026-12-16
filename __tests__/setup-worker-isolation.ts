import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workerAgentDir = mkdtempSync(join(tmpdir(), "pi-mcp-vitest-worker-agent-"));
process.env.PI_CODING_AGENT_DIR = workerAgentDir;
process.on("exit", () => {
  rmSync(workerAgentDir, { recursive: true, force: true });
});
