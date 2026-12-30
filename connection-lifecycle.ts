import { isServerDisabled, type ServerDefinition } from "./types.ts";
import type { ServerCloseReason, ServerConnection } from "./server-connection.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { clientOperations } from "./client-operations.ts";
import {
  ConnectionDisposal,
  containsCleanupFailure,
  cleanupFailures,
} from "./connection-disposal.ts";

class ConnectionAttempt {
  readonly controller = new AbortController();
  private waiters = 0;
  private settled = false;

  settle(): void {
    this.settled = true;
  }

  // A shared attempt is cancelled only when its last waiter has given up, so one caller's
  // abort never tears down an attempt another caller is still waiting on.

  wait(
    promise: Promise<ServerConnection>,
    signal: AbortSignal | undefined,
  ): Promise<ServerConnection> {
    this.waiters++;
    return abortable(promise, signal).finally(() => {
      this.waiters--;
      if (!this.settled && this.waiters === 0 && signal?.aborted === true) {
        this.controller.abort(signal.reason);
      }
    });
  }

  async waitCancelled(
    promise: Promise<ServerConnection>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    try {
      await abortable(promise, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (containsCleanupFailure(error)) {
        throw error;
      }
    }
  }
}

type PendingConnection = { promise: Promise<ServerConnection>; attempt: ConnectionAttempt };
type PendingClose = { promise: Promise<void>; reason: ServerCloseReason };

/**
 * Owns the live ServerConnection per server name and the bookkeeping for replacing it.
 *
 * Ownership map: `connections` holds the current connection per name, `pendingConnections`
 * dedupes concurrent connect attempts, and `disposal.retired` keeps closed connections owned
 * until their accepted work settles; `disposal` also claims every created client, and the
 * module-scope `clientOperations` tracks each client's request and callback promises. A
 * connection moves between these collections only through connect, reconnect and close.
 * Borrowers must re-check `connections.get(name)` identity after every await: a close or
 * replacement may have swapped the connection underneath them.
 */
export class ConnectionLifecycle {
  private readonly connections = new Map<string, ServerConnection>();
  private readonly pendingConnections = new Map<string, PendingConnection>();
  private readonly pendingReconnects = new Map<string, PendingConnection>();
  private readonly closePromises = new Map<string, PendingClose>();
  // Bumped by every close(name); establish() discards an attempt whose generation no longer
  // matches, fencing work that raced a close.
  readonly closeGenerations = new Map<string, number>();
  readonly disposal: ConnectionDisposal;
  runtimeSignal: AbortSignal | undefined;
  onConnectionChange: ((name: string) => void) | undefined;
  stopped = false;
  private readonly createConnection: (
    name: string,
    definition: ServerDefinition,
    signal?: AbortSignal,
    requestSignal?: AbortSignal,
  ) => Promise<ServerConnection>;
  private readonly flushTrace: () => Promise<void> | undefined;
  private readonly callbacks: {
    publish: (connection: ServerConnection) => void;
    activate: (name: string, connection: ServerConnection) => void;
    cancelSkillDiscovery: (connection: ServerConnection) => void;
    close: (name: string, reason?: ServerCloseReason) => void;
    closeAll: () => void;
    invalidatePrior: (name: string) => void;
  };

  constructor(
    createConnection: (
      name: string,
      definition: ServerDefinition,
      signal?: AbortSignal,
      requestSignal?: AbortSignal,
    ) => Promise<ServerConnection>,
    flushTrace: () => Promise<void> | undefined,
    callbacks: ConnectionLifecycle["callbacks"],
  ) {
    this.createConnection = createConnection;
    this.flushTrace = flushTrace;
    this.callbacks = callbacks;
    this.disposal = new ConnectionDisposal(flushTrace);
  }

  private assertRunning(): void {
    if (this.stopped) {
      throw new Error("MCP server manager is closed");
    }
  }

