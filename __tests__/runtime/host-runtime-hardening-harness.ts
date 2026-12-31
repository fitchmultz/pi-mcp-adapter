import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";
import type { ServerConnection } from "../../server-manager.ts";
import type { ServerEntry } from "../../types.ts";

export function createConnectedEntry(definition: ServerEntry): ServerConnection {
  const [clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  vi.spyOn(client, "callTool").mockResolvedValue({
    content: [{ type: "text", text: "ok" }],
  });
  vi.spyOn(client, "close").mockResolvedValue(undefined);
  return {
    client,
    transport: clientTransport,
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    status: "connected",
    lastUsedAt: Date.now(),
    definition,
  };
}
