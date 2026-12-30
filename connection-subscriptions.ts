import type {
  Client,
  McpSubscription,
  RequestOptions,
  SubscriptionFilter,
} from "@modelcontextprotocol/client";
import type { ConnectionLifecycle } from "./connection-lifecycle.ts";
import type { ServerConnection } from "./server-connection.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { logger } from "./logger.ts";
import {
  SUBSCRIPTION_RELISTEN_BASE_DELAY_MS,
  SUBSCRIPTION_STABLE_OPEN_MS,
} from "./connection-subscription-timing.ts";

const SUBSCRIPTION_RELISTEN_MAX_ATTEMPTS = 3;

interface SubscriptionWatcher {
  controller: AbortController;
  subscription?: McpSubscription | undefined;
}

interface SubscriptionRelistenState {
  watcher: SubscriptionWatcher;
  attempt: number;
  openedAt: number;
  timeout: number | undefined;
}

function listChangedFilter(client: Client): SubscriptionFilter | undefined {
  const capabilities = client.getServerCapabilities();
  if (!capabilities) {
    return undefined;
  }
  const filter: SubscriptionFilter = {
    ...(capabilities.tools?.listChanged === true ? { toolsListChanged: true } : {}),
    ...(capabilities.prompts?.listChanged === true ? { promptsListChanged: true } : {}),
    ...(capabilities.resources?.listChanged === true ? { resourcesListChanged: true } : {}),
  };
  return Object.keys(filter).length > 0 ? filter : undefined;
}

function closeSubscription(subscription: McpSubscription | undefined): void {
  subscription?.close().catch(() => {
    // Teardown is best effort once the watcher no longer owns the connection.
  });
}

interface PreparedSubscription {
  subscription?: McpSubscription | undefined;
  openedAt: number;
  timeout: number | undefined;
}

export class ConnectionSubscriptions {
  private readonly watchers = new Map<string, SubscriptionWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly prepared = new WeakMap<ServerConnection, PreparedSubscription>();
  private readonly lifecycle: ConnectionLifecycle;
  private readonly invalidateCatalogs: (
    connection: ServerConnection,
    filter: SubscriptionFilter,
  ) => void;
  private readonly catchUp: (
    name: string,
    connection: ServerConnection,
    filter: SubscriptionFilter,
  ) => void;

  constructor(
    lifecycle: ConnectionLifecycle,
    invalidateCatalogs: (connection: ServerConnection, filter: SubscriptionFilter) => void,
    catchUp: (name: string, connection: ServerConnection, filter: SubscriptionFilter) => void,
  ) {
    this.lifecycle = lifecycle;
    this.invalidateCatalogs = invalidateCatalogs;
    this.catchUp = catchUp;
  }

  clear(): void {
    for (const name of this.watchers.keys()) {
      this.stop(name);
    }
  }

