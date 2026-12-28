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
import { McpAdapterActions, McpAdapterReport, type StatusSnapshot } from "./status-contract.ts";
import { sanitizeTerminalText } from "./terminal-text.ts";

function sanitizeDiagnostic(text: string): string | undefined {
  const clean = sanitizeTerminalText(text);
  return clean === "" ? undefined : clean;
}

function sanitizeDiagnostics(entries: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const clean = sanitizeDiagnostic(entry);
    if (clean !== undefined && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

function signInDiagnostic(result: DurableToolExecutionResult): string | undefined {
  const details = result.details;
  if (
    typeof details === "object" &&
    details !== null &&
    !Array.isArray(details) &&
    "message" in details &&
    typeof details.message === "string"
  ) {
    return sanitizeDiagnostic(details.message);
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
    typeof details.authorizationUrl === "string"
  ) {
    if (details.authorizationUrl === "") {
      return "";
    }
    const url = new URL(details.authorizationUrl);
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

export class StatusWorker {
  env: DurableExecutionEnv | undefined;
  reload: (() => Promise<void>) | undefined;
  private adapter: DurableMcpAdapter | undefined;
  private send: (() => Promise<void>) | undefined;
  private readonly connecting = new Map<string, Promise<void>>();
  private refreshing: Promise<void> | undefined;
  private readonly signingIn = new Map<string, SignIn>();
  private readonly failed = new Map<string, string>();
  private diagnostics: readonly string[] = [];
  private unavailableReason: string | undefined;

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
          while (ctx.abortSignal?.aborted !== true) {
            await until(sink.state, (state) => state.kind === "live", ctx);
            await this.reportWhileLinked(sink, ctx);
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
          const adapter = this.adapter;
          if (session !== runtime.value.session || adapter === undefined) {
            throw new Error(messages("offline"));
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
          const previouslyConnected = new Set(
            this.adapter
              ?.status()
              .servers.filter(({ status }) => status === "connected")
              .map(({ name }) => name),
          );
          // Use the worker's serialized placement/configuration pass, including when the list is empty.
          await this.reload?.();
          if (session !== runtime.value.session) {
            throw new Error(messages("offline"));
          }
          if (this.adapter === undefined) {
            if (this.hasReport()) {
              this.publish();
              return;
            }
            throw new Error(messages("offline"));
          }
          const active = this.adapter;
          const targets = active
            .status()
            .servers.filter(
              ({ name, disabled, status }) =>
                !disabled &&
                (status === "failed" ||
                  (previouslyConnected.has(name) &&
                    (status === "not-connected" || status === "cached"))),
            )
            .map(({ name }) => active.refresh(name, BACKGROUND_CONTEXT));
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
                const completion = this.finishSignIn(adapter, serverName, attempt);
                await completion;
                return { authorizationUrl: url };
              }
              const send = this.send;
              if (!send) {
                throw new Error(messages("offline"));
              }
              attempt.authorizationUrl = url;
              const sending = send();
              // Start waiting for the callback before publishing can yield, so cancellation always reaches completion cleanup.
              completionStarted = true;
              const completion = this.finishSignIn(adapter, serverName, attempt);
              completion.catch((error: unknown) => reportError("MCP sign-in", error));
              await sending;
              if (
                attempt.abort.signal.aborted ||
                send !== this.send ||
                (this.signingIn.get(serverName) === attempt &&
                  !this.currentSignIn(adapter, serverName, attempt))
              ) {
                throw new Error(messages("signInFailed"));
              }
              // The action returns immediately. Completion belongs to the adapter, not to the tab or the RPC.
              return { authorizationUrl: url };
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
      this.diagnostics = [];
      this.unavailableReason = undefined;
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

  setDiagnostics(entries: readonly string[]): void {
    this.diagnostics = sanitizeDiagnostics(entries);
    this.publish();
  }

  setUnavailableReason(reason: string | undefined): void {
    const next = reason === undefined ? undefined : sanitizeDiagnostic(reason);
    if (this.unavailableReason === next) {
      return;
    }
    this.unavailableReason = next;
    this.publish();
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
    const again = (): boolean =>
      dirty && sink.state.value.kind === "live" && ctx.abortSignal?.aborted !== true;
    const send = async (): Promise<void> => {
      try {
        do {
          dirty = false;
          const links = new Map<string, string>();
          for (const [name, attempt] of this.signingIn) {
            if (attempt.authorizationUrl !== undefined) {
              links.set(name, attempt.authorizationUrl);
            }
          }
          await sink.report(
            { status: this.snapshot(), signInLinks: Object.fromEntries(links) },
            ctx,
          );
        } while (again());
      } catch (error) {
        if (sink.state.value.kind === "live" && ctx.abortSignal?.aborted !== true) {
          throw error;
        }
      } finally {
        sending = undefined;
      }
    };
    this.send = () => {
      if (sending) {
        dirty = true;
      } else {
        sending = send();
      }
      return sending;
    };
    try {
      watch.start(async (change) => {
        if (change.kind === "value" && change.value && this.hasReport()) {
          this.publish();
        }
      });
      if (this.hasReport()) {
        this.publish();
      }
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

  private async finishSignIn(
    adapter: DurableMcpAdapter,
    name: string,
    attempt: SignIn,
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

  private hasReport(): boolean {
    return (
      this.adapter !== undefined ||
      this.unavailableReason !== undefined ||
      this.diagnostics.length > 0
    );
  }

  private snapshot(): StatusSnapshot | null {
    const adapter = this.adapter;
    const diagnostics = sanitizeDiagnostics([
      ...this.diagnostics,
      ...(adapter?.configDiagnostics() ?? []),
    ]);
    const unavailableReason = this.unavailableReason;
    if (!adapter) {
      if (diagnostics.length === 0 && unavailableReason === undefined) {
        return null;
      }
      return {
        updatedAt: Date.now(),
        totalTools: 0,
        connectedCount: 0,
        servers: [],
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
        ...(unavailableReason !== undefined ? { unavailableReason } : {}),
      };
    }
    const { servers, totalTools, connectedCount } = adapter.status();
    for (const name of this.failed.keys()) {
      if (!servers.some((server) => server.name === name && server.status === "needs-auth")) {
        this.failed.delete(name);
      }
    }
    const snapshot: StatusSnapshot = {
      updatedAt: Date.now(),
      totalTools,
      connectedCount,
      servers: servers.map(({ name, status, toolCount, resourceCount }) => {
        const info = serverInfo(adapter, name);
        const entry: StatusSnapshot["servers"][number] = {
          name,
          status: this.connecting.has(name) ? "connecting" : status,
          toolCount,
          resourceCount: resourceCount ?? 0,
          managedBy: "adapter",
          supportsAuth: info?.supportsAuth === true,
        };
        if (info?.description !== undefined) {
          entry.description = info.description;
        }
        if (this.signingIn.has(name)) {
          entry.signingIn = true;
        }
        if (status === "failed" && info?.error !== undefined) {
          entry.error = info.error;
        } else if (this.failed.has(name)) {
          const error = this.failed.get(name);
          if (error !== undefined) {
            entry.error = error;
          }
        }
        return entry;
      }),
    };
    if (diagnostics.length > 0) {
      snapshot.diagnostics = diagnostics;
    }
    if (unavailableReason !== undefined) {
      snapshot.unavailableReason = unavailableReason;
    }
    return snapshot;
  }
}
