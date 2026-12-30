import { isCwdSensitiveStdioServer } from "./stdio-cwd.ts";
import { isDeepStrictEqual } from "node:util";
import {
  authBindingFingerprint,
  connectionFingerprint,
  isGlobalServerDefinition,
} from "./config-server-scope.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMissingConfiguredDirectToolServers, isMissingDirectToolPin } from "./direct-tools.ts";
import { explicitSessionAgentDir } from "./host-config-resolve.ts";
import {
  applyConnectionMetadata,
  clearFailure,
  markKeepAliveAfterConnect,
  recordFailure,
  updateServerMetadata,
  updateStatusBar,
} from "./init-catalog.ts";
import { getMetadataCacheUpdates } from "./init-metadata.ts";
import {
  currentStartupDefinition,
  configureRequests,
  notifyStartupFailure,
  registerLifecycle,
  restoreCachedMetadata,
  type StartupPolicy,
  type StartupRequest,
} from "./init-startup.ts";
import { logger } from "./logger.ts";
import {
  cleanupServerSkills,
  reconcileLiveSkillDiscovery,
  syncAllStateSkills,
} from "./mcp-skills-store.ts";
import { publishMcpStatusSnapshot } from "./mcp-status.ts";
import { verifiedCatalogCache } from "./host-catalog.ts";
import { loadMetadataCache, type MetadataCache } from "./metadata-cache.ts";
import { clearPendingAuth, getRuntimeState } from "./mcp-oauth-runtime.ts";
import { safeResolveServerUrl } from "./prior-discovery.ts";
import { isAbortError, type McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpExtensionState } from "./state.ts";
import {
  isServerDisabled,
  resolveToolPrefix,
  startsAtBoot,
  type McpConfig,
  type ServerEntry,
} from "./types.ts";
import { MAX_CONCURRENT_SERVER_CONNECTS, parallelLimit, sanitizeTerminalText } from "./utils.ts";

export { isCwdSensitiveStdioServer };

function metadataFingerprint(definition: ServerEntry): Record<string, unknown> {
  return {
    global: isGlobalServerDefinition(definition),
    exposeResources: definition.exposeResources,
    exposeSkills: definition.exposeSkills,
    includeTools: definition.includeTools,
    excludeTools: definition.excludeTools,
    toolExposure:
      definition.toolExposure !== undefined ? Object.entries(definition.toolExposure) : undefined,
    toolPrefix: definition.toolPrefix,
  };
}

function lifecycleFingerprint(definition: ServerEntry): Record<string, unknown> {
  return {
    lifecycle: definition.lifecycle ?? "lazy",
    idleTimeout: definition.idleTimeout,
  };
}

function requestPolicyFingerprint(config: McpConfig): Record<string, boolean> {
  return {
    sampling: config.settings?.sampling !== false,
    samplingAutoApprove: config.settings?.samplingAutoApprove === true,
    elicitation: config.settings?.elicitation !== false,
  };
}

function authBindingChanged(prev: ServerEntry, next: ServerEntry): boolean {
  return !isDeepStrictEqual(authBindingFingerprint(prev), authBindingFingerprint(next));
}

export type ReconcileConnectOutcome =
  | { readonly outcome: "connected"; readonly toolCount: number }
  | { readonly outcome: "needs-auth" }
  | { readonly outcome: "failed"; readonly errorMessage: string };

export interface ReconcileSessionResult {
  readonly reconfiguredServers: ReadonlySet<string>;
  readonly connectOutcomes: ReadonlyMap<string, ReconcileConnectOutcome>;
}

export interface ReconcileSessionInput {
  readonly state: McpExtensionState;
  readonly ctx: ExtensionContext;
  readonly previousConfig: McpConfig;
  readonly nextConfig: McpConfig;
  readonly cwdChanged: boolean;
  readonly cwd: string;
  readonly cacheEnabled: boolean;
  readonly envRaw: string | undefined;
  readonly envDirectToolOverride: string[] | undefined;
  readonly owner: McpRuntimeOwner;
  readonly toggledServer?: string;
  readonly interruptedServers?: ReadonlyMap<string, boolean>;
  readonly onReconcileInterrupted?: (name: string, wasConnected: boolean) => void;
  readonly onSurfaceChanged: () => void;
  readonly onConfigApplied?: (result: ReconcileSessionResult) => void;
}

