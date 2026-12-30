import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServerManager } from "../../server-manager.ts";
import { ConnectionDisposal } from "../../connection-disposal.ts";
import { UnixSocketClientTransport } from "../../unix-socket-transport.ts";

const managers: McpServerManager[] = [];
const servers: Server[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(managers.map((manager) => manager.closeAll()));
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  await Promise.all(
    temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  managers.length = 0;
  servers.length = 0;
  temporaryDirectories.length = 0;
});

describe("McpServerManager Unix socket transport", () => {
  it("connects to an rmcp-mux-compatible socket and discovers tools", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-mcp-socket-"));
    temporaryDirectories.push(directory);
    const socketPath = join(directory, "shared.sock");
    const server = createServer((socket) => {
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
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.listen(socketPath, resolve).once("error", reject);
    });

    const manager = new McpServerManager();
    managers.push(manager);
    const connection = await manager.connect("shared", { socket: socketPath });

    expect(connection.status).toBe("connected");
    expect(connection.tools.map((tool) => tool.name)).toEqual(["shared_tool"]);
  });

  it.each([
    { socket: "/tmp/shared.sock", command: "server" },
    { socket: "/tmp/shared.sock", url: "https://example.test/mcp" },
  ])("rejects multiple configured transports", async (definition) => {
    const manager = new McpServerManager();
    managers.push(manager);
    await expect(manager.connect("invalid", definition)).rejects.toThrow(
      "must configure exactly one of command, url, or socket",
    );
  });

  it("reports missing environment variables in socket paths before connecting", async () => {
    delete process.env["MCP_TEST_SOCKET_DIR"];
    delete process.env["MCP_TEST_SOCKET_NAME"];
    const manager = new McpServerManager();
    managers.push(manager);

    await expect(
      manager.connect("missing", {
        socket: "/tmp/${MCP_TEST_SOCKET_DIR}/$env:MCP_TEST_SOCKET_NAME.sock",
      }),
    ).rejects.toThrow(
      "Missing environment variables in MCP server socket: MCP_TEST_SOCKET_DIR, MCP_TEST_SOCKET_NAME",
    );
  });

  it("releases the claimed client when an attempt fails before connect", async () => {
    const own = vi.spyOn(ConnectionDisposal.prototype, "own");
    const release = vi.spyOn(ConnectionDisposal.prototype, "releaseWhenSettled");
    const manager = new McpServerManager();
    managers.push(manager);

    await expect(
      manager.connect("invalid", { socket: "/tmp/shared.sock", url: "https://example.test/mcp" }),
    ).rejects.toThrow("must configure exactly one of command, url, or socket");

    expect(own).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]?.[0]).toBe(own.mock.calls[0]?.[0]);
  });

  it("rejects start() promptly when close() is called before connect completes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-mcp-socket-close-"));
    temporaryDirectories.push(directory);
    const socketPath = join(directory, "slow.sock");
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.listen(socketPath, resolve).once("error", reject);
    });

    const transport = new UnixSocketClientTransport(socketPath);
    const starting = transport.start();
    const closing = transport.close();

    await expect(starting).rejects.toThrow("UnixSocketClientTransport closed before connecting");
    await expect(closing).resolves.toBeUndefined();
  });
});
