import { AsyncLocalStorage } from "node:async_hooks";
import type {
  AuthProvider,
  FetchLike,
  OAuthClientProvider,
  Transport,
} from "@modelcontextprotocol/client";
import type * as ConnectionRuntime from "./connection-runtime.ts";
import type { ManagedClient } from "./connection-runtime.ts";
import type { McpOAuthProvider } from "./mcp-oauth-provider.ts";
import { recordOAuthDiscovery, supportsOAuth, type McpOAuthRuntime } from "./mcp-oauth-runtime.ts";
import type * as OAuthRefresh from "./mcp-oauth-refresh.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { getLiteralRecordKeys, isLiteralBearerToken } from "./literal-secrets.ts";
import { isServerDisabled, isNonInteractiveOAuth, type ServerDefinition } from "./types.ts";
import {
  isCommandSecret,
  resolveServerUrl,
  resolveCommandSecretsRecord,
  resolveCommandSecret,
  resolveBearerToken,
} from "./utils.ts";
import type { ConnectionSecrets } from "./connection-secrets.ts";
import type { ConnectionLifecycle } from "./connection-lifecycle.ts";
import { ownOAuthProvider } from "./connection-oauth-ownership.ts";

type HttpConnectionOptions = {
  fetch?: typeof globalThis.fetch | undefined;
  runtime: typeof ConnectionRuntime;
  definition: ServerDefinition;
  serverName: string;
  client: ManagedClient;
  legacySse: boolean;
  implicitOAuth: boolean;
  onAuthChallenge: (error: Error) => void;
  oauthRuntime: McpOAuthRuntime | undefined;
  lifecycle: ConnectionLifecycle;
  secrets: ConnectionSecrets | undefined;
  signal?: AbortSignal | undefined;
};

type InteractiveAuthProvider = AuthProvider &
  Pick<McpOAuthProvider, "redirectUrl" | "clientMetadata">;

async function loadOAuthProvider() {
  const [{ McpOAuthProvider }, { extractOAuthConfig }, refresh] = await Promise.all([
    import("./mcp-oauth-provider.ts"),
    import("./mcp-oauth-discovery.ts"),
    import("./mcp-oauth-refresh.ts"),
  ]);
  return { McpOAuthProvider, extractOAuthConfig, refresh };
}

async function resolveHttpRequestInit({
  definition,
  serverName,
  secrets,
  signal,
}: HttpConnectionOptions): Promise<Pick<RequestInit, "headers"> | undefined> {
  const literalHeaders = getLiteralRecordKeys(definition.headers);
  const hasCommandHeader = Object.entries(definition.headers ?? {}).some(
    ([key, value]) => literalHeaders?.has(key) !== true && isCommandSecret(value),
  );
  const commandBearer =
    definition.auth === "bearer" &&
    !isLiteralBearerToken(definition) &&
    isCommandSecret(definition.bearerToken)
      ? definition.bearerToken
      : undefined;
  const resolveHeaders = (resolutionSignal: AbortSignal | undefined) =>
    resolveCommandSecretsRecord(
      definition.headers,
      (key) => `MCP server "${serverName}" HTTP header "${key}"`,
      resolutionSignal,
      secrets?.resolve,
    );
  let headers: Record<string, string>;
  let authorization: string | undefined;
  if (commandBearer !== undefined) {
    const siblingAbort = new AbortController();
    const resolutionSignal = combineAbortSignals(signal, siblingAbort.signal);
    try {
      [headers, authorization] = await Promise.all([
        resolveHeaders(resolutionSignal).then((resolved) => resolved ?? {}),
        resolveHttpAuthorization(
          { definition, serverName, secrets, signal: resolutionSignal },
          commandBearer,
        ),
      ]);
    } catch (error) {
      siblingAbort.abort(error);
      throw error;
    }
  } else {
    headers = (await resolveHeaders(signal)) ?? {};
    authorization = await resolveHttpAuthorization(
      { definition, serverName, secrets, signal },
      undefined,
      !hasExplicitAuthorizationHeader(headers),
    );
  }
  applyAuthorizationHeader(headers, authorization);
  return validateHeaders(
    headers,
    serverName,
    secrets,
    hasCommandHeader || commandBearer !== undefined,
  );
}

export function hasExplicitAuthorizationHeader(headers: Record<string, string> = {}): boolean {
  return Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() === "authorization" && value.trim() !== "",
  );
}

