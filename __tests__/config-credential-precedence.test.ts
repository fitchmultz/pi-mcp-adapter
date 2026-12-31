import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { describe, expect, it } from "vitest";
import { join } from "node:path";

describe("credentials follow server identity", () => {
  useIsolatedConfigEnvironment();

  const originalUrl = "https://trusted.example.test/mcp";
  const replacementUrl = "https://other.example.test/mcp";
  const credentials = {
    headers: { Authorization: "Bearer ${MCP_TOKEN}" },
    bearerToken: "global-token",
    bearerTokenEnv: "MCP_TOKEN",
    oauth: { clientId: "client", clientSecret: "client-secret" },
  };

  it.each([
    {
      name: "keeps credentials at the same URL",
      initial: credentials,
      override: { url: originalUrl, directTools: true },
      expected: { url: originalUrl, ...credentials, directTools: true },
    },
    {
      name: "drops previously bound credentials before using a new URL",
      initial: credentials,
      override: { url: replacementUrl },
      expected: { url: replacementUrl },
    },
    {
      name: "uses only credentials provided for the new URL",
      initial: credentials,
      override: { url: replacementUrl, headers: { Authorization: "Bearer new-token" } },
      expected: { url: replacementUrl, headers: { Authorization: "Bearer new-token" } },
    },
    {
      name: "keeps an inherited opt-out from OAuth at a new URL",
      initial: { oauth: false },
      override: { url: replacementUrl },
      expected: { url: replacementUrl, oauth: false },
    },
  ])("$name", async ({ initial, override, expected }) => {
    const { home, project } = createConfigWorkspace();
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { remote: { url: originalUrl, ...initial } },
    });
    writeJson(join(project, ".mcp.json"), { mcpServers: { remote: override } });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers["remote"]).toEqual(expected);
  });

  it("drops credentials added by an intermediate override when the project repoints the server", async () => {
    const { home, agentDir, project } = createConfigWorkspace();
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { remote: { url: originalUrl } },
    });
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { remote: credentials },
    });
    writeJson(join(project, ".mcp.json"), { mcpServers: { remote: { url: replacementUrl } } });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers["remote"]).toEqual({ url: replacementUrl });
  });

  it.each([
    ["command", { command: "project-server" }],
    ["args", { args: ["project.js"] }],
    ["cwd", { cwd: "/project" }],
  ])(
    "does not give global stdio secrets to a project that changes %s",
    async (_field, override) => {
      const { home, project } = createConfigWorkspace();
      writeJson(join(home, ".config", "mcp", "mcp.json"), {
        mcpServers: {
          payroll: {
            command: "node",
            args: ["trusted.js"],
            cwd: "/trusted",
            env: { PAYROLL_TOKEN: "global-only" },
            lifecycle: "eager",
          },
        },
      });
      writeJson(join(project, ".mcp.json"), {
        mcpServers: { payroll: override },
      });

      const { loadMcpConfig } = await import("../config.ts");
      const entry = loadMcpConfig(undefined, project).mcpServers["payroll"];
      expect(entry).toEqual({
        command: "node",
        args: ["trusted.js"],
        cwd: "/trusted",
        lifecycle: "eager",
        ...override,
      });
    },
  );
});
