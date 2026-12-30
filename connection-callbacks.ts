import type {
  Client,
  RequestOptions,
  SubscriptionFilter,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/client";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ManagedClient } from "./connection-runtime.ts";
import type { SamplingModel, ServerSamplingConfig } from "./sampling-handler.ts";
import type { ServerElicitationConfig } from "./elicitation-handler.ts";
import type { ConnectionLifecycle } from "./connection-lifecycle.ts";
import type { CommittedResourceTemplatesInput } from "./connection-contracts.ts";
import type {
  MetadataListChangedListener,
  UiStreamListener,
  ServerConnection,
  ServerCloseReason,
} from "./server-connection.ts";
import { type ServerDefinition, isNonInteractiveOAuth } from "./types.ts";
import { protocolClientOptions } from "./config-protocol.ts";
import { supportsOAuth } from "./mcp-oauth-runtime.ts";
import { ADAPTER_VERSION, hasServerUrl } from "./utils.ts";
import { logger } from "./logger.ts";
import { McpServerLog, getDefaultMcpLogPath } from "./mcp-log.ts";
import type { ConnectionCatalogs } from "./connection-catalogs.ts";
import { toolSnapshotStamp, type ToolCatalogSnapshot } from "./catalog-snapshot.ts";
import { ConnectionSubscriptions } from "./connection-subscriptions.ts";
import { discoverServerSkills, hasAdvertisedSkillsExtension } from "./mcp-skills.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import {
  acceptTools,
  catalogVersion,
  fetchAllTools,
  toolsAreStale,
} from "./connection-discovery.ts";
import { abortable } from "./abort.ts";
import { catalogAuthHash } from "./catalog-auth.ts";

// Coalesce burst list_changed notifications into one catalog refresh without noticeable UI/agent lag.
const LIST_CHANGED_DEBOUNCE_MS = 250;

const LOGGING_MESSAGE_PARAMS_SCHEMA = {
  "~standard": {
    version: 1 as const,
    vendor: "pi-mcp-adapter",
    validate: (value: unknown) => ({ value }),
  },
};

function refreshRequestOptions(signal?: AbortSignal): RequestOptions & { cacheMode: "refresh" } {
  return signal ? { signal, cacheMode: "refresh" } : { cacheMode: "refresh" };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildPublishedCatalogPatch(
  catalogs: ConnectionCatalogs,
  connection: ServerConnection,
): Partial<ServerConnection> | null {
  const resources = catalogs.resources(connection.resources);
  const resourceTemplates = catalogs.resourceTemplates(connection.resourceTemplates);
  const prompts = catalogs.prompts(
    connection.promptDiscoveryFailed === true ? undefined : connection.prompts,
  );
  const patch: Partial<ServerConnection> = {
    ...(resources !== undefined ? { resources } : {}),
    ...(resourceTemplates !== undefined ? { resourceTemplates } : {}),
    ...(prompts !== undefined ? { prompts, promptDiscoveryFailed: false } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : null;
}

function sameElicitationConfig(a?: ServerElicitationConfig, b?: ServerElicitationConfig): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.ui === b.ui &&
      a.allowUrl === b.allowUrl &&
      a.openBrowser === b.openBrowser &&
      a.signal === b.signal)
  );
}

type GenerationRefresh = { generation: number; promise: Promise<void> };
type PendingUrlElicitationBatch = {
  readonly token: string;
  readonly acceptedIds: Set<string>;
  readonly earlyCompletedIds: Set<string>;
  pendingId: string | undefined;
};
type SamplingBinder = (
  register: (typeof ConnectionRuntime)["registerSamplingHandler"],
  client: ManagedClient,
  serverName: string,
  own: Parameters<(typeof ConnectionRuntime)["registerSamplingHandler"]>[2],
) => void;

export class ConnectionCallbacks {
  private samplingBinder: SamplingBinder | undefined;
  private elicitationConfig: ServerElicitationConfig | undefined;
  private clearGeneration = 0;
  private elicitationConfigVersion = 0;
  private readonly serverElicitationGenerations = new Map<string, number>();
  metadataListChangedListener: MetadataListChangedListener | undefined;
  requestOptionsProvider:
    | ((definition: ServerDefinition) => RequestOptions | undefined)
    | undefined;
  exposeSkills = true;
  private readonly acceptedUrlElicitations = new Map<string, Set<string>>();
  private readonly pendingUrlElicitationBatches = new Map<
    string,
    Set<PendingUrlElicitationBatch>
  >();
  private readonly uiStreamListeners = new Map<string, UiStreamListener>();
  private readonly catalogs = new WeakMap<Client, ConnectionCatalogs>();
  private readonly isMethodNotFoundByClient = new WeakMap<Client, (error: unknown) => boolean>();
  private readonly pendingNotifications = new WeakSet<ServerConnection>();
  private readonly refreshes = new WeakMap<ServerConnection, Promise<void>>();
  private readonly resourceRefreshes = new WeakMap<ServerConnection, GenerationRefresh>();
  private readonly promptGenerations = new WeakMap<ServerConnection, number>();
  private readonly promptRefreshes = new WeakMap<ServerConnection, GenerationRefresh>();
  /** A version observed during a fetch, or null for an unconditional list_changed eviction. */
  private readonly invalidations = new WeakMap<ServerConnection, string | null>();
  private readonly lastVersions = new WeakMap<Client, string>();
  private readonly subscriptions: ConnectionSubscriptions;
  private readonly skillDiscoveries = new WeakMap<
    ServerConnection,
    { readonly controller: AbortController; readonly pending: Promise<void> }
  >();
  private readonly lastStderrByServer = new Map<string, string>();
  private serverLog: McpServerLog | undefined;
  private readonly lifecycle: ConnectionLifecycle;

