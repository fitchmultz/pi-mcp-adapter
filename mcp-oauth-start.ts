import {
  auth as runSdkAuth,
  UnauthorizedError,
  computeScopeUnion,
  isStrictScopeSuperset,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import { McpOAuthProvider } from "./mcp-oauth-provider.ts";
import type { McpOAuthConfig } from "./mcp-oauth-config.ts";
import {
  ensureCallbackServer,
  OAUTH_CALLBACK_TIMEOUT_MESSAGE,
  releaseCallbackServer,
} from "./mcp-callback-server.ts";
import {
  getAuthForUrl,
  clearClientInfo,
  clearTokens,
  clearCodeVerifier,
  clearOAuthState,
  type AuthEntry,
} from "./mcp-auth.ts";
import { isServerDisabled, isNonInteractiveOAuth, type ServerEntry } from "./types.ts";
import { writeTerminalError } from "./logger.ts";
import { formatTerminalError } from "./utils.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import {
  clearPendingAuth,
  getPendingAuthKey,
  getRuntimeState,
  oauthCleanupFailure,
  useRuntime,
  type AuthDiscovery,
  type AuthenticateOptions,
  type CallbackIssuer,
  type McpOAuthRuntime,
  type PendingAuth,
  type OAuthRequest,
  type PendingAuthStart,
} from "./mcp-oauth-runtime.ts";
import { getOAuthRequest, bindOAuthRequestIssuer } from "./mcp-oauth-request.ts";
import {
  applyConfiguredScope,
  challengeDiscovery,
  extractOAuthConfig,
  resolveStartDiscovery,
  parseOAuthCallbackUrl,
  parseOAuthRedirectUri,
} from "./mcp-oauth-discovery.ts";
import { matchesStoredRedirect } from "./mcp-oauth-registration.ts";
import { validateCallbackIssuer } from "./mcp-oauth-response.ts";
import { isDeepStrictEqual } from "node:util";

const MANUAL_AUTH_TIMEOUT_MS = 5 * 60 * 1000;
type StartContext = {
  serverName: string;
  serverUrl: string;
  definition: ServerEntry | undefined;
  config: McpOAuthConfig;
  runtime: McpOAuthRuntime;
  signal: AbortSignal;
  generation: number;
  flowSignal: AbortSignal;
  fetch: typeof globalThis.fetch | undefined;
};

