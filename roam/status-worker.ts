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
    { action, server },
    { callId: crypto.randomUUID(), caller: "tools", env },
    context,
  );
  if (result.isError === true) {
    throw new Error(messages("signInFailed"));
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
  authorizationUrl?: string;
}

export class StatusWorker {
  env: DurableExecutionEnv | undefined;
  private adapter: DurableMcpAdapter | undefined;
  private reload: (() => Promise<void>) | undefined;
  private send: (() => Promise<void>) | undefined;
  private readonly connecting = new Map<string, Promise<void>>();
  private refreshing: Promise<void> | undefined;
  private readonly signingIn = new Map<string, SignIn>();
  private readonly failed = new Set<string>();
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
          const previouslyConnected = new Set(
            this.adapter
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
          const active = this.adapter;
          if (active === undefined) {
            return;
          }
          await active.refresh(undefined, BACKGROUND_CONTEXT);
          if (this.adapter !== active) {
            throw new Error(messages("offline"));
          }
          for (const { name, disabled, status } of active.status().servers) {
            if (
              previouslyConnected.has(name) &&
              !disabled &&
              (status === "not-connected" || status === "cached")
            ) {
              await active.refresh(name, BACKGROUND_CONTEXT);
              if (this.adapter !== active) {
                throw new Error(messages("offline"));
              }
            }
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
            const attempt: SignIn = { target: info.authTarget, abort: new AbortController() };
            this.signingIn.set(serverName, attempt);
            this.publish();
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
                await this.finishSignIn(adapter, serverName, attempt);
                return { authorizationUrl: url };
              }
              const send = this.send;
              if (!send) {
                throw new Error(messages("offline"));
              }
              attempt.authorizationUrl = url;
              await send();
              if (send !== this.send || !this.currentSignIn(adapter, serverName, attempt)) {
                throw new Error(messages("signInFailed"));
              }
              // The action returns immediately. Completion belongs to the adapter, not to the tab or the RPC.
              this.finishSignIn(adapter, serverName, attempt).catch((error: unknown) =>
                reportError("MCP sign-in", error),
              );
              return { authorizationUrl: attempt.authorizationUrl };
            } catch (error) {
              if (this.signingIn.get(serverName) === attempt) {
                this.signingIn.delete(serverName);
                attempt.abort.abort();
                this.publish();
              }
              throw error;
            }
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
          await sink.report({ status: this.snapshot(), signInLinks: this.signInLinks() }, ctx);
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
    } catch {
      if (this.currentSignIn(adapter, name, attempt)) {
        this.failed.add(name);
      }
    } finally {
      if (this.signingIn.get(name) === attempt) {
        this.signingIn.delete(name);
        this.publish();
      }
    }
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
    for (const name of this.failed) {
      if (!servers.some((server) => server.name === name && server.status === "needs-auth")) {
        this.failed.delete(name);
      }
    }
    return {
      kind: "ready",
      updatedAt: Date.now(),
      totalTools,
      connectedCount,
      servers: servers.map(({ name, status, toolCount, resourceCount }) => {
        const info = serverInfo(adapter, name);
        const entry: ServerSnapshot = {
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
          entry.error = messages("signInFailed");
        }
        return entry;
      }),
    };
  }
}
