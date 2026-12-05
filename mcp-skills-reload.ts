import { getAgentDir } from "./agent-dir.ts";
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

const RELOAD_SKILLS_KEY = Symbol.for("fitch-mcp-adapter/reload-skills/v1");
const RELOAD_SKILLS_TTL_MS = 60_000;

export interface ReloadSessionContextLike {
  readonly sessionManager?: { readonly getSessionId: () => string } | undefined;
}

interface ReloadSkillsSnapshot {
  readonly agentDir: string;
  readonly stashedAt: number;
  readonly servers: Map<string, VerifiedServerSkillEntry>;
}

interface ReloadSkillsStoreHost {
  readonly Date: DateConstructor;
  [RELOAD_SKILLS_KEY]?: Map<string, ReloadSkillsSnapshot> | undefined;
}

function getReloadSkillsStore(): Map<string, ReloadSkillsSnapshot> {
  const host: ReloadSkillsStoreHost = globalThis;
  let store = host[RELOAD_SKILLS_KEY];
  if (!store) {
    store = new Map();
    host[RELOAD_SKILLS_KEY] = store;
  }
  const now = Date.now();
  for (const [sessionId, entry] of store.entries()) {
    if (entry.stashedAt > now || now - entry.stashedAt > RELOAD_SKILLS_TTL_MS) {
      store.delete(sessionId);
    }
  }
  return store;
}

export function readReloadSessionId(
  ctx?: ReloadSessionContextLike,
  fallbackSessionManager?: ReloadSessionContextLike["sessionManager"],
): string | undefined {
  const id = ctx?.sessionManager?.getSessionId() ?? fallbackSessionManager?.getSessionId();
  return id !== undefined && id.length > 0 ? id : undefined;
}

export function stashReloadSkillsMap(
  sessionId: string,
  servers: Map<string, VerifiedServerSkillEntry>,
): void {
  const store = getReloadSkillsStore();
  if (servers.size === 0) {
    store.delete(sessionId);
    return;
  }
  store.set(sessionId, {
    agentDir: getAgentDir(),
    stashedAt: Date.now(),
    servers: new Map(servers),
  });
}

export function consumeReloadSkillsMap(sessionId: string): ReloadedServerSkills | undefined {
  const store = getReloadSkillsStore();
  const snapshot = store.get(sessionId);
  store.delete(sessionId);
  if (!snapshot || snapshot.agentDir !== getAgentDir()) {
    return undefined;
  }
  return snapshot.servers.size > 0 ? snapshot.servers : undefined;
}

export function clearReloadSkillsMap(sessionId: string): void {
  getReloadSkillsStore().delete(sessionId);
}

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
    stashReloadSkillsMap(sessionId, snapshotSessionReloadSkills(state));
    return;
  }
  clearReloadSkillsMap(sessionId);
}
