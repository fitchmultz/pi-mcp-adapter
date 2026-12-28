import { AsyncLocalStorage } from "node:async_hooks";
import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  type CacheableRequestOptions,
  type RequestOptions,
} from "@modelcontextprotocol/client";
import type { McpOAuthProvider } from "./mcp-oauth-provider.ts";
import { toolSnapshotStamp, type ToolCatalogSnapshot } from "./catalog-snapshot.ts";
import { clientOperations, type ClientOperation } from "./client-operations.ts";
import { throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";

const METHOD_NOT_FOUND_CODE: number = ProtocolErrorCode.MethodNotFound;

export function isMethodNotFoundError(error: unknown): boolean {
  return error instanceof ProtocolError && error.code === METHOD_NOT_FOUND_CODE;
}

export function isSdkTransportError(error: unknown): boolean {
  return (
    SdkError.isInstance(error) &&
    (error.code === SdkErrorCode.ConnectionClosed ||
      error.code === SdkErrorCode.NotConnected ||
      error.code === SdkErrorCode.SendFailed)
  );
}

// Track complete SDK operations, including pagination and pre-request cache awaits.
export class ManagedClient extends Client {
  serverName = "";
  oauthProvider: McpOAuthProvider | undefined;
  observeCatalogVersion?: (meta: unknown, source: "list" | "call") => void;
  currentToolsEpoch?: () => number;
  authContext?: () => string | undefined;
  defaultRequestOptions?: () => RequestOptions | undefined;
  readonly listSnapshots = new WeakMap<object, ToolCatalogSnapshot & { epoch: number }>();
  private readonly operationSignals = new AsyncLocalStorage<AbortSignal | undefined>();
  private readonly backgroundAbort = new AbortController();

  abortBackground(): void {
    if (!this.backgroundAbort.signal.aborted) {
      this.backgroundAbort.abort(new Error("MCP connection retired"));
    }
  }

  private listOptions(
    options: CacheableRequestOptions | undefined,
  ): CacheableRequestOptions | undefined {
    const defaults = this.defaultRequestOptions?.();
    const timeout = options?.timeout ?? defaults?.timeout;
    const signal = combineAbortSignals(
      defaults?.signal,
      options?.signal,
      options?.cacheMode === "refresh" ? this.backgroundAbort.signal : undefined,
    );
    if (!defaults && !options && !signal) {
      return undefined;
    }
    return {
      ...defaults,
      ...options,
      ...(timeout !== undefined ? { timeout } : {}),
      ...(signal ? { signal } : {}),
    };
  }

  currentOperationSignal(): AbortSignal | undefined {
    return this.operationSignals.getStore();
  }

  private record(operation: Promise<unknown>, kind: ClientOperation): void {
    let pending = clientOperations.get(this);
    if (!pending) {
      pending = new Map<Promise<unknown>, ClientOperation>();
      clientOperations.set(this, pending);
    }
    pending.set(operation, kind);
    const settled = () => {
      pending.delete(operation);
    };
    void operation.then(settled, settled);
  }

  ownNative<T>(run: () => Promise<T>): Promise<T> {
    const operation = run();
    this.record(operation, "request/refresh");
    return operation;
  }

  ownSend(run: () => Promise<void>): Promise<void> {
    // SDK-generated callback replies also perform HTTP/auth work, without calling callTool().
    const operation = Promise.resolve().then(run);
    this.record(operation, "request/refresh");
    return operation;
  }

  ownCallback<T>(
    kind: "sampling callback" | "elicitation callback",
    run: () => Promise<T>,
  ): Promise<T> {
    // Insert before dispatch. Cancellation/close of the SDK response does not settle this promise.
    const operation = Promise.resolve().then(run);
    this.record(operation, kind);
    return operation;
  }

  private async track<T>(
    start: (signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    lifetime?: (result: T) => Promise<unknown>,
  ): Promise<T> {
    const provider = this.oauthProvider;
    const controller = new AbortController();
    let removeAbortListener: (() => void) | undefined;
    const run = () => {
      // Native legacy cancellation notifications retain their operation's auth context.
      const abort = AsyncLocalStorage.bind(() => controller.abort(signal?.reason));
      if (signal?.aborted === true) {
        abort();
      } else {
        signal?.addEventListener("abort", abort, { once: true });
      }
      removeAbortListener = () => signal?.removeEventListener("abort", abort);
      return start(controller.signal);
    };
    const operation = this.operationSignals.run(controller.signal, () =>
      provider ? provider.runWithSignal(controller.signal, run) : run(),
    );
    // One-shot operations release the caller listener at settlement; subscriptions keep it until closed.
    const release = () => removeAbortListener?.();
    void operation.then(
      (result) => {
        const pending = lifetime?.(result);
        if (pending !== undefined) {
          void pending.then(release, release);
        } else {
          release();
        }
      },
      () => {
        controller.abort();
        release();
      },
    );
    this.record(operation, "request/refresh");
    return operation;
  }

  override callTool(...args: Parameters<Client["callTool"]>): ReturnType<Client["callTool"]> {
    return this.track(async (signal) => {
      const result = await super.callTool(args[0], { ...args[1], ...(signal ? { signal } : {}) });
      this.observeCatalogVersion?.(result._meta, "call");
      return result;
    }, args[1]?.signal);
  }

  override readResource(
    ...args: Parameters<Client["readResource"]>
  ): ReturnType<Client["readResource"]> {
    return this.track(
      (signal) => super.readResource(args[0], { ...args[1], ...(signal ? { signal } : {}) }),
      args[1]?.signal,
    );
  }

  override getPrompt(...args: Parameters<Client["getPrompt"]>): ReturnType<Client["getPrompt"]> {
    return this.track(
      (signal) => super.getPrompt(args[0], { ...args[1], ...(signal ? { signal } : {}) }),
      args[1]?.signal,
    );
  }

  override listTools(...args: Parameters<Client["listTools"]>): ReturnType<Client["listTools"]> {
    const options = this.listOptions(args[1]);
    return this.track(async (signal) => {
      const epoch = this.currentToolsEpoch?.() ?? 0;
      const result = await super.listTools(args[0], { ...options, ...(signal ? { signal } : {}) });
      this.listSnapshots.set(result.tools, {
        epoch,
        result,
        ...toolSnapshotStamp(this.authContext?.()),
      });
      if (epoch === this.currentToolsEpoch?.()) {
        this.observeCatalogVersion?.(result._meta, "list");
      }
      return result;
    }, options?.signal);
  }

  override listResources(
    ...args: Parameters<Client["listResources"]>
  ): ReturnType<Client["listResources"]> {
    const options = this.listOptions(args[1]);
    return this.track(
      (signal) => super.listResources(args[0], { ...options, ...(signal ? { signal } : {}) }),
      options?.signal,
    );
  }

  override listResourceTemplates(
    ...args: Parameters<Client["listResourceTemplates"]>
  ): ReturnType<Client["listResourceTemplates"]> {
    const options = this.listOptions(args[1]);
    return this.track(
      (signal) =>
        super.listResourceTemplates(args[0], { ...options, ...(signal ? { signal } : {}) }),
      options?.signal,
    );
  }

  override listPrompts(
    ...args: Parameters<Client["listPrompts"]>
  ): ReturnType<Client["listPrompts"]> {
    const options = this.listOptions(args[1]);
    return this.track(
      (signal) => super.listPrompts(args[0], { ...options, ...(signal ? { signal } : {}) }),
      options?.signal,
    );
  }

  override complete(...args: Parameters<Client["complete"]>): ReturnType<Client["complete"]> {
    return this.track(
      (signal) => super.complete(args[0], { ...args[1], ...(signal ? { signal } : {}) }),
      args[1]?.signal,
    );
  }

  override setLoggingLevel(
    ...args: Parameters<Client["setLoggingLevel"]>
  ): ReturnType<Client["setLoggingLevel"]> {
    return this.track(
      // oxlint-disable-next-line typescript/no-deprecated -- QX-024: own the supported native logging operation through settlement.
      (signal) => super.setLoggingLevel(args[0], { ...args[1], ...(signal ? { signal } : {}) }),
      args[1]?.signal,
    );
  }

  override listen(...args: Parameters<Client["listen"]>): ReturnType<Client["listen"]> {
    return this.track(
      async (signal) => {
        const subscription = await super.listen(args[0], {
          ...args[1],
          ...(signal ? { signal } : {}),
        });
        this.record(subscription.closed, "subscription");
        return subscription;
      },
      args[1]?.signal,
      (subscription) => subscription.closed,
    );
  }

  override subscribeResource(
    ...args: Parameters<Client["subscribeResource"]>
  ): ReturnType<Client["subscribeResource"]> {
    return this.track(async (signal) => {
      throwIfAborted(signal);
      return super.subscribeResource(args[0], { ...args[1], ...(signal ? { signal } : {}) });
    }, args[1]?.signal);
  }

  override unsubscribeResource(
    ...args: Parameters<Client["unsubscribeResource"]>
  ): ReturnType<Client["unsubscribeResource"]> {
    return this.track(
      (signal) => super.unsubscribeResource(args[0], { ...args[1], ...(signal ? { signal } : {}) }),
      args[1]?.signal,
    );
  }
}

// Shared connection runtime. Transport-specific modules load in their setup paths.
export { ConnectionCatalogs } from "./connection-catalogs.ts";
export {
  SdkHttpError,
  StreamableHTTPClientTransport,
  // oxlint-disable-next-line typescript/no-deprecated -- QX-024: load the supported native SSE constructor with the lazy runtime.
  SSEClientTransport,
  InsufficientScopeError,
  auth,
  extractWWWAuthenticateParams,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
export { UnixSocketClientTransport } from "./unix-socket-transport.ts";
export { trackToolTransport, trackToolTransportFailure } from "./tool-transport.ts";
export {
  isOAuthChallenge,
  recordOAuthChallenge,
  getOAuthRequest,
  bindOAuthRequestIssuer,
} from "./mcp-oauth-request.ts";
export { registerSamplingHandler } from "./sampling-handler.ts";
export { registerElicitationHandler } from "./elicitation-handler.ts";
export { serverStreamResultPatchNotificationSchema } from "./ui-stream-types.ts";
