import { getAgentDir } from "./agent-dir.ts";
import type { ReloadedServerSkills, VerifiedServerSkillEntry } from "./mcp-skills.ts";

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
  agentDir = getAgentDir(),
): void {
  const store = getReloadSkillsStore();
  if (servers.size === 0) {
    store.delete(sessionId);
    return;
  }
  store.set(sessionId, {
    agentDir,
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
