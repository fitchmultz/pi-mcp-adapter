import {
  allow,
  awaitWithContext,
  BACKGROUND_CONTEXT,
  constant,
  type Context,
  contribute,
  deny,
  type defineFacet,
  reportError,
  type Reference,
  until,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import type {
  DurableExecutionEnv,
  DurableMcpAdapter,
  DurableServerInfo,
  DurableToolExecutionResult,
} from "../durable-types.ts";
import { messages } from "./messages.ts";
import { mcpAdapterPlugin } from "./plugin.ts";
import {
  McpAdapterActions,
  McpAdapterReport,
  type AdapterStatus,
  type ServerSnapshot,
} from "./status-contract.ts";
import { sanitizeTerminalText } from "./terminal-text.ts";

function sanitizeDiagnostic(text: string): string | undefined {
  const clean = sanitizeTerminalText(text);
  return clean === "" ? undefined : clean;
}

function signInDiagnostic(result: DurableToolExecutionResult): string | undefined {
  const details = result.details;
  if (
    typeof details === "object" &&
    details !== null &&
    !Array.isArray(details) &&
    "message" in details &&
    typeof details["message"] === "string"
  ) {
    return sanitizeDiagnostic(details["message"]);
  }
  return undefined;
}

function errorDiagnostic(error: unknown): string {
  return (
    sanitizeDiagnostic(error instanceof Error ? error.message : String(error)) ??
    messages("signInFailed")
  );
}

// Use the same OAuth runtime, callback, and busy accounting as sign-in through the gateway.
async function auth(
  adapter: DurableMcpAdapter,
  env: DurableExecutionEnv | undefined,
  action: "auth-start" | "auth-complete",
  server: string,
  context: Context,
): Promise<DurableToolExecutionResult> {
  const gateway = adapter.extension.tools?.find(({ name }) => name === "mcp");
  if (!gateway) {
    throw new Error(messages("signInFailed"));
  }
  const result = await gateway.execute(
    action === "auth-complete"
      ? { action, server, args: { waitForCallback: true } }
      : { action, server },
    { callId: crypto.randomUUID(), caller: "tools", env },
    context,
  );
  if (result.isError === true) {
    throw new Error(signInDiagnostic(result) ?? messages("signInFailed"));
  }
  return result;
}

function serverInfo(adapter: DurableMcpAdapter, name: string): DurableServerInfo | undefined {
  try {
    return adapter.serverInfo(name);
  } catch {
    // A URL with an unset environment variable cannot identify an OAuth target.
    return undefined;
  }
}

function authorizationUrl(details: DurableToolExecutionResult["details"]): string {
  if (
    typeof details === "object" &&
    details !== null &&
    "authorizationUrl" in details &&
    typeof details["authorizationUrl"] === "string"
  ) {
    if (details["authorizationUrl"] === "") {
      return "";
    }
    const url = new URL(details["authorizationUrl"]);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.href;
    }
  }
  throw new Error(messages("signInFailed"));
}

interface SignIn {
  readonly target: string | undefined;
  readonly abort: AbortController;
  readonly released: Promise<undefined>;
  readonly resolveReleased: () => void;
  authorizationUrl?: string;
}

function isAborted(ctx: Context): boolean {
  return ctx.abortSignal?.aborted === true;
}

const REPORT_RETRY_DELAY_MS = 50;
const MAX_REPORT_RETRIES = 3;

function delayWithContext(ms: number, ctx: Context): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const sleep = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  return awaitWithContext(sleep, ctx).finally(() => {
    clearTimeout(timer);
  });
}

export class StatusWorker {
  env: DurableExecutionEnv | undefined;
  private adapter: DurableMcpAdapter | undefined;
  private reload: (() => Promise<void>) | undefined;
  private send: (() => Promise<boolean>) | undefined;
  private readonly connecting = new Map<string, Promise<void>>();
  private refreshing: Promise<void> | undefined;
  private readonly signingIn = new Map<string, SignIn>();
  private readonly failed = new Map<string, string>();
  private settingsServers: ReadonlySet<string> = new Set();
  private unavailableSecretServers: ReadonlyMap<string, string> = new Map();
  private phase: "starting" | "unavailable" | "failed" | "ready" = "starting";

