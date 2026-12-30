import { computeServerHash } from "../../metadata-cache.ts";
import type { ServerCacheEntry, ServerDefinition } from "../../types.ts";

export function entry(
  definition: ServerDefinition,
  name: string,
  cachedAt: number,
): ServerCacheEntry {
  return {
    configHash: computeServerHash(definition),
    cachedAt,
    resources: [],
    instructions: `Instructions for ${name}.`,
    tools: ["pinned", "lookup", name].map((tool) => ({
      name: tool,
      description: `${tool} for ${name}`,
      inputSchema: { type: "object" },
    })),
  };
}
