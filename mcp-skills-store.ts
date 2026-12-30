import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, ResourcesDiscoverResult } from "@earendil-works/pi-coding-agent";
import { logger } from "./logger.ts";
import type { VerifiedServerSkillEntry, VerifiedSkillBundle } from "./mcp-skills.ts";
import {
  createSkillsRuntimeId,
  getRuntimeSkillsDir,
  getServerSkillsDir,
  getSkillsRootDir,
  materializeVerifiedSkills,
  pruneDeadRuntimeDirs,
  safeRemovePath,
} from "./mcp-skills-fs.ts";
import { canExposeServerSkills, type SkillTrustContext } from "./mcp-skills-trust.ts";
import { computeServerHash } from "./metadata-cache.ts";
import type { ServerConnection } from "./server-connection.ts";
import type { McpExtensionState } from "./state.ts";
import {
  isServerDisabled,
  startsAtBoot,
  type McpConfig,
  type ServerEntry,
  type SkillMetadata,
} from "./types.ts";

export { createSkillsRuntimeId };

const STARTUP_SKILLS_DISCOVERY_WAIT_MS = 2_500;

interface StateSkillMaps {
  readonly runtimeId: string;
  readonly metadata: Map<string, SkillMetadata[]>;
  readonly paths: Map<string, string[]>;
  readonly attempted: Set<string>;
  readonly synced: Map<string, VerifiedServerSkillEntry>;
  prunedStaleRuntimes: boolean;
}

interface SessionSkillTrackers {
  readonly attempted: Set<string>;
  readonly synced: Map<string, VerifiedServerSkillEntry>;
  readonly fallbackMetadata: Map<string, SkillMetadata[]>;
  readonly fallbackPaths: Map<string, string[]>;
  readonly fallbackRuntimeId: string;
}

const sessionTrackers = new WeakMap<McpExtensionState, SessionSkillTrackers>();
const prunedStates = new WeakSet<McpExtensionState>();

function getSkillMaps(state: McpExtensionState): StateSkillMaps {
  let tracker = sessionTrackers.get(state);
  if (!tracker) {
    tracker = {
      attempted: new Set(),
      synced: new Map(),
      fallbackMetadata: new Map(),
      fallbackPaths: new Map(),
      fallbackRuntimeId: state.skillsRuntimeId ?? createSkillsRuntimeId(),
    };
    sessionTrackers.set(state, tracker);
  }
  return {
    runtimeId: state.skillsRuntimeId ?? tracker.fallbackRuntimeId,
    metadata: state.skillMetadata ?? tracker.fallbackMetadata,
    paths: state.skillPaths ?? tracker.fallbackPaths,
    attempted: tracker.attempted,
    synced: tracker.synced,
    prunedStaleRuntimes: prunedStates.has(state),
  };
}

export function cleanupServerSkills(state: McpExtensionState, serverName: string): void {
  const maps = getSkillMaps(state);
  maps.metadata.delete(serverName);
  maps.paths.delete(serverName);
  maps.synced.delete(serverName);
  try {
    safeRemovePath(getServerSkillsDir(maps.runtimeId, serverName, state.agentDir), serverName);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`MCP: failed to resolve skills directory for ${serverName}: ${message}`);
  }
}

export function cleanupRuntimeSkills(state: McpExtensionState): void {
  const maps = getSkillMaps(state);
  maps.metadata.clear();
  maps.paths.clear();
  maps.synced.clear();
  try {
    safeRemovePath(getRuntimeSkillsDir(maps.runtimeId, state.agentDir), maps.runtimeId);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`MCP: failed to resolve skills runtime directory: ${message}`);
  }
}

function isSyncedBundlesUnchanged(
  maps: StateSkillMaps,
  serverName: string,
  bundles: readonly VerifiedSkillBundle[],
): boolean {
  const previous = maps.synced.get(serverName)?.bundles;
  return previous !== undefined && (previous === bundles || isDeepStrictEqual(previous, bundles));
}

