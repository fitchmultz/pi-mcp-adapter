import { getMissingConfiguredDirectToolServers, type MetadataCache } from "./metadata-cache.ts";
import { parseEnvDirectToolOverride } from "./tool-names.ts";
import type { McpConfig } from "./types.ts";

/** Whether a server is still required to discover a selected direct-tool pin. */
export function isMissingDirectToolPin(
  config: McpConfig,
  name: string,
  cache: MetadataCache | null,
  envRaw: string | undefined,
  envDirectToolOverride?: string[],
): boolean {
  if (envRaw === "__none__") {
    return false;
  }
  return getMissingConfiguredDirectToolServers(
    config,
    cache,
    envDirectToolOverride ?? parseEnvDirectToolOverride(envRaw),
  ).includes(name);
}
