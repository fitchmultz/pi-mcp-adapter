import type { UrlElicitationRequiredError } from "@modelcontextprotocol/client";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ManagedClient } from "./connection-runtime.ts";
import type { ServerElicitationConfig } from "./elicitation-handler.ts";
import type { ConnectionLifecycle } from "./connection-lifecycle.ts";
import { combineAbortSignals } from "./runtime-owner.ts";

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

type PendingUrlElicitationBatch = {
  readonly token: string;
  readonly acceptedIds: Set<string>;
  readonly earlyCompletedIds: Set<string>;
  pendingId: string | undefined;
};

export class ConnectionUrlElicitation {
  private elicitationConfig: ServerElicitationConfig | undefined;
  private clearGeneration = 0;
  private elicitationConfigVersion = 0;
  private readonly serverElicitationGenerations = new Map<string, number>();
  private readonly acceptedUrlElicitations = new Map<string, Set<string>>();
  private readonly pendingUrlElicitationBatches = new Map<
    string,
    Set<PendingUrlElicitationBatch>
  >();
  private readonly lifecycle: Pick<ConnectionLifecycle, "runtimeSignal">;

  constructor(lifecycle: Pick<ConnectionLifecycle, "runtimeSignal">) {
    this.lifecycle = lifecycle;
  }

  get config(): ServerElicitationConfig | undefined {
    return this.elicitationConfig;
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

  clearServer(name: string): void {
    // close(name) forgets the server's pending browser prompts: a completion notification
    // arriving after close must not claim a live connection.
    this.acceptedUrlElicitations.delete(name);
    this.pendingUrlElicitationBatches.delete(name);
    const nextGen = (this.serverElicitationGenerations.get(name) ?? 0) + 1;
    this.serverElicitationGenerations.set(name, nextGen);
  }

  clear(): void {
    this.clearGeneration += 1;
    this.elicitationConfigVersion += 1;
    this.serverElicitationGenerations.clear();
    this.acceptedUrlElicitations.clear();
    this.pendingUrlElicitationBatches.clear();
    this.elicitationConfig = undefined;
  }

  attach(
    client: ManagedClient,
    serverName: string,
    register: (typeof ConnectionRuntime)["registerElicitationHandler"],
  ): void {
    const config = this.elicitationConfig;
    if (!config) {
      return;
    }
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
}