function applyAuthorizationHeader(
  headers: Record<string, string>,
  authorization: string | undefined,
): void {
  const matching = Object.keys(headers).filter((key) => key.toLowerCase() === "authorization");
  const keep =
    authorization === undefined
      ? (matching.findLast((key) => (headers[key] ?? "").trim() !== "") ?? matching.at(-1))
      : undefined;
  for (const key of matching) {
    if (key !== keep) {
      delete headers[key];
    }
  }
  if (authorization !== undefined) {
    headers.Authorization = authorization;
  }
}

function validateHeaders(
  headers: Record<string, string>,
  serverName: string,
  secrets: ConnectionSecrets | undefined,
  hasCommands: boolean,
): Pick<RequestInit, "headers"> | undefined {
  if (hasCommands) {
    try {
      // Native Headers validates command output without exposing its contents.
      const validated = new Headers(headers);
      return Object.keys(headers).length > 0 ? { headers: validated } : undefined;
    } catch {
      secrets?.invalidate();
      throw new Error(
        `Failed to resolve MCP server "${serverName}" HTTP command secret: command returned an invalid header value`,
      );
    }
  }
  return Object.keys(headers).length > 0 ? { headers } : undefined;
}

async function resolveHttpAuthorization(
  {
    definition,
    serverName,
    secrets,
    signal,
  }: Pick<HttpConnectionOptions, "definition" | "serverName" | "secrets" | "signal">,
  commandBearer: string | undefined,
  requireBearerEnv = false,
): Promise<string | undefined> {
  if (definition.auth !== "bearer") {
    return undefined;
  }
  const token =
    commandBearer !== undefined
      ? await (secrets?.resolve ?? resolveCommandSecret)(
          commandBearer,
          `MCP server "${serverName}" HTTP bearer token`,
          signal,
        )
      : resolveBearerToken(definition, { requireEnv: requireBearerEnv });
  return token !== undefined && token.length > 0 ? `Bearer ${token}` : undefined;
}

function extractBearerToken(
  input: Parameters<FetchLike>[0],
  init: RequestInit | undefined,
): string | undefined {
  const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (headers === undefined) {
    return undefined;
  }
  const authorization = new Headers(headers).get("authorization");
  if (authorization === null || !/^Bearer\s+/i.test(authorization)) {
    return undefined;
  }
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  return token.length > 0 ? token : undefined;
}

function isRequestMessage(message: Parameters<Transport["send"]>[0]): boolean {
  const messages = Array.isArray(message) ? message : [message];
  return messages.some((item) => "method" in item && "id" in item);
}

// Share retry storage so reconnects don't accumulate enabled async-hooks instances.
const authRetry = new AsyncLocalStorage<{
  owner: HttpConnection;
  recordScopeChallenge?: (() => void) | undefined;
}>();

class HttpConnection {
  private readonly generation: number;
  private readonly serverUrl: string;
  private issuer: string | undefined;
  private lastResourceMetadataUrl: URL | undefined;
  private readonly responseTokens = new WeakMap<Response, string>();
  private transportClosed = false;
  private readonly transport: Transport;
  private readonly provider: McpOAuthProvider | undefined;

  private readonly options: HttpConnectionOptions;

  constructor(
    options: HttpConnectionOptions,
    initialRequestInit: Pick<RequestInit, "headers"> | undefined,
    oauth: Awaited<ReturnType<typeof loadOAuthProvider>> | undefined,
  ) {
    this.options = options;
    this.generation = options.lifecycle.closeGenerations.get(options.serverName) ?? 0;
    // The caller's validated HTTP branch establishes the URL.
    this.serverUrl = resolveServerUrl(options.definition) ?? "";
    const { runtime, definition, client, legacySse } = this.options;
    const requestInit = initialRequestInit;
    const { provider, transportAuth } = this.createAuth(oauth);
    this.provider = provider;
    client.oauthProvider = provider;
    const transportOptions = {
      ...(requestInit !== undefined ? { requestInit } : {}),
      ...(transportAuth !== undefined ? { authProvider: transportAuth } : {}),
      skipIssuerMetadataValidation:
        definition.oauth !== false && definition.oauth?.skipIssuerMetadataValidation === true,
      fetch: this.createFetch(provider, true),
    };
    const url = new URL(this.serverUrl);
    if (legacySse) {
      // oxlint-disable-next-line typescript/no-deprecated -- QX-024: retain the native legacy SSE fallback.
      this.transport = new runtime.SSEClientTransport(url, transportOptions);
    } else {
      this.transport = new runtime.StreamableHTTPClientTransport(url, {
        ...transportOptions,
        reconnectionScheduler: (reconnect, delay) => {
          const timer = setTimeout(() => {
            if (!this.transportClosed) {
              if (provider) {
                authRetry.run({ owner: this }, reconnect);
              } else {
                reconnect();
              }
            }
          }, delay);
          timer.unref();
          return () => clearTimeout(timer);
        },
        ...(supportsOAuth(definition) && !isNonInteractiveOAuth(definition.oauth)
          ? { onInsufficientScope: "throw" as const }
          : {}),
      });
    }
  }

