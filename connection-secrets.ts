import { hash } from "node:crypto";
import { abortable, throwIfAborted } from "./abort.ts";
import type { ServerDefinition } from "./types.ts";
import { isCommandSecret, resolveCommandSecret } from "./utils.ts";

interface CommandEntry {
  readonly controller: AbortController;
  readonly result: Promise<string>;
  waiters: number;
  settled: boolean;
}

/** One credential context. Discarding the scope also discards late completions. */
export class ConnectionSecrets {
  private readonly commands = new Map<string, CommandEntry>();
  readonly signature: string;

  constructor(signature: string) {
    this.signature = signature;
  }

  observeResponse(response: Response): void {
    if (response.status === 401 || response.status === 403) {
      this.invalidate();
    }
  }

  invalidate(): void {
    for (const entry of this.commands.values()) {
      entry.controller.abort();
    }
    this.commands.clear();
  }

  resolve = async (value: string, context: string, signal?: AbortSignal): Promise<string> => {
    throwIfAborted(signal);
    if (!isCommandSecret(value)) {
      return resolveCommandSecret(value, context, signal);
    }
    let entry = this.commands.get(value);
    if (!entry) {
      const controller = new AbortController();
      const result = resolveCommandSecret(value, context, controller.signal);
      entry = { controller, result, waiters: 0, settled: false };
      this.commands.set(value, entry);
      const pending = entry;
      void result.then(
        () => {
          pending.settled = true;
        },
        () => {
          pending.settled = true;
          if (this.commands.get(value) === pending) {
            this.commands.delete(value);
          }
        },
      );
    }
    entry.waiters++;
    try {
      return await abortable(entry.result, signal);
    } finally {
      entry.waiters--;
      if (
        !entry.settled &&
        entry.waiters === 0 &&
        signal?.aborted === true &&
        this.commands.get(value) === entry
      ) {
        this.commands.delete(value);
        entry.controller.abort(signal.reason);
      }
    }
  };
}

/** Only transport credentials participate. OAuth grant helpers resolve independently. */
export class ConnectionSecretCache {
  private readonly servers = new Map<string, ConnectionSecrets>();

  forServer(
    name: string,
    definition: ServerDefinition,
    cwd?: string,
  ): ConnectionSecrets | undefined {
    if (
      !isCommandSecret(definition.bearerToken) &&
      !Object.values(definition.headers ?? {}).some(isCommandSecret) &&
      !Object.values(definition.env ?? {}).some(isCommandSecret)
    ) {
      this.invalidate(name);
      return undefined;
    }
    // Shell commands inherit the process environment and working directory.
    const signature = hash("sha256", JSON.stringify([definition, cwd, process.cwd(), process.env]));
    const previous = this.servers.get(name);
    if (previous?.signature === signature) {
      return previous;
    }
    previous?.invalidate();
    const scope = new ConnectionSecrets(signature);
    this.servers.set(name, scope);
    return scope;
  }

  invalidate(name: string): void {
    this.servers.get(name)?.invalidate();
    this.servers.delete(name);
  }

  clear(): void {
    for (const scope of this.servers.values()) {
      scope.invalidate();
    }
    this.servers.clear();
  }
}