  stop(serverName: string): void {
    const timer = this.timers.get(serverName);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(serverName);
    }
    const watcher = this.watchers.get(serverName);
    if (!watcher) {
      return;
    }
    this.watchers.delete(serverName);
    watcher.controller.abort(new Error(`MCP subscription watcher stopped for ${serverName}`));
    closeSubscription(watcher.subscription);
  }

  async prepare(
    serverName: string,
    connection: ServerConnection,
    options: { priorModern: boolean; requestOptions?: RequestOptions; signal?: AbortSignal },
  ): Promise<void> {
    const subscription =
      connection.client.autoOpenedSubscription ??
      (await this.openPrior(serverName, connection.client, options));
    if (subscription || connection.client.getProtocolEra() === "modern") {
      this.prepared.set(connection, {
        subscription,
        openedAt: Date.now(),
        timeout: options.requestOptions?.timeout,
      });
    }
  }

  activate(serverName: string, connection: ServerConnection): void {
    const entry = this.prepared.get(connection);
    this.prepared.delete(connection);
    if (!this.canWatch(connection)) {
      closeSubscription(entry?.subscription);
      return;
    }
    if (!entry?.subscription) {
      const filter =
        connection.client.getProtocolEra() === "modern"
          ? listChangedFilter(connection.client)
          : undefined;
      if (filter) {
        this.stop(serverName);
        const watcher: SubscriptionWatcher = { controller: new AbortController() };
        this.watchers.set(serverName, watcher);
        Object.assign(connection, { toolsSubscriptionActive: false });
        this.scheduleRelisten(serverName, connection, filter, {
          watcher,
          attempt: 0,
          openedAt: entry?.openedAt ?? Date.now(),
          timeout: entry?.timeout,
        });
        return;
      }
      Object.assign(connection, {
        toolsSubscriptionActive:
          connection.client.getProtocolEra() === "legacy" &&
          connection.client.getServerCapabilities()?.tools?.listChanged === true,
      });
      return;
    }
    this.stop(serverName);
    const watcher: SubscriptionWatcher = { controller: new AbortController() };
    this.watchers.set(serverName, watcher);
    this.watchClose(serverName, connection, entry.subscription, {
      watcher,
      attempt: 0,
      openedAt: entry.openedAt,
      timeout: entry.timeout,
    });
  }

  private async openPrior(
    serverName: string,
    client: Client,
    options: { priorModern: boolean; requestOptions?: RequestOptions; signal?: AbortSignal },
  ): Promise<McpSubscription | undefined> {
    if (!options.priorModern || client.getProtocolEra() !== "modern") {
      return undefined;
    }
    const filter = listChangedFilter(client);
    if (!filter) {
      return undefined;
    }
    const signal = combineAbortSignals(options.requestOptions?.signal, options.signal);
    const ackAbort = new AbortController();
    const abortOpening = () => ackAbort.abort(signal?.reason);
    if (signal?.aborted === true) {
      abortOpening();
    } else {
      signal?.addEventListener("abort", abortOpening, { once: true });
    }
    try {
      return await client.listen(filter, { ...options.requestOptions, signal: ackAbort.signal });
    } catch (error) {
      if (signal?.aborted === true) {
        throw error;
      }
      logger.debug(
        `MCP: ${serverName} list_changed subscription open failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    } finally {
      signal?.removeEventListener("abort", abortOpening);
    }
  }

  private forgetWatcher(serverName: string, watcher: SubscriptionWatcher): void {
    if (this.watchers.get(serverName) === watcher) {
      this.watchers.delete(serverName);
    }
  }

  private canWatch(connection: ServerConnection): boolean {
    return (
      !this.lifecycle.stopped &&
      this.lifecycle.runtimeSignal?.aborted !== true &&
      connection.status === "connected"
    );
  }

  private isLiveOwner(
    serverName: string,
    connection: ServerConnection,
    watcher: SubscriptionWatcher,
  ): boolean {
    if (
      !this.canWatch(connection) ||
      watcher.controller.signal.aborted ||
      this.watchers.get(serverName) !== watcher
    ) {
      return false;
    }
    return this.lifecycle.getConnection(serverName) === connection;
  }

  private watchClose(
    serverName: string,
    connection: ServerConnection,
    subscription: McpSubscription,
    state: SubscriptionRelistenState,
  ): void {
    state.watcher.subscription = subscription;
    Object.assign(connection, {
      toolsSubscriptionActive: subscription.honoredFilter.toolsListChanged === true,
    });
    subscription.closed
      .then((reason) => {
        state.watcher.subscription = undefined;
        if (!this.isLiveOwner(serverName, connection, state.watcher)) {
          this.forgetWatcher(serverName, state.watcher);
          return;
        }
        if (connection.toolsSubscriptionActive === true) {
          Object.assign(connection, { toolsSubscriptionActive: false });
        }
        this.invalidateCatalogs(connection, subscription.honoredFilter);
        if (reason === "local") {
          this.forgetWatcher(serverName, state.watcher);
          return;
        }
        logger.debug(`MCP: ${serverName} list_changed subscription closed (${reason})`);
        if (reason !== "remote") {
          this.forgetWatcher(serverName, state.watcher);
          return;
        }
        const nextAttempt =
          Date.now() - state.openedAt >= SUBSCRIPTION_STABLE_OPEN_MS ? 0 : state.attempt;
        this.scheduleRelisten(serverName, connection, subscription.honoredFilter, {
          ...state,
          attempt: nextAttempt,
        });
      })
      .catch((error: unknown) => {
        this.forgetWatcher(serverName, state.watcher);
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`MCP: ${serverName} list_changed subscription observer error: ${message}`);
      });
  }

  private scheduleRelisten(
    serverName: string,
    connection: ServerConnection,
    filter: McpSubscription["honoredFilter"],
    state: SubscriptionRelistenState,
  ): void {
    if (Object.keys(filter).length === 0 || state.attempt >= SUBSCRIPTION_RELISTEN_MAX_ATTEMPTS) {
      this.forgetWatcher(serverName, state.watcher);
      return;
    }
    const delayMs = SUBSCRIPTION_RELISTEN_BASE_DELAY_MS * 2 ** state.attempt;
    const timer = setTimeout(() => {
      this.timers.delete(serverName);
      if (!this.isLiveOwner(serverName, connection, state.watcher)) {
        this.forgetWatcher(serverName, state.watcher);
        return;
      }
      this.relisten(serverName, connection, filter, state);
    }, delayMs);
    timer.unref();
    this.timers.set(serverName, timer);
  }

  private relisten(
    serverName: string,
    connection: ServerConnection,
    filter: McpSubscription["honoredFilter"],
    state: SubscriptionRelistenState,
  ): void {
    const signal = combineAbortSignals(
      this.lifecycle.runtimeSignal,
      state.watcher.controller.signal,
    );
    connection.client
      .listen(filter, {
        ...(signal ? { signal } : {}),
        ...(state.timeout !== undefined ? { timeout: state.timeout } : {}),
      })
      .then((reopened) => {
        if (!this.isLiveOwner(serverName, connection, state.watcher)) {
          this.forgetWatcher(serverName, state.watcher);
          closeSubscription(reopened);
          return;
        }
        logger.debug(`MCP: ${serverName} re-established list_changed subscription`);
        this.watchClose(serverName, connection, reopened, {
          ...state,
          attempt: state.attempt + 1,
          openedAt: Date.now(),
        });
        this.catchUp(serverName, connection, reopened.honoredFilter);
      })
      .catch((error: unknown) => {
        if (!this.isLiveOwner(serverName, connection, state.watcher)) {
          this.forgetWatcher(serverName, state.watcher);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`MCP: ${serverName} list_changed re-listen failed: ${message}`);
        this.scheduleRelisten(serverName, connection, filter, {
          ...state,
          attempt: state.attempt + 1,
        });
      });
  }
}