  constructor(host: Parameters<Parameters<typeof defineFacet>[0]>[0]) {
    // The worker holds the report even with no pane open. Keep this dependency separate from tool registration.
    contribute(host, mcpAdapterPlugin.id("reporter"), (self) => {
      const runtime = self.registry(WorkerRuntime);
      self.onLive(async (ctx) => {
        // A static dependency would park the entire worker while there is no server link.
        const sink = runtime.value.host.hold(
          McpAdapterReport,
          { session: runtime.value.session },
          ctx,
        );
        try {
          while (!isAborted(ctx)) {
            await until(sink.state, (state) => state.kind === "live", ctx);
            try {
              await this.reportWhileLinked(sink, ctx);
            } catch (error) {
              if (isAborted(ctx)) {
                throw error;
              }
              if (sink.state.value.kind === "live") {
                reportError("MCP server status", error);
                await delayWithContext(REPORT_RETRY_DELAY_MS, ctx);
              }
            }
          }
        } finally {
          sink.release();
        }
      });
    });
    host.serve(
      McpAdapterActions,
      ({ session }, _principal, _admitted, self) => {
        const runtime = self.registry(WorkerRuntime);
        const current = (name?: string): DurableMcpAdapter => {
          if (session !== runtime.value.session) {
            throw new Error(messages("offline"));
          }
          const adapter = this.adapter;
          if (adapter === undefined) {
            throw new Error(messages("failed"));
          }
          if (
            name !== undefined &&
            !adapter.status().servers.some((item) => item.name === name && !item.disabled)
          ) {
            throw new Error(messages("failed"));
          }
          return adapter;
        };
        const refresh = async (): Promise<void> => {
          await Promise.allSettled(this.connecting.values());
          const initial = this.adapter;
          const previouslyConnected = new Set(
            initial
              ?.status()
              .servers.filter(({ status }) => status === "connected")
              .map(({ name }) => name) ?? [],
          );
          // Use the worker's serialized placement/configuration pass, including when the list is empty.
          const reload = this.reload;
          if (!reload) {
            throw new Error(messages("offline"));
          }
          await reload();
          if (session !== runtime.value.session) {
            throw new Error(messages("offline"));
          }
          const active = this.adapter;
          if (active === undefined) {
            if (initial !== undefined) {
              throw new Error(messages("offline"));
            }
            return;
          }
          const reconnectPreviouslyConnected = active === initial ? previouslyConnected : undefined;
          const names = active
            .status()
            .servers.filter(
              ({ name, disabled, status }) =>
                !disabled &&
                (status === "failed" ||
                  (reconnectPreviouslyConnected?.has(name) === true &&
                    (status === "not-connected" || status === "cached"))),
            )
            .map(({ name }) => name);
          const targets = names.map((name) => {
            const existing = this.connecting.get(name);
            if (existing) {
              return existing;
            }
            const pending = active.refresh(name, BACKGROUND_CONTEXT).finally(() => {
              if (this.connecting.get(name) === pending) {
                this.connecting.delete(name);
                this.publish();
              }
            });
            this.connecting.set(name, pending);
            this.failed.delete(name);
            return pending;
          });
          if (names.length > 0) {
            this.publish();
          }
          await Promise.allSettled(targets);
          if (this.adapter !== active) {
            throw new Error(messages("offline"));
          }
          this.publish();
        };
        return {
          reconnect: ({ serverName }, ctx) =>
            this.reconnect(serverName, ctx, () => current(serverName)),
          refresh: async (_input, ctx) => {
            if (session !== runtime.value.session) {
              throw new Error(messages("offline"));
            }
            this.refreshing ??= refresh().finally(() => {
              this.refreshing = undefined;
            });
            await awaitWithContext(this.refreshing, ctx);
            return null;
          },
          startSignIn: async ({ serverName }, ctx) => {
            const adapter = current(serverName);
            const info = serverInfo(adapter, serverName);
            if (info?.supportsAuth !== true || this.signingIn.has(serverName)) {
              throw new Error(messages("signInFailed"));
            }
            this.failed.delete(serverName);
            const released = Promise.withResolvers<undefined>();
            const attempt: SignIn = {
              target: info.authTarget,
              abort: new AbortController(),
              released: released.promise,
              resolveReleased: () => released.resolve(undefined),
            };
            this.signingIn.set(serverName, attempt);
            this.publish();
            let completionStarted = false;
            try {
              const signal = ctx.abortSignal
                ? AbortSignal.any([ctx.abortSignal, attempt.abort.signal])
                : attempt.abort.signal;
              const { details } = await auth(
                adapter,
                this.env,
                "auth-start",
                serverName,
                withAbortSignal(signal, ctx),
              );
              if (!this.currentSignIn(adapter, serverName, attempt)) {
                throw new Error(messages("signInFailed"));
              }
              const url = authorizationUrl(details);
              if (url === "") {
                completionStarted = true;
                await this.finishSignIn(adapter, serverName, attempt, true);
                return { authorizationUrl: url };
              }
              return await this.publishSignInUrl(adapter, serverName, attempt, url, () => {
                completionStarted = true;
              });
            } catch (error) {
              if (this.signingIn.get(serverName) === attempt) {
                attempt.abort.abort();
                if (!completionStarted) {
                  this.releaseSignIn(serverName, attempt);
                }
              }
              throw error;
            }
          },
          cancelSignIn: async ({ serverName }, ctx) => {
            if (session !== runtime.value.session || this.adapter === undefined) {
              throw new Error(messages("offline"));
            }
            const attempt = this.signingIn.get(serverName);
            if (attempt) {
              delete attempt.authorizationUrl;
              attempt.abort.abort();
              this.publish();
              await awaitWithContext(attempt.released, ctx);
            }
            return null;
          },
        };
      },
      {
        admit: (_params, principal) =>
          constant(
            principal.kind === "server"
              ? allow({})
              : deny("Only the server can manage MCP connections"),
          ),
      },
    );
  }

