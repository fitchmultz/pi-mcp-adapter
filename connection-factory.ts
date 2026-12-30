import { addAbortListener } from "node:events";
import type { ConnectOptions, RequestOptions, Transport } from "@modelcontextprotocol/client";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ManagedClient } from "./connection-runtime.ts";
import type { ServerConnection } from "./server-connection.ts";
import {
  getOAuthRequest,
  hasUnsatisfiedScope,
  supportsOAuth,
  type McpOAuthRuntime,
} from "./mcp-oauth-runtime.ts";
import type { TokenSnapshot } from "./mcp-auth.ts";
import {
  type CachedPriorDiscovery,
  type ServerDefinition,
  type McpTraceSettings,
  validateServerProtocolConfig,
} from "./types.ts";
import type { McpTransportFactoryHooks } from "./connection-contracts.ts";
export type {
  McpStdioTransportFactoryInput,
  McpTransportFactoryHooks,
} from "./connection-contracts.ts";
import {
  assertNoMissingEnvVars,
  hasServerUrl,
  normalizeRequestTimeoutMs,
  resolveConfigPath,
  resolveServerUrl,
} from "./utils.ts";
import { abortable, getAbortError, throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import {
  createMcpTraceWriter,
  isMcpTraceEnabled,
  type McpTraceWriter,
  type McpTraceObserver,
  traceTransportKind,
  wrapTransportWithMcpTrace,
} from "./mcp-trace.ts";
import { ConnectionSecretCache, type ConnectionSecrets } from "./connection-secrets.ts";
import type { ConnectionLifecycle } from "./connection-lifecycle.ts";
import type { ConnectionCallbacks } from "./connection-callbacks.ts";
import {
  attachStdioDiagnostics,
  createStdioConnection,
  hasMcpRemoteAccessToken,
  McpRemoteCallbackPortInUseError,
  parseStdioMcpRemote,
  StdioDiagnostics,
  type StdioMcpRemote,
} from "./connection-stdio.ts";
import {
  PriorDiscoveryCache,
  capturePriorDiscovery,
  safeResolveServerUrl,
  supportsPriorDiscovery,
  toSdkPriorDiscovery,
} from "./prior-discovery.ts";
import { cleanupFailures, containsCleanupFailure } from "./connection-disposal.ts";
import { populateConnectionCatalogs } from "./connection-discovery.ts";

import {
  assertSingleServerTransport,
  closeFailedConnectionSetup,
  ConnectionHandshake,
  loadConnectionRuntime,
} from "./connection-handshake.ts";

// In-process sessions share TCP ports. Each entry represents one holder and its FIFO waiters.
const stdioCallbackPortQueues = new Map<number, Set<() => void>>();

async function waitForStdioCallbackPort(waiters: Set<() => void>, signal?: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  const wake = () => resolve(undefined);
  waiters.add(wake);
  const listener = signal
    ? addAbortListener(signal, () => {
        if (waiters.delete(wake)) {
          reject(getAbortError(signal));
        }
      })
    : undefined;
  try {
    await promise;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export class ConnectionFactory {
  transportHooks: McpTransportFactoryHooks | undefined;
  oauthRuntime: McpOAuthRuntime | undefined;
  defaultRequestTimeoutMs: number | undefined;
  traceSettings: McpTraceSettings | undefined;
  readonly priorDiscovery = new PriorDiscoveryCache();
  readonly secrets = new ConnectionSecretCache();
  private traceWriter: McpTraceWriter | undefined;
  private readonly needsAuthTokens = new WeakMap<ServerConnection, TokenSnapshot | undefined>();
  private readonly retiredTraceWriters: McpTraceWriter[] = [];

  readonly lifecycle: ConnectionLifecycle;
  readonly callbacks: ConnectionCallbacks;
  defaultCwd: string | undefined;

  constructor(
    lifecycle: ConnectionLifecycle,
    callbacks: ConnectionCallbacks,
    defaultCwd: string | undefined,
  ) {
    this.lifecycle = lifecycle;
    this.callbacks = callbacks;
    this.defaultCwd = defaultCwd;
  }

  resetTraceWriter(): void {
    if (this.traceWriter) {
      this.retiredTraceWriters.push(this.traceWriter);
      this.traceWriter = undefined;
    }
  }

  async flushTrace(): Promise<void> {
    const writers = [
      ...this.retiredTraceWriters.splice(0),
      ...(this.traceWriter ? [this.traceWriter] : []),
    ];
    await Promise.all(writers.map((writer) => writer.flush()));
  }

  recordNeedsAuth(connection: ServerConnection, snapshot: TokenSnapshot | undefined): void {
    this.needsAuthTokens.set(connection, snapshot);
  }

  private requiredOAuthScope(name: string, serverUrl: string): string | undefined {
    const request = this.oauthRuntime
      ? getOAuthRequest(name, serverUrl, this.oauthRuntime)
      : undefined;
    return request?.challenge?.requiredScope ?? request?.discovered?.scope;
  }

  async hasFreshOAuthCredentials(
    name: string,
    definition: ServerDefinition,
    stale: ServerConnection,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const ownedSignal = combineAbortSignals(this.lifecycle.runtimeSignal, signal);
    throwIfAborted(ownedSignal);
    const serverUrl = supportsOAuth(definition) ? safeResolveServerUrl(definition) : undefined;
    if (serverUrl === undefined) {
      return false;
    }
    const [{ inspectAuthForUrl }, { hasUsableStoredTokens, matchesTokenSnapshot }] =
      await abortable(
        Promise.all([import("./mcp-auth.ts"), import("./mcp-oauth-refresh.ts")]),
        ownedSignal,
      );
    throwIfAborted(ownedSignal);
    const status = await abortable(inspectAuthForUrl({ serverName: name, serverUrl }), ownedSignal);
    throwIfAborted(ownedSignal);
    const tokens = status.status === "present" ? status.entry.tokens : undefined;
    if (
      !tokens ||
      !hasUsableStoredTokens(tokens) ||
      matchesTokenSnapshot(this.needsAuthTokens.get(stale), tokens)
    ) {
      return false;
    }
    return !hasUnsatisfiedScope(this.requiredOAuthScope(name, serverUrl), tokens.scope);
  }

  requestOptions(definition?: ServerDefinition, signal?: AbortSignal): RequestOptions | undefined {
    const timeout =
      definition?.requestTimeoutMs !== undefined
        ? normalizeRequestTimeoutMs(definition.requestTimeoutMs)
        : this.defaultRequestTimeoutMs;
    const ownedSignal = combineAbortSignals(this.lifecycle.runtimeSignal, signal);
    if (!ownedSignal && timeout === undefined) {
      return undefined;
    }
    return {
      ...(ownedSignal ? { signal: ownedSignal } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }

  private trace(definition: ServerDefinition): McpTraceObserver {
    return {
      isEnabled: () => isMcpTraceEnabled(definition, this.traceSettings),
      record: (event) => {
        this.traceWriter ??= createMcpTraceWriter(this.defaultCwd, this.traceSettings ?? {});
        this.traceWriter.write(event);
      },
    };
  }

  private async withStdioCallbackPortGate<T>(
    port: number,
    signal: AbortSignal | undefined,
    run: (release: () => void) => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    const existing = stdioCallbackPortQueues.get(port);
    const waiters = existing ?? new Set<() => void>();
    if (existing) {
      await waitForStdioCallbackPort(waiters, signal);
    } else {
      stdioCallbackPortQueues.set(port, waiters);
    }
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        next();
      } else {
        stdioCallbackPortQueues.delete(port);
      }
    };
    try {
      throwIfAborted(signal);
      return await run(release);
    } finally {
      release();
    }
  }

  async create(
    name: string,
    definition: ServerDefinition,
    signal?: AbortSignal,
    requestSignal?: AbortSignal,
  ): Promise<ServerConnection> {
    throwIfAborted(signal);
    const mcpRemote =
      typeof definition.command === "string"
        ? parseStdioMcpRemote(definition.command, definition.args ?? [])
        : undefined;
    const run = (releaseCallbackPort?: () => void) =>
      this.createConnection({
        name,
        definition,
        signal,
        requestSignal,
        mcpRemote,
        releaseCallbackPort,
      });
    if (
      mcpRemote?.port === undefined ||
      (mcpRemote.tokenUrl !== undefined &&
        (await hasMcpRemoteAccessToken(mcpRemote.tokenUrl, {
          definition,
          defaultCwd: this.defaultCwd,
          signal,
        })))
    ) {
      return run();
    }
    const { port } = mcpRemote;
    const gate = { releasedForDiscovery: false };
    try {
      return await this.withStdioCallbackPortGate(port, signal, (release) =>
        run(() => {
          gate.releasedForDiscovery = true;
          release();
        }),
      );
    } catch (error) {
      if (
        !gate.releasedForDiscovery ||
        !(error instanceof McpRemoteCallbackPortInUseError) ||
        containsCleanupFailure(error)
      ) {
        throw error;
      }
      // Even a live proxy can leave the failed OAuth flow pending and suppress sign-in on replay.
      // Setup closed the first attempt. Hold the gate through discovery on a fresh connection.
      return this.withStdioCallbackPortGate(port, signal, () => run());
    }
  }

  private async createConnection(options: ConnectionOptions): Promise<ServerConnection> {
    const { name, definition, signal } = options;
    throwIfAborted(signal);
    validateServerProtocolConfig(definition);
    const runtime = await loadConnectionRuntime();
    throwIfAborted(signal);
    const stdioSecrets =
      typeof definition.command === "string" && definition.command.length > 0
        ? this.secrets.forServer(name, definition, this.defaultCwd)
        : undefined;
    let client: ManagedClient | undefined;
    let setup: ConnectionSetup | undefined;
    let connect: () => Promise<ServerConnection>;
    try {
      // createClient claims the client into disposal. From here until setup.connect takes over,
      // the factory owns that claim: any failure below must release it, or the never-connected
      // client survives until final closeAll.
      client = this.callbacks.createClient(name, definition, runtime);
      const trace = this.trace(definition);
      const implicitOAuth =
        supportsOAuth(definition) &&
        this.oauthRuntime !== undefined &&
        runtime.getOAuthRequest(name, resolveServerUrl(definition) ?? "", this.oauthRuntime) !==
          undefined;
      assertSingleServerTransport(name, definition);
      const preparedSetup = new ConnectionSetup(
        { ...options, factory: this, runtime, trace, stdioSecrets },
        client,
        implicitOAuth,
      );
      setup = preparedSetup;
      const built = await preparedSetup.prepare();
      // connect() takes over the claim from here: its own failure path closes and releases
      // the client, so this catch must only see failures from before connect() starts.
      connect = () => preparedSetup.connect(built);
    } catch (error) {
      stdioSecrets?.invalidate();
      setup?.cleanupDiagnostics();
      if (client) {
        // Release a client claimed for an attempt that failed before connect() took over. The
        // attempt's transport either was never built or failed to build inside prepare(); an
        // unbuilt transport never started and holds nothing to close. Cleanup failures aggregate
        // with the original failure, matching ConnectionSetup.failSetup.
        const currentClient = client;
        const results = await Promise.allSettled([
          Promise.resolve().then(() => currentClient.close()),
        ]);
        this.lifecycle.disposal.releaseWhenSettled(currentClient);
        const failures = cleanupFailures(results);
        if (failures.length > 0) {
          throw new AggregateError([error, ...failures], "MCP connection setup failed", {
            cause: error,
          });
        }
      }
      throw error;
    }
    return connect();
  }
}

type ConnectionOptions = {
  name: string;
  definition: ServerDefinition;
  signal: AbortSignal | undefined;
  requestSignal: AbortSignal | undefined;
  mcpRemote: StdioMcpRemote | undefined;
  releaseCallbackPort: (() => void) | undefined;
};

type SetupOptions = ConnectionOptions & {
  factory: ConnectionFactory;
  runtime: typeof ConnectionRuntime;
  trace: McpTraceObserver;
  stdioSecrets: ConnectionSecrets | undefined;
};

/**
 * Which transport and auth flavour this connection attempt is on.
 *
 * A Streamable HTTP server that rejects the handshake falls back to the legacy SSE transport, and a
 * server that answers with an OAuth challenge is retried with the provider attached. Those used to
 * be one-way booleans, so the current attempt had to be reconstructed from three flags.
 */
type SetupAttempt = {
  transport: "streamable-http" | "legacy-sse";
  auth: "configured" | "implicit-oauth";
};

class ConnectionSetup {
  private attempt: SetupAttempt;
  private oauthProvider = false;
  private authError: Error | undefined;
  private usedPrior: CachedPriorDiscovery | undefined;
  private bypassPrior = false;
  private readonly stderr: StdioDiagnostics;
  private readonly watchBrowserOAuth: boolean;
  private diagnosticsCleanedUp = false;

  private readonly options: SetupOptions;
  private client: ManagedClient;

  constructor(options: SetupOptions, client: ManagedClient, implicitOAuth: boolean) {
    this.options = options;
    this.client = client;
    this.attempt = {
      transport: "streamable-http",
      auth: implicitOAuth ? "implicit-oauth" : "configured",
    };
    this.watchBrowserOAuth =
      options.mcpRemote?.browserOAuth === true && options.definition.debug !== true;
    this.stderr = new StdioDiagnostics(options.mcpRemote?.port, this.watchBrowserOAuth);
  }

  cleanupDiagnostics(): void {
    if (this.diagnosticsCleanedUp) {
      return;
    }
    this.diagnosticsCleanedUp = true;
    this.options.factory.callbacks.recordStderrTail(this.options.name, this.stderr.getTail());
    this.stderr.detach();
  }

  async prepare(): Promise<Transport> {
    const { runtime, definition, signal, factory, name } = this.options;
    try {
      let transport: Transport;
      if (typeof definition.command === "string" && definition.command.length > 0) {
        transport = await createStdioConnection(runtime, definition, this.stderr, {
          name,
          defaultCwd: factory.defaultCwd,
          secrets: this.options.stdioSecrets,
          createStdioTransport: factory.transportHooks?.createStdioTransport,
          signal,
          watchBrowserOAuth: this.watchBrowserOAuth,
          command: definition.command,
          args: definition.args ?? [],
        });
      } else if (hasServerUrl(definition)) {
        transport = await this.createHttp();
      } else {
        assertNoMissingEnvVars(definition.socket ?? "", "socket");
        transport = new runtime.UnixSocketClientTransport(
          resolveConfigPath(definition.socket) ?? "",
        );
      }
      if (!hasServerUrl(definition)) {
        runtime.trackToolTransport(transport);
      }
      const traced = this.traceTransport(transport);
      if (signal?.aborted === true) {
        await traced.close();
        signal.throwIfAborted();
      }
      return traced;
    } catch (error) {
      this.cleanupDiagnostics();
      throw error;
    }
  }

  private async createHttp(): Promise<Transport> {
    const { factory, runtime, definition, name, signal } = this.options;
    const { createHttpConnection } = await import("./connection-http.ts");
    throwIfAborted(signal);
    const result = await createHttpConnection({
      runtime,
      definition,
      serverName: name,
      secrets: factory.secrets.forServer(name, definition, factory.defaultCwd),
      client: this.client,
      legacySse: this.attempt.transport === "legacy-sse",
      implicitOAuth: this.attempt.auth === "implicit-oauth",
      onAuthChallenge: (error) => {
        this.authError = error;
      },
      oauthRuntime: factory.oauthRuntime,
      fetch: factory.transportHooks?.fetch,
      lifecycle: factory.lifecycle,
      signal,
    });
    this.oauthProvider = result.oauthProvider;
    return result.transport;
  }

  private traceTransport(transport: Transport): Transport {
    const { trace, definition, name } = this.options;
    return wrapTransportWithMcpTrace(
      transport,
      name,
      traceTransportKind(definition, transport),
      trace,
    );
  }

  private async replaceClient(): Promise<Transport> {
    await this.client.close();
    this.options.factory.lifecycle.disposal.releaseWhenSettled(this.client);
    const { factory, name, definition, runtime } = this.options;
    this.client = factory.callbacks.createClient(
      name,
      this.attempt.transport === "legacy-sse" && definition.protocolVersion !== "2025-11-25"
        ? { ...definition, protocolVersion: "legacy" }
        : definition,
      runtime,
    );
    return this.traceTransport(await this.createHttp());
  }

  private selectPrior(): CachedPriorDiscovery | undefined {
    if (this.bypassPrior || this.attempt.transport !== "streamable-http") {
      return undefined;
    }
    return this.options.factory.priorDiscovery.get(this.options.name, this.options.definition);
  }

  private async handshake(transport: Transport): Promise<Transport | undefined> {
    const { runtime, definition, signal, requestSignal, factory, name } = this.options;
    const prior = this.selectPrior();
    this.usedPrior = prior;
    const baseOptions = factory.requestOptions(definition, requestSignal);
    const connectOptions: ConnectOptions | undefined =
      prior !== undefined ? { ...baseOptions, prior: toSdkPriorDiscovery(prior) } : baseOptions;
    const handshakeSignal = combineAbortSignals(signal, this.stderr.watchMcpRemoteAuth(name));
    try {
      await new ConnectionHandshake(this.client, transport, connectOptions, handshakeSignal).run();
      return;
    } catch (error) {
      // Only handshake failures establish that HTTP is unsupported.
      if (
        !hasServerUrl(definition) ||
        definition.protocolVersion === "2026-07-28" ||
        signal?.aborted === true ||
        this.attempt.transport === "legacy-sse" ||
        !(error instanceof runtime.SdkHttpError) ||
        ![404, 405, 406, 415].includes(error.status)
      ) {
        throw error;
      }
      factory.priorDiscovery.invalidate(name);
      this.attempt = { ...this.attempt, transport: "legacy-sse" };
      return await this.replaceClient();
    } finally {
      this.stderr.stopWatchingMcpRemoteAuth();
    }
  }

  async connect(initial: Transport): Promise<ServerConnection> {
    let transport = initial;
    try {
      for (;;) {
        const result = await this.tryConnect(transport);
        if (result.kind === "connected") {
          if (result.connection.status === "closed") {
            throw new Error(`MCP connection for ${this.options.name} was closed while connecting`);
          }
          return result.connection;
        }
        transport = result.transport;
      }
    } catch (error) {
      return this.failSetup(error, transport);
    }
  }

  private async tryConnect(
    transport: Transport,
  ): Promise<
    { kind: "connected"; connection: ServerConnection } | { kind: "retry"; transport: Transport }
  > {
    this.authError = undefined;
    try {
      const fallback = await this.handshake(transport);
      if (fallback) {
        return { kind: "retry", transport: fallback };
      }
      // mcp-remote releases the OAuth callback listener before serving MCP over stdio.
      this.options.releaseCallbackPort?.();
      return { kind: "connected", connection: await this.discover(transport) };
    } catch (error) {
      if (this.canActivateOAuth(error)) {
        if (this.usedPrior !== undefined) {
          this.invalidateStalePrior();
        }
        this.attempt = { ...this.attempt, auth: "implicit-oauth" };
        return { kind: "retry", transport: await this.replaceClient() };
      }
      if (this.usedPrior !== undefined && this.options.signal?.aborted !== true) {
        this.invalidateStalePrior();
        return { kind: "retry", transport: await this.replaceClient() };
      }
      throw error;
    }
  }

  private invalidateStalePrior(): void {
    this.options.factory.priorDiscovery.invalidate(this.options.name);
    this.bypassPrior = true;
    this.usedPrior = undefined;
  }

  private canActivateOAuth(error: unknown): boolean {
    const { definition, signal, runtime } = this.options;
    return (
      signal?.aborted !== true &&
      this.attempt.auth === "configured" &&
      definition.auth === undefined &&
      supportsOAuth(definition) &&
      runtime.isOAuthChallenge(error)
    );
  }

  private connection(transport: Transport, status: ServerConnection["status"]): ServerConnection {
    const isStdio =
      typeof this.options.definition.command === "string" &&
      this.options.definition.command.length > 0;
    const connection: ServerConnection = {
      client: this.client,
      transport,
      definition: this.options.definition,
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status,
      oauthProvider: this.oauthProvider,
      cancelBackgroundOperations: () => this.client.abortBackground(),
      backgroundSignal: this.client.backgroundSignal,
      ...(isStdio ? { getStderrTail: () => this.stderr.getTail() } : {}),
    };
    if (isStdio) {
      attachStdioDiagnostics(connection, this.stderr);
    }
    return connection;
  }

  private async discover(transport: Transport): Promise<ServerConnection> {
    const { factory, runtime, name, definition, signal } = this.options;
    factory.callbacks.attachAdapterNotificationHandlers(
      name,
      this.client,
      runtime.serverStreamResultPatchNotificationSchema,
    );
    const instructions = this.client.getInstructions();
    const connection = this.connection(transport, "connected");
    if (instructions !== undefined) {
      connection.instructions = instructions;
    }
    // Track closure during discovery, for this client's connection only.
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- QX-010: native Client exposes a callback, not EventTarget.
    this.client.onclose = () => {
      if (connection.status !== "closed" && factory.lifecycle.getConnection(name) === connection) {
        factory.callbacks.recordStderrTail(name, this.stderr.getTail());
      }
      connection.status = "closed";
      factory.lifecycle.notifyTransportClosed(name, connection);
    };
    const requestOptions = factory.requestOptions(definition, signal);
    await populateConnectionCatalogs({
      client: this.client,
      connection,
      requestOptions,
      signal,
      isOAuthChallenge: runtime.isOAuthChallenge,
      getAuthError: () => this.authError,
      authContext: () => this.client.authContext?.(),
    });
    const priorDiscovery = this.recordPriorDiscovery();
    if (priorDiscovery !== undefined) {
      connection.priorDiscovery = priorDiscovery;
    }
    await factory.callbacks.prepareSubscription(name, connection, {
      priorModern: this.usedPrior?.kind === "modern",
      ...(requestOptions !== undefined ? { requestOptions } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return connection;
  }

  private recordPriorDiscovery(): CachedPriorDiscovery | undefined {
    const { factory, name, definition } = this.options;
    if (this.attempt.transport !== "streamable-http" || !supportsPriorDiscovery(definition)) {
      return undefined;
    }
    const captured = capturePriorDiscovery(this.client, this.usedPrior);
    if (captured !== undefined) {
      factory.priorDiscovery.record(name, definition, captured);
    }
    return captured;
  }

  private async runFailedSetupCleanup(
    transport: Transport,
    failure: unknown,
    finalizeClient: (client: ManagedClient) => void,
  ): Promise<unknown[]> {
    const abortCleanup = ConnectionHandshake.cleanup(transport);
    const abortCleanupFailed =
      failure instanceof AggregateError &&
      failure.message === "MCP connection abort cleanup failed";
    const observedCloseFailures: unknown[] = [];
    let closeAttempt: Promise<unknown> | undefined;
    const recordCloseFailure = (promise: Promise<unknown>): void => {
      closeAttempt = promise.then(
        () => undefined,
        (closeError: unknown) => {
          observedCloseFailures.push(closeError);
        },
      );
    };
    const targetClient = this.client;
    const ownClose = Object.getOwnPropertyDescriptor(targetClient, "close");
    let wrappedClose = false;
    if (!abortCleanupFailed) {
      if (abortCleanup) {
        recordCloseFailure(abortCleanup);
      } else {
        const closeClient = targetClient.close.bind(targetClient);
        targetClient.close = () => {
          const closing = Promise.resolve().then(() => closeClient());
          recordCloseFailure(closing);
          return closing;
        };
        wrappedClose = true;
      }
    }
    try {
      return await closeFailedConnectionSetup(targetClient, transport, failure, finalizeClient);
    } catch (cleanupError) {
      await closeAttempt;
      finalizeClient(targetClient);
      return [...observedCloseFailures, cleanupError];
    } finally {
      if (wrappedClose) {
        if (ownClose) {
          Object.defineProperty(targetClient, "close", ownClose);
        } else {
          Reflect.deleteProperty(targetClient, "close");
        }
      }
    }
  }

  private async failSetup(failure: unknown, transport: Transport): Promise<ServerConnection> {
    const { factory, runtime, definition } = this.options;
    // Stdio has no HTTP-style rejection status. A child can reject its
    // environment simply by exiting before initialization completes.
    this.options.stdioSecrets?.invalidate();
    let released = false;
    const finalizeClient = (client: ManagedClient) => {
      if (released) {
        return;
      }
      released = true;
      this.cleanupDiagnostics();
      factory.lifecycle.disposal.releaseWhenSettled(client);
    };
    const failures = await this.runFailedSetupCleanup(transport, failure, finalizeClient);
    if (runtime.isOAuthChallenge(failure) && supportsOAuth(definition) && failures.length === 0) {
      const connection = this.connection(transport, "needs-auth");
      factory.recordNeedsAuth(connection, this.client.oauthProvider?.lastObservedTokenSnapshot);
      factory.lifecycle.disposal.markDisposed(connection);
      return connection;
    }
    const reported =
      failures.length > 0
        ? new AggregateError([failure, ...failures], "MCP connection setup failed", {
            cause: failure,
          })
        : failure;
    return Promise.reject(this.stderr.report(reported));
  }
}