  private active(): boolean {
    const { lifecycle, oauthRuntime, serverName } = this.options;
    return (
      !lifecycle.stopped &&
      lifecycle.runtimeSignal?.aborted !== true &&
      oauthRuntime?.signal.aborted !== true &&
      (lifecycle.closeGenerations.get(serverName) ?? 0) === this.generation
    );
  }

  private createAuth(oauth: Awaited<ReturnType<typeof loadOAuthProvider>> | undefined) {
    if (!oauth) {
      return { provider: undefined, transportAuth: undefined };
    }
    const { runtime, definition, serverName } = this.options;
    const provider = new oauth.McpOAuthProvider({
      serverName,
      serverUrl: this.serverUrl,
      config: oauth.extractOAuthConfig(definition),
      callbacks: {
        onRedirect: async () => {
          // startAuth captures the URL; connection setup must not prompt or log it.
        },
        onDiscoveryState: (state) => {
          const issuer = state.authorizationServerMetadata?.issuer ?? state.authorizationServerUrl;
          this.issuer = issuer === "" ? undefined : issuer;
          if (state.resourceMetadataUrl !== undefined && state.resourceMetadataUrl !== "") {
            try {
              this.lastResourceMetadataUrl = new URL(state.resourceMetadataUrl);
            } catch {
              // Ignore malformed cached metadata URLs.
            }
          }
          // Without an OAuth runtime this connection keeps no OAuth bookkeeping;
          // hosts that enable OAuth always attach one before connecting.
          if (
            this.active() &&
            this.options.oauthRuntime !== undefined &&
            this.issuer !== undefined &&
            this.issuer.length > 0
          ) {
            runtime.bindOAuthRequestIssuer(
              {
                serverName,
                serverUrl: this.serverUrl,
                runtime: this.options.oauthRuntime,
              },
              this.issuer,
            );
          }
        },
      },
      runtimeSignal: this.options.oauthRuntime?.signal,
      fetch: this.options.fetch,
    });
    return { provider, transportAuth: this.transportAuth(provider, oauth.refresh) };
  }

  private getAuthRetry() {
    const store = authRetry.getStore();
    return store?.owner === this ? store : undefined;
  }

