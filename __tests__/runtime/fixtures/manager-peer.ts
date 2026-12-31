import { InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/client";
import { vi } from "vitest";
import type { ServerDefinition } from "../../../types.ts";
import type { ConnectionTestContext } from "./connection-test-context.ts";

type RequestHandler = (
  method: string,
  params: Record<string, unknown>,
  id: string | number,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

interface InMemoryPeerOptions {
  capabilities?: Record<string, unknown>;
  onRequest?: RequestHandler;
}

interface InMemoryPeer {
  clientTransport: InMemoryTransport;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
  request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export function createInMemoryPeer(
  t: ConnectionTestContext,
  options: InMemoryPeerOptions = {},
): InMemoryPeer {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const capabilities = options.capabilities ?? {
    tools: {},
    resources: {},
    prompts: {},
    completions: {},
  };
  let nextId = 1;
  const pendingReplies = new Map<string, (payload: Record<string, unknown>) => void>();

  Object.assign(serverTransport, {
    onmessage: (message: JSONRPCMessage) => {
      if (!isObjectRecord(message)) {
        return;
      }
      if ("id" in message && !("method" in message)) {
        const key = String(message.id);
        const resolver = pendingReplies.get(key);
        pendingReplies.delete(key);
        if (resolver) {
          resolver(message);
        }
        return;
      }
      if (!("id" in message) || !("method" in message) || typeof message.method !== "string") {
        return;
      }
      const id = message.id;
      if (typeof id !== "string" && typeof id !== "number") {
        return;
      }
      const method = message.method;
      const params = isObjectRecord(message.params) ? message.params : {};
      void Promise.resolve()
        .then(async (): Promise<Record<string, unknown>> => {
          if (options.onRequest) {
            return await options.onRequest(method, params, id);
          }
          return defaultPeerReply(method, capabilities);
        })
        .then(
          (result) => serverTransport.send({ jsonrpc: "2.0", id, result }),
          (error: unknown) => {
            const text = error instanceof Error ? error.message : String(error);
            return serverTransport.send({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: text },
            });
          },
        )
        .catch(() => undefined);
    },
  });

  t.defer(async () => {
    await serverTransport.close();
    await clientTransport.close();
  });
  return {
    clientTransport,
    notify: async (method, params = {}) => {
      await serverTransport.send({ jsonrpc: "2.0", method, params });
    },
    request: async (method, params) => {
      const id = `srv-${nextId++}`;
      const deferred = Promise.withResolvers<Record<string, unknown>>();
      pendingReplies.set(id, deferred.resolve);
      await serverTransport.send({ jsonrpc: "2.0", id, method, params });
      return await deferred.promise;
    },
  };
}

export function defaultPeerReply(
  method: string,
  capabilities: Record<string, unknown>,
): Record<string, unknown> {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: "2025-11-25",
        capabilities,
        serverInfo: { name: "in-memory-peer", version: "1.0.0" },
      };
    case "tools/list":
      return { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
    case "resources/list":
      return { resources: [{ uri: "file:///a", name: "a" }] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "prompts/list":
      return { prompts: [{ name: "hello" }] };
    case "prompts/get":
      return { messages: [{ role: "user", content: { type: "text", text: "hi" } }] };
    case "completion/complete":
      return { completion: { values: ["alpha"] } };
    case "resources/read":
      return { contents: [{ uri: "file:///a", text: "body" }] };
    case "ping":
      return {};
    default:
      return {};
  }
}

export function createMockUi(selectImpl: () => Promise<string | undefined> = async () => "Open"): {
  select: ReturnType<typeof vi.fn<() => Promise<string | undefined>>>;
  input: ReturnType<typeof vi.fn<() => Promise<string | undefined>>>;
  notify: ReturnType<typeof vi.fn<(message: string, level?: "info" | "warning" | "error") => void>>;
} {
  return {
    select: vi.fn<() => Promise<string | undefined>>().mockImplementation(selectImpl),
    input: vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined),
    notify: vi.fn<(message: string, level?: "info" | "warning" | "error") => void>(),
  };
}

export const stdioDef: ServerDefinition = { command: "synthetic-stdio", protocolVersion: "legacy" };