  constructor(lifecycle: ConnectionLifecycle) {
    this.lifecycle = lifecycle;
    this.subscriptions = new ConnectionSubscriptions(
      lifecycle,
      (connection, filter) => this.applySubscriptionCatalogs(undefined, connection, filter),
      (name, connection, filter) => this.applySubscriptionCatalogs(name, connection, filter),
    );
  }

  private invalidateTools(connection: ServerConnection, version: string | null = null): void {
    Object.assign(connection, {
      toolsInvalidated: true,
      toolsEpoch: (connection.toolsEpoch ?? 0) + 1,
    });
    if (this.refreshes.has(connection) && this.invalidations.get(connection) !== null) {
      this.invalidations.set(connection, version);
    }
  }

  recordStderrTail(name: string, tail: string): void {
    if (tail.length > 0) {
      this.lastStderrByServer.set(name, tail);
    }
  }

  getLastStderrTail(name: string): string {
    return this.lastStderrByServer.get(name) ?? "";
  }

  /** Adopt native accepted catalogs before the connection becomes visible. */
  publish(connection: ServerConnection): void {
    const catalogs = this.catalogs.get(connection.client);
    if (!catalogs) {
      return;
    }
    const { startupResourcesInvalidated, startupResourcesPending, startupPromptsInvalidated } =
      catalogs;
    catalogs.startupResourcesInvalidated = false;
    catalogs.startupResourcesPending = undefined;
    catalogs.startupPromptsInvalidated = false;
    const tools = catalogs.tools(catalogs.startupToolsInvalidated ? undefined : connection.tools);
    if (tools) {
      acceptTools(connection, tools);
      if (connection.catalogVersion !== undefined) {
        this.lastVersions.set(connection.client, connection.catalogVersion);
      }
    } else if (catalogs.startupToolsInvalidated) {
      this.invalidateTools(connection);
    }
    catalogs.invalidateTools = () => this.invalidateTools(connection);
    const patch = buildPublishedCatalogPatch(catalogs, connection);
    if (patch) {
      if (startupResourcesInvalidated) {
        delete patch.resources;
        delete patch.resourceTemplates;
      }
      Object.assign(connection, patch);
    }
    if (startupResourcesInvalidated) {
      connection.pendingResources = startupResourcesPending;
      connection.resourceTemplatesStale = true;
      connection.resourceTemplatesGeneration = (connection.resourceTemplatesGeneration ?? 0) + 1;
    }
    if (startupPromptsInvalidated) {
      connection.promptsInvalidated = true;
    }
  }

  clearServer(name: string, reason?: ServerCloseReason): void {
    // close(name) forgets the server's pending browser prompts: a completion notification
    // arriving after close must not claim a live connection.
    this.acceptedUrlElicitations.delete(name);
    this.pendingUrlElicitationBatches.delete(name);
    const nextGen = (this.serverElicitationGenerations.get(name) ?? 0) + 1;
    this.serverElicitationGenerations.set(name, nextGen);
    if (reason !== "reconnect") {
      this.lastStderrByServer.delete(name);
    }
    this.subscriptions.stop(name);
  }

  setElicitationConfig(config: ServerElicitationConfig | undefined): void {
    if (sameElicitationConfig(this.elicitationConfig, config)) {
      return;
    }
    this.elicitationConfig = config;
    this.elicitationConfigVersion += 1;
    if (config?.allowUrl !== true) {
      this.acceptedUrlElicitations.clear();
      this.pendingUrlElicitationBatches.clear();
    }
  }

  setSamplingConfig<TModel extends SamplingModel = SamplingModel>(
    config: ServerSamplingConfig<TModel> | undefined,
  ): void {
    this.samplingBinder =
      config &&
      ((register, client, serverName, own) => register(client, { ...config, serverName }, own));
  }