function materializeAndStoreServerSkills(
  state: McpExtensionState,
  maps: StateSkillMaps,
  serverName: string,
  entry: VerifiedServerSkillEntry,
): void {
  if (!maps.prunedStaleRuntimes) {
    prunedStates.add(state);
    pruneDeadRuntimeDirs(getSkillsRootDir(state.agentDir), maps.runtimeId);
  }
  maps.attempted.add(serverName);
  const materialized = materializeVerifiedSkills({
    agentDir: state.agentDir,
    runtimeId: maps.runtimeId,
    serverName,
    bundles: entry.bundles,
  });
  if (materialized.metadata.length === 0) {
    cleanupServerSkills(state, serverName);
    return;
  }
  maps.metadata.set(serverName, materialized.metadata);
  maps.paths.set(serverName, materialized.paths);
  maps.synced.set(serverName, entry);
}

function hasStoredSkills(maps: StateSkillMaps, name: string): boolean {
  return maps.metadata.has(name) || maps.paths.has(name) || maps.synced.has(name);
}

function hasSkillStateToSync(
  maps: StateSkillMaps,
  serverName: string,
  connection: ServerConnection,
): boolean {
  return (
    hasStoredSkills(maps, serverName) ||
    // A refresh may keep already exposed files, but cannot republish them after disable.
    (connection.skillDiscoveryFailed === false &&
      (connection.verifiedSkillBundles?.length ?? 0) > 0)
  );
}

function tryMaterializeServerSkills(
  state: McpExtensionState,
  maps: StateSkillMaps,
  serverName: string,
  entry: VerifiedServerSkillEntry,
): void {
  try {
    materializeAndStoreServerSkills(state, maps, serverName, entry);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`MCP: failed to materialize skills for ${serverName}: ${message}`);
    cleanupServerSkills(state, serverName);
  }
}

export function getSyncedServerSkills(
  state: McpExtensionState,
): ReadonlyMap<string, VerifiedServerSkillEntry> {
  return getSkillMaps(state).synced;
}

export function applyReloadedServerSkills(
  state: McpExtensionState,
  serverName: string,
  entry: VerifiedServerSkillEntry,
): void {
  tryMaterializeServerSkills(state, getSkillMaps(state), serverName, entry);
}

function computeSafeServerHash(definition: ServerEntry): string | undefined {
  try {
    return computeServerHash(definition);
  } catch {
    return undefined;
  }
}

export function matchesServerSkillConfig(
  definition: ServerEntry,
  entry: VerifiedServerSkillEntry | undefined,
): boolean {
  const configHash = entry?.configHash;
  return configHash !== undefined && computeSafeServerHash(definition) === configHash;
}

export function syncConnectedServerSkills(
  state: McpExtensionState,
  serverName: string,
  connection: ServerConnection,
): void {
  const bundles = connection.verifiedSkillBundles ?? [];
  const maps = getSkillMaps(state);
  if (!hasSkillStateToSync(maps, serverName, connection)) {
    return;
  }
  if (!canExposeServerSkills(state, serverName)) {
    cleanupServerSkills(state, serverName);
    return;
  }
  if (
    connection.verifiedSkillBundles === undefined &&
    connection.skillDiscoveryFailed === undefined
  ) {
    // Keep matching verified bundles while a replacement connection checks them.
    if (!matchesServerSkillConfig(connection.definition, maps.synced.get(serverName))) {
      cleanupServerSkills(state, serverName);
    }
    return;
  }
  if (bundles.length === 0) {
    cleanupServerSkills(state, serverName);
    return;
  }
  const entry = { configHash: computeSafeServerHash(connection.definition), bundles };
  if (isSyncedBundlesUnchanged(maps, serverName, bundles)) {
    maps.synced.set(serverName, entry);
    return;
  }
  tryMaterializeServerSkills(state, maps, serverName, entry);
}

function needsSkillSync(
  maps: StateSkillMaps,
  name: string,
  connection: ServerConnection | undefined,
): boolean {
  return (
    maps.attempted.has(name) ||
    hasStoredSkills(maps, name) ||
    (connection?.status === "connected" && (connection.verifiedSkillBundles?.length ?? 0) > 0)
  );
}