function generateState(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function resetIncompleteRegistration(
  context: StartContext,
  storedAuth?: AuthEntry,
): Promise<void> {
  if (
    context.config.crossAppAccess ||
    !storedAuth?.clientInfo ||
    storedAuth.tokens ||
    (context.config.clientId ?? "") !== ""
  ) {
    return;
  }
  await clearClientInfo({ serverName: context.serverName, serverUrl: context.serverUrl });
  await clearCodeVerifier({ serverName: context.serverName, serverUrl: context.serverUrl });
  await clearOAuthState({ serverName: context.serverName, serverUrl: context.serverUrl });
}

async function startNonInteractive(context: StartContext): Promise<{ authorizationUrl: string }> {
  const { serverName, serverUrl, config, signal } = context;
  const storedAuth = await getAuthForUrl({ serverName, serverUrl });
  await resetIncompleteRegistration(context, storedAuth);
  const authProvider = new McpOAuthProvider({
    serverName,
    serverUrl,
    config,
    callbacks: {
      onRedirect: async () => {
        throw new Error("Browser redirect is not used for noninteractive OAuth flows");
      },
    },
    runtimeSignal: signal,
    fetch: context.fetch,
  });
  try {
    const request = getOAuthRequest(serverName, serverUrl, context.runtime);
    const discovery = applyConfiguredScope(
      await resolveStartDiscovery(serverUrl, context.definition, request, signal, context.fetch),
      config,
    );
    throwIfAborted(signal);
    const result = await abortable(
      authProvider.runWithSignal(signal, () =>
        runSdkAuth(authProvider, { serverUrl, ...discovery, fetchFn: authProvider.fetch }),
      ),
      signal,
    );
    throwIfAborted(signal);
    if (result !== "AUTHORIZED") {
      throw new UnauthorizedError("Failed to authorize");
    }
    return { authorizationUrl: "" };
  } finally {
    authProvider.deactivate();
  }
}

function issuerBinding(context: StartContext) {
  const callbackIssuer: CallbackIssuer = {};
  return {
    callbackIssuer,
    validate: (response: { iss?: string; error?: string }): void =>
      validateCallbackIssuer(context.serverName, callbackIssuer, response),
    onDiscoveryState: (state: OAuthDiscoveryState): void => {
      callbackIssuer.expectedIssuer = state.authorizationServerMetadata?.issuer;
      callbackIssuer.fallbackIssuer = state.authorizationServerUrl;
      callbackIssuer.issParameterSupported =
        state.authorizationServerMetadata?.authorization_response_iss_parameter_supported === true;
      bindOAuthRequestIssuer(
        {
          serverName: context.serverName,
          serverUrl: context.serverUrl,
          runtime: context.runtime,
        },
        callbackIssuer.expectedIssuer ?? state.authorizationServerUrl,
      );
    },
  };
}
type IssuerBinding = ReturnType<typeof issuerBinding>;

type ConfiguredCallback = {
  readonly port: number | undefined;
  readonly callbackHost: string;
  readonly callbackPath: string;
};

function configuredCallback(config: McpOAuthConfig): ConfiguredCallback | undefined {
  if (config.redirectUri !== undefined) {
    return parseOAuthRedirectUri(config.redirectUri);
  }
  if (config.nativeCallbackUrl !== undefined) {
    return parseOAuthCallbackUrl(config.nativeCallbackUrl);
  }
  return undefined;
}

async function reserveCallback(
  context: StartContext,
  oauthState: string,
  binding: IssuerBinding,
  redirectCallback: ConfiguredCallback | undefined,
): Promise<void> {
  const { config, serverName, serverUrl, signal } = context;
  try {
    await ensureCallbackServer({
      strictPort: (config.clientId ?? "") !== "" || redirectCallback?.port !== undefined,
      oauthState,
      reserveState: true,
      validate: binding.validate,
      ...(redirectCallback
        ? {
            ...(redirectCallback.port !== undefined ? { port: redirectCallback.port } : {}),
            callbackHost: redirectCallback.callbackHost,
            callbackPath: redirectCallback.callbackPath,
          }
        : {}),
    });
    throwIfAborted(signal);
  } catch (error) {
    releaseCallbackServer(oauthState);
    try {
      await clearOAuthState({ serverName, serverUrl });
    } catch (cleanupError) {
      throw oauthCleanupFailure(error, cleanupError, "startup");
    }
    throw error;
  }
}

function createInteractiveFlow(
  context: StartContext,
  binding: IssuerBinding,
  request: OAuthRequest | undefined,
  initial: { discovery: AuthDiscovery; oauthState: string },
) {
  let discovery = initial.discovery;
  let capturedUrl: URL | undefined;
  const flowConfig = {
    ...context.config,
    ...(request?.challenge && (discovery.scope ?? "") !== "" ? { scope: discovery.scope } : {}),
  };
  const authProvider = new McpOAuthProvider({
    serverName: context.serverName,
    serverUrl: context.serverUrl,
    config: flowConfig,
    callbacks: {
      onRedirect: (url) => {
        capturedUrl = url;
        const requestedScope = url.searchParams.get("scope") ?? undefined;
        if (requestedScope !== undefined && requestedScope !== "") {
          discovery = { ...discovery, scope: requestedScope };
          if (request?.challenge) {
            flowConfig.scope = requestedScope;
          }
        }
        const current = getOAuthRequest(context.serverName, context.serverUrl, context.runtime);
        const scope = computeScopeUnion(current?.requestedScope, requestedScope);
        if (current && scope !== undefined && scope !== "") {
          current.requestedScope = scope;
        }
      },
      onDiscoveryState: binding.onDiscoveryState,
    },
    runtimeSignal: context.flowSignal,
    fetch: context.fetch,
    initialState: initial.oauthState,
  });
  return {
    authProvider,
    get discovery() {
      return discovery;
    },
    get capturedUrl() {
      return capturedUrl;
    },
  };
}
type InteractiveFlow = ReturnType<typeof createInteractiveFlow>;

async function recoverRedirectRegistration(
  context: StartContext,
  storedAuth: AuthEntry | undefined,
  redirectUrl: string | undefined,
): Promise<void> {
  if (!storedAuth?.clientInfo || (context.config.clientId ?? "") !== "") {
    return;
  }
  if (!storedAuth.tokens) {
    await resetIncompleteRegistration(context, storedAuth);
    return;
  }
  if (matchesStoredRedirect(storedAuth.clientInfo, redirectUrl ?? "")) {
    return;
  }
  await clearClientInfo({ serverName: context.serverName, serverUrl: context.serverUrl });
  await clearTokens({ serverName: context.serverName, serverUrl: context.serverUrl });
  await clearCodeVerifier({ serverName: context.serverName, serverUrl: context.serverUrl });
  await clearOAuthState({ serverName: context.serverName, serverUrl: context.serverUrl });
}

async function authorizeInteractive(
  context: StartContext,
  flow: InteractiveFlow,
  request: OAuthRequest | undefined,
  storedAuth: AuthEntry | undefined,
): Promise<boolean> {
  const result = await abortable(
    flow.authProvider.runWithSignal(context.signal, () =>
      runSdkAuth(flow.authProvider, {
        serverUrl: context.serverUrl,
        fetchFn: flow.authProvider.fetch,
        ...flow.discovery,
        ...(request?.challenge
          ? {
              forceReauthorization: isStrictScopeSuperset(
                flow.discovery.scope,
                storedAuth?.tokens?.scope,
              ),
            }
          : {}),
      }),
    ),
    context.signal,
  );
  throwIfAborted(context.signal);
  return result === "AUTHORIZED";
}

async function startInteractive(
  context: StartContext,
  request: OAuthRequest | undefined,
): Promise<{ authorizationUrl: string }> {
  const requestedConfig = context.config;
  const oauthState = generateState();
  const binding = issuerBinding(context);
  // The provider snapshots its redirect URI, so reserve the receiver first.
  const registering = getRuntimeState(context.runtime).externalCallback?.register({
    serverName: context.serverName,
    serverUrl: context.serverUrl,
    expectedState: oauthState,
    signal: context.signal,
  });
  const registration =
    registering &&
    (await abortable(registering, context.signal).catch((error: unknown) => {
      // Only a rejected wait relinquishes ownership. Once handed off, the flow owns disposal.
      if (context.signal.aborted) {
        void registering
          .then(
            (late) => late?.dispose(),
            () => undefined,
          )
          .catch((failure: unknown) => {
            writeTerminalError(
              `MCP Auth: Late callback cleanup failed: ${formatTerminalError(failure)}`,
            );
          });
      }
      throw error;
    }));
  if (!registration) {
    throwIfAborted(context.signal);
    await reserveCallback(context, oauthState, binding, configuredCallback(context.config));
  }
  let published = false;
  let authProvider: McpOAuthProvider | undefined;
  try {
    throwIfAborted(context.signal);
    if (registration) {
      context.config = { ...context.config, redirectUri: registration.redirectUrl };
    }
    const storedAuth = await getAuthForUrl({
      serverName: context.serverName,
      serverUrl: context.serverUrl,
    });
    const discovery = challengeDiscovery(
      applyConfiguredScope(
        await resolveStartDiscovery(
          context.serverUrl,
          context.definition,
          request,
          context.signal,
          context.fetch,
        ),
        context.config,
      ),
      request,
      storedAuth,
    );
    throwIfAborted(context.signal);
    const flow = createInteractiveFlow(context, binding, request, { discovery, oauthState });
    authProvider = flow.authProvider;
    await recoverRedirectRegistration(context, storedAuth, authProvider.redirectUrl);
    throwIfAborted(context.signal);
    if (await authorizeInteractive(context, flow, request, storedAuth)) {
      authProvider.deactivate();
      releaseCallbackServer(oauthState);
      await clearOAuthState({ serverName: context.serverName, serverUrl: context.serverUrl });
      return { authorizationUrl: "" };
    }
    if (!flow.capturedUrl) {
      throw new UnauthorizedError("OAuth authorization URL was not provided");
    }
    const authorizationUrl = flow.capturedUrl.toString();
    await setPendingAuth(
      context,
      {
        serverName: context.serverName,
        authProvider,
        serverUrl: context.serverUrl,
        oauthConfig: requestedConfig,
        authorizationUrl,
        discovery: flow.discovery,
        callbackIssuer: { ...binding.callbackIssuer },
        ...(registration ? { registration } : {}),
        ...(request ? { request } : {}),
      },
      oauthState,
    );
    published = true;
    return { authorizationUrl };
  } catch (error) {
    authProvider?.deactivate();
    try {
      await clearPendingAuth(context.runtime, context, oauthState);
    } catch (cleanupError) {
      throw oauthCleanupFailure(error, cleanupError, "startup");
    }
    throw error;
  } finally {
    if (!published) {
      registration?.dispose();
    }
  }
}

/** Start native OAuth, reserving a browser callback only for interactive flows. */
export async function startAuth(
  serverName: string,
  serverUrl: string,
  definition: ServerEntry | undefined,
  options: AuthenticateOptions,
): Promise<{ authorizationUrl: string }> {
  if (isServerDisabled(definition)) {
    throw new Error(`MCP server "${serverName}" is disabled`);
  }
  const runtime = useRuntime(options.runtime);
  const state = getRuntimeState(runtime);
  const config = definition ? extractOAuthConfig(definition) : {};
  const key = getPendingAuthKey(serverName);
  const previous = state.pendingStarts.get(key);
  const request = getOAuthRequest(serverName, serverUrl, runtime);
  const requiredScope = requiredScopeFor(config, request);
  if (
    previous?.serverUrl === serverUrl &&
    isDeepStrictEqual(previous.oauthConfig, config) &&
    scopeRequirementSatisfied(previous.requiredScope, requiredScope)
  ) {
    return abortable(previous.operation, options.signal);
  }
  const controller = new AbortController();
  const flowSignal = combineAbortSignals(runtime.signal, controller.signal) ?? runtime.signal;
  const context: StartContext = {
    serverName,
    serverUrl,
    definition,
    runtime,
    config,
    signal: combineAbortSignals(flowSignal, options.signal) ?? flowSignal,
    flowSignal,
    generation: state.generation,
    fetch: state.fetch,
  };
  previous?.controller.abort(new Error("OAuth flow replaced"));
  const operation = startAuthOnce(context, previous);
  const entry: PendingAuthStart = {
    serverUrl,
    oauthConfig: config,
    requiredScope,
    controller,
    operation,
  };
  state.pendingStarts.set(key, entry);
  try {
    return await operation;
  } finally {
    if (state.pendingStarts.get(key) === entry) {
      state.pendingStarts.delete(key);
    }
  }
}

function scopeRequirementSatisfied(
  scope: string | undefined,
  requiredScope: string | undefined,
): boolean {
  return (
    requiredScope === undefined ||
    requiredScope === "" ||
    !isStrictScopeSuperset(requiredScope, scope)
  );
}

function requiredScopeFor(
  config: McpOAuthConfig,
  request: OAuthRequest | undefined,
): string | undefined {
  return computeScopeUnion(
    config.scope ?? request?.discovered?.scope,
    request?.challenge?.requiredScope,
  );
}

async function startAuthOnce(
  context: StartContext,
  previous: PendingAuthStart | undefined,
): Promise<{ authorizationUrl: string }> {
  if (previous) {
    // Replacement waits for the old start to release its own callback reservation.
    await Promise.allSettled([previous.operation]);
  }
  throwIfAborted(context.signal);
  if (isNonInteractiveOAuth(context.config)) {
    return startNonInteractive(context);
  }
  const request = getOAuthRequest(context.serverName, context.serverUrl, context.runtime);
  const existing = getRuntimeState(context.runtime).pendingAuths.get(
    getPendingAuthKey(context.serverName),
  );
  const requiredScope = requiredScopeFor(context.config, request);
  if (
    existing?.serverUrl === context.serverUrl &&
    existing.oauthConfig !== undefined &&
    isDeepStrictEqual(existing.oauthConfig, context.config) &&
    scopeRequirementSatisfied(existing.discovery.scope, requiredScope)
  ) {
    return { authorizationUrl: existing.authorizationUrl };
  }
  return startInteractive(context, request);
}

async function setPendingAuth(
  context: StartContext,
  pendingAuth: Omit<PendingAuth, "callbackState" | "cleanupTimer">,
  oauthState: string,
): Promise<void> {
  const { runtime, serverName, signal, generation } = context;
  const state = getRuntimeState(runtime);
  const key = getPendingAuthKey(serverName);
  await clearPendingAuth(runtime, state.pendingAuths.get(key) ?? pendingAuth);
  throwIfAborted(signal);
  if (generation !== state.generation) {
    throw new Error("OAuth runtime stopped");
  }
  const cleanupTimer = setTimeout(() => {
    clearPendingAuth(runtime, pendingAuth, oauthState, OAUTH_CALLBACK_TIMEOUT_MESSAGE).catch(
      (error: unknown) => {
        writeTerminalError(
          `MCP Auth: Timed-out flow cleanup failed: ${formatTerminalError(error)}`,
        );
      },
    );
  }, MANUAL_AUTH_TIMEOUT_MS);
  cleanupTimer.unref();
  state.pendingAuths.set(key, { ...pendingAuth, callbackState: oauthState, cleanupTimer });
}