type ServerTransition =
  | { readonly kind: "remove"; readonly name: string }
  | { readonly kind: "add"; readonly name: string; readonly next: ServerEntry }
  | {
      readonly kind: "reconnect";
      readonly name: string;
      readonly next: ServerEntry;
      readonly wasConnected: boolean;
    }
  | {
      readonly kind: "update";
      readonly name: string;
      readonly prev: ServerEntry;
      readonly next: ServerEntry;
    };

class SessionReconciler {
  private readonly state: McpExtensionState;
  private readonly input: ReconcileSessionInput;
  private readonly cache: MetadataCache | null;
  private readonly agentDir: string;
  private readonly missingDirectTools: Set<string>;
  private readonly serversToConnect: Array<{
    readonly name: string;
    readonly definition: ServerEntry;
    readonly policy: StartupPolicy;
  }> = [];

  constructor(input: ReconcileSessionInput, cache: MetadataCache | null, agentDir: string) {
    this.state = input.state;
    this.input = input;
    this.cache = cache;
    this.agentDir = agentDir;
    this.missingDirectTools = new Set(
      input.envRaw === "__none__"
        ? []
        : getMissingConfiguredDirectToolServers(
            input.nextConfig,
            this.cache,
            input.envDirectToolOverride,
          ),
    );
  }

  async run(): Promise<ReconcileSessionResult> {
    const { previousConfig, nextConfig } = this.input;
    const prefixChanged =
      resolveToolPrefix(undefined, previousConfig.settings?.toolPrefix) !==
      resolveToolPrefix(undefined, nextConfig.settings?.toolPrefix);
    const requestPolicyChanged = !isDeepStrictEqual(
      requestPolicyFingerprint(previousConfig),
      requestPolicyFingerprint(nextConfig),
    );
    const transitions = this.planTransitions(previousConfig, nextConfig, requestPolicyChanged);

    // Fence recovery for the whole batch before the first close yields. Keep the
    // old config intact until all closes succeed so a failed reconcile can retry.
    const retiring = new Set(
      transitions
        .filter(({ kind }) => kind === "remove" || kind === "reconnect")
        .map(({ name }) => name),
    );
    const connectOutcomes = new Map<string, ReconcileConnectOutcome>();
    const result: ReconcileSessionResult = { reconfiguredServers: retiring, connectOutcomes };
    this.state.configRevision += 1;
    const { serverRevisions } = this.state;
    for (const name of retiring) {
      serverRevisions.set(name, (serverRevisions.get(name) ?? 0) + 1);
    }
    this.state.retiringServers = retiring;
    try {
      await this.closeRemovedAndReconnecting(retiring, previousConfig);
      this.input.owner.throwIfInactive();
      for (const name of retiring) {
        this.clearRetiredServerSync(name);
      }
      this.applyGlobalSettings(result);
    } finally {
      delete this.state.retiringServers;
    }
    for (const transition of transitions) {
      await this.applyTransition(transition, prefixChanged);
      this.input.owner.throwIfInactive();
    }

    await this.connectPendingServers(connectOutcomes);
    this.input.owner.throwIfInactive();
    reconcileLiveSkillDiscovery(this.state);
    syncAllStateSkills(this.state);
    this.refreshFooter();
    publishMcpStatusSnapshot(this.state);
    this.input.onSurfaceChanged();
    return result;
  }

  private async closeRemovedAndReconnecting(
    retiring: ReadonlySet<string>,
    previousConfig: McpConfig,
  ): Promise<void> {
    const tornDown: Array<{ name: string; wasConnected: boolean; definition?: ServerEntry }> = [];
    for (const name of retiring) {
      const wasConnected =
        this.state.manager.getConnection(name)?.status === "connected" ||
        this.input.interruptedServers?.get(name) === true;
      const prev = previousConfig.mcpServers[name];
      tornDown.push({
        name,
        wasConnected,
        ...(prev !== undefined && !isServerDisabled(prev) ? { definition: prev } : {}),
      });
      this.state.lifecycle.unregisterServer(name);
      this.state.manager.invalidatePriorDiscovery(name);
      try {
        await this.state.manager.close(name);
        this.input.owner.throwIfInactive();
      } catch (error) {
        this.rollbackInterruptedCloses(tornDown);
        throw error;
      }
    }
  }

