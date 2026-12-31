import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { onTestFinished } from "vitest";
import { createToolLoader } from "../tool-loader.ts";
import { computeServerHash } from "../metadata-cache.ts";
import type { McpConfig, McpTool, MetadataCache, ServerCacheEntry } from "../types.ts";
import { createLoaderHost } from "./fixtures/loader-host.ts";

export async function host(
  allow?: (ref: { name: string }) => boolean,
): ReturnType<typeof createLoaderHost> {
  const instance = await createLoaderHost(allow);
  onTestFinished(instance.dispose);
  return instance;
}

export function loaderFor(
  h: Awaited<ReturnType<typeof host>>,
  overrides: Partial<Parameters<typeof createToolLoader>[1]> = {},
): ReturnType<typeof createToolLoader> {
  return createToolLoader(h.api, {
    getState: () => null,
    getInitPromise: () => null,
    ...overrides,
  });
}

export const config: McpConfig = {
  mcpServers: {
    demo: { command: "unused", directTools: ["pinned"] },
    other: { command: "unused" },
  },
};
export const unpinned: McpConfig = {
  ...config,
  mcpServers: { ...config.mcpServers, demo: { ...config.mcpServers["demo"], directTools: false } },
};
export const schema = {
  type: "object" as const,
  properties: { query: { type: "string", description: "Exact query", enum: ["one", "two"] } },
  additionalProperties: false,
};
export const tool = (name: string): McpTool => ({
  name,
  description: name,
  inputSchema: schema,
  outputSchema: { type: "object", properties: { result: { type: "number" } } },
});
export function cache(
  cfg: McpConfig = config,
  listTools: (server: string) => McpTool[] = (server) =>
    server === "demo" ? [tool("pinned"), tool("search")] : [tool("search")],
): MetadataCache {
  return {
    version: 2,
    servers: Object.fromEntries(
      Object.entries(cfg.mcpServers).map(([server, entry]) => [
        server,
        {
          configHash: computeServerHash(entry),
          tools: listTools(server),
          resources: [],
          cachedAt: Date.now(),
        },
      ]),
    ),
  };
}
export function requireEntry(entries: MetadataCache, server: string): ServerCacheEntry {
  const entry = entries.servers[server];
  if (!entry) {
    throw new Error(`Missing ${server} cache entry`);
  }
  return entry;
}
export function definition(h: Awaited<ReturnType<typeof host>>, name: string): ToolDefinition {
  const found = h.definitions.get(name);
  if (!found) {
    throw new Error(`Missing ${name} definition`);
  }
  return found;
}