function syncSingleServerSkillState(input: {
  state: McpExtensionState;
  maps: StateSkillMaps;
  name: string;
  definition: ServerEntry;
  context: SkillTrustContext | undefined;
}): void {
  const { state, maps, name, definition, context } = input;
  const connection = state.manager.getConnection(name);
  if (!needsSkillSync(maps, name, connection)) {
    return;
  }
  if (isServerDisabled(definition) || !canExposeServerSkills(state, name, context)) {
    cleanupServerSkills(state, name);
    return;
  }
  if (connection?.status === "connected") {
    if (
      !matchesServerSkillConfig(definition, {
        configHash: computeSafeServerHash(connection.definition),
        bundles: [],
      })
    ) {
      cleanupServerSkills(state, name);
    } else if (
      !maps.metadata.has(name) ||
      !matchesServerSkillConfig(definition, maps.synced.get(name))
    ) {
      syncConnectedServerSkills(state, name, connection);
    }
    return;
  }
  if (!matchesServerSkillConfig(definition, maps.synced.get(name))) {
    cleanupServerSkills(state, name);
  }
}

export function syncAllStateSkills(state: McpExtensionState, context?: SkillTrustContext): void {
  const maps = getSkillMaps(state);
  for (const name of Array.from(maps.metadata.keys())) {
    if (!canExposeServerSkills(state, name, context)) {
      cleanupServerSkills(state, name);
    }
  }
  for (const [name, definition] of Object.entries(state.config.mcpServers)) {
    syncSingleServerSkillState({ state, maps, name, definition, context });
  }
}

function activeSkills(
  state: McpExtensionState,
  context?: SkillTrustContext,
): Map<string, SkillMetadata> {
  const maps = getSkillMaps(state);
  const skills = new Map<string, SkillMetadata>();
  for (const [name, serverPaths] of maps.paths.entries()) {
    if (!canExposeServerSkills(state, name, context)) {
      continue;
    }
    const metadata = maps.metadata.get(name);
    for (const [index, dir] of serverPaths.entries()) {
      const skill = metadata?.[index];
      if (skill) {
        skills.set(dir, skill);
      }
    }
  }
  return skills;
}

export function getActiveSkillPaths(
  state: McpExtensionState,
  context?: SkillTrustContext,
): string[] {
  return [...activeSkills(state, context).keys()].sort();
}

function fingerprintSkills(skills: Map<string, SkillMetadata>): string {
  return [...skills]
    .map(([dir, { name, description, disableModelInvocation }]) =>
      JSON.stringify([dir, name, description, disableModelInvocation]),
    )
    .sort()
    .join("\n");
}

export function reconcileLiveSkillDiscovery(state: McpExtensionState): void {
  for (const [name, connection] of state.manager.getAllConnections()) {
    if (connection.status === "connected") {
      state.manager.reconcileSkillDiscovery(name, canExposeServerSkills(state, name));
    }
  }
}

async function awaitPromiseWithGrace(
  promise: Promise<unknown> | null,
  waitMs: number,
): Promise<void> {
  if (!promise) {
    return;
  }
  await Promise.race([
    promise.then(
      () => null,
      () => null,
    ),
    delay(waitMs, undefined, { ref: false }),
  ]);
}

function canAnyStartupServerExposeSkills(
  state: McpExtensionState | null,
  config?: McpConfig,
  hasReloadSkills?: boolean,
): boolean {
  if (hasReloadSkills === true) {
    return true;
  }
  const activeConfig = state?.config ?? config;
  if (!activeConfig) {
    return true;
  }
  if (activeConfig.settings?.exposeSkills === false) {
    return false;
  }
  return Object.values(activeConfig.mcpServers).some(
    (definition) =>
      !isServerDisabled(definition) &&
      definition.exposeSkills !== false &&
      startsAtBoot(definition),
  );
}

export interface HostSkillsStateSnapshot {
  readonly initPromise: Promise<McpExtensionState> | null;
  readonly startPromise: Promise<void> | null;
  readonly state: McpExtensionState | null;
  readonly config?: McpConfig;
  readonly hasReloadSkills?: boolean;
}

async function waitForStartupSkills(
  readHostState: () => HostSkillsStateSnapshot,
  shouldWait: () => boolean,
): Promise<void> {
  await readHostState().initPromise;
  if (!shouldWait()) {
    return;
  }
  const { state } = readHostState();
  if (state && state.config.settings?.exposeSkills !== false) {
    const names = Object.entries(state.config.mcpServers)
      .filter(
        ([, definition]) =>
          !isServerDisabled(definition) &&
          definition.exposeSkills !== false &&
          startsAtBoot(definition),
      )
      .map(([name]) => name);
    if (names.length > 0) {
      await state.manager.waitForSkills(names);
    }
  }
}

