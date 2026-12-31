import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";

describe("native MCP in Pi sessions", () => {
  useIsolatedConfigEnvironment();

  function readStartCount(logPath: string): number {
    return existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").length : 0;
  }

  it.each([
    { name: "replaceable builtin", inline: false, trusted: true },
    { name: "inline SDK builtin", inline: true, trusted: true },
    { name: "untrusted project", inline: false, trusted: false },
  ])(
    "starts native Pi tools once only when permitted: $name",
    async ({ inline, trusted }) => {
      initTheme();
      const { root, agentDir, project } = createConfigWorkspace();
      const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
      const startLog = join(root, "native-starts.log");
      const disabledLog = join(root, "disabled-starts.log");
      writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
        mcpServers: {
          "control-global": { command: process.execPath, args: [fixtureServer], directTools: true },
        },
      });
      writeJson(join(project, ".pi", "mcp.json"), {
        mcpServers: {
          "native-direct": {
            command: process.execPath,
            args: [fixtureServer],
            cwd: ".",
            env: { MCP_START_LOG_FILE: startLog },
            exposure: "direct",
          },
          "native-disabled": {
            command: process.execPath,
            args: [fixtureServer],
            env: { MCP_START_LOG_FILE: disabledLog },
            enabled: false,
            exposure: "direct",
          },
        },
      });

      const settingsManager = SettingsManager.inMemory();
      if (!trusted) {
        settingsManager.setProjectTrusted(false);
      }
      const builtin = createMcpExtension();
      const loader = new DefaultResourceLoader({
        cwd: project,
        agentDir,
        settingsManager,
        extensionFactories: inline
          ? [builtin]
          : [{ name: "mcp", builtin: true, replaceable: true, factory: builtin }],
        additionalExtensionPaths: [resolve("index.ts")],
      });
      await loader.reload();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: null,
      });
      const { session } = await createAgentSession({
        cwd: project,
        agentDir,
        resourceLoader: loader,
        sessionManager: SessionManager.create(project, join(root, "sessions")),
        settingsManager,
        modelRuntime,
      });
      try {
        await session.bindExtensions({
          mode: "tui",
          uiContext: session.extensionRunner.getUIContext(),
        });
        const expected = trusted
          ? ["mcp__control_global__noop", "mcp__native_direct__noop"]
          : ["mcp__control_global__noop"];
        await expect
          .poll(() => session.getActiveToolNames(), { timeout: 8000 })
          .toEqual(expect.arrayContaining(expected));
        const toolNames = session.getAllTools().map((tool) => tool.name);
        expect(toolNames).toContain("mcp");
        expect(toolNames).not.toContain("native_direct_noop");
        expect(toolNames).not.toContain("mcp__native_disabled__noop");
        expect(toolNames.includes("mcp__native_direct__noop")).toBe(trusted);
        expect(readStartCount(startLog)).toBe(trusted ? 1 : 0);
        expect(readStartCount(disabledLog)).toBe(0);
      } finally {
        await Promise.try(() => session.dispose());
      }
    },
    15_000,
  );
});