  async connect(
    name: string,
    definition: ServerDefinition,
    signal?: AbortSignal,
  ): Promise<ServerConnection> {
    if (isServerDisabled(definition)) {
      throw new Error(`MCP server "${name}" is disabled`);
    }
    this.assertRunning();
    const ownedSignal = combineAbortSignals(this.runtimeSignal, signal);
    throwIfAborted(ownedSignal);
    const closing = this.closePromises.get(name);
    if (closing) {
      await abortable(closing.promise, ownedSignal);
    }
    throwIfAborted(ownedSignal);
    this.assertRunning();

    // Dedupe concurrent connection attempts.
    const pending = this.pendingConnections.get(name);
    if (pending) {
      const { attempt, promise } = pending;
      if (attempt.controller.signal.aborted) {
        // Finish the canceled attempt's cleanup before starting a fresh one.
        await attempt.waitCancelled(promise, ownedSignal);
        return this.connect(name, definition, signal);
      }
      return attempt.wait(promise, ownedSignal);
    }

    const existing = this.connections.get(name);
    if (existing?.status === "connected") {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    const generation = this.closeGenerations.get(name) ?? 0;
    const attempt = new ConnectionAttempt();
    const attemptSignal = combineAbortSignals(this.runtimeSignal, attempt.controller.signal);
    const promise = this.establish(name, definition, attempt, {
      signal: attemptSignal,
      requestSignal: ownedSignal ? attemptSignal : undefined,
      generation,
    }).finally(() => {
      attempt.settle();
      if (this.pendingConnections.get(name)?.promise === promise) {
        this.pendingConnections.delete(name);
      }
    });
    this.pendingConnections.set(name, { promise, attempt });
    return attempt.wait(promise, ownedSignal);
  }

  private async establish(
    name: string,
    definition: ServerDefinition,
    attempt: ConnectionAttempt,
    options: {
      signal: AbortSignal | undefined;
      requestSignal: AbortSignal | undefined;
      generation: number;
    },
  ): Promise<ServerConnection> {
    const connection = await this.createConnection(
      name,
      definition,
      options.signal,
      options.requestSignal,
    );
    if (
      connection.status === "closed" ||
      attempt.controller.signal.aborted ||
      options.signal?.aborted === true ||
      this.stopped ||
      (this.closeGenerations.get(name) ?? 0) !== options.generation
    ) {
      await this.disposal.dispose(connection);
      throwIfAborted(options.signal);
      throw new Error(`MCP connection for ${name} was closed while connecting`);
    }
    const previous = this.connections.get(name);
    if (previous && previous !== connection) {
      this.callbacks.cancelSkillDiscovery(previous);
      this.disposal.retire(name, previous);
    }
    this.callbacks.publish(connection);
    this.connections.set(name, connection);
    this.callbacks.activate(name, connection);
    this.onConnectionChange?.(name);
    return connection;
  }

  /**
   * Reconnect a server whose connection was proven stale (e.g. by a 404
   * "session no longer exists" response). Single-flight per server name —
   * concurrent callers that raced to the same failure share one reconnect —
   * and identity-guarded: `staleConnection` is only retired if it is
   * still the manager's current connection for `name`. If a concurrent
   * reconnect (or an unrelated connect()) already replaced it with a fresh
   * connection, that fresh connection is returned untouched.
   */
  async reconnect(
    name: string,
    definition: ServerDefinition,
    staleConnection: ServerConnection,
    signal?: AbortSignal,
  ): Promise<ServerConnection> {
    if (isServerDisabled(definition)) {
      throw new Error(`MCP server "${name}" is disabled`);
    }
    this.assertRunning();
    const ownedSignal = combineAbortSignals(this.runtimeSignal, signal);
    throwIfAborted(ownedSignal);
    const pending = this.pendingReconnects.get(name);
    if (pending) {
      const { attempt, promise } = pending;
      if (attempt.controller.signal.aborted) {
        // Finish the canceled attempt's cleanup before starting a fresh one.
        await attempt.waitCancelled(promise, ownedSignal);
        return this.reconnect(name, definition, staleConnection, signal);
      }
      return attempt.wait(promise, ownedSignal);
    }

    const attempt = new ConnectionAttempt();
    const attemptSignal = combineAbortSignals(this.runtimeSignal, attempt.controller.signal);
    const promise = this.doReconnect(name, definition, staleConnection, attemptSignal).finally(
      () => {
        attempt.settle();
        if (this.pendingReconnects.get(name)?.promise === promise) {
          this.pendingReconnects.delete(name);
        }
      },
    );
    this.pendingReconnects.set(name, { promise, attempt });
    return attempt.wait(promise, ownedSignal);
  }

  private async doReconnect(
    name: string,
    definition: ServerDefinition,
    staleConnection: ServerConnection,
    signal?: AbortSignal,
  ): Promise<ServerConnection> {
    throwIfAborted(signal);
    const current = this.connections.get(name);

    // Never tear down a connection we didn't prove stale: if the map no
    // longer holds the connection we were asked to replace, someone else
    // already reconnected (or connected) first.
    if (current !== staleConnection) {
      if (!current) {
        throw new Error(`Server "${name}" is not connected`);
      }
      return current;
    }

    this.callbacks.invalidatePrior(name);
    this.retire(name, staleConnection);
    return this.connect(name, definition, signal);
  }

  /** Retire only the expected current client; accepted native work drains before close. */
  retire(name: string, expected: ServerConnection): void {
    const current = this.connections.get(name);
    if (current !== expected) {
      return;
    }
    current.status = "closed";
    this.callbacks.cancelSkillDiscovery(current);
    this.callbacks.close(name);
    this.disposal.retire(name, current);
    this.onConnectionChange?.(name);
  }

  notifyTransportClosed(name: string, connection: ServerConnection): void {
    if (this.connections.get(name) === connection) {
      connection.cancelBackgroundOperations?.();
      this.callbacks.cancelSkillDiscovery(connection);
      this.callbacks.close(name, "reconnect");
      this.onConnectionChange?.(name);
    }
  }

  private unpublish(name: string, reason: ServerCloseReason): void {
    const connection = this.connections.get(name);
    if (connection) {
      this.connections.delete(name);
      this.callbacks.cancelSkillDiscovery(connection);
      this.onConnectionChange?.(name);
    }
    this.callbacks.close(name, reason);
  }

  private ignoreNonCleanupFailure(
    promise: Promise<ServerConnection> | undefined,
  ): Promise<unknown> | undefined {
    return promise?.catch((error: unknown) => {
      if (containsCleanupFailure(error)) {
        throw error;
      }
    });
  }

  private cancelPendingConnectionAttempts(name: string): void {
    this.closeGenerations.set(name, (this.closeGenerations.get(name) ?? 0) + 1);
    const closeReason = new Error(`MCP connection ${name} was closed`);
    this.pendingReconnects.get(name)?.attempt.controller.abort(closeReason);
    this.pendingConnections.get(name)?.attempt.controller.abort(closeReason);
  }

  async close(name: string, reason: ServerCloseReason = "disconnect"): Promise<void> {
    this.cancelPendingConnectionAttempts(name);
    const pendingClose = this.closePromises.get(name);
    if (pendingClose) {
      // A definitive disconnect can share teardown without keeping replacement metadata.
      if (pendingClose.reason !== "disconnect" && reason === "disconnect") {
        pendingClose.reason = reason;
        this.callbacks.close(name, reason);
      }
      return pendingClose.promise;
    }

    const owned = new Set(this.disposal.retired.get(name));
    const connection = this.connections.get(name);
    if (connection) {
      owned.add(connection);
    }
    // Keep failed cleanup/callback tails owned even after removal from the active connection map.
    if (owned.size > 0) {
      this.disposal.retired.set(name, owned);
    }
    // Remove the placeholder before awaiting cleanup; stale callers cannot resurrect it.
    this.unpublish(name, reason);
    for (const item of owned) {
      item.status = "closed";
    }
    const pendingConnect = this.pendingConnections.get(name)?.promise;
    const pendingReconnect = this.pendingReconnects.get(name)?.promise;
    const closing = (async () => {
      const results = await Promise.allSettled([
        ...[...owned].map((item) => this.disposal.dispose(item)),
        this.ignoreNonCleanupFailure(pendingConnect),
        this.ignoreNonCleanupFailure(pendingReconnect),
      ]);
      const failures = cleanupFailures(results);
      if (failures.length > 0) {
        throw new AggregateError(failures, "MCP connection cleanup failed");
      }
      this.disposal.retired.delete(name);
    })().finally(() => {
      if (this.closePromises.get(name)?.promise === closing) {
        this.closePromises.delete(name);
      }
    });
    this.closePromises.set(name, { promise: closing, reason });
    return closing;
  }

  async closeAll(): Promise<void> {
    this.stopped = true;
    const names = new Set([
      ...this.connections.keys(),
      ...this.disposal.retired.keys(),
      ...this.pendingConnections.keys(),
      ...this.pendingReconnects.keys(),
      ...this.closePromises.keys(),
    ]);
    const results = await Promise.allSettled([...names].map((name) => this.close(name)));
    const failures = cleanupFailures(results);
    this.callbacks.closeAll();
    try {
      await this.disposal.drain();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.flushTrace();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "MCP manager cleanup failed");
    }
  }

