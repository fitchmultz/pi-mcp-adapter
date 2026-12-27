import type {
  Client,
  RequestOptions,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/client";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ManagedClient } from "./connection-runtime.ts";
import type { ServerSamplingConfig } from "./sampling-handler.ts";
import type { ServerElicitationConfig } from "./elicitation-handler.ts";
import type { ConnectionLifecycle } from "./connection-lifecycle.ts";
import type {
  MetadataListChangedListener,
  UiStreamListener,
  ServerConnection,
} from "./server-connection.ts";
import { type ServerDefinition, isNonInteractiveOAuth } from "./types.ts";
import { protocolClientOptions } from "./config-protocol.ts";
import { supportsOAuth } from "./mcp-oauth-runtime.ts";
import { ADAPTER_VERSION, hasServerUrl } from "./utils.ts";
import { logger } from "./logger.ts";
import { McpServerLog, getDefaultMcpLogPath } from "./mcp-log.ts";
import type { ConnectionCatalogs } from "./connection-catalogs.ts";
import { ConnectionSubscriptions } from "./connection-subscriptions.ts";
import { discoverServerSkills, hasAdvertisedSkillsExtension } from "./mcp-skills.ts";
import { combineAbortSignals } from "./runtime-owner.ts";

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
  const tools = catalogs.tools(connection.tools);
  if (tools !== undefined) {
    patch.tools = tools;
  }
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
  samplingConfig: ServerSamplingConfig | undefined;
  elicitationConfig: ServerElicitationConfig | undefined;
  metadataListChangedListener: MetadataListChangedListener | undefined;
  exposeSkills = true;
  private readonly acceptedUrlElicitations = new Map<string, Set<string>>();
  private readonly uiStreamListeners = new Map<string, UiStreamListener>();
  private readonly catalogs = new WeakMap<Client, ConnectionCatalogs>();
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
    this.subscriptions = new ConnectionSubscriptions(lifecycle);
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
    const patch = buildPublishedCatalogPatch(catalogs, connection);
    if (patch) {
      Object.assign(connection, patch);
    }
  }

  clearServer(name: string): void {
    // close(name) forgets the server's pending browser prompts: a completion notification
    // arriving after close must not claim a live connection.
    this.acceptedUrlElicitations.delete(name);
    this.subscriptions.stop(name);
  }

  clear(): void {
    this.subscriptions.clear();
    this.uiStreamListeners.clear();
    this.acceptedUrlElicitations.clear();
    this.samplingConfig = undefined;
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
    this.subscriptions.activate(serverName, connection);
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
      ...(this.samplingConfig ? { sampling: {} } : {}),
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
            onChanged: (error: Error | null) => {
              this.handleToolsListChanged(serverName, client, error);
            },
          },
          resources: {
            debounceMs: LIST_CHANGED_DEBOUNCE_MS,
            onChanged: (error: Error | null) => {
              this.handleResourcesListChanged(
                serverName,
                client,
                error,
                runtime.isMethodNotFoundError,
              );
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
    this.catalogs.set(client, catalogs);
    // The client is claimed into disposal here. ConnectionFactory releases the claim if the
    // attempt fails before connect; after that, ConnectionDisposal owns the release.
    this.lifecycle.disposal.own(client);
    if (this.samplingConfig) {
      registerSamplingHandler(client, { ...this.samplingConfig, serverName }, (run) =>
        client.ownCallback("sampling callback", run),
      );
    }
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

  private handleToolsListChanged(serverName: string, client: Client, error: Error | null): void {
    if (error) {
      logger.debug(`MCP: tools/list_changed refresh failed for ${serverName}: ${error.message}`);
      return;
    }
    const tools = this.catalogs.get(client)?.tools();
    if (!tools) {
      return;
    }
    const connection = this.lifecycle.getConnection(serverName);
    // Re-check identity after the refresh await: a replaced connection's refresh is dropped.
    if (!connection || connection.client !== client || connection.status !== "connected") {
      return;
    }
    connection.tools = tools;
    this.metadataListChangedListener?.(serverName, "tools-list-changed");
  }

  private handlePromptsListChanged(serverName: string, client: Client, error: Error | null): void {
    if (error) {
      logger.debug(`MCP: prompts/list_changed refresh failed for ${serverName}: ${error.message}`);
      return;
    }
    const prompts = this.catalogs.get(client)?.prompts();
    if (!prompts) {
      return;
    }
    const connection = this.lifecycle.getConnection(serverName);
    if (!connection || connection.client !== client || connection.status !== "connected") {
      return;
    }
    connection.prompts = prompts;
    connection.promptDiscoveryFailed = false;
    this.metadataListChangedListener?.(serverName, "prompts-list-changed");
  }

  private handleResourcesListChanged(
    serverName: string,
    client: Client,
    error: Error | null,
    isMethodNotFound: (error: unknown) => boolean,
  ): void {
    if (error) {
      logger.debug(
        `MCP: resources/list_changed refresh failed for ${serverName}: ${error.message}`,
      );
      return;
    }
    const resources = this.catalogs.get(client)?.resources();
    if (!resources) {
      return;
    }
    const connection = this.lifecycle.getConnection(serverName);
    if (!connection || connection.client !== client || connection.status !== "connected") {
      return;
    }
    connection.pendingResources = resources;
    connection.resourceTemplatesStale = true;
    const generation = (connection.resourceTemplatesGeneration ?? 0) + 1;
    connection.resourceTemplatesGeneration = generation;
    delete connection.skillDiscoveryFailed;
    this.cancelSkillDiscovery(connection);
    this.refreshTemplatesOnResourcesChanged({
      serverName,
      client,
      connection,
      generation,
      isMethodNotFound,
    }).catch((refreshError: unknown) => {
      const message = refreshError instanceof Error ? refreshError.message : String(refreshError);
      logger.debug(`MCP: resources/templates/list refresh failed for ${serverName}: ${message}`);
    });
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

  commitRefreshedResourceTemplates(input: {
    readonly serverName: string;
    readonly connection: ServerConnection;
    readonly generation: number;
    readonly templates: NonNullable<ServerConnection["resourceTemplates"]>;
  }): void {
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

  private async refreshTemplatesOnResourcesChanged(input: {
    readonly serverName: string;
    readonly client: Client;
    readonly connection: ServerConnection;
    readonly generation: number;
    readonly isMethodNotFound: (error: unknown) => boolean;
  }): Promise<void> {
    const { serverName, client, connection, generation, isMethodNotFound } = input;
    const refreshed = await this.fetchTemplatesForListChanged(
      serverName,
      client,
      this.lifecycle.runtimeSignal,
      isMethodNotFound,
    );
    if (refreshed !== undefined) {
      this.commitRefreshedResourceTemplates({
        serverName,
        connection,
        generation,
        templates: refreshed,
      });
    }
    // A failed template request leaves the resource pair staged, but does not block skills.
    if (
      connection.resourceTemplatesGeneration === generation &&
      connection.skillDiscoveryFailed === undefined
    ) {
      this.refreshSkills(serverName, connection);
    }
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
    for (const params of error.elicitations) {
      const result = await handleUrlElicitation(
        {
          ...this.elicitationConfig,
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
