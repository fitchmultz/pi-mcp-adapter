import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMcpDiscoverySummary,
  getServerProvenance,
  loadMcpConfig,
} from "../../dist/public-runtime.js";
import { makeConfigTempDir, writeJson } from "../config-test-harness.ts";

function runProbe(source: string, env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const forbidden = new Set();
    const unexpected = [];
    let rejectHostPeers = false;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const parts = specifier.split("/");
        const pkg = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
        if (forbidden.has(pkg) || (rejectHostPeers && pkg.startsWith("@earendil-works/pi-"))) {
          unexpected.push(specifier);
          throw new Error("Unexpected dependency: " + specifier);
        }
        return nextResolve(specifier, context);
      },
    });
    ${source}
    assert.deepEqual(unexpected, []);
  `,
    ],
    { env: { ...process.env, ...env }, encoding: "utf8" },
  );
}

describe("built SDK subpaths", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("imports /types in cold Node without loading Zod", () => {
    const result = runProbe(`
      forbidden.add("zod");
      const mod = await import("@fitchmultz/pi-mcp-adapter/types");
      assert.equal(mod.MCP_STATUS_EVENT, "fitch-mcp-adapter/status/v1");
      assert.equal(typeof mod.isToolAllowed, "function");
      assert.equal(typeof mod.SERVER_STREAM_RESULT_PATCH_METHOD, "string");
      for (const runtimeExport of ["McpConfigSchema", "ServerEntrySchema", "parseMcpConfig"]) {
        assert.equal(runtimeExport in mod, false);
      }
    `);
    expect(result.status, result.stderr).toBe(0);
  });

  it(
    "loads /runtime cold and handles real stdio elicitation without Pi peers",
    { timeout: 20_000 },
    () => {
      const root = makeConfigTempDir();
      const fixture = resolve("__tests__/runtime/fixtures/elicitation-server.mjs");
      const message = `e\u0301\t${"界".repeat(128)}`;
      const result = runProbe(
        `
      rejectHostPeers = true;
      forbidden.add("typebox").add("@modelcontextprotocol/client");
      const mod = await import("@fitchmultz/pi-mcp-adapter/runtime");
      const oauth = mod.createOAuthRuntime();
      const manager = new mod.McpServerManager(${JSON.stringify(root)});
      manager.setOAuthRuntime(oauth);
      const titles = [];
      manager.setElicitationConfig({
        allowUrl: false,
        ui: {
          select: async (title, actions) => {
            titles.push(title);
            return actions[0];
          },
          input: async () => "stock-pi-user",
          notify: () => {},
        },
      });
      forbidden.delete("@modelcontextprotocol/client");
      try {
        const connection = await manager.connect("real", {
          command: process.execPath,
          args: [${JSON.stringify(fixture)}],
        });
        const result = await connection.client.callTool({
          name: "form",
          arguments: { message: ${JSON.stringify(message)} },
        });
        assert(titles.includes(${JSON.stringify(`MCP Input Request\nServer: real\n\n${message}`)}));
        assert.deepEqual(JSON.parse(result.content[0].text), {
          action: "accept",
          content: { name: "stock-pi-user" },
        });
      } finally {
        await manager.closeAll();
        await mod.shutdownOAuth(oauth);
      }
    `,
        { HOME: root, PI_CODING_AGENT_DIR: root, COLUMNS: "132", LINES: "18" },
      );
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it("starts and closes /durable in cold Node without optional host peers", () => {
    const root = makeConfigTempDir();
    const result = runProbe(
      `
      rejectHostPeers = true;
      forbidden.add("@modelcontextprotocol/client").add("@earendil-works/chord").add("typebox");
      const mod = await import("@fitchmultz/pi-mcp-adapter/durable");
      const adapter = mod.createDurableMcpAdapter({
        cwd: ${JSON.stringify(root)},
        config: { mcpServers: {} },
      });
      await adapter.start();
      await adapter.close();
    `,
      { HOME: root, PI_CODING_AGENT_DIR: root },
    );
    expect(result.status, result.stderr).toBe(0);
  });

  it("exports config discovery and provenance from /runtime", () => {
    const root = makeConfigTempDir();
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const project = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    const standardConfig = join(project, ".mcp.json");
    writeJson(standardConfig, { mcpServers: { docs: { url: "https://docs.example.com/mcp" } } });
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["docs"]?.url).toBe("https://docs.example.com/mcp");
    expect(getMcpDiscoverySummary(undefined, project).sources).toContainEqual(
      expect.objectContaining({ path: standardConfig, exists: true, serverCount: 1 }),
    );
    expect(getServerProvenance(undefined, project).get("docs")).toMatchObject({
      kind: "project",
      path: join(project, ".pi", "fitch-mcp-adapter", "mcp.json"),
    });
  });
});