function syncTrustContextFromState(
  state: McpExtensionState,
  current: SkillTrustContext | undefined,
): SkillTrustContext | undefined {
  if (state.projectTrusted === undefined && state.cwd === undefined) {
    return current;
  }
  return {
    projectTrusted: state.projectTrusted ?? current?.projectTrusted ?? true,
    cwd: state.cwd ?? current?.cwd,
  };
}

export class HostSkillsTracker {
  private generation = 0;
  private discovered = false;
  private deliveredFingerprint = "";
  private pendingReload = false;
  private lastNotifiedKey = "";
  private activeContext: SkillTrustContext | undefined;
  private readonly startupDiscoveryWaitMs: number;

  constructor(options?: { startupDiscoveryWaitMs?: number }) {
    this.startupDiscoveryWaitMs =
      options?.startupDiscoveryWaitMs ?? STARTUP_SKILLS_DISCOVERY_WAIT_MS;
  }

  reset(): void {
    this.generation += 1;
    this.discovered = false;
    this.deliveredFingerprint = "";
    this.pendingReload = false;
    this.lastNotifiedKey = "";
    this.activeContext = undefined;
  }

  async discover(input: {
    readHostState: () => HostSkillsStateSnapshot;
    ctx: ExtensionContext;
  }): Promise<ResourcesDiscoverResult | undefined> {
    const generation = this.generation;
    const deadline = performance.now() + this.startupDiscoveryWaitMs;
    const context = { projectTrusted: input.ctx.isProjectTrusted(), cwd: input.ctx.cwd };
    const isCurrent = () => this.generation === generation;
    const remainingMs = () => deadline - performance.now();
    await awaitPromiseWithGrace(input.readHostState().startPromise, remainingMs());
    if (!isCurrent()) {
      return undefined;
    }
    const startup = input.readHostState();
    const remaining = remainingMs();
    if (
      remaining > 0 &&
      canAnyStartupServerExposeSkills(startup.state, startup.config, startup.hasReloadSkills)
    ) {
      await awaitPromiseWithGrace(
        waitForStartupSkills(input.readHostState, () => isCurrent() && remainingMs() > 0),
        remaining,
      );
    }
    if (!isCurrent()) {
      return undefined;
    }
    this.activeContext = context;
    const state = input.readHostState().state;
    if (!state) {
      this.discovered = true;
      this.deliveredFingerprint = "";
      this.pendingReload = false;
      this.lastNotifiedKey = "";
      return undefined;
    }
    syncAllStateSkills(state, this.activeContext);
    const skills = activeSkills(state, this.activeContext);
    const skillPaths = [...skills.keys()].sort();
    const fingerprint = fingerprintSkills(skills);
    this.discovered = true;
    this.deliveredFingerprint = fingerprint;
    this.pendingReload = false;
    this.lastNotifiedKey = fingerprint;
    return skillPaths.length > 0 ? { skillPaths } : undefined;
  }

  handleStateUpdate(state: McpExtensionState | null): void {
    if (!state) {
      return;
    }
    // Live reconcile and trust transitions update state.projectTrusted/cwd directly; keep activeContext synced so startup stamps never override trusted sessions.
    this.activeContext = syncTrustContextFromState(state, this.activeContext);
    syncAllStateSkills(state, this.activeContext);
    if (!this.discovered) {
      return;
    }
    const nextFingerprint = fingerprintSkills(activeSkills(state, this.activeContext));
    if (nextFingerprint === this.deliveredFingerprint) {
      this.pendingReload = false;
      this.lastNotifiedKey = nextFingerprint;
      return;
    }
    this.pendingReload = true;
    if (nextFingerprint !== this.lastNotifiedKey) {
      this.lastNotifiedKey = nextFingerprint;
      state.ui?.notify("MCP verified skills updated — run /reload to refresh Pi skills.", "info");
    }
  }

  consumePendingReload(): boolean {
    const pending = this.pendingReload;
    this.pendingReload = false;
    return pending;
  }
}
