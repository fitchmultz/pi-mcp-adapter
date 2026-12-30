import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { vi } from "vitest";
import { asObjectRecord } from "../../mcp-output-values.ts";
import { z } from "zod";
import {
  createDurableMcpAdapter,
  type DurableExecutionEnv,
  type DurableExtension,
  type DurableMcpAdapter,
  type DurableMcpAdapterOptions,
  type DurableToolExecutionApi,
  type DurableToolRegistration,
} from "../../durable.ts";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
export const OUTPUT_SCHEMA_SERVER: string = resolve(
  __dirname,
  "../fixtures/output-schema-server.mjs",
);

const rpcRequestSchema = z.object({
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export interface HttpFixtureOptions {
  readonly serverLabel: string;
  readonly tools?: ReadonlyArray<{ name: string; inputSchema: Record<string, unknown> }>;
  readonly delayToolMs?: number;
  readonly onInitialize?: () => Promise<void>;
  readonly resources?: ReadonlyArray<{ readonly uri: string; readonly name: string }>;
  readonly prompts?: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  readonly onHeader?: (accountHeader: string | undefined, method: string) => void;
  readonly onToolCall?: (req: http.IncomingMessage) => Promise<void> | void;
}

const activeServers: http.Server[] = [];
const activeAdapters: DurableMcpAdapter[] = [];
const tempDirs: string[] = [];

export async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function handleHttpMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: HttpFixtureOptions,
): Promise<void> {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += String(chunk);
  }
  const message = rpcRequestSchema.parse(JSON.parse(body));
  const account = req.headers["x-account"]?.toString();
  options.onHeader?.(account, message.method);
  if (message.method === "notifications/initialized") {
    res.writeHead(202).end();
    return;
  }
  const outcome =
    message.method === "server/discover"
      ? { error: { code: -32601, message: "Method not found" } }
      : { result: await buildHttpMcpResult(req, message, account ?? "none", options) };
  res
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...outcome }));
}

async function buildHttpMcpResult(
  req: http.IncomingMessage,
  message: z.infer<typeof rpcRequestSchema>,
  account: string,
  options: HttpFixtureOptions,
): Promise<unknown> {
  const label = options.serverLabel;
  if (message.method === "initialize") {
    await options.onInitialize?.();
    return {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: options.serverLabel, version: "1.0.0" },
      instructions: `Use ${options.serverLabel} tools carefully.`,
    };
  }
  if (message.method === "tools/list") {
    return {
      tools: options.tools ?? [
        {
          name: "whoami",
          description: `Return identity for ${options.serverLabel}`,
          inputSchema: {
            type: "object",
            properties: { pad: { type: "number" }, delayMs: { type: "number" } },
          },
          outputSchema: {
            type: "object",
            properties: { label: { type: "string" }, account: { type: "string" } },
            required: ["label"],
          },
        },
        {
          name: "secret_admin",
          description: "Excluded administrative operation",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
  }
  if (message.method === "tools/call") {
    await options.onToolCall?.(req);
    const { pad, delayMs = options.delayToolMs } =
      asObjectRecord(message.params?.["arguments"]) ?? {};
    if (typeof delayMs === "number") {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, delayMs);
        req.once("close", () => {
          clearTimeout(timer);
          done();
        });
      });
    }
    const extra = typeof pad === "number" ? `:${"x".repeat(pad)}` : "";
    return {
      structuredContent: { label, account },
      content: [{ type: "text", text: `${label}:${account}${extra}` }],
    };
  }
  const uri = message.params?.["uri"];
  const prompt = { type: "text", text: `prompt:${label}:${String(message.params?.["name"])}` };
  const responses: Record<string, unknown> = {
    "resources/list": {
      resources: options.resources ?? [{ uri: `mem://${label}/doc`, name: label }],
    },
    "resources/templates/list": {
      resourceTemplates: [{ uriTemplate: `mem://${label}/{id}`, name: label }],
    },
    "resources/read": { contents: [{ uri, text: `resource:${label}:${String(uri)}` }] },
    "prompts/list": { prompts: options.prompts ?? [{ name: "summary" }] },
    "prompts/get": { messages: [{ role: "user", content: prompt }] },
  };
  return responses[message.method];
}

export async function startHttpMcpServer(
  options: HttpFixtureOptions,
): Promise<{ readonly url: string }> {
  const server = http.createServer((req, res) => {
    handleHttpMcpRequest(req, res, options).catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });

  activeServers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("HTTP fixture server did not bind a TCP port");
  }
  return { url: `http://127.0.0.1:${addr.port}/mcp` };
}

export function trackAdapter(options: DurableMcpAdapterOptions): DurableMcpAdapter {
  const adapter = createDurableMcpAdapter({ metadataCache: false, ...options });
  activeAdapters.push(adapter);
  return adapter;
}

export function makeToolApi(env?: DurableExecutionEnv): DurableToolExecutionApi {
  return {
    callId: "call-1",
    caller: "model",
    env: env ?? { id: "local", cwd: process.cwd() },
  };
}

export function findTool(extension: DurableExtension, name: string): DurableToolRegistration {
  const tool = extension.tools?.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(
      `Expected tool "${name}" in [${(extension.tools ?? []).map((t) => t.name).join(", ")}]`,
    );
  }
  return tool;
}

export function textOf(result: {
  readonly output?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}): string {
  return (result.output ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

export async function cleanupDurableHarness(): Promise<void> {
  await Promise.allSettled(activeAdapters.splice(0).map((adapter) => adapter.close()));
  for (const server of activeServers.splice(0)) {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  }
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}