  private rollbackInterruptedCloses(
    tornDown: ReadonlyArray<{ name: string; wasConnected: boolean; definition?: ServerEntry }>,
  ): void {
    if (!this.input.owner.isActive()) {
      return;
    }
    for (const entry of tornDown) {
      if (entry.definition) {
        registerLifecycle(this.state, entry.name, entry.definition);
      }
      this.input.onReconcileInterrupted?.(entry.name, entry.wasConnected);
    }
  }

  private planTransitions(
    previousConfig: McpConfig,
    nextConfig: McpConfig,
    requestPolicyChanged: boolean,
  ): ServerTransition[] {
    const transitions: ServerTransition[] = [];
    const allNames = new Set([
      ...Object.keys(previousConfig.mcpServers),
      ...Object.keys(nextConfig.mcpServers),
    ]);
    for (const name of allNames) {
      const prev = previousConfig.mcpServers[name];
      const next = nextConfig.mcpServers[name];
      const prevActive = prev !== undefined && !isServerDisabled(prev);
      const nextActive = next !== undefined && !isServerDisabled(next);
      if (!nextActive) {
        transitions.push({ kind: "remove", name });
      } else if (!prevActive) {
        transitions.push({ kind: "add", name, next });
      } else if (this.needsReconnect(prev, next, requestPolicyChanged)) {
        const wasConnected =
          this.state.manager.getConnection(name)?.status === "connected" ||
          this.input.interruptedServers?.get(name) === true;
        transitions.push({ kind: "reconnect", name, next, wasConnected });
      } else {
        transitions.push({ kind: "update", name, prev, next });
      }
    }
    return transitions;
  }

  private needsReconnect(
    prev: ServerEntry,
    next: ServerEntry,
    requestPolicyChanged: boolean,
  ): boolean {
    return (
      requestPolicyChanged ||
      !isDeepStrictEqual(connectionFingerprint(prev), connectionFingerprint(next)) ||
      (this.input.cwdChanged && isCwdSensitiveStdioServer(next))
    );
  }

  private async applyTransition(
    transition: ServerTransition,
    prefixChanged: boolean,
  ): Promise<void> {
    switch (transition.kind) {
      case "remove":
        await this.cleanupRemovedServer(transition.name, true);
        break;
      case "add":
        this.addServer(transition.name, transition.next);
        break;
      case "reconnect": {
        const prev = this.input.previousConfig.mcpServers[transition.name];
        await this.cleanupRemovedServer(
          transition.name,
          prev === undefined || authBindingChanged(prev, transition.next),
        );
        registerLifecycle(this.state, transition.name, transition.next);
        this.restoreCache(transition.name, transition.next);
        if (transition.wasConnected || this.shouldAutoConnect(transition.name, transition.next)) {
          this.serversToConnect.push({
            name: transition.name,
            definition: transition.next,
            policy: this.connectPolicy(transition.name, transition.wasConnected),
          });
        }
        break;
      }
      case "update":
        this.updateInPlaceServer(transition.name, transition.prev, transition.next, prefixChanged);
        break;
    }
  }

  private applyGlobalSettings(result: ReconcileSessionResult): void {
    const { nextConfig, ctx, cwd, cacheEnabled } = this.input;
    if (this.agentDir !== this.state.agentDir) {
      Object.assign(this.state, { agentDir: this.agentDir });
    }
    this.state.projectTrusted = ctx.isProjectTrusted();
    this.state.cwd = cwd;
    this.state.config = nextConfig;
    this.input.onConfigApplied?.(result);
    this.state.metadataCacheEnabled = cacheEnabled;
    this.state.manager.setDefaultCwd(cwd);
    this.state.manager.setDefaultRequestTimeoutMs(nextConfig.settings?.requestTimeoutMs);
    this.state.manager.setTraceConfig(nextConfig.settings?.trace);
    this.state.lifecycle.setGlobalIdleTimeout(nextConfig.settings?.idleTimeout ?? 10);
    this.state.uiResourceHandler.setConfig(nextConfig);
    configureRequests(this.state.manager, ctx, this.state, { clearWhenDisabled: true });
  }

  private clearRetiredServerSync(name: string): void {
    this.state.lifecycle.unregisterServer(name);
    this.clearServerRecords(name);
    this.closeOwnedUiServer(name);
  }