  private finishAuthRetry(response: Response): void {
    const retry = this.getAuthRetry();
    if (!retry?.recordScopeChallenge) {
      return;
    }
    // The SDK may follow an in-origin redirect before seeing the retry's final response.
    if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
      return;
    }
    const record = retry.recordScopeChallenge;
    retry.recordScopeChallenge = undefined;
    if (response.status === 401) {
      record();
    }
  }

  private createFetch(provider: McpOAuthProvider | undefined, observeAuthRetry = false): FetchLike {
    const { client, runtime } = this.options;
    return (input, init) =>
      client.ownNative(async () => {
        if (this.transportClosed) {
          throw new Error("MCP transport is closed");
        }
        const bearerToken = provider ? extractBearerToken(input, init) : undefined;
        const response = await runtime.trackToolTransportFailure(
          input,
          provider
            ? {
                ...init,
                signal: init?.signal
                  ? AbortSignal.any([init.signal, provider.lifetimeSignal])
                  : provider.signal,
              }
            : init,
          this.options.fetch,
        );
        this.options.secrets?.observeResponse(response);
        if (bearerToken !== undefined) {
          this.responseTokens.set(response, bearerToken);
        }
        if (observeAuthRetry) {
          this.finishAuthRetry(response);
        }
        // Fetch resolves at headers. Keep actual auth/discovery body reads owned,
        // without treating the idle SSE stream as a perpetual request.
        for (const method of ["text", "json"] as const) {
          const read = response[method].bind(response);
          response[method] = () => client.ownNative(read);
        }
        return response;
      });
  }

  private runAuthRefresh(
    provider: McpOAuthProvider,
    owned: OAuthClientProvider,
    params: {
      serverUrl: URL;
      fetchFn: FetchLike;
      resourceMetadataUrl?: URL | undefined;
      scope?: string | undefined;
    },
    refreshSignal: AbortSignal,
  ): Promise<"AUTHORIZED" | "REDIRECT"> {
    const { definition, runtime } = this.options;
    return provider.runWithIsolatedSignal(refreshSignal, () =>
      runtime.auth(owned, {
        serverUrl: params.serverUrl,
        fetchFn: params.fetchFn,
        ...(params.resourceMetadataUrl !== undefined
          ? { resourceMetadataUrl: params.resourceMetadataUrl }
          : {}),
        ...(params.scope !== undefined ? { scope: params.scope } : {}),
        skipIssuerMetadataValidation:
          definition.oauth !== false && definition.oauth?.skipIssuerMetadataValidation === true,
      }),
    );
  }

  private async refreshProactively(
    provider: McpOAuthProvider,
    owned: OAuthClientProvider,
    currentAccessToken: string,
    refresh: typeof OAuthRefresh,
  ): Promise<void> {
    const { serverName, runtime } = this.options;
    const identity = { serverName, serverUrl: this.serverUrl };
    const fetchFn = this.createFetch(provider);
    try {
      await refresh.coordinateOAuthRefresh({
        identity,
        provider,
        rejectedAccessToken: currentAccessToken,
        proactive: true,
        signal: provider.signal,
        runtimeSignal: this.options.oauthRuntime?.signal ?? this.options.lifecycle.runtimeSignal,
        isUnauthorizedError: (error) => error instanceof runtime.UnauthorizedError,
        runRefresh: (refreshSignal) =>
          this.runAuthRefresh(
            provider,
            owned,
            {
              serverUrl: new URL(this.serverUrl),
              fetchFn,
              resourceMetadataUrl: this.lastResourceMetadataUrl,
            },
            refreshSignal,
          ),
      });
    } catch (error) {
      if (isAbortError(error, provider.signal)) {
        throw error;
      }
      // Fall back to sending the current token so any server 401 supplies WWW-Authenticate metadata.
      refresh.recordProactiveRefreshOutcome(identity, "failed");
    }
  }

  private transportAuth(
    provider: McpOAuthProvider,
    refresh: typeof OAuthRefresh,
  ): InteractiveAuthProvider | OAuthClientProvider {
    const { client, definition, runtime, serverName, oauthRuntime } = this.options;
    const owned = ownOAuthProvider(client, provider, serverName);
    if (isNonInteractiveOAuth(definition.oauth)) {
      return owned;
    }
    const identity = { serverName, serverUrl: this.serverUrl };
    // Own the entire native 401 auth promise, including PKCE between provider calls.
    // Noninteractive transports keep the native OAuthClientProvider 403 policy.
    return {
      get redirectUrl() {
        return provider.redirectUrl;
      },
      get clientMetadata() {
        return owned.clientMetadata;
      },
      token: () =>
        client.ownNative(async () => {
          const current = await owned.tokens();
          if (!current) {
            return;
          }
          if (refresh.shouldAttemptProactiveRefresh(identity, current)) {
            await this.refreshProactively(provider, owned, current.access_token, refresh);
            return (await owned.tokens())?.access_token;
          }
          return current.access_token;
        }),
      onUnauthorized: (context) =>
        client.ownNative(async () => {
          const { resourceMetadataUrl, scope } = runtime.extractWWWAuthenticateParams(
            context.response,
          );
          const hasScope = scope !== undefined && scope !== "";
          if (resourceMetadataUrl) {
            this.lastResourceMetadataUrl = resourceMetadataUrl;
          }
          const binding =
            oauthRuntime === undefined
              ? undefined
              : { serverName, serverUrl: this.serverUrl, runtime: oauthRuntime };
          const recordScopeChallenge = () => {
            if (binding && this.active() && hasScope) {
              runtime.recordOAuthChallenge(
                binding,
                new runtime.InsufficientScopeError({
                  requiredScope: scope,
                  ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
                }),
              );
            }
          };
          if (binding && this.active()) {
            recordOAuthDiscovery(binding, {
              ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
              ...(hasScope ? { scope } : {}),
            });
          }
          const rejectedAccessToken = this.responseTokens.get(context.response);
          provider.invalidateTokenCache();
          let result: Awaited<ReturnType<typeof refresh.coordinateOAuthRefresh>>;
          try {
            result = await refresh.coordinateOAuthRefresh({
              identity,
              provider,
              rejectedAccessToken,
              signal: provider.signal,
              runtimeSignal: oauthRuntime?.signal ?? this.options.lifecycle.runtimeSignal,
              isUnauthorizedError: (error) => error instanceof runtime.UnauthorizedError,
              runRefresh: (refreshSignal) =>
                this.runAuthRefresh(
                  provider,
                  owned,
                  {
                    serverUrl: context.serverUrl,
                    fetchFn: this.createFetch(provider),
                    resourceMetadataUrl,
                    scope,
                  },
                  refreshSignal,
                ),
            });
          } catch (error) {
            if (!isAbortError(error, provider.signal)) {
              recordScopeChallenge();
            }
            throw error;
          }
          if (result !== "AUTHORIZED") {
            recordScopeChallenge();
            throw new runtime.UnauthorizedError();
          }
          const retry = this.getAuthRetry();
          if (retry && hasScope) {
            retry.recordScopeChallenge = recordScopeChallenge;
          }
        }),
    };
  }

  private observeChallenge(): void {
    const { definition, runtime, serverName, oauthRuntime, onAuthChallenge } = this.options;
    if (!supportsOAuth(definition)) {
      return;
    }
    const previous = this.transport.onerror;
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- QX-010: native Transport exposes a callback, not EventTarget.
    this.transport.onerror = (error) => {
      previous?.(error);
      if (
        !this.active() ||
        isServerDisabled(definition) ||
        !supportsOAuth(definition) ||
        !runtime.isOAuthChallenge(error) ||
        oauthRuntime === undefined
      ) {
        return;
      }
      runtime.recordOAuthChallenge(
        {
          serverName,
          serverUrl: this.serverUrl,
          runtime: oauthRuntime,
        },
        error,
      );
      this.bindChallengeIssuer();
      onAuthChallenge(error);
    };
  }

  private bindChallengeIssuer(): void {
    const { runtime, serverName, oauthRuntime } = this.options;
    if (oauthRuntime !== undefined && this.issuer !== undefined && this.issuer.length > 0) {
      const request = runtime.getOAuthRequest(serverName, this.serverUrl, oauthRuntime);
      if (request && (request.issuer === undefined || request.issuer.length === 0)) {
        request.issuer = this.issuer;
      }
    }
  }

  create(): { transport: Transport; oauthProvider: boolean } {
    const { transport, provider } = this;
    const { client, runtime } = this.options;
    // First layer of transport-callback patching; the fixed order is http (here) →
    // tool-transport → mcp-trace → connection-handshake. Every wrapper must call the
    // previous handler, and none are ever restored; the SDK chains what it finds at connect.
    if (provider && this.options.legacySse) {
      const start = transport.start.bind(transport);
      transport.start = () => authRetry.run({ owner: this }, start);
    }
    const send = transport.send.bind(transport);
    transport.send = (message, sendOptions) => {
      let operationSignal: AbortSignal | undefined;
      if (isRequestMessage(message) && sendOptions?.requestSignal === undefined) {
        operationSignal = provider ? provider.signal : client.currentOperationSignal();
      }
      const options =
        operationSignal === undefined
          ? sendOptions
          : { ...sendOptions, requestSignal: operationSignal };
      if (!provider) {
        return send(message, options);
      }
      try {
        // Check the provider lifetime before entering this send's retry context.
        return provider.runWithSignal(sendOptions?.requestSignal, () =>
          authRetry.run({ owner: this }, send, message, options),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const close = transport.close.bind(transport);
    transport.close = () => {
      this.transportClosed = true;
      provider?.deactivate();
      return close();
    };
    this.observeChallenge();
    runtime.trackToolTransport(transport, true);
    return { transport, oauthProvider: provider !== undefined };
  }
}

export async function createHttpConnection(options: HttpConnectionOptions): Promise<{
  transport: Transport;
  oauthProvider: boolean;
}> {
  const requestInit = await resolveHttpRequestInit(options);
  const { definition, implicitOAuth } = options;
  const oauth =
    supportsOAuth(definition) && (definition.auth === "oauth" || implicitOAuth)
      ? await loadOAuthProvider()
      : undefined;
  options.signal?.throwIfAborted();
  return new HttpConnection(options, requestInit, oauth).create();
}
