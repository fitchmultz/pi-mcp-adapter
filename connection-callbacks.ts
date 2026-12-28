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

function buildPublishedCatalogPatch(
  catalogs: ConnectionCatalogs,
  connection: ServerConnection,
): Partial<ServerConnection> | null {
  const patch: Partial<ServerConnection> = {};
  const resources = catalogs.resources(connection.resources);
  if (resources !== undefined) {
    patch.resources = resources;
  }
  const resourceTemplates = catalogs.resourceTemplates(connection.resourceTemplates);
  if (resourceTemplates !== undefined) {
    patch.resourceTemplates = resourceTemplates;
  }
  const prompts = catalogs.prompts(
    connection.promptDiscoveryFailed === true ? undefined : connection.prompts,
  );
  if (prompts !== undefined) {
    patch.prompts = prompts;
    patch.promptDiscoveryFailed = false;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

export class ConnectionCallbacks {
  private samplingBinder:
    | ((
        register: (typeof ConnectionRuntime)["registerSamplingHandler"],
        client: ManagedClient,
        serverName: string,
        own: Parameters<(typeof ConnectionRuntime)["registerSamplingHandler"]>[2],
      ) => void)
    | undefined;
  elicitationConfig: ServerElicitationConfig | undefined;
  metadataListChangedListener: MetadataListChangedListener | undefined;
  requestOptionsProvider:
    | ((definition: ServerDefinition) => RequestOptions | undefined)
    | undefined;
  exposeSkills = true;
  private readonly acceptedUrlElicitations = new Map<string, Set<string>>();
  private readonly uiStreamListeners = new Map<string, UiStreamListener>();
  private readonly catalogs = new WeakMap<Client, ConnectionCatalogs>();
  private readonly isMethodNotFoundByClient = new WeakMap<Client, (error: unknown) => boolean>();
  private readonly pendingNotifications = new WeakSet<ServerConnection>();
  private readonly refreshes = new WeakMap<ServerConnection, Promise<void>>();
  private readonly resourceRefreshes = new WeakMap<
    ServerConnection,
    { generation: number; promise: Promise<void> }
  >();
  private readonly promptGenerations = new WeakMap<ServerConnection, number>();
  private readonly promptRefreshes = new WeakMap<
    ServerConnection,
    { generation: number; promise: Promise<void> }
  >();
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
      (connection, filter) => this.invalidateSubscriptionCatalogs(connection, filter),
      (name, connection, filter) => this.catchUpSubscriptionCatalogs(name, connection, filter),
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
    const startupResourcesInvalidated = catalogs.startupResourcesInvalidated;
    const startupResourcesPending = catalogs.startupResourcesPending;
    const startupPromptsInvalidated = catalogs.startupPromptsInvalidated;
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
    if (reason !== "reconnect") {
      this.lastStderrByServer.delete(name);
    }
    this.subscriptions.stop(name);
  }

  setSamplingConfig<TModel extends SamplingModel = SamplingModel>(
    config: ServerSamplingConfig<TModel> | undefined,
  ): void {
    this.samplingBinder =
      config === undefined
        ? undefined
        : (register, client, serverName, own) => register(client, { ...config, serverName }, own);
  }

  clear(): void {
    this.subscriptions.clear();
    this.uiStreamListeners.clear();
    this.acceptedUrlElicitations.clear();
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
      this.startResourceRefresh(
        serverName,
        connection,
        connection.resourceTemplatesGeneration ?? 0,
      ).catch(() => undefined);
    }
    if (connection.promptsInvalidated === true) {
      this.startPromptRefresh(
        serverName,
        connection,
        this.promptGenerations.get(connection) ?? 0,
      ).catch(() => undefined);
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
          const message = error instanceof Error ? error.message : String(error);
          logger.debug(`MCP: skill discovery failed for ${serverName}: ${message}`);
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
    this.metadataListChangedListener?.(serverName, "skills-refresh");
  }

  private buildClientCapabilities(definition: ServerDefinition) {
    return {
      ...(supportsOAuth(definition) && isNonInteractiveOAuth(definition.oauth)
        ? {
            extensions: {
              [definition.oauth !== false && definition.oauth?.crossAppAccess
                ? "io.modelcontextprotocol/enterprise-managed-authorization"
                : "io.modelcontextprotocol/oauth-client-credentials"]: {},
            },
          }
        : {}),
      ...(this.samplingBinder ? { sampling: {} } : {}),
      ...(this.elicitationConfig
        ? {
            elicitation: {
              form: {},
              ...(this.elicitationConfig.allowUrl ? { url: {} } : {}),
            },
          }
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
            debounceMs: LIST_CHANGED_DEBOUNCE_MS,
            onChanged: (error: Error | null, tools: object | null) => {
              if (!catalogs.invalidateTools) {
                catalogs.startupToolsInvalidated = true;
                return;
              }
              this.handleToolNotification(serverName, client, error, tools);
            },
          },
          resources: {
            debounceMs: LIST_CHANGED_DEBOUNCE_MS,
            onChanged: (error: Error | null) => {
              this.handleResourcesListChanged(serverName, client, error);
            },
          },
          prompts: {
            debounceMs: LIST_CHANGED_DEBOUNCE_MS,
            onChanged: (error: Error | null) => {
              this.handlePromptsListChanged(serverName, client, error);
            },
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
    // The client is claimed into disposal here. ConnectionFactory releases the claim if the
    // attempt fails before connect; after that, ConnectionDisposal owns the release.
    this.lifecycle.disposal.own(client);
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
    return client;
  }

  private attachElicitation(
    client: ManagedClient,
    serverName: string,
    config: ServerElicitationConfig,
    registerElicitationHandler: (typeof ConnectionRuntime)["registerElicitationHandler"],
  ): void {
    registerElicitationHandler(
      client,
      {
        ...config,
        serverName,
        onUrlAccepted: (elicitationId) => this.rememberUrlElicitation(serverName, elicitationId),
      },
      (run) => client.ownCallback("elicitation callback", run),
    );
    if (!config.allowUrl) {
      return;
    }
    client.setNotificationHandler("notifications/elicitation/complete", (notification) => {
      if (this.lifecycle.runtimeSignal?.aborted === true) {
        return;
      }
      const accepted = this.acceptedUrlElicitations.get(serverName);
      if (accepted?.delete(notification.params.elicitationId) !== true) {
        return;
      }
      if (accepted.size === 0) {
        this.acceptedUrlElicitations.delete(serverName);
      }
      this.elicitationConfig?.ui.notify(
        `MCP browser interaction for ${serverName} completed. You can retry the tool now.`,
        "info",
      );
    });
  }

  private observeVersion(
    name: string,
    client: Client,
    meta: unknown,
    source: "list" | "call",
  ): void {
    const version = catalogVersion(meta);
    const connection = this.lifecycle.getConnection(name);
    if (
      version === undefined ||
      connection?.client !== client ||
      connection.status !== "connected" ||
      (source === "list" && this.invalidations.has(connection))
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
      if (this.refreshes.has(connection)) {
        return;
      }
      this.requestRefresh(name);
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
    if (
      connection?.status !== "connected" ||
      this.lifecycle.stopped ||
      this.lifecycle.runtimeSignal?.aborted === true
    ) {
      return Promise.resolve();
    }
    let pending = this.refreshes.get(connection);
    if (!pending && (options.force === true || toolsAreStale(connection))) {
      pending = this.refreshTools(name, connection).finally(() => {
        this.refreshes.delete(connection);
      });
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
      while (
        this.lifecycle.getConnection(name) === connection &&
        connection.status === "connected"
      ) {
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
    const connection = this.lifecycle.getConnection(serverName);
    if (
      !connection ||
      connection.client !== client ||
      connection.status !== "connected" ||
      !tools
    ) {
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
    if (
      this.lifecycle.getConnection(serverName) !== connection ||
      connection.status !== "connected"
    ) {
      return;
    }
    const changed = acceptTools(connection, tools);
    this.notifyToolsChanged(serverName, changed, source);
  }

  private notifyToolsChanged(serverName: string, changed: boolean, source?: "refresh"): void {
    if (source === "refresh") {
      if (changed) {
        this.metadataListChangedListener?.(serverName, "tools-list-changed", source);
      }
    } else if (changed) {
      this.metadataListChangedListener?.(serverName, "tools-list-changed");
    } else {
      this.metadataListChangedListener?.(serverName, "tools-list-changed", "unchanged");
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

  private invalidateSubscriptionCatalogs(
    connection: ServerConnection,
    filter: SubscriptionFilter,
  ): void {
    if (filter.toolsListChanged === true) {
      this.invalidateTools(connection);
    }
    if (filter.resourcesListChanged === true) {
      this.invalidateResourcesCatalog(connection, undefined);
    }
    if (filter.promptsListChanged === true) {
      this.invalidatePrompts(connection);
    }
  }

  private catchUpSubscriptionCatalogs(
    serverName: string,
    connection: ServerConnection,
    filter: SubscriptionFilter,
  ): void {
    if (filter.toolsListChanged === true) {
      this.invalidateTools(connection);
      this.requestRefresh(serverName);
    }
    if (filter.resourcesListChanged === true) {
      const generation = this.invalidateResourcesCatalog(connection, undefined);
      if (this.isActiveConnection(serverName, connection.client, connection)) {
        this.startResourceRefresh(serverName, connection, generation).catch(() => undefined);
      }
    }
    if (filter.promptsListChanged === true) {
      const generation = this.invalidatePrompts(connection);
      if (this.isActiveConnection(serverName, connection.client, connection)) {
        this.startPromptRefresh(serverName, connection, generation).catch(() => undefined);
      }
    }
  }

  private handlePromptsListChanged(serverName: string, client: Client, error: Error | null): void {
    if (error) {
      logger.debug(`MCP: prompts/list_changed refresh failed for ${serverName}: ${error.message}`);
    }
    const catalogs = this.catalogs.get(client);
    const connection = this.lifecycle.getConnection(serverName);
    if (!connection || connection.client !== client || connection.status !== "connected") {
      if (catalogs) {
        catalogs.startupPromptsInvalidated = error !== null || catalogs.prompts() === undefined;
      }
      return;
    }
    if (error) {
      this.invalidatePrompts(connection);
      return;
    }
    const prompts = catalogs?.prompts();
    if (!prompts) {
      this.invalidatePrompts(connection);
      return;
    }
    this.promptGenerations.set(connection, (this.promptGenerations.get(connection) ?? 0) + 1);
    connection.prompts = prompts;
    connection.promptDiscoveryFailed = false;
    connection.promptsInvalidated = false;
    this.metadataListChangedListener?.(serverName, "prompts-list-changed");
  }

  private handleResourcesListChanged(
    serverName: string,
    client: Client,
    error: Error | null,
  ): void {
    if (error) {
      logger.debug(
        `MCP: resources/list_changed refresh failed for ${serverName}: ${error.message}`,
      );
    }
    const catalogs = this.catalogs.get(client);
    const connection = this.lifecycle.getConnection(serverName);
    if (!connection || connection.client !== client || connection.status !== "connected") {
      if (catalogs) {
        catalogs.startupResourcesInvalidated = true;
        catalogs.startupResourcesPending = error ? undefined : catalogs.resources();
      }
      return;
    }
    if (error) {
      this.invalidateResourcesCatalog(connection, undefined);
      return;
    }
    const resources = catalogs?.resources();
    if (!resources) {
      this.invalidateResourcesCatalog(connection, undefined);
      return;
    }
    const generation = this.invalidateResourcesCatalog(connection, resources);
    this.startResourceRefresh(serverName, connection, generation).catch(() => undefined);
  }

  private async fetchResourcesForRefresh(
    serverName: string,
    client: Client,
    signal: AbortSignal | undefined,
  ): Promise<ServerConnection["resources"] | undefined> {
    try {
      const result = await client.listResources(undefined, {
        ...(signal ? { signal } : {}),
        cacheMode: "refresh",
      });
      return result.resources;
    } catch (error) {
      if (signal?.aborted === true) {
        return undefined;
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(`MCP: resources/list refresh failed for ${serverName}: ${message}`);
      return undefined;
    }
  }

  private async fetchTemplatesForListChanged(
    serverName: string,
    client: Client,
    signal: AbortSignal | undefined,
    isMethodNotFound: (error: unknown) => boolean,
  ): Promise<ServerConnection["resourceTemplates"] | undefined> {
    try {
      const result = await client.listResourceTemplates(undefined, {
        ...(signal ? { signal } : {}),
        cacheMode: "refresh",
      });
      return result.resourceTemplates;
    } catch (error) {
      if (signal?.aborted === true) {
        return undefined;
      }
      if (isMethodNotFound(error)) {
        return [];
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(`MCP: resources/templates/list refresh failed for ${serverName}: ${message}`);
      return undefined;
    }
  }

  commitRefreshedResourceTemplates(input: CommittedResourceTemplatesInput): void {
    const { serverName, connection, generation, templates } = input;
    if (
      !this.isActiveConnection(serverName, connection.client, connection) ||
      connection.resourceTemplatesStale !== true ||
      (connection.resourceTemplatesGeneration ?? 0) !== generation
    ) {
      return;
    }
    if (connection.pendingResources !== undefined) {
      connection.resources = connection.pendingResources;
      connection.pendingResources = undefined;
    }
    connection.resourceTemplates = templates;
    connection.resourceTemplatesStale = false;
    this.metadataListChangedListener?.(serverName, "resources-list-changed");
  }

  private startResourceRefresh(
    serverName: string,
    connection: ServerConnection,
    generation: number,
  ): Promise<void> {
    const existing = this.resourceRefreshes.get(connection);
    if (existing?.generation === generation) {
      return existing.promise;
    }
    const isMethodNotFound = this.isMethodNotFoundByClient.get(connection.client) ?? (() => false);
    const promise = this.refreshStagedResources({
      serverName,
      client: connection.client,
      connection,
      generation,
      isMethodNotFound,
    })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`MCP: resources/templates/list refresh failed for ${serverName}: ${message}`);
      })
      .finally(() => {
        if (this.resourceRefreshes.get(connection)?.promise === promise) {
          this.resourceRefreshes.delete(connection);
        }
      });
    this.resourceRefreshes.set(connection, { generation, promise });
    return promise;
  }

  private async refreshStagedResources(input: {
    readonly serverName: string;
    readonly client: Client;
    readonly connection: ServerConnection;
    readonly generation: number;
    readonly isMethodNotFound: (error: unknown) => boolean;
  }): Promise<void> {
    const { serverName, client, connection, generation, isMethodNotFound } = input;
    const signal = combineAbortSignals(this.lifecycle.runtimeSignal, connection.backgroundSignal);
    if (connection.pendingResources === undefined) {
      const resources = await this.fetchResourcesForRefresh(serverName, client, signal);
      if (resources === undefined) {
        return;
      }
      if (
        !this.isActiveConnection(serverName, client, connection) ||
        connection.resourceTemplatesStale !== true ||
        (connection.resourceTemplatesGeneration ?? 0) !== generation
      ) {
        return;
      }
      connection.pendingResources = resources;
    }
    const templates = await this.fetchTemplatesForListChanged(
      serverName,
      client,
      signal,
      isMethodNotFound,
    );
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
    if (
      connection?.status !== "connected" ||
      connection.resourceTemplatesStale !== true ||
      this.lifecycle.stopped ||
      this.lifecycle.runtimeSignal?.aborted === true
    ) {
      return;
    }
    const generation = connection.resourceTemplatesGeneration ?? 0;
    await abortable(this.startResourceRefresh(name, connection, generation), signal);
  }

  private startPromptRefresh(
    serverName: string,
    connection: ServerConnection,
    generation: number,
  ): Promise<void> {
    const existing = this.promptRefreshes.get(connection);
    if (existing?.generation === generation) {
      return existing.promise;
    }
    const promise = this.refreshPrompts(serverName, connection, generation)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`MCP: prompts/list refresh failed for ${serverName}: ${message}`);
      })
      .finally(() => {
        if (this.promptRefreshes.get(connection)?.promise === promise) {
          this.promptRefreshes.delete(connection);
        }
      });
    this.promptRefreshes.set(connection, { generation, promise });
    return promise;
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
      const result = await client.listPrompts(undefined, {
        ...(ownedSignal ? { signal: ownedSignal } : {}),
        cacheMode: "refresh",
      });
      if (
        !this.isActiveConnection(serverName, client, connection) ||
        (this.promptGenerations.get(connection) ?? 0) !== generation
      ) {
        return;
      }
      connection.prompts = result.prompts;
      connection.promptDiscoveryFailed = false;
      connection.promptsInvalidated = false;
      this.metadataListChangedListener?.(serverName, "prompts-list-changed");
    } catch (error) {
      if (
        ownedSignal?.aborted === true ||
        !this.isActiveConnection(serverName, client, connection)
      ) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(`MCP: prompts/list refresh failed for ${serverName}: ${message}`);
    }
  }

  async refreshPromptCatalog(name: string, signal?: AbortSignal): Promise<void> {
    const connection = this.lifecycle.getConnection(name);
    if (
      connection?.status !== "connected" ||
      connection.promptsInvalidated !== true ||
      this.lifecycle.stopped ||
      this.lifecycle.runtimeSignal?.aborted === true
    ) {
      return;
    }
    const generation = this.promptGenerations.get(connection) ?? 0;
    await abortable(this.startPromptRefresh(name, connection, generation), signal);
  }

  private isActiveConnection(
    serverName: string,
    client: Client,
    connection: ServerConnection,
  ): boolean {
    return (
      this.lifecycle.runtimeSignal?.aborted !== true &&
      this.lifecycle.getConnection(serverName) === connection &&
      connection.client === client &&
      connection.status === "connected"
    );
  }

  async handleUrlElicitationRequired(
    serverName: string,
    error: UrlElicitationRequiredError,
    requestSignal?: AbortSignal,
  ): Promise<"accept" | "decline" | "cancel"> {
    if (this.urlElicitationCancelled()) {
      return "cancel";
    }
    const { handleUrlElicitation } = await import("./elicitation-handler.ts");
    // The import yields; recheck cancellation and URL support before prompting.
    if (
      this.lifecycle.runtimeSignal?.aborted === true ||
      this.elicitationConfig?.allowUrl !== true
    ) {
      return "cancel";
    }
    const signal = combineAbortSignals(
      this.lifecycle.runtimeSignal,
      this.elicitationConfig.signal,
      requestSignal,
    );
    for (const params of error.elicitations) {
      if (signal?.aborted === true) {
        return "cancel";
      }
      const result = await handleUrlElicitation(
        {
          ...this.elicitationConfig,
          ...(signal ? { signal } : {}),
          serverName,
          onUrlAccepted: (elicitationId) => this.rememberUrlElicitation(serverName, elicitationId),
        },
        params,
      );
      if (result.action !== "accept") {
        return result.action;
      }
    }
    return "accept";
  }

  private urlElicitationCancelled(): boolean {
    return (
      this.lifecycle.runtimeSignal?.aborted === true || this.elicitationConfig?.allowUrl !== true
    );
  }

  private rememberUrlElicitation(serverName: string, elicitationId: string): void {
    if (this.lifecycle.runtimeSignal?.aborted === true) {
      return;
    }
    let accepted = this.acceptedUrlElicitations.get(serverName);
    if (!accepted) {
      accepted = new Set();
      this.acceptedUrlElicitations.set(serverName, accepted);
    }
    accepted.add(elicitationId);
  }

  private closeServerLog(): void {
    const log = this.serverLog;
    this.serverLog = undefined;
    log?.close().catch(() => {
      // Logging is best effort and must never disrupt teardown.
    });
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
    client.setNotificationHandler(
      schema.shape.method.value,
      { params: schema.shape.params },
      (params) => {
        this.uiStreamListeners.get(params.streamToken)?.(serverName, params);
      },
    );
    client.setNotificationHandler(
      "notifications/message",
      { params: LOGGING_MESSAGE_PARAMS_SCHEMA },
      (params) => {
        this.getServerLog().enqueue(serverName, params);
      },
    );
  }

  registerUiStreamListener(streamToken: string, listener: UiStreamListener): void {
    this.uiStreamListeners.set(streamToken, listener);
  }

  removeUiStreamListener(streamToken: string): void {
    this.uiStreamListeners.delete(streamToken);
  }
}