  setAdapter(adapter: DurableMcpAdapter | undefined): void {
    if (adapter === undefined) {
      this.env = undefined;
      this.phase = "starting";
    }
    this.adapter = adapter;
    this.connecting.clear();
    for (const attempt of this.signingIn.values()) {
      attempt.abort.abort();
      attempt.resolveReleased();
    }
    this.signingIn.clear();
    this.failed.clear();
    if (!adapter) {
      this.publish();
    }
  }

  setReload(reload: (() => Promise<void>) | undefined): void {
    this.reload = reload;
  }

  setSettingsServers(
    names: ReadonlySet<string> | undefined,
    unavailableSecrets?: ReadonlyMap<string, string>,
  ): void {
    this.settingsServers = names ?? new Set();
    this.unavailableSecretServers = unavailableSecrets ?? new Map();
  }

  setStarting(): void {
    if (this.phase === "starting" || (this.phase === "ready" && this.adapter !== undefined)) {
      return;
    }
    this.phase = "starting";
    this.publish();
  }

  setUnavailable(): void {
    this.phase = "unavailable";
    this.publish();
  }

  setFailed(): string {
    this.phase = "failed";
    this.publish();
    return messages("startupFailed");
  }

  setReady(): void {
    if (!this.adapter) {
      this.setStarting();
      return;
    }
    this.phase = "ready";
    this.publish();
  }

  private signInLinks(): Record<string, string> {
    const links: Record<string, string> = {};
    if (this.phase !== "ready") {
      return links;
    }
    for (const [name, attempt] of this.signingIn) {
      if (attempt.authorizationUrl !== undefined) {
        links[name] = attempt.authorizationUrl;
      }
    }
    return links;
  }

  publish(): void {
    for (const [name, attempt] of this.signingIn) {
      if (!this.adapter || !this.currentSignIn(this.adapter, name, attempt)) {
        this.signingIn.delete(name);
        attempt.abort.abort();
        attempt.resolveReleased();
      }
    }
    this.send?.().catch((error: unknown) => reportError("MCP server status", error));
  }

