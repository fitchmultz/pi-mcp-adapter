import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";
import type { ServerConnection } from "../../server-manager.ts";
import type { ServerEntry } from "../../types.ts";

const tempDirs: string[] = [];

export async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export async function cleanupHardeningHarness(): Promise<void> {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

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