  private async cleanupRemovedServer(name: string, cancelPendingOAuth: boolean): Promise<void> {
    if (!cancelPendingOAuth) {
      return;
    }
    const previous = this.input.previousConfig.mcpServers[name];
    const serverUrl = previous ? safeResolveServerUrl(previous) : undefined;
    const starting = getRuntimeState(this.state.oauthRuntime).pendingStarts.get(name);
    if (starting === undefined && serverUrl === undefined) {
      return;
    }
    const reason = `MCP server "${name}" configuration changed during reconciliation`;
    const cleanup = (async () => {
      if (starting !== undefined) {
        starting.controller.abort(new Error(reason));
        await Promise.allSettled([starting.operation]);
      }
      if (serverUrl === undefined) {
        return;
      }
      await clearPendingAuth(
        this.state.oauthRuntime,
        { serverName: name, serverUrl },
        undefined,
        reason,
      );
    })();
    this.input.owner.track(cleanup);
    try {
      await cleanup;
    } catch (error: unknown) {
      logger.warn(
        `MCP: failed to clear pending OAuth flow for ${name}: ${sanitizeTerminalText(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  private addServer(name: string, definition: ServerEntry): void {
    registerLifecycle(this.state, name, definition);
    this.restoreCache(name, definition);
    if (this.shouldAutoConnect(name, definition)) {
      this.serversToConnect.push({
        name,
        definition,
        policy: this.connectPolicy(name, false),
      });
    }
  }

  private updateInPlaceServer(
    name: string,
    prev: ServerEntry,
    next: ServerEntry,
    prefixChanged: boolean,
  ): void {
    const connection = this.state.manager.getConnection(name);
    const connected = connection?.status === "connected";
    if (!isDeepStrictEqual(lifecycleFingerprint(prev), lifecycleFingerprint(next))) {
      this.state.lifecycle.unregisterServer(name);
      registerLifecycle(this.state, name, next);
      if (connected) {
        markKeepAliveAfterConnect(this.state, name);
      }
    }
    if (prefixChanged || !isDeepStrictEqual(metadataFingerprint(prev), metadataFingerprint(next))) {
      if (connection) {
        connection.definition = next;
      }
      if (connected) {
        updateServerMetadata(this.state, name);
      } else {
        this.clearCachedMetadata(name);
        this.restoreCache(name, next);
      }
    }
    if (this.shouldConnectInPlace(name, prev, next)) {
      this.serversToConnect.push({
        name,
        definition: next,
        policy: this.connectPolicy(name, this.input.interruptedServers?.get(name) === true),
      });
    }
  }

  private shouldConnectInPlace(name: string, prev: ServerEntry, next: ServerEntry): boolean {
    if (this.state.manager.getConnection(name)?.status === "connected") {
      return false;
    }
    const interrupted = this.input.interruptedServers?.get(name);
    if (interrupted !== undefined) {
      return interrupted || this.shouldAutoConnect(name, next);
    }
    if (!startsAtBoot(next) && this.missingDirectTools.has(name)) {
      return true;
    }
    return this.shouldAutoConnect(name, next) && !this.hasAttemptedStartup(prev);
  }

  private hasAttemptedStartup(definition: ServerEntry): boolean {
    return startsAtBoot(definition);
  }

  private shouldAutoConnect(name: string, definition: ServerEntry): boolean {
    return startsAtBoot(definition) || this.missingDirectTools.has(name);
  }

  private connectPolicy(name: string, restore: boolean): StartupPolicy {
    if (restore) {
      return "restore";
    }
    return this.missingDirectTools.has(name) ? "pin" : "boot";
  }

  private restoreCache(name: string, definition: ServerEntry): void {
    const prefix = this.state.config.settings?.toolPrefix;
    restoreCachedMetadata(this.state, {
      name,
      definition,
      prefix,
      cachedEntry: this.cache?.servers[name],
    });
  }

  private clearCachedMetadata(name: string): void {
    this.state.staleCachedServers?.delete(name);
    this.state.toolMetadata.delete(name);
    this.state.toolCatalogs?.delete(name);
    this.state.resourceCounts.delete(name);
    this.state.resourceTemplates.delete(name);
    this.state.promptMetadata.delete(name);
    this.state.promptMetadataLive.delete(name);
    this.state.serverInstructions.delete(name);
    cleanupServerSkills(this.state, name);
  }

  private clearServerRecords(name: string): void {
    this.clearCachedMetadata(name);
    clearFailure(this.state, name);
    this.state.consentManager.clear(name);
    if (this.state.pendingUiModelContext?.serverName === name) {
      this.state.pendingUiModelContext = undefined;
    }
    const approvalPrefix = `${name}\u0000`;
    for (const key of Array.from(this.state.approvedToolCalls.keys())) {
      if (key.startsWith(approvalPrefix)) {
        this.state.approvedToolCalls.delete(key);
      }
    }
  }

  private closeOwnedUiServer(name: string): void {
    const uiServer = this.state.uiServer;
    if (!uiServer || uiServer.serverName !== name) {
      return;
    }
    try {
      uiServer.close("server_reconfigured");
    } catch (error) {
      logger.debug(
        `MCP: failed to close UI server for ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.state.uiServer === uiServer) {
        this.state.uiServer = null;
      }
      if (this.state.pendingUiModelContext?.serverName === name) {
        this.state.pendingUiModelContext = undefined;
      }
    }
  }

