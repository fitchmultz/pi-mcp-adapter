import {
  clearReloadSkillsMap,
  readReloadSessionId,
  stashReloadSkillsMap,
  consumeReloadSkillsMap,
  type ReloadSessionContextLike,
} from "./mcp-skills-stash.ts";
export {
  clearReloadSkillsMap,
  readReloadSessionId,
  stashReloadSkillsMap,
  consumeReloadSkillsMap,
  type ReloadSessionContextLike,
} from "./mcp-skills-stash.ts";
import type { ReloadedServerSkills, VerifiedServerSkillEntry } from "./mcp-skills.ts";
import {
  applyReloadedServerSkills,
  getSyncedServerSkills,
  matchesServerSkillConfig,
} from "./mcp-skills-store.ts";
import { canExposeServerSkills } from "./mcp-skills-trust.ts";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled } from "./types.ts";

export type { ReloadedServerSkills };

export function snapshotSessionReloadSkills(
  state: McpExtensionState,
): Map<string, VerifiedServerSkillEntry> {
  const snapshot = new Map<string, VerifiedServerSkillEntry>();
  for (const [name, entry] of getSyncedServerSkills(state)) {
    const definition = state.config.mcpServers[name];
    if (
      !definition ||
      isServerDisabled(definition) ||
      !canExposeServerSkills(state, name) ||
      !matchesServerSkillConfig(definition, entry)
    ) {
      continue;
    }
    snapshot.set(name, entry);
  }
  return snapshot;
}

export function restoreReloadedServerSkills(
  state: McpExtensionState,
  reloaded: ReloadedServerSkills,
): void {
  for (const [name, entry] of reloaded.entries()) {
    const definition = state.config.mcpServers[name];
    if (
      !definition ||
      isServerDisabled(definition) ||
      !canExposeServerSkills(state, name) ||
      !matchesServerSkillConfig(definition, entry)
    ) {
      continue;
    }
    applyReloadedServerSkills(state, name, entry);
  }
}

export function takeSessionStartReloadSkills(
  event: { readonly reason?: string | undefined } | undefined,
  ctx: ReloadSessionContextLike | undefined,
  previousState: McpExtensionState | null,
): ReloadedServerSkills | undefined {
  const sessionId = readReloadSessionId(ctx);
  if (sessionId === undefined) {
    return undefined;
  }
  if (event?.reason !== "reload") {
    clearReloadSkillsMap(sessionId);
    return undefined;
  }
  const stashed = consumeReloadSkillsMap(sessionId);
  if (stashed) {
    return stashed;
  }
  const fallback = previousState ? snapshotSessionReloadSkills(previousState) : undefined;
  return fallback && fallback.size > 0 ? fallback : undefined;
}

export function completeSessionShutdownReloadSkills(
  event: { readonly reason?: string | undefined } | undefined,
  ctx: ReloadSessionContextLike | undefined,
  fallbackSessionManager: ReloadSessionContextLike["sessionManager"],
  state: McpExtensionState | null,
): void {
  const sessionId = readReloadSessionId(ctx, fallbackSessionManager);
  if (sessionId === undefined) {
    return;
  }
  if (event?.reason === "reload" && state !== null) {
    stashReloadSkillsMap(sessionId, snapshotSessionReloadSkills(state), state.agentDir);
    return;
  }
  clearReloadSkillsMap(sessionId);
}