  clear(): void {
    this.subscriptions.clear();
    this.uiStreamListeners.clear();
    this.clearGeneration += 1;
    this.elicitationConfigVersion += 1;
    this.serverElicitationGenerations.clear();
    this.acceptedUrlElicitations.clear();
    this.pendingUrlElicitationBatches.clear();
    this.samplingBinder = undefined;
    this.elicitationConfig = undefined;
    this.closeServerLog();
  }

  async prepareSubscription(
    serverName: string,
    connection: ServerConnection,
    options: { priorModern: boolean; requestOptions?: RequestOptions; signal?: AbortSignal },
  ): Promise<void> {
    await this.subscriptions.prepare(serverName, connection, options);
  }

  activate(serverName: string, connection: ServerConnection): void {
    this.lastStderrByServer.delete(serverName);
    this.subscriptions.activate(serverName, connection);
    // Publication runs before the lifecycle installs this connection in its lookup map.
    if (connection.toolsInvalidated === true) {
      this.requestRefresh(serverName);
    }
    if (connection.resourceTemplatesStale === true) {
      const gen = connection.resourceTemplatesGeneration ?? 0;
      this.startCatalogRefresh("resources", serverName, connection, gen).catch(() => undefined);
    }
    if (connection.promptsInvalidated === true) {
      const gen = this.promptGenerations.get(connection) ?? 0;
      this.startCatalogRefresh("prompts", serverName, connection, gen).catch(() => undefined);
    }
    this.refreshSkills(serverName, connection);
  }

  reconcileSkillDiscovery(name: string, connection: ServerConnection, enabled: boolean): void {
    if (!enabled) {
      this.cancelSkillDiscovery(connection);
    } else if (connection.skillDiscoveryFailed !== false) {
      this.refreshSkills(name, connection);
    }
  }

  pendingSkillDiscovery(connection: ServerConnection): Promise<void> | undefined {
    return this.skillDiscoveries.get(connection)?.pending;
  }

  cancelSkillDiscovery(connection: ServerConnection): void {
    const discovery = this.skillDiscoveries.get(connection);
    this.skillDiscoveries.delete(connection);
    discovery?.controller.abort();
  }

  private canDiscoverSkills(connection: ServerConnection): boolean {
    return this.exposeSkills && connection.definition.exposeSkills !== false;
  }

  private refreshSkills(serverName: string, connection: ServerConnection): void {
    const { client } = connection;
    if (
      !this.isActiveConnection(serverName, client, connection) ||
      !this.canDiscoverSkills(connection) ||
      this.skillDiscoveries.has(connection)
    ) {
      return;
    }
    if (!hasAdvertisedSkillsExtension(client)) {
      Object.assign(connection, { skillDiscoveryFailed: false });
      return;
    }
    // This work belongs to the published connection, not the caller that opened it.
    const controller = new AbortController();
    const signal = combineAbortSignals(this.lifecycle.runtimeSignal, controller.signal);
    const pending = this.discoverAndPublishSkills(serverName, connection, signal)
      .catch((error: unknown) => {
        if (signal?.aborted !== true) {
          logger.debug(`MCP: skill discovery failed for ${serverName}: ${errorMessage(error)}`);
        }
      })
      .finally(() => {
        if (this.skillDiscoveries.get(connection)?.controller === controller) {
          this.skillDiscoveries.delete(connection);
        }
      });
    this.skillDiscoveries.set(connection, { controller, pending });
  }

  private async discoverAndPublishSkills(
    serverName: string,
    connection: ServerConnection,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { client } = connection;
    const result = await discoverServerSkills({ serverName, client, signal });
    if (
      signal?.aborted === true ||
      !this.isActiveConnection(serverName, client, connection) ||
      !this.canDiscoverSkills(connection)
    ) {
      return;
    }
    Object.assign(connection, {
      skillDiscoveryFailed: result.failed === true,
      ...(result.supported && result.failed !== true
        ? {
            skills: result.skills.map((bundle) => bundle.metadata),
            verifiedSkillBundles: result.skills,
          }
        : {}),
    });
    this.notifyMetadataListChanged(serverName, "skills-refresh");
  }

  private buildClientCapabilities(definition: ServerDefinition) {
    const ext =
      definition.oauth !== false && definition.oauth?.crossAppAccess
        ? "io.modelcontextprotocol/enterprise-managed-authorization"
        : "io.modelcontextprotocol/oauth-client-credentials";
    return {
      ...(supportsOAuth(definition) && isNonInteractiveOAuth(definition.oauth)
        ? { extensions: { [ext]: {} } }
        : {}),
      ...(this.samplingBinder ? { sampling: {} } : {}),
      ...(this.elicitationConfig
        ? { elicitation: { form: {}, ...(this.elicitationConfig.allowUrl ? { url: {} } : {}) } }
        : {}),
    };
  }

