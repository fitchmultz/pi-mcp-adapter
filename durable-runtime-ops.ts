import { isServerDisabled } from "./config-protocol.ts";
import type { McpConfig } from "./config-types.ts";
import type { ListingScope } from "./durable-pools.ts";
import type { DurableScopeCoordinator } from "./durable-runtime-scopes.ts";
import {
  formatDurableConnectOutcome,
  formatDurablePoolError,
  formatDurablePromptsPayload,
  formatDurableResourcesPayload,
  normalizeDurableTransportStatus,
  toDurableConnectionSummary,
  type DurableCatalogState,
} from "./durable-prompt.ts";
import {
  buildDurableNamespaceName,
  guardDurableListingResult,
  resolveDurableAliases,
  unavailableDurableListingServer,
  type DurableResourceListTarget,
  type DurableServerCatalogView,
} from "./durable-tools.ts";
import { durableTextResult } from "./durable-results.ts";
import type {
  DurableContext,
  DurableExecutionEnv,
  DurableMcpAdapterOptions,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import type { ServerConnection } from "./server-manager.ts";

type ConnectScopedServer = (
  server: string,
  env: DurableExecutionEnv | undefined,
  context: DurableContext,
  signal: AbortSignal | undefined,
  forceReconnect: boolean,
  onFailure?: (message: string) => void,
) => Promise<ServerConnection | undefined>;

/** Answers catalog operations against the selected workspace's live connections and cache. */
export class DurableCatalogOperations {
  private readonly scopes: DurableScopeCoordinator;
  private readonly catalog: DurableCatalogState;
  private readonly outputDirectory: string;
  private readonly ownsOutputDirectory: boolean;
  private readonly resolveServerNamespace: DurableMcpAdapterOptions["resolveServerNamespace"];
  private readonly getConfig: () => McpConfig;
  private readonly connectScopedServer: ConnectScopedServer;

  constructor(options: {
    readonly scopes: DurableScopeCoordinator;
    readonly catalog: DurableCatalogState;
    readonly outputDirectory: string;
    readonly ownsOutputDirectory: boolean;
    readonly resolveServerNamespace: DurableMcpAdapterOptions["resolveServerNamespace"];
    readonly getConfig: () => McpConfig;
    readonly connectScopedServer: ConnectScopedServer;
  }) {
    this.scopes = options.scopes;
    this.catalog = options.catalog;
    this.outputDirectory = options.outputDirectory;
    this.ownsOutputDirectory = options.ownsOutputDirectory;
    this.resolveServerNamespace = options.resolveServerNamespace;
    this.getConfig = options.getConfig;
    this.connectScopedServer = options.connectScopedServer;
  }

  async ensureToolsDiscovered(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    const targets =
      server !== undefined && server !== "" ? [server] : Object.keys(scope.config.mcpServers);
    await Promise.allSettled(
      targets.map(async (name) => {
        if (scope.pool === undefined && this.catalog.toolMetadata.has(name)) {
          return;
        }
        const def = scope.config.mcpServers[name];
        if (def && !isServerDisabled(def)) {
          await this.connectScopedServer(name, env, context, signal, false);
        }
      }),
    );
  }

  listResourceTarget(
    target: DurableResourceListTarget,
    signal: AbortSignal | undefined,
    templatesOnly: boolean,
  ): Promise<DurableToolExecutionResult> {
    return this.listResources(
      target.server,
      target.api.env,
      target.context,
      signal,
      templatesOnly,
      target.limit,
      target.offset,
    );
  }

  async listResources(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    templatesOnly: boolean,
    limit: number,
    offset: number,
  ): Promise<DurableToolExecutionResult> {
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    if (server !== undefined) {
      const def = scope.config.mcpServers[server];
      if (!def || isServerDisabled(def)) {
        return unavailableDurableListingServer(server);
      }
      if (def.exposeResources !== false) {
        await this.connectScopedServer(server, env, context, signal, false);
      }
    }
    await this.scopes.refreshListingCatalogs(scope, server, signal, "resources");
    return guardDurableListingResult(
      formatDurableResourcesPayload(
        this.buildViews(scope.config, scope),
        server,
        templatesOnly,
        limit,
        offset,
      ),
      scope.config.settings ?? this.getConfig().settings,
      this.outputDirectory,
      this.ownsOutputDirectory,
    );
  }

  async listPrompts(
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    limit: number,
    offset: number,
  ): Promise<DurableToolExecutionResult> {
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    if (server !== undefined) {
      const def = scope.config.mcpServers[server];
      if (!def || isServerDisabled(def)) {
        return unavailableDurableListingServer(server);
      }
      await this.connectScopedServer(server, env, context, signal, false);
    }
    await this.scopes.refreshListingCatalogs(scope, server, signal, "prompts");
    return guardDurableListingResult(
      formatDurablePromptsPayload(
        scope.config,
        server,
        (name) => {
          const conn = this.scopes.getScopeConnection(scope, name);
          if (conn?.status === "connected") {
            return conn.prompts;
          }
          return scope.pool ? [] : (this.catalog.promptMetadata.get(name) ?? []);
        },
        limit,
        offset,
      ),
      scope.config.settings ?? this.getConfig().settings,
      this.outputDirectory,
      this.ownsOutputDirectory,
    );
  }

  async connectServer(
    server: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    forceReconnect: boolean,
  ): Promise<DurableToolExecutionResult> {
    if (server === "") {
      return durableTextResult(
        `${forceReconnect ? "reconnect" : "connect"} requires "server".`,
        { error: "missing_server" },
        true,
      );
    }
    const scope = await this.scopes.resolveListingScope(server, env, context, signal);
    const def = scope.config.mcpServers[server];
    if (!def || isServerDisabled(def)) {
      return formatDurablePoolError(server, def, scope.pool !== undefined);
    }
    let attemptFailure: string | undefined;
    const conn = await this.connectScopedServer(
      server,
      env,
      context,
      signal,
      forceReconnect,
      (message) => {
        attemptFailure = message;
      },
    );
    const live = conn?.status === "connected";
    return formatDurableConnectOutcome({
      server,
      forceReconnect,
      status: normalizeDurableTransportStatus(conn?.status),
      toolCount: live ? conn.tools.length : 0,
      resourceCount: live && def.exposeResources !== false ? conn.resources.length : 0,
      failureMessage: attemptFailure,
    });
  }

  buildViews(
    config: McpConfig,
    scope: ListingScope | undefined,
  ): readonly DurableServerCatalogView[] {
    return this.catalog.buildViews({
      config,
      useCache: scope === undefined || scope.isBaseWorkspace,
      fallbackToolPrefix: this.getConfig().settings?.toolPrefix,
      resolveAlias: resolveDurableAliases(config.mcpServers, this.resolveServerNamespace),
      buildNamespaceName: buildDurableNamespaceName,
      getConnection: (name) =>
        toDurableConnectionSummary(this.scopes.getScopeConnection(scope, name)),
      wrap: (entry) => entry,
    });
  }
}
