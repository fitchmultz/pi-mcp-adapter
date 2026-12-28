import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { writeTerminalError } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";

export const INIT_WAIT_TIMEOUT_MS = 30_000;
/** Fast-return window for background eager discovery; slow work stays owned by the session. */
export const STARTUP_FAST_RETURN_MS = 1000;
export const INIT_WAIT_TIMED_OUT = Symbol("init-wait-timed-out");

export async function waitForInitialization<T>(
  promise: Promise<T>,
  timeoutMs = INIT_WAIT_TIMEOUT_MS,
): Promise<T | typeof INIT_WAIT_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof INIT_WAIT_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(INIT_WAIT_TIMED_OUT), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface McpRuntimeOwner {
  readonly signal: AbortSignal;
  isActive: () => boolean;
  addCleanup: (cleanup: () => void | Promise<void>) => void;
  track: (promise: Promise<unknown>) => void;
  stop: (reason?: string) => Promise<void>;
  throwIfInactive: () => void;
  runCallback: <T>(kind: "beforeExecute" | "onToolCall", run: () => Promise<T>) => Promise<T>;
}

export function createMcpRuntimeOwner(): McpRuntimeOwner {
  const controller = new AbortController();
  const cleanups: Array<() => void | Promise<void>> = [];
  const tracked = new Set<Promise<unknown>>();
  let stopPromise: Promise<void> | undefined;
  // These two host hooks can outlive abortable() at their call sites. Count their underlying
  // promises through settlement, without cancelling, serializing, or replaying callback work.
  const callbacks = { beforeExecute: 0, onToolCall: 0 };
  const pendingCallback = () => {
    if (callbacks.beforeExecute > 0) {
      return "MCP beforeExecute callback is pending";
    }
    if (callbacks.onToolCall > 0) {
      return "MCP onToolCall callback is pending";
    }
    return;
  };

  const reportCleanupFailure = (error: unknown, late: boolean) => {
    writeTerminalError(
      `MCP: ${late ? "late " : ""}runtime cleanup failed: ${formatTerminalError(error)}`,
    );
  };

  return {
    signal: controller.signal,
    runCallback: async (kind, run) => {
      // Invocation/cancellation policy stays at the call site. In particular, an accepted
      // tool's outcome callback may still need to persist its result during shutdown.
      callbacks[kind]++;
      try {
        return await run();
      } finally {
        callbacks[kind]--;
      }
    },
    isActive: () => !controller.signal.aborted,
    addCleanup: (cleanup) => {
      if (controller.signal.aborted) {
        Promise.resolve()
          .then(cleanup)
          .catch((error: unknown) => reportCleanupFailure(error, true));
        return;
      }
      cleanups.push(cleanup);
    },
    track: (promise) => {
      if (!controller.signal.aborted) {
        tracked.add(promise);
        const release = () => {
          tracked.delete(promise);
        };
        promise.then(release, release).catch(() => undefined);
      }
    },
    stop: (reason = "MCP extension runtime stopped") => {
      if (stopPromise) {
        return stopPromise;
      }
      controller.abort(new Error(reason));
      const pendingCleanups = cleanups
        .splice(0)
        .reverse()
        .map((cleanup) => Promise.resolve().then(cleanup));
      const pendingTracked = [...tracked].map((promise) =>
        promise.then(
          () => undefined,
          () => undefined,
        ),
      );
      tracked.clear();
      stopPromise = Promise.allSettled([...pendingCleanups, ...pendingTracked]).then((results) => {
        const failures: unknown[] = results.flatMap((result): unknown[] =>
          result.status === "rejected" ? [result.reason] : [],
        );
        const callback = pendingCallback();
        if (callback !== undefined) {
          failures.push(new Error(callback));
        }
        if (failures.length > 0) {
          const aggregate = new AggregateError(failures, "MCP runtime cleanup failed");
          writeTerminalError(`MCP: runtime cleanup failed: ${formatTerminalError(aggregate)}`);
          throw aggregate;
        }
        return;
      });
      return stopPromise;
    },
    throwIfInactive: () => {
      controller.signal.throwIfAborted();
    },
  };
}

export function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) {
    return undefined;
  }
  if (active.length === 1) {
    return active[0];
  }
  return AbortSignal.any(active);
}

/** Fence session-bound UI calls after the owning extension runtime stops. */
export function createOwnedUi(ui: ExtensionUIContext, owner: McpRuntimeOwner): ExtensionUIContext {
  const proxies = new WeakMap<object, object>();
  const handler: ProxyHandler<object> = {
    get(target, property) {
      if (!owner.isActive()) {
        return;
      }
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member === "function") {
        return (...args: unknown[]): unknown => {
          if (!owner.isActive()) {
            return;
          }
          return Reflect.apply(member, target, args);
        };
      }
      return owner.isActive() ? wrap(member) : undefined;
    },
  };
  const wrap = (value: unknown): unknown => {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") {
      return value;
    }
    const existing = proxies.get(value);
    if (existing) {
      return existing;
    }
    const proxy = new Proxy(value, handler);
    proxies.set(value, proxy);
    return proxy;
  };
  const owned = new Proxy<ExtensionUIContext>(ui, handler);
  proxies.set(ui, owned);
  return owned;
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.message === "MCP extension runtime stopped")
  );
}

export function isSessionCancellation(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "session_restart" ||
      error.message === "MCP extension session restarted" ||
      error.message === "MCP request aborted")
  );
}