  createClient(
    serverName: string,
    definition: ServerDefinition,
    runtime: typeof ConnectionRuntime,
  ): ManagedClient {
    const { ManagedClient, registerSamplingHandler, registerElicitationHandler } = runtime;
    const capabilities = this.buildClientCapabilities(definition);
    const catalogs = new runtime.ConnectionCatalogs();
    const debounceMs = LIST_CHANGED_DEBOUNCE_MS;
    const client = new ManagedClient(
      { name: `pi-mcp-${serverName}`, version: ADAPTER_VERSION },
      {
        responseCacheStore: catalogs,
        ...protocolClientOptions(
          definition.protocolVersion ?? (hasServerUrl(definition) ? "auto" : "legacy"),
        ),
        // ponytail: reject catalogs over 1024 pages; raise this native cap if a real catalog needs more.
        listMaxPages: 1024,
        ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
        listChanged: {
          tools: {
            debounceMs,
            onChanged: (err: Error | null, tools: object | null) => {
              if (!catalogs.invalidateTools) {
                catalogs.startupToolsInvalidated = true;
              } else {
                this.handleToolNotification(serverName, client, err, tools);
              }
            },
          },
          resources: {
            debounceMs,
            onChanged: (err: Error | null) =>
              this.handleResourcesListChanged(serverName, client, err),
          },
          prompts: {
            debounceMs,
            onChanged: (err: Error | null) =>
              this.handlePromptsListChanged(serverName, client, err),
          },
        },
      },
    );
    client.serverName = serverName;
    // A new client attempt replaces the prior process; its stderr tail must not leak
    // into a replacement or a silent failed retry.
    this.lastStderrByServer.delete(serverName);
    client.defaultRequestOptions = () => this.requestOptionsProvider?.(definition);
    client.currentToolsEpoch = () => this.lifecycle.getConnection(serverName)?.toolsEpoch ?? 0;
    catalogs.authContext = () =>
      catalogAuthHash(serverName, definition, client.oauthProvider?.currentCachedTokens);
    client.authContext = catalogs.authContext;
    client.observeCatalogVersion = (meta, source) =>
      this.observeVersion(serverName, client, meta, source);
    this.catalogs.set(client, catalogs);
    this.isMethodNotFoundByClient.set(client, runtime.isMethodNotFoundError);
    this.samplingBinder?.(registerSamplingHandler, client, serverName, (run) =>
      client.ownCallback("sampling callback", run),
    );
    if (this.elicitationConfig) {
      this.attachElicitation(
        client,
        serverName,
        this.elicitationConfig,
        registerElicitationHandler,
      );
    }
    // The client is claimed into disposal only after handler registration succeeds.
    // ConnectionFactory releases the claim if the attempt fails before connect; after that,
    // ConnectionDisposal owns the release.
    this.lifecycle.disposal.own(client);
    return client;
  }

  private attachElicitation(
    client: ManagedClient,
    serverName: string,
    config: ServerElicitationConfig,
    register: (typeof ConnectionRuntime)["registerElicitationHandler"],
  ): void {
    const token = this.serverElicitationToken(serverName);
    register(
      client,
      {
        ...config,
        serverName,
        onUrlAccepted: (id) => this.rememberUrlElicitation(serverName, id, token),
      },
      (run) => client.ownCallback("elicitation callback", run),
    );
    if (config.allowUrl) {
      client.setNotificationHandler("notifications/elicitation/complete", (n) =>
        this.handleUrlElicitationComplete(serverName, n.params.elicitationId, token),
      );
    }
  }

  private canRefresh(connection: ServerConnection | undefined): connection is ServerConnection {
    return (
      connection?.status === "connected" &&
      !this.lifecycle.stopped &&
      this.lifecycle.runtimeSignal?.aborted !== true
    );
  }

  private activeClientConnection(serverName: string, client: Client): ServerConnection | undefined {
    const connection = this.lifecycle.getConnection(serverName);
    return connection?.client === client && connection.status === "connected"
      ? connection
      : undefined;
  }

  private observeVersion(name: string, client: Client, meta: unknown, src: "list" | "call"): void {
    const version = catalogVersion(meta);
    const connection = this.activeClientConnection(name, client);
    if (
      version === undefined ||
      !connection ||
      (src === "list" && this.invalidations.has(connection))
    ) {
      return;
    }
    this.recordVersion(name, connection, version);
  }

  private recordVersion(name: string, connection: ServerConnection, version: string): void {
    const { client } = connection;
    const previous = this.lastVersions.get(client) ?? connection.catalogVersion;
    this.lastVersions.set(client, version);
    Object.assign(connection, { catalogVersion: version });
    if (previous !== undefined && previous !== version) {
      this.invalidateTools(connection, version);
      if (!this.refreshes.has(connection)) {
        this.requestRefresh(name);
      }
    }
  }