  private async reportWhileLinked(
    sink: Reference<typeof McpAdapterReport>,
    ctx: Context,
  ): Promise<void> {
    const watch = await sink.missing.watch(ctx);
    let sending: Promise<void> | undefined;
    let dirty = false;
    let nextBatch: PromiseWithResolvers<boolean> | undefined;
    const isLive = (): boolean =>
      sink.state.value.kind === "live" && ctx.abortSignal?.aborted !== true;
    const isDirty = (): boolean => dirty;
    const again = (): boolean => isDirty() && isLive();
    const waitForRetry = async (attempt: number): Promise<boolean> => {
      try {
        await delayWithContext(REPORT_RETRY_DELAY_MS * attempt, ctx);
      } catch {
        return false;
      }
      return isLive();
    };
    const handleFailure = async (
      error: unknown,
      batch: PromiseWithResolvers<boolean> | undefined,
      failures: number,
    ): Promise<number | undefined> => {
      if (!isLive()) {
        batch?.resolve(false);
        return undefined;
      }
      if (batch) {
        batch.reject(error);
      } else {
        reportError("MCP server status", error);
      }
      if (isDirty() || failures >= MAX_REPORT_RETRIES) {
        return failures;
      }
      const nextFailures = failures + 1;
      if (!(await waitForRetry(nextFailures))) {
        return undefined;
      }
      dirty = true;
      return nextFailures;
    };
    const run = async (): Promise<void> => {
      let consecutiveFailures = 0;
      try {
        do {
          const batch = nextBatch;
          nextBatch = undefined;
          dirty = false;
          try {
            await sink.report({ status: this.snapshot(), signInLinks: this.signInLinks() }, ctx);
            consecutiveFailures = 0;
            batch?.resolve(true);
          } catch (error) {
            const nextFailures = await handleFailure(error, batch, consecutiveFailures);
            if (nextFailures === undefined) {
              break;
            }
            consecutiveFailures = nextFailures;
          }
        } while (again());
      } finally {
        nextBatch?.resolve(false);
        nextBatch = undefined;
        dirty = false;
        sending = undefined;
      }
    };
    this.send = (): Promise<boolean> => {
      nextBatch ??= Promise.withResolvers<boolean>();
      const pending = nextBatch.promise;
      if (sending) {
        dirty = true;
      } else {
        sending = run();
      }
      return pending;
    };
    try {
      watch.start(async (change) => {
        if (change.kind === "value" && change.value) {
          this.publish();
        }
      });
      this.publish();
      await until(sink.state, (state) => state.kind !== "live", ctx);
    } finally {
      this.send = undefined;
      await watch.stop();
    }
  }

  // Other servers can reconcile while the browser is open. Only a change to this login retires it.
  private currentSignIn(adapter: DurableMcpAdapter, name: string, attempt: SignIn): boolean {
    if (this.adapter !== adapter || this.signingIn.get(name) !== attempt) {
      return false;
    }
    const info = serverInfo(adapter, name);
    return (
      info?.supportsAuth === true &&
      info.authTarget === attempt.target &&
      adapter.status().servers.some((server) => server.name === name && !server.disabled)
    );
  }

  private async reconnect(
    name: string,
    ctx: Context,
    current: () => DurableMcpAdapter | undefined,
  ): Promise<null> {
    while (this.refreshing) {
      await awaitWithContext(
        this.refreshing.catch(() => undefined),
        ctx,
      );
    }
    ctx.abortSignal?.throwIfAborted();
    const adapter = current();
    if (!adapter) {
      return null;
    }
    let pending = this.connecting.get(name);
    if (!pending) {
      // The adapter owns the connection. Closing one pane only cancels its own wait.
      pending = adapter.refresh(name, BACKGROUND_CONTEXT).finally(() => {
        if (this.connecting.get(name) === pending) {
          this.connecting.delete(name);
          this.publish();
        }
      });
      this.connecting.set(name, pending);
      this.failed.delete(name);
      this.publish();
    }
    await awaitWithContext(pending, ctx);
    if (this.adapter !== adapter) {
      throw new Error(messages("offline"));
    }
    return null;
  }

