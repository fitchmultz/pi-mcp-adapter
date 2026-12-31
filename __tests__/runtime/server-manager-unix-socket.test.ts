import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { McpServerManager } from "../../server-manager.ts";
import { UnixSocketClientTransport } from "../../unix-socket-transport.ts";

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

async function listenUnixServer(
  socketPath: string,
  connectionListener?: (socket: Socket) => void,
): Promise<void> {
  const server =
    connectionListener === undefined ? createServer() : createServer(connectionListener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
}

describe("McpServerManager Unix socket transport", () => {
  it("connects to an rmcp-mux-compatible socket and discovers tools", async () => {
    const directory = await makeTempDir("pi-mcp-socket-");
    const socketPath = join(directory, "shared.sock");
    await listenUnixServer(socketPath, (socket) => {
      const buffer = new ReadBuffer();
      socket.on("data", (chunk) => {
        buffer.append(chunk);
        while (true) {
          const message = buffer.readMessage();
          if (message === null) {
            break;
          }
          if (!("method" in message) || !("id" in message)) {
            continue;
          }
          let result;
          if (message.method === "initialize") {
            result = {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "shared", version: "1.0.0" },
            };
          } else if (message.method === "tools/list") {
            result = { tools: [{ name: "shared_tool", inputSchema: { type: "object" } }] };
          }
          if (result !== undefined) {
            socket.write(serializeMessage({ jsonrpc: "2.0", id: message.id, result }));
          } else {
            socket.write(
              serializeMessage({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Method not found" },
              }),
            );
          }
        }
      });
    });

    const manager = createManager();
    const connection = await manager.connect("shared", { socket: socketPath });

    expect(connection.status).toBe("connected");
    expect(connection.tools.map((tool) => tool.name)).toEqual(["shared_tool"]);
  });

  it.each([
    { socket: "/tmp/shared.sock", command: "server" },
    { socket: "/tmp/shared.sock", url: "https://example.test/mcp" },
  ])("rejects multiple configured transports", async (definition) => {
    const manager = createManager();
    await expect(manager.connect("invalid", definition)).rejects.toThrow(
      "must configure exactly one of command, url, or socket",
    );
  });

  it("reports missing environment variables in socket paths before connecting", async () => {
    vi.stubEnv("MCP_TEST_SOCKET_DIR", undefined);
    vi.stubEnv("MCP_TEST_SOCKET_NAME", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const manager = createManager();

    await expect(
      manager.connect("missing", {
        socket: "/tmp/${MCP_TEST_SOCKET_DIR}/$env:MCP_TEST_SOCKET_NAME.sock",
      }),
    ).rejects.toThrow(
      "Missing environment variables in MCP server socket: MCP_TEST_SOCKET_DIR, MCP_TEST_SOCKET_NAME",
    );
  });

  it("rejects start() promptly when close() is called before connect completes", async () => {
    const directory = await makeTempDir("pi-mcp-socket-close-");
    const socketPath = join(directory, "slow.sock");
    await listenUnixServer(socketPath);

    const transport = new UnixSocketClientTransport(socketPath);
    const starting = transport.start();
    const closing = transport.close();

    await expect(starting).rejects.toThrow("UnixSocketClientTransport closed before connecting");
    await expect(closing).resolves.toBeUndefined();
  });
});