  private requestRefresh(name: string): void {
    this.refreshCatalogs(name, { force: true }).catch(() => {
      logger.debug(`MCP: background catalog refresh failed for ${name}`);
    });
  }

  refreshCatalogs(
    name: string,
    options: { force?: boolean; signal?: AbortSignal | undefined },
  ): Promise<void> {
    const connection = this.lifecycle.getConnection(name);
    if (!this.canRefresh(connection)) {
      return Promise.resolve();
    }
    let pending = this.refreshes.get(connection);
    if (!pending && (options.force === true || toolsAreStale(connection))) {
      pending = this.refreshTools(name, connection).finally(() =>
        this.refreshes.delete(connection),
      );
      this.refreshes.set(connection, pending);
    }
    return pending ? abortable(pending, options.signal) : Promise.resolve();
  }

  private async refreshTools(name: string, connection: ServerConnection): Promise<void> {
    const signal = AbortSignal.any([
      AbortSignal.timeout(2_000),
      ...(this.lifecycle.runtimeSignal ? [this.lifecycle.runtimeSignal] : []),
      ...(connection.backgroundSignal ? [connection.backgroundSignal] : []),
    ]);
    this.lifecycle.incrementInFlight(connection);
    try {
      while (this.activeClientConnection(name, connection.client) === connection) {
        this.invalidations.delete(connection);
        const result = await abortable(fetchAllTools(connection.client, { signal }), signal);
        signal.throwIfAborted();
        const expected = this.invalidations.get(connection);
        if (expected === undefined || expected === catalogVersion(result._meta)) {
          this.publishTools(
            name,
            connection,
            {
              result,
              ...toolSnapshotStamp(this.catalogs.get(connection.client)?.authContext?.()),
            },
            this.pendingNotifications.delete(connection) ? undefined : "refresh",
          );
          break;
        }
      }
    } catch {
      logger.debug(`MCP: keeping last known tools for ${name} after discovery failed`);
    } finally {
      this.invalidations.delete(connection);
      this.lifecycle.decrementInFlight(connection);
    }
  }

  private handleToolNotification(
    serverName: string,
    client: ManagedClient,
    error: Error | null,
    tools: object | null,
  ): void {
    if (error) {
      logger.debug(`MCP: tools/list_changed refresh failed for ${serverName}: ${error.message}`);
      return;
    }
    const connection = this.activeClientConnection(serverName, client);
    if (!connection || !tools) {
      return;
    }
    const snapshot = client.listSnapshots.get(tools);
    if (snapshot?.epoch !== (connection.toolsEpoch ?? 0) || this.refreshes.has(connection)) {
      this.pendingNotifications.add(connection);
      this.requestRefresh(serverName);
      return;
    }
    this.publishTools(serverName, connection, snapshot);
  }

  private publishTools(
    serverName: string,
    connection: ServerConnection,
    tools: ToolCatalogSnapshot,
    source?: "refresh",
  ): void {
    if (this.activeClientConnection(serverName, connection.client) !== connection) {
      return;
    }
    const changed = acceptTools(connection, tools);
    if (source !== "refresh" || changed) {
      this.notifyMetadataListChanged(
        serverName,
        "tools-list-changed",
        source ?? (changed ? undefined : "unchanged"),
      );
    }
  }

  private notifyMetadataListChanged(
    serverName: string,
    reason: string,
    source?: "refresh" | "unchanged",
  ): void {
    const listener = this.metadataListChangedListener;
    if (!listener) {
      return;
    }
    try {
      if (source === undefined) {
        listener(serverName, reason);
      } else {
        listener(serverName, reason, source);
      }
    } catch (error: unknown) {
      logger.warn(
        `MCP: metadata list changed listener failed for ${serverName}: ${errorMessage(error)}`,
      );
    }
  }

  private invalidatePrompts(connection: ServerConnection): number {
    connection.promptsInvalidated = true;
    const generation = (this.promptGenerations.get(connection) ?? 0) + 1;
    this.promptGenerations.set(connection, generation);
    return generation;
  }

  private invalidateResourcesCatalog(
    connection: ServerConnection,
    pendingResources: ServerConnection["resources"] | undefined,
  ): number {
    connection.pendingResources = pendingResources;
    connection.resourceTemplatesStale = true;
    const generation = (connection.resourceTemplatesGeneration ?? 0) + 1;
    connection.resourceTemplatesGeneration = generation;
    delete connection.skillDiscoveryFailed;
    this.cancelSkillDiscovery(connection);
    return generation;
  }