  private async connectPendingServers(
    outcomes: Map<string, ReconcileConnectOutcome>,
  ): Promise<void> {
    if (this.serversToConnect.length === 0) {
      return;
    }
    const signal = this.input.owner.signal;
    const tasks: StartupRequest[] = this.serversToConnect.map(({ name, definition, policy }) => ({
      name,
      definition,
      closeGeneration: this.state.manager.getCloseGeneration(name),
      policy,
    }));
    const recordConnectFailure = (name: string, message: string) => {
      recordFailure(this.state, name, message);
      if (name !== this.input.toggledServer) {
        notifyStartupFailure(this.state, name, message);
      }
    };
    await parallelLimit(tasks, MAX_CONCURRENT_SERVER_CONNECTS, async (request) => {
      const { name } = request;
      const queuedDefinition = currentStartupDefinition(this.state, request);
      if (
        !queuedDefinition ||
        (request.policy === "pin" &&
          !startsAtBoot(queuedDefinition) &&
          !this.hasMissingDirectToolPin(name))
      ) {
        return;
      }
      try {
        const connection = await this.state.manager.connect(name, queuedDefinition, signal);
        this.input.owner.throwIfInactive();
        const current = currentStartupDefinition(this.state, request);
        if (!current) {
          return;
        }
        if (this.state.manager.getConnection(name) !== connection) {
          return;
        }
        if (connection.status === "needs-auth") {
          const message = `OAuth authentication required. Run /mcp-auth ${name}.`;
          recordConnectFailure(name, message);
          outcomes.set(name, { outcome: "needs-auth" });
          return;
        }
        connection.definition = current;
        applyConnectionMetadata(this.state, {
          serverName: name,
          connection,
          definition: current,
          reason: "config-reconcile",
          deferCacheSave: true,
        });
        outcomes.set(name, { outcome: "connected", toolCount: connection.tools.length });
      } catch (error) {
        if (isAbortError(error, signal)) {
          return;
        }
        if (!currentStartupDefinition(this.state, request)) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        recordConnectFailure(name, message);
        logger.debug(`MCP: reconcile connect failed for ${name}: ${sanitizeTerminalText(message)}`);
        outcomes.set(name, { outcome: "failed", errorMessage: message });
      }
    });
    const updates = getMetadataCacheUpdates(this.state);
    if (updates.entries.size > 0) {
      try {
        await updates.saveAsync(this.state);
      } catch (error: unknown) {
        logger.warn(
          `MCP: failed to save metadata cache after reconcile: ${sanitizeTerminalText(error instanceof Error ? error.message : String(error))}`,
        );
      }
    }
  }

  private hasMissingDirectToolPin(name: string): boolean {
    return isMissingDirectToolPin(
      this.state.config,
      name,
      this.cache,
      this.input.envRaw,
      this.input.envDirectToolOverride,
    );
  }

  private refreshFooter(): void {
    if (this.state.config.settings?.mcpFooterStatus === "off") {
      this.state.ui?.setStatus("mcp", undefined);
      return;
    }
    updateStatusBar(this.state);
  }
}

export async function reconcileSessionState(
  input: ReconcileSessionInput,
): Promise<ReconcileSessionResult> {
  const agentDir = explicitSessionAgentDir(input.ctx.sessionManager) ?? input.state.agentDir;
  const cache = await verifiedCatalogCache(
    input.nextConfig,
    loadMetadataCache(input.cacheEnabled, input.nextConfig, agentDir),
  );
  input.owner.throwIfInactive();
  return new SessionReconciler(input, cache, agentDir).run();
}
