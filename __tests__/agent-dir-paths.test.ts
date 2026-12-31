import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";

describe("Pi agent directory overrides", () => {
  useIsolatedConfigEnvironment();

  it.each(["absolute", "tilde"])(
    "uses an %s override for config, cache, and onboarding",
    async (mode) => {
      const { home, project } = createConfigWorkspace();
      const agentDir = join(home, "custom-agent");
      vi.stubEnv("PI_CODING_AGENT_DIR", mode === "tilde" ? "~/custom-agent" : agentDir);
      const adapterDir = join(agentDir, "fitch-mcp-adapter");
      writeJson(join(adapterDir, "mcp.json"), {
        mcpServers: { demo: { command: "from-override" } },
      });
      writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
        mcpServers: { wrong: { command: "from-default" } },
      });
      const { loadMcpConfig } = await import("../config.ts");
      const { saveMetadataCache } = await import("../metadata-cache.ts");
      const { markSetupCompleted } = await import("../onboarding-state.ts");
      expect(loadMcpConfig(undefined, project).mcpServers).toEqual({
        demo: { command: "from-override" },
      });
      saveMetadataCache({ version: 2, servers: {} });
      markSetupCompleted();
      expect(existsSync(join(adapterDir, "mcp-cache.json"))).toBe(true);
      expect(
        JSON.parse(readFileSync(join(adapterDir, "mcp-onboarding.json"), "utf8")),
      ).toMatchObject({
        setupCompleted: true,
      });
    },
  );
});
