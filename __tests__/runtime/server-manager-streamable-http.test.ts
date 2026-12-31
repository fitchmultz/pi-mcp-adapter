import http from "node:http";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { loadMcpConfig } from "../../config.ts";
import { McpServerManager } from "../../server-manager.ts";

const requestSchema = z.object({
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
});
const traceSchema = z.object({
  direction: z.string(),
  method: z.string().optional(),
  transport: z.string(),
});

async function readRequest(req: http.IncomingMessage): Promise<z.infer<typeof requestSchema>> {
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    if (typeof chunk !== "string") {
      throw new TypeError("Expected a UTF-8 request body");
    }
    body += chunk;
  }
  return requestSchema.parse(JSON.parse(body));
}

function stubAuthStore(value: string): void {
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", value);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function createManager(cwd?: string): McpServerManager {
  const manager = new McpServerManager(cwd);
  onTestFinished(() => manager.closeAll());
  return manager;
}

async function startHttpServer(
  run: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
): Promise<{ port: number }> {
  const handlerErrors: unknown[] = [];
  const server = http.createServer((req, res) => {
    run(req, res).catch((error: unknown) => {
      handlerErrors.push(error);
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (handlerErrors.length > 0) {
      throw new AggregateError(handlerErrors, "HTTP fixture handlers failed");
    }
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server did not bind to a TCP port");
  }
  return { port: address.port };
}

describe("McpServerManager StreamableHTTP transport", () => {
  it("connects an unauthenticated URL-only server with OAuth omitted", async () => {
    const oauth = undefined;
    stubAuthStore("unavailable");
    const directory = await makeTempDir("pi-mcp-unauthenticated-");
    const { port } = await startHttpServer(async (req, res) => {
      if (req.method === "GET") {
        res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
        return;
      }

      const message = await readRequest(req);
      if (message.method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
        return;
      }
      let result;
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "unauthenticated", version: "1.0.0" },
        };
      } else if (message.method === "tools/list") {
        result = { tools: [] };
      } else if (message.method === "resources/list") {
        result = { resources: [] };
      }

      if (result !== undefined) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result,
          }),
        );
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(500).end(`unexpected method: ${message.method}`);
    });

    const configPath = join(directory, "mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          unauthenticated: { url: `http://127.0.0.1:${port}/mcp`, oauth },
        },
      }),
    );
    const definition = loadMcpConfig(configPath, directory).mcpServers["unauthenticated"];
    expect(definition).toBeDefined();
    if (definition === undefined) {
      throw new Error("configured server not loaded");
    }
    const manager = createManager();
    const connection = await manager.connect("unauthenticated", definition);

    expect(connection.status).toBe("connected");
    await manager.close("unauthenticated");
  });

  it("fails closed for explicit OAuth when secure storage is unavailable", async () => {
    stubAuthStore("unavailable");
    const { port } = await startHttpServer(async (_req, res) => {
      res
        .writeHead(401, {
          "WWW-Authenticate":
            'Bearer resource_metadata="https://example.test/.well-known/oauth-protected-resource"',
        })
        .end("Unauthorized");
    });

    const manager = createManager();
    await expect(
      manager.connect("oauth", {
        url: `http://127.0.0.1:${port}/mcp`,
        auth: "oauth",
      }),
    ).rejects.toThrow(/Failed to read OAuth credentials.*OS secure credential store/);
  });

  it.each(["configured-path", "null-file", "null-command", "null-socket"])(
    "resolves command-backed HTTP secrets without falling back to SSE on GET 405 with %s tracing config",
    async (variant) => {
      const requests: string[] = [];
      const traceDirectory = await makeTempDir("pi-mcp-trace-");
      const { port } = await startHttpServer(async (req, res) => {
        requests.push(`${String(req.method)} ${String(req.url)}`);

        if (
          req.headers.authorization !== "Bearer command-token" ||
          req.headers["x-command-secret"] !== "command-header"
        ) {
          res.writeHead(401).end("Unauthorized");
          return;
        }

        if (req.method === "GET") {
          res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
          return;
        }

        if (req.method !== "POST") {
          res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
          return;
        }

        const message = await readRequest(req);
        if (message.method === "server/discover") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found" },
            }),
          );
          return;
        }

        if (message.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: "post-only", version: "1.0.0" },
              },
            }),
          );
          return;
        }

        if (message.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }

        if (message.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { tools: [] },
            }),
          );
          return;
        }

        if (message.method === "resources/list") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { resources: [] },
            }),
          );
          return;
        }

        res.writeHead(500).end(`unexpected method: ${message.method}`);
      });

      const traces = join(traceDirectory, ".pi/fitch-mcp-adapter/traces");
      const configPath = join(traceDirectory, "mcp.json");
      await writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            "post-only": {
              url: `http://127.0.0.1:${port}/mcp`,
              auth: "bearer",
              bearerToken: `!node -e "process.stdout.write('command-token')"`,
              headers: {
                "X-Command-Secret": `!node -e "process.stdout.write('command-header')"`,
              },
              ...(variant === "null-command" ? { command: null } : {}),
              ...(variant === "null-socket" ? { socket: null } : {}),
            },
          },
          settings: {
            trace: {
              enabled: true,
              file: variant === "null-file" ? null : join(traces, "mcp.jsonl"),
            },
          },
        }),
      );
      const config = loadMcpConfig(configPath, traceDirectory);
      const definition = config.mcpServers["post-only"];
      assert.ok(definition);
      const manager = createManager(traceDirectory);
      manager.setTraceConfig(config.settings?.trace);
      const connection = await manager.connect("post-only", definition);

      for (let attempt = 0; attempt < 20 && !requests.includes("GET /mcp"); attempt++) {
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
      }

      expect(connection.status).toBe("connected");
      expect(connection.tools).toEqual([]);
      expect(connection.resources).toEqual([]);
      expect(requests).toContain("GET /mcp");
      // The SDK probes the optional GET stream once, then keeps the successful
      // POST-based session without an SSE fallback or retry storm.
      expect(requests.filter((request) => request === "GET /mcp")).toHaveLength(1);

      await manager.close("post-only");
      const files = await readdir(traces);
      expect(files).toHaveLength(1);
      const file = files[0];
      assert.ok(file !== undefined);
      const traceLines = (await readFile(join(traces, file), "utf8"))
        .trim()
        .split("\n")
        .map((line) => traceSchema.parse(JSON.parse(line)));
      expect(
        traceLines.filter(
          (event) => event.direction === "outbound" && event.method === "initialize",
        ),
      ).toHaveLength(1);
      expect(new Set(traceLines.map((event) => event.transport))).toEqual(
        new Set(["streamable-http"]),
      );
    },
  );

  it("observes live trace enable, disable, and redirection for an existing transport", async () => {
    let holdNextToolCall = false;
    let releaseHeldToolCall: (() => void) | undefined;
    const directory = await makeTempDir("pi-mcp-trace-live-");
    const { port } = await startHttpServer(async (req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const message = await readRequest(req);
      if (message.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (message.method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
        return;
      }
      if (message.method === "tools/call" && holdNextToolCall) {
        holdNextToolCall = false;
        await new Promise<void>((resolve) => {
          releaseHeldToolCall = resolve;
        });
      }
      let result: unknown = { content: [{ type: "text", text: "ok" }] };
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "traced", version: "1" },
        };
      } else if (message.method === "tools/list") {
        result = { tools: [] };
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    onTestFinished(() => {
      releaseHeldToolCall?.();
    });
    const firstTrace = join(directory, "first.jsonl");
    const secondTrace = join(directory, "second.jsonl");
    const manager = createManager(directory);
    const connection = await manager.connect("traced", {
      url: `http://127.0.0.1:${port}/mcp`,
      auth: false,
    });
    const transport = connection.transport;
    holdNextToolCall = true;
    const inFlight = connection.client.callTool({ name: "echo", arguments: {} });
    await vi.waitFor(() => {
      expect(releaseHeldToolCall).toBeDefined();
    });
    expect(await readdir(directory)).toEqual([]);
    await expect(readFile(firstTrace, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    manager.setTraceConfig({ enabled: true, file: firstTrace });
    releaseHeldToolCall?.();
    await expect(inFlight).resolves.toMatchObject({ content: [{ type: "text", text: "ok" }] });
    expect(manager.getConnection("traced")).toBe(connection);
    expect(connection.transport).toBe(transport);

    await connection.client.callTool({ name: "echo", arguments: {} });
    await vi.waitFor(async () => {
      const events = (await readFile(firstTrace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => traceSchema.parse(JSON.parse(line)));
      const callEvents = events.filter(
        (event) => event.direction === "outbound" && event.method === "tools/call",
      );
      expect(callEvents).toHaveLength(1);
      const callIndex = events.findIndex(
        (event) => event.direction === "outbound" && event.method === "tools/call",
      );
      expect(callIndex).toBeGreaterThanOrEqual(0);
      expect(events.slice(callIndex + 1).some((event) => event.direction === "inbound")).toBe(true);
      expect(new Set(events.map((event) => event.transport))).toEqual(new Set(["streamable-http"]));
    });
    const initial = await readFile(firstTrace, "utf8");

    manager.setTraceConfig(undefined);
    await connection.client.callTool({ name: "echo", arguments: {} });
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(await readFile(firstTrace, "utf8")).toBe(initial);

    manager.setTraceConfig({ enabled: true, file: secondTrace });
    await connection.client.callTool({ name: "echo", arguments: {} });
    await vi.waitFor(async () => {
      const events = (await readFile(secondTrace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => traceSchema.parse(JSON.parse(line)));
      expect(
        events.filter((event) => event.direction === "outbound" && event.method === "tools/call"),
      ).toHaveLength(1);
      expect(events.filter((event) => event.direction === "inbound")).toHaveLength(1);
    });
    expect(await readFile(firstTrace, "utf8")).toBe(initial);
  });
});
