import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { McpServerManager } from "../../server-manager.ts";

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function createManager(): McpServerManager {
  const manager = new McpServerManager();
  onTestFinished(() => manager.closeAll());
  return manager;
}

describe("McpServerManager legacy handshake", () => {
  it.each([false, true])(
    "keeps native auto stdio sibling probing and cleanup with trace=%s",
    async (trace) => {
      const directory = await makeTempDir("mcp-legacy-trace-");
      const manager = createManager();
      manager.setTraceConfig({ enabled: trace, file: join(directory, "trace.jsonl") });
      const connection = await manager.connect("legacy", {
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../fixtures/legacy-no-discover-server.mjs", import.meta.url)),
        ],
        protocolVersion: "auto",
        requestTimeoutMs: 1000,
        env: { MCP_HANDSHAKE_PIDS: join(directory, "pids"), MCP_EXIT_ON_DISCOVER: "1" },
      });
      expect(connection.transport).toBeInstanceOf(StdioClientTransport);
      expect(connection.tools.map((tool) => tool.name)).toEqual(["classic_initialize_reached"]);
      const pids = (await readFile(join(directory, "pids"), "utf8")).trim().split("\n").map(Number);
      expect(pids).toHaveLength(2);
      await manager.closeAll();
      for (const pid of pids) {
        expect(() => process.kill(pid, 0)).toThrow("ESRCH");
      }
      const tracePath = join(directory, "trace.jsonl");
      const traceExists = existsSync(tracePath);
      expect(traceExists).toBe(trace);
      const traceContent = traceExists ? await readFile(tracePath, "utf8") : "";
      expect(traceContent.includes('"method":"initialize"')).toBe(trace);
    },
  );

  it("does not advertise HTTP OAuth capabilities on a native stdio connection", async () => {
    const directory = await makeTempDir("mcp-stdio-capabilities-");
    const manager = createManager();
    const requestFile = join(directory, "initialize.json");
    const connection = await manager.connect("stdio-capabilities", {
      command: process.execPath,
      args: [fileURLToPath(new URL("../fixtures/legacy-no-discover-server.mjs", import.meta.url))],
      oauth: { grantType: "client_credentials", clientId: "unused-http-client" },
      env: { MCP_HANDSHAKE_REQUEST: requestFile },
    });
    expect(connection.status).toBe("connected");
    const request = z
      .object({
        params: z.object({ capabilities: z.object({ extensions: z.unknown().optional() }) }),
      })
      .parse(JSON.parse(await readFile(requestFile, "utf8")));
    expect(request.params.capabilities.extensions).toBeUndefined();
  });

  it("reaches classic initialize when the server rejects server/discover", async () => {
    const manager = createManager();
    manager.setDefaultRequestTimeoutMs(1_000);

    const connection = await manager.connect("legacy", {
      command: process.execPath,
      args: [fileURLToPath(new URL("../fixtures/legacy-no-discover-server.mjs", import.meta.url))],
    });

    expect(connection.status).toBe("connected");
    expect(connection.tools.map((tool) => tool.name)).toEqual(["classic_initialize_reached"]);
  }, 5_000);
});
