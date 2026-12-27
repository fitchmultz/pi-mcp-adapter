import type { McpConfig, PromptMetadata } from "./types.ts";
import {
  isServerCacheUsable,
  loadMetadataCache,
  reconstructPromptMetadata,
} from "./metadata-cache.ts";
import { truncateAtWord } from "./utils.ts";

/**
 * Resolve prompt metadata for slash-command registration at extension load
 * time. Like typed tool registration, reads the persistent metadata cache so
 * commands are available before any server connects.
 */
export function resolveCachedPrompts(
  config: McpConfig,
  cache = loadMetadataCache(true, config),
): PromptMetadata[] {
  if (!cache) {
    return [];
  }

  const prefix = config.settings?.toolPrefix;
  const specs: PromptMetadata[] = [];

  for (const [serverName, entry] of Object.entries(cache.servers)) {
    const definition = config.mcpServers[serverName];
    if (!definition || entry.prompts === undefined || !isServerCacheUsable(entry, definition)) {
      continue;
    }
    specs.push(...reconstructPromptMetadata(serverName, entry.prompts, prefix, definition));
  }

  return specs;
}

export function buildCommandDescription(metadata: PromptMetadata): string {
  const fallback = `MCP prompt from ${metadata.serverName}`;
  const base = metadata.description !== "" ? metadata.description : metadata.title;
  const description = truncateAtWord(
    `MCP: ${base === undefined || base === "" ? fallback : base}`,
    120,
  );
  return description !== "" ? description : fallback;
}
