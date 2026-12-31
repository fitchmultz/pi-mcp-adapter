import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { z } from "zod";
import { onTestFinished, vi } from "vitest";
import { McpServerManager } from "../server-manager.ts";
import { withSessionRecovery } from "../session-recovery.ts";
import type { ServerDefinition } from "../types.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { MachineHttpServer, readMachineBody } from "./fixtures/oauth-machine-wire.ts";

export function gate(): { promise: Promise<undefined>; resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return { promise, resolve: () => resolve(undefined) };
}

const bodySchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z
    .object({
      name: z.string().optional(),
      uri: z.string().optional(),
      cursor: z.string().optional(),
    })
    .optional(),
});

export type Exchange = {
  req: IncomingMessage;
  res: ServerResponse;
  body: z.infer<typeof bodySchema>;
};
export const tools = ["effect", "trigger", "A", "B", "C"].map((name) => ({
  name,
  inputSchema: { type: "object" },
}));
export function content(text: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text }] };
}

export function result(e: Exchange, value: unknown, headers: OutgoingHttpHeaders = {}): void {
  e.res
    .writeHead(200, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", id: e.body.id, result: value }));
}
type SessionRecoveryFixture = {
  manager: McpServerManager;
  state: ReturnType<typeof createTestState>;
  definition: ServerDefinition;
  url: string;
  native: Awaited<ReturnType<typeof createTestExtensionContext>>;
  requests: Exchange[];
  executions: string[];
  calls: (name: string) => Exchange[];
  call: (name: string, signal?: AbortSignal) => Promise<CallToolResult>;
  sessions: () => number;
};

export async function fixture(
  handler: (e: Exchange) => boolean | undefined = () => false,
  closeManager: boolean = true,
): Promise<SessionRecoveryFixture> {
  const requests: Exchange[] = [];
  const executions: string[] = [];
  let sessions = 0;
  const server = new MachineHttpServer(async (req, res) => {
    const data = await readMachineBody(req);
    const e: Exchange = {
      req,
      res,
      body: bodySchema.parse(data.length === 0 ? {} : JSON.parse(data)),
    };
    requests.push(e);
    if (handler(e) === true) {
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.method === "DELETE" || e.body.method?.startsWith("notifications/") === true) {
      res.writeHead(202).end();
      return;
    }
    switch (e.body.method) {
      case "initialize": {
        result(
          e,
          {
            protocolVersion: "2025-06-18",
            capabilities: {
              tools: { listChanged: true },
              resources: { listChanged: true },
              prompts: { listChanged: true },
            },
            serverInfo: { name: "lifetime", version: "1" },
          },
          { "mcp-session-id": `session-${++sessions}` },
        );
        return;
      }
      case "tools/list":
        result(e, { tools });
        return;
      case "resources/list":
        result(e, { resources: [{ name: "document", uri: "test://document" }] });
        return;
      case "resources/templates/list":
        result(e, { resourceTemplates: [] });
        return;
      case "prompts/list":
        result(e, { prompts: [{ name: "prompt" }] });
        return;
      case "resources/read":
        result(e, { contents: [{ uri: e.body.params?.uri, text: "document" }] });
        return;
      case "prompts/get":
        result(e, { messages: [{ role: "user", content: { type: "text", text: "prompt" } }] });
        return;
      case "tools/call": {
        const name = requireValue(e.body.params?.name);
        executions.push(name);
        result(e, content(name));
        return;
      }
      case undefined:
      default:
        res.writeHead(500).end("unexpected request");
    }
  });
  const url = `${await server.listen()}/mcp`;
  onTestFinished(() => server.close());
  const native = await createTestExtensionContext();
  onTestFinished(native.dispose);
  const manager = new McpServerManager();
  if (closeManager) {
    onTestFinished(() => manager.closeAll());
  }
  const definition: ServerDefinition = {
    url,
    protocolVersion: "legacy",
    auth: false,
    requestTimeoutMs: 2000,
  };
  const state = createTestState({
    manager,
    config: { mcpServers: { local: definition }, settings: {} },
    toolMetadata: new Map([
      [
        "local",
        tools.map((t) => ({ name: `local_${t.name}`, originalName: t.name, description: t.name })),
      ],
    ]),
  });
  const calls = (name: string) =>
    requests.filter((e) => e.body.method === "tools/call" && e.body.params?.name === name);
  const call = (name: string, signal?: AbortSignal) =>
    withSessionRecovery(
      { manager, config: state.config, ...(signal ? { signal } : {}) },
      "local",
      (connection) =>
        connection.client.callTool({ name }, manager.getRequestOptions("local", signal)),
    );
  return {
    manager,
    state,
    definition,
    url,
    native,
    requests,
    executions,
    calls,
    call,
    sessions: (): number => sessions,
  };
}

export function holdAccepted(e: Exchange): () => void {
  e.res.writeHead(200, { "content-type": "application/json", "x-accepted-effect": "yes" });
  e.res.write(`{"jsonrpc":"2.0","id":${JSON.stringify(e.body.id)},"result":`);
  return (): void => {
    e.res.end(`${JSON.stringify(content("effect"))}}`);
  };
}
export function observeAcceptedHeaders(): Promise<undefined> {
  const received = gate();
  const nativeFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    const response = await nativeFetch(...args);
    if (response.headers.has("x-accepted-effect")) {
      received.resolve();
    }
    return response;
  });
  return received.promise;
}

// Attach rejection handlers immediately, including on deliberately interrupted requests.
export async function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  const [outcome] = await Promise.allSettled([promise]);
  return requireValue(outcome);
}