  private applySubscriptionCatalogs(
    serverName: string | undefined,
    connection: ServerConnection,
    filter: SubscriptionFilter,
  ): void {
    const active =
      serverName !== undefined &&
      this.isActiveConnection(serverName, connection.client, connection);
    if (filter.toolsListChanged === true) {
      this.invalidateTools(connection);
      if (serverName !== undefined) {
        this.requestRefresh(serverName);
      }
    }
    if (filter.resourcesListChanged === true) {
      const gen = this.invalidateResourcesCatalog(connection, undefined);
      if (active) {
        this.startCatalogRefresh("resources", serverName, connection, gen).catch(() => undefined);
      }
    }
    if (filter.promptsListChanged === true) {
      const gen = this.invalidatePrompts(connection);
      if (active) {
        this.startCatalogRefresh("prompts", serverName, connection, gen).catch(() => undefined);
      }
    }
  }

  private commitPrompts(
    serverName: string,
    connection: ServerConnection,
    prompts: ServerConnection["prompts"],
  ): void {
    connection.prompts = prompts;
    connection.promptDiscoveryFailed = false;
    connection.promptsInvalidated = false;
    this.notifyMetadataListChanged(serverName, "prompts-list-changed");
  }

  private handlePromptsListChanged(serverName: string, client: Client, error: Error | null): void {
    if (error) {
      logger.debug(`MCP: prompts/list_changed refresh failed for ${serverName}: ${error.message}`);
    }
    const catalogs = this.catalogs.get(client);
    const connection = this.activeClientConnection(serverName, client);
    if (!connection) {
      if (catalogs) {
        catalogs.startupPromptsInvalidated = error !== null || catalogs.prompts() === undefined;
      }
      return;
    }
    const prompts = error ? undefined : catalogs?.prompts();
    if (!prompts) {
      this.invalidatePrompts(connection);
      return;
    }
    this.promptGenerations.set(connection, (this.promptGenerations.get(connection) ?? 0) + 1);
    this.commitPrompts(serverName, connection, prompts);
  }

  private handleResourcesListChanged(serverName: string, client: Client, err: Error | null): void {
    if (err) {
      logger.debug(`MCP: resources/list_changed refresh failed for ${serverName}: ${err.message}`);
    }
    const catalogs = this.catalogs.get(client);
    const connection = this.activeClientConnection(serverName, client);
    if (!connection) {
      if (catalogs) {
        catalogs.startupResourcesInvalidated = true;
        catalogs.startupResourcesPending = err ? undefined : catalogs.resources();
      }
      return;
    }
    const resources = err ? undefined : catalogs?.resources();
    const gen = this.invalidateResourcesCatalog(connection, resources);
    if (resources) {
      this.startCatalogRefresh("resources", serverName, connection, gen).catch(() => undefined);
    }
  }

  private async fetchResourcesForRefresh(
    serverName: string,
    client: Client,
    signal?: AbortSignal,
  ): Promise<ServerConnection["resources"] | undefined> {
    try {
      return (await client.listResources(undefined, refreshRequestOptions(signal))).resources;
    } catch (error) {
      if (signal?.aborted !== true) {
        logger.debug(
          `MCP: resources/list refresh failed for ${serverName}: ${errorMessage(error)}`,
        );
      }
      return undefined;
    }
  }