  getConnection(name: string): ServerConnection | undefined {
    return this.connections.get(name);
  }

  getAllConnections(): Map<string, ServerConnection> {
    return new Map(this.connections);
  }

  touch(name: string): void {
    const connection = this.connections.get(name);
    if (connection) {
      connection.lastUsedAt = Date.now();
    }
  }

  // In-flight counts belong to the connection a call was dispatched on. A replacement
  // connection starts at zero, and a late settle on a retired connection must not touch it.
  private readonly inFlightCounts = new WeakMap<ServerConnection, number>();

  incrementInFlight(connection: ServerConnection): void {
    this.inFlightCounts.set(connection, (this.inFlightCounts.get(connection) ?? 0) + 1);
  }

  decrementInFlight(connection: ServerConnection): void {
    const count = this.inFlightCounts.get(connection);
    if (count !== undefined && count > 0) {
      this.inFlightCounts.set(connection, count - 1);
    }
  }

  inFlightCount(connection: ServerConnection): number {
    return this.inFlightCounts.get(connection) ?? 0;
  }

  isIdle(name: string, timeoutMs: number): boolean {
    const connection = this.connections.get(name);
    if (!connection || connection.status !== "connected") {
      return false;
    }
    if (this.inFlightCount(connection) > 0) {
      return false;
    }
    // Background subscriptions keep their existing idle policy, but accepted requests and
    // callbacks (including cancellation tails) must not be closed as idle while unfinished.
    if (
      [...(clientOperations.get(connection.client)?.values() ?? [])].some(
        (kind) => kind !== "subscription",
      )
    ) {
      return false;
    }
    return Date.now() - connection.lastUsedAt >= timeoutMs;
  }
}