  private async publishSignInUrl(
    adapter: DurableMcpAdapter,
    serverName: string,
    attempt: SignIn,
    url: string,
    markCompletionStarted: () => void,
  ): Promise<{ readonly authorizationUrl: string }> {
    const send = this.send;
    if (!send) {
      throw new Error(messages("offline"));
    }
    attempt.authorizationUrl = url;
    const sending = send();
    // Start waiting for the callback before publishing can yield, so cancellation always reaches completion cleanup.
    markCompletionStarted();
    const completion = this.finishSignIn(adapter, serverName, attempt);
    completion.catch((error: unknown) => reportError("MCP sign-in", error));
    const delivered = await sending;
    const invalidated =
      !delivered ||
      attempt.abort.signal.aborted ||
      send !== this.send ||
      (this.signingIn.get(serverName) === attempt &&
        !this.currentSignIn(adapter, serverName, attempt));
    if (invalidated) {
      throw new Error(messages("signInFailed"));
    }
    // The action returns immediately. Completion belongs to the adapter, not to the tab or the RPC.
    return { authorizationUrl: url };
  }

  private async finishSignIn(
    adapter: DurableMcpAdapter,
    name: string,
    attempt: SignIn,
    propagateError = false,
  ): Promise<void> {
    const context = withAbortSignal(attempt.abort.signal, BACKGROUND_CONTEXT);
    try {
      if (attempt.authorizationUrl !== undefined) {
        await auth(adapter, this.env, "auth-complete", name, context);
        delete attempt.authorizationUrl;
        this.publish();
      }
      const existing = this.connecting.get(name);
      if (existing) {
        await awaitWithContext(
          existing.catch(() => undefined),
          context,
        );
      }
      await this.reconnect(name, context, () =>
        this.currentSignIn(adapter, name, attempt) &&
        !adapter
          .status()
          .servers.some((server) => server.name === name && server.status === "connected")
          ? adapter
          : undefined,
      );
    } catch (error) {
      if (!attempt.abort.signal.aborted && this.currentSignIn(adapter, name, attempt)) {
        this.failed.set(name, errorDiagnostic(error));
      }
      if (propagateError) {
        throw error;
      }
    } finally {
      this.releaseSignIn(name, attempt);
    }
  }

  private releaseSignIn(name: string, attempt: SignIn): void {
    if (this.signingIn.get(name) === attempt) {
      this.signingIn.delete(name);
      this.publish();
    }
    attempt.resolveReleased();
  }

  private snapshot(): AdapterStatus {
    if (this.phase !== "ready") {
      return { kind: this.phase };
    }
    const adapter = this.adapter;
    if (!adapter) {
      return { kind: "starting" };
    }
    const { servers, totalTools, connectedCount } = adapter.status();
    for (const name of this.failed.keys()) {
      if (!servers.some((server) => server.name === name && server.status === "needs-auth")) {
        this.failed.delete(name);
      }
    }
    const activeServers = servers.map(({ name, status, toolCount, resourceCount }) => {
      const info = serverInfo(adapter, name);
      const entry: ServerSnapshot = {
        name,
        status: this.connecting.has(name) ? "connecting" : status,
        toolCount,
        resourceCount: resourceCount ?? 0,
        managedBy: "adapter",
        supportsAuth: info?.supportsAuth === true,
        source: this.settingsServers.has(name) ? "settings" : "file",
      };
      if (info?.description !== undefined) {
        entry.description = info.description;
      }
      if (this.signingIn.has(name)) {
        entry.signingIn = true;
      }
      if (status === "failed") {
        const error = info?.error === undefined ? undefined : sanitizeDiagnostic(info.error);
        if (error !== undefined) {
          entry.error = error;
        }
      } else if (this.failed.has(name)) {
        const error = this.failed.get(name);
        if (error !== undefined) {
          entry.error = error;
        }
      }
      return entry;
    });
    const activeNames = new Set(activeServers.map(({ name }) => name));
    for (const [name, error] of this.unavailableSecretServers) {
      if (activeNames.has(name)) {
        continue;
      }
      activeServers.push({
        name,
        status: "failed",
        toolCount: 0,
        resourceCount: 0,
        managedBy: "adapter",
        supportsAuth: false,
        source: "settings",
        error,
      });
    }
    return {
      kind: "ready",
      updatedAt: Date.now(),
      totalTools,
      connectedCount,
      servers: activeServers,
    };
  }
}