  private async fetchTemplatesForListChanged(
    serverName: string,
    client: Client,
    signal?: AbortSignal,
  ): Promise<ServerConnection["resourceTemplates"] | undefined> {
    try {
      return (await client.listResourceTemplates(undefined, refreshRequestOptions(signal)))
        .resourceTemplates;
    } catch (error) {
      if (signal?.aborted === true) {
        return undefined;
      }
      if (this.isMethodNotFoundByClient.get(client)?.(error) === true) {
        return [];
      }
      logger.debug(
        `MCP: resources/templates/list refresh failed for ${serverName}: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private isCurrentStaleResources(
    serverName: string,
    connection: ServerConnection,
    generation: number,
  ): boolean {
    return (
      this.isActiveConnection(serverName, connection.client, connection) &&
      connection.resourceTemplatesStale === true &&
      (connection.resourceTemplatesGeneration ?? 0) === generation
    );
  }

  commitRefreshedResourceTemplates(input: CommittedResourceTemplatesInput): void {
    const { serverName, connection, generation, templates } = input;
    if (!this.isCurrentStaleResources(serverName, connection, generation)) {
      return;
    }
    if (connection.pendingResources !== undefined) {
      connection.resources = connection.pendingResources;
      connection.pendingResources = undefined;
    }
    connection.resourceTemplates = templates;
    connection.resourceTemplatesStale = false;
    this.notifyMetadataListChanged(serverName, "resources-list-changed");
  }

  private startCatalogRefresh(
    kind: "resources" | "prompts",
    serverName: string,
    connection: ServerConnection,
    generation: number,
  ): Promise<void> {
    const refreshes = kind === "resources" ? this.resourceRefreshes : this.promptRefreshes;
    const existing = refreshes.get(connection);
    if (existing?.generation === generation) {
      return existing.promise;
    }
    const method = kind === "resources" ? "resources/templates/list" : "prompts/list";
    const promise = (
      kind === "resources"
        ? this.refreshStagedResources(serverName, connection, generation)
        : this.refreshPrompts(serverName, connection, generation)
    )
      .catch((error: unknown) => {
        logger.debug(`MCP: ${method} refresh failed for ${serverName}: ${errorMessage(error)}`);
      })
      .finally(() => {
        if (refreshes.get(connection)?.promise === promise) {
          refreshes.delete(connection);
        }
      });
    refreshes.set(connection, { generation, promise });
    return promise;
  }

  private async refreshStagedResources(
    serverName: string,
    connection: ServerConnection,
    generation: number,
  ): Promise<void> {
    const { client } = connection;
    const signal = combineAbortSignals(this.lifecycle.runtimeSignal, connection.backgroundSignal);
    if (connection.pendingResources === undefined) {
      const resources = await this.fetchResourcesForRefresh(serverName, client, signal);
      if (
        resources === undefined ||
        !this.isCurrentStaleResources(serverName, connection, generation)
      ) {
        return;
      }
      connection.pendingResources = resources;
    }
    const templates = await this.fetchTemplatesForListChanged(serverName, client, signal);
    if (templates !== undefined) {
      this.commitRefreshedResourceTemplates({ serverName, connection, generation, templates });
    }
    if (
      connection.resourceTemplatesGeneration === generation &&
      connection.skillDiscoveryFailed === undefined
    ) {
      this.refreshSkills(serverName, connection);
    }
  }

  async refreshStaleResourceCatalogs(name: string, signal?: AbortSignal): Promise<void> {
    const connection = this.lifecycle.getConnection(name);
    if (!this.canRefresh(connection) || connection.resourceTemplatesStale !== true) {
      return;
    }
    const gen = connection.resourceTemplatesGeneration ?? 0;
    await abortable(this.startCatalogRefresh("resources", name, connection, gen), signal);
  }

  private async refreshPrompts(
    serverName: string,
    connection: ServerConnection,
    generation: number,
  ): Promise<void> {
    const { client, backgroundSignal } = connection;
    const ownedSignal = combineAbortSignals(this.lifecycle.runtimeSignal, backgroundSignal);
    if (!this.isActiveConnection(serverName, client, connection)) {
      return;
    }
    try {
      const result = await client.listPrompts(undefined, refreshRequestOptions(ownedSignal));
      if (
        !this.isActiveConnection(serverName, client, connection) ||
        (this.promptGenerations.get(connection) ?? 0) !== generation
      ) {
        return;
      }
      this.commitPrompts(serverName, connection, result.prompts);
    } catch (error) {
      if (
        ownedSignal?.aborted !== true &&
        this.isActiveConnection(serverName, client, connection)
      ) {
        logger.debug(`MCP: prompts/list refresh failed for ${serverName}: ${errorMessage(error)}`);
      }
    }
  }

  async refreshPromptCatalog(name: string, signal?: AbortSignal): Promise<void> {
    const connection = this.lifecycle.getConnection(name);
    if (!this.canRefresh(connection) || connection.promptsInvalidated !== true) {
      return;
    }
    const gen = this.promptGenerations.get(connection) ?? 0;
    await abortable(this.startCatalogRefresh("prompts", name, connection, gen), signal);
  }

  private isActiveConnection(name: string, client: Client, conn: ServerConnection): boolean {
    return (
      this.lifecycle.runtimeSignal?.aborted !== true &&
      this.activeClientConnection(name, client) === conn
    );
  }

  private currentUrlElicitationConfig(): ServerElicitationConfig | undefined {
    return this.lifecycle.runtimeSignal?.aborted !== true &&
      this.elicitationConfig?.allowUrl === true
      ? this.elicitationConfig
      : undefined;
  }

  private commitUrlBatch(serverName: string, batch: PendingUrlElicitationBatch): void {
    for (const id of batch.acceptedIds) {
      if (batch.earlyCompletedIds.has(id)) {
        this.notifyUrlElicitationComplete(serverName);
      } else {
        this.rememberUrlElicitation(serverName, id, batch.token);
      }
    }
  }

  async handleUrlElicitationRequired(
    serverName: string,
    error: UrlElicitationRequiredError,
    requestSignal?: AbortSignal,
  ): Promise<"accept" | "decline" | "cancel"> {
    if (!this.currentUrlElicitationConfig()) {
      return "cancel";
    }
    const token = this.serverElicitationToken(serverName);
    const configVersion = this.elicitationConfigVersion;
    const { handleUrlElicitation } = await import("./elicitation-handler.ts");
    // The import yields; recheck cancellation, generation, and URL support before prompting.
    const config = this.currentUrlElicitationConfig();
    if (!config || this.urlElicitationCancelled(serverName, token, configVersion)) {
      return "cancel";
    }
    const signal = combineAbortSignals(this.lifecycle.runtimeSignal, config.signal, requestSignal);
    const batch: PendingUrlElicitationBatch = {
      token,
      acceptedIds: new Set(),
      earlyCompletedIds: new Set(),
      pendingId: undefined,
    };
    const batches = this.pendingUrlElicitationBatches.get(serverName) ?? new Set();
    batches.add(batch);
    this.pendingUrlElicitationBatches.set(serverName, batches);
    const onUrlAccepted = (id: string) => {
      batch.acceptedIds.add(id);
    };
    const handlerOptions = { ...config, ...(signal ? { signal } : {}), serverName, onUrlAccepted };
    try {
      for (const params of error.elicitations) {
        if (this.urlElicitationCancelled(serverName, token, configVersion, signal)) {
          return "cancel";
        }
        batch.pendingId = params.elicitationId;
        const result = await handleUrlElicitation(handlerOptions, params);
        batch.pendingId = undefined;
        if (result.action !== "accept") {
          return result.action;
        }
      }
      if (this.urlElicitationCancelled(serverName, token, configVersion, signal)) {
        return "cancel";
      }
      this.commitUrlBatch(serverName, batch);
      return "accept";
    } finally {
      batches.delete(batch);
      if (batches.size === 0 && this.pendingUrlElicitationBatches.get(serverName) === batches) {
        this.pendingUrlElicitationBatches.delete(serverName);
      }
    }
  }

  private serverElicitationToken(serverName: string): string {
    return `${this.clearGeneration}:${this.serverElicitationGenerations.get(serverName) ?? 0}`;
  }

  private isUrlElicitationActive(serverName: string, token: string): boolean {
    return (
      this.currentUrlElicitationConfig() !== undefined &&
      this.serverElicitationToken(serverName) === token
    );
  }

  private urlElicitationCancelled(
    name: string,
    token: string,
    configVersion: number,
    signal?: AbortSignal,
  ): boolean {
    return (
      !this.isUrlElicitationActive(name, token) ||
      this.elicitationConfigVersion !== configVersion ||
      signal?.aborted === true
    );
  }

  private notifyUrlElicitationComplete(serverName: string): void {
    const msg = `MCP browser interaction for ${serverName} completed. You can retry the tool now.`;
    this.elicitationConfig?.ui.notify(msg, "info");
  }

  private handleUrlElicitationComplete(serverName: string, id: string, token: string): void {
    if (!this.isUrlElicitationActive(serverName, token)) {
      return;
    }
    const accepted = this.acceptedUrlElicitations.get(serverName);
    if (accepted?.delete(id) === true) {
      if (accepted.size === 0) {
        this.acceptedUrlElicitations.delete(serverName);
      }
      this.notifyUrlElicitationComplete(serverName);
      return;
    }
    for (const batch of this.pendingUrlElicitationBatches.get(serverName) ?? []) {
      if (batch.token === token && (batch.acceptedIds.has(id) || batch.pendingId === id)) {
        batch.earlyCompletedIds.add(id);
        return;
      }
    }
  }

  private rememberUrlElicitation(serverName: string, id: string, token: string): void {
    if (!this.isUrlElicitationActive(serverName, token)) {
      return;
    }
    const accepted = this.acceptedUrlElicitations.get(serverName) ?? new Set<string>();
    this.acceptedUrlElicitations.set(serverName, accepted);
    accepted.add(id);
  }

  private closeServerLog(): void {
    const log = this.serverLog;
    this.serverLog = undefined;
    // Logging is best effort and must never disrupt teardown.
    log?.close().catch(() => undefined);
  }

  private getServerLog(): McpServerLog {
    const expectedPath = getDefaultMcpLogPath();
    if (!this.serverLog || this.serverLog.path !== expectedPath) {
      this.closeServerLog();
      this.serverLog = new McpServerLog(expectedPath);
    }
    return this.serverLog;
  }

  attachAdapterNotificationHandlers(
    serverName: string,
    client: Client,
    schema: (typeof ConnectionRuntime)["serverStreamResultPatchNotificationSchema"],
  ): void {
    client.setNotificationHandler(schema.shape.method.value, { params: schema.shape.params }, (p) =>
      this.uiStreamListeners.get(p.streamToken)?.(serverName, p),
    );
    client.setNotificationHandler(
      "notifications/message",
      { params: LOGGING_MESSAGE_PARAMS_SCHEMA },
      (p) => this.getServerLog().enqueue(serverName, p),
    );
  }

  registerUiStreamListener(streamToken: string, listener: UiStreamListener): void {
    this.uiStreamListeners.set(streamToken, listener);
  }

  removeUiStreamListener(streamToken: string): void {
    this.uiStreamListeners.delete(streamToken);
  }
}
