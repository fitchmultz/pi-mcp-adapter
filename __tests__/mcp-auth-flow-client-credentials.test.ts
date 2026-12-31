import assert from "node:assert/strict";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import type * as McpClient from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as CallbackServer from "../mcp-callback-server.ts";

const mocks = vi.hoisted(() => ({
  ensureCallbackServer: vi.fn<typeof CallbackServer.ensureCallbackServer>(),
  waitForCallback: vi.fn<typeof CallbackServer.waitForCallback>(),
  cancelPendingCallback: vi.fn<typeof CallbackServer.cancelPendingCallback>(),
  stopCallbackServer: vi.fn<typeof CallbackServer.stopCallbackServer>(),
  releaseCallbackServer: vi.fn<typeof CallbackServer.releaseCallbackServer>(),
  open: vi.fn<(_url: string) => Promise<void>>(),
  sdkAuth: vi.fn<typeof McpClient.auth>(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...(await importOriginal<typeof McpClient>()),
  auth: mocks.sdkAuth,
}));

vi.mock("../mcp-callback-server.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof CallbackServer>()),
  ensureCallbackServer: mocks.ensureCallbackServer,
  waitForCallback: mocks.waitForCallback,
  cancelPendingCallback: mocks.cancelPendingCallback,
  stopCallbackServer: mocks.stopCallbackServer,
  releaseCallbackServer: mocks.releaseCallbackServer,
}));

vi.mock("open", () => ({
  default: mocks.open,
}));

import {
  authenticate,
  completeAuth,
  completeAuthFromInput,
  hasPendingAuth,
  parseAuthorizationRedirectInput,
  startAuth,
} from "../mcp-auth-flow.ts";
import {
  getAuthForUrl,
  getOAuthState,
  saveAuthEntry,
  updateClientInfo,
  updateTokens,
} from "../mcp-auth.ts";
import {
  createAuthFlowTestScope,
  DEFAULT_AUTH_URL,
  DEFAULT_SERVER_URL,
  mockRedirectOnce,
  resetAuthFlowMocks,
} from "./mcp-auth-flow-harness.ts";

const scope = createAuthFlowTestScope();
const CB = "http://localhost:19876/callback";

describe("mcp-auth-flow explicit auth", () => {
  beforeEach(() => {
    resetAuthFlowMocks(mocks);
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(async () => {
    await scope.cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["callback URL query", `${CB}?code=abc123&state=state123`, "state123"],
    ["raw query string", "code=abc123&state=state123", "state123"],
    ["callback URL fragment", `${CB}#code=abc123&state=state123`, "state123"],
    ["raw authorization code", "abc123", undefined],
  ] as const)("parses manual OAuth redirect input (%s)", (_label, input, expectedState) => {
    expect(parseAuthorizationRedirectInput(input, expectedState)).toEqual({ code: "abc123" });
  });

  it("parses manual OAuth error redirects and rejects invalid state", () => {
    expect(
      parseAuthorizationRedirectInput(
        `${CB}?error=access_denied&error_description=Denied&state=state123`,
        "state123",
      ),
    ).toEqual({ error: "access_denied", errorDescription: "Denied" });
    expect(() => parseAuthorizationRedirectInput(`${CB}?code=abc123`, "state123")).toThrow(
      "state missing",
    );
    expect(() =>
      parseAuthorizationRedirectInput(`${CB}?code=abc123&state=wrong`, "state123"),
    ).toThrow("state mismatch");
  });

  it.each([
    `${CB}?code=a&code=b&state=state123`,
    `${CB}?code=a&state=state123&state=other`,
    `${CB}?error=a&error=b&state=state123`,
    `${CB}?error=a&error_description=x&error_description=y&state=state123`,
    `${CB}?code=a&state=state123&iss=https://a.example&iss=https://b.example`,
    `${CB}#code=a&code=b&state=state123`,
    `${CB}?code=a&state=state123#code=b`,
  ])("rejects duplicate OAuth callback parameter input: %s", (duplicate) => {
    expect(() => parseAuthorizationRedirectInput(duplicate, "state123")).toThrow(
      /Duplicate OAuth callback parameter/,
    );
  });

  it("rejects a callback issuer mismatch when discovery metadata is unavailable", async () => {
    let oauthState = "";
    mocks.sdkAuth.mockImplementation(async (provider, options) => {
      if (options.authorizationCode !== undefined) {
        return "AUTHORIZED";
      }
      assert(provider.state !== undefined && provider.saveDiscoveryState !== undefined);
      oauthState = await provider.state();
      await provider.saveDiscoveryState({ authorizationServerUrl: "https://auth.example.com" });
      await provider.clientInformation();
      await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
      return "REDIRECT";
    });
    const runtime = scope.createRuntime();
    const id = scope.identity("issuer-without-metadata");

    await startAuth(id.serverName, id.serverUrl, { auth: "oauth" }, { runtime });
    const badIss = encodeURIComponent("https://attacker.example.com");
    await expect(
      completeAuthFromInput(id.serverName, `code=auth-code&state=${oauthState}&iss=${badIss}`, {
        runtime,
      }),
    ).rejects.toThrow("does not match the discovered issuer");

    expect(mocks.sdkAuth).toHaveBeenCalledTimes(1);
    expect(hasPendingAuth(id.serverName, runtime)).toBe(false);
  });

  it("authenticates client_credentials without callback server or browser", async () => {
    const runtime = scope.createRuntime();
    const id = scope.identity("svc-cc");

    const status = await authenticate(
      id.serverName,
      id.serverUrl,
      {
        url: id.serverUrl,
        auth: "oauth",
        oauth: {
          grantType: "client_credentials",
          clientId: "service-client",
          clientSecret: "service-secret",
        },
      },
      { runtime },
    );

    expect(status).toBe("authenticated");
    expect(mocks.sdkAuth).toHaveBeenCalledTimes(1);
    expect(mocks.ensureCallbackServer).not.toHaveBeenCalled();
    expect(mocks.waitForCallback).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("clears stale dynamic client info before client_credentials auth", async () => {
    mocks.sdkAuth.mockImplementationOnce(async (provider) => {
      expect(await provider.clientInformation()).toBeUndefined();
      assert(provider.saveClientInformation !== undefined);
      await provider.saveClientInformation({
        client_id: "fresh-service-client",
        client_secret: "fresh-service-secret",
      });
      await provider.saveTokens({
        access_token: "service-access",
        token_type: "Bearer",
        expires_in: 3600,
      });
      return "AUTHORIZED";
    });
    const runtime = scope.createRuntime();
    const id = scope.identity("stale-client-credentials");

    await saveAuthEntry(id, {
      clientInfo: { clientId: "stale-client" },
      codeVerifier: "stale-verifier",
      oauthState: "stale-state",
    });

    const status = await authenticate(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth", oauth: { grantType: "client_credentials" } },
      { runtime },
    );

    expect(status).toBe("authenticated");
    const stored = await getAuthForUrl(id);
    expect(stored?.clientInfo?.clientId).toBe("fresh-service-client");
    expect(stored?.tokens?.accessToken).toBe("service-access");
    expect(stored?.codeVerifier).toBeUndefined();
    expect(stored?.oauthState).toBeUndefined();
    expect(mocks.ensureCallbackServer).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent authentication attempts for the same server", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.sdkAuth.mockImplementationOnce(async () => {
      entered();
      await gate;
      return "AUTHORIZED";
    });
    const runtime = scope.createRuntime();
    const id = scope.identity("svc-dedup");
    const definition = {
      url: id.serverUrl,
      auth: "oauth" as const,
      oauth: {
        grantType: "client_credentials" as const,
        clientId: "service-client",
        clientSecret: "service-secret",
      },
    };

    const first = authenticate(id.serverName, id.serverUrl, definition, { runtime });
    const second = authenticate(id.serverName, id.serverUrl, definition, { runtime });
    await started;
    release();

    expect(await Promise.all([first, second])).toEqual(["authenticated", "authenticated"]);
    expect(mocks.sdkAuth).toHaveBeenCalledTimes(1);
  });

  it("runs SDK auth before reporting expired tokens as re-authenticated", async () => {
    const runtime = scope.createRuntime();
    const id = scope.identity("expired");

    await updateClientInfo(id, { clientId: "client", redirectUris: [CB] });
    await updateTokens(id, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() / 1000 - 60,
    });

    const status = await authenticate(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth" },
      { runtime },
    );

    expect(status).toBe("authenticated");
    expect(mocks.sdkAuth).toHaveBeenCalledTimes(1);
    const callbackBinding = mocks.ensureCallbackServer.mock.calls[0]?.[0];
    expect(callbackBinding).toMatchObject({ strictPort: false, reserveState: true });
    expect(callbackBinding?.oauthState).toBeTypeOf("string");
    expect(await getOAuthState(id)).toBeUndefined();
  });

  it("continues waiting for the OAuth callback when the browser cannot open", async () => {
    mockRedirectOnce(mocks.sdkAuth);
    mocks.open.mockRejectedValueOnce(new Error("no browser"));
    mocks.waitForCallback.mockResolvedValueOnce({ code: "manual-code" });
    const runtime = scope.createRuntime();
    const id = scope.identity("browser-fail");

    await expect(
      authenticate(id.serverName, id.serverUrl, { url: id.serverUrl, auth: "oauth" }, { runtime }),
    ).resolves.toBe("authenticated");

    const startCall = mocks.sdkAuth.mock.calls[0];
    assert(startCall !== undefined);
    expect(mocks.sdkAuth).toHaveBeenNthCalledWith(2, expect.anything(), {
      serverUrl: id.serverUrl,
      authorizationCode: "manual-code",
      fetchFn: startCall[1].fetchFn,
    });
    const callbackCall = mocks.waitForCallback.mock.calls[0];
    assert(callbackCall !== undefined);
    expect(mocks.cancelPendingCallback).toHaveBeenCalledWith(callbackCall[0], undefined);
    expect(await getOAuthState(id)).toBeUndefined();
  });

  it("uses a custom authorization URL handler instead of raw console output", async () => {
    const authorizationUrl =
      "https://auth.example.com/authorize?resource=https%3A%2F%2Fmcp.sentry.dev%2Fmcp";
    mockRedirectOnce(mocks.sdkAuth, authorizationUrl);
    mocks.waitForCallback.mockResolvedValueOnce({ code: "manual-code" });
    const onAuthorizationUrl = vi.fn<(_url: string) => void>();
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    const runtime = scope.createRuntime();
    const id = scope.identity("ui-auth");

    try {
      await expect(
        authenticate(
          id.serverName,
          id.serverUrl,
          { url: id.serverUrl, auth: "oauth" },
          { runtime, onAuthorizationUrl },
        ),
      ).resolves.toBe("authenticated");
    } finally {
      consoleLog.mockRestore();
    }

    expect(onAuthorizationUrl).toHaveBeenCalledWith(authorizationUrl);
    expect(consoleLog).not.toHaveBeenCalled();
    expect(mocks.open).toHaveBeenCalledWith(authorizationUrl);
  });

  it("clears a pending manual flow on cancellation after callback registration", async () => {
    mockRedirectOnce(mocks.sdkAuth);
    mocks.waitForCallback.mockReturnValueOnce(
      new Promise<CallbackServer.OAuthCallbackResult>(() => {}),
    );
    const controller = new AbortController();
    const reason = new Error("request cancelled");
    const runtime = scope.createRuntime();
    const id = scope.identity("cancel-manual");

    await expect(
      authenticate(
        id.serverName,
        id.serverUrl,
        { url: id.serverUrl, auth: "oauth" },
        { runtime, signal: controller.signal, onAuthorizationUrl: () => controller.abort(reason) },
      ),
    ).rejects.toBe(reason);

    expect(mocks.waitForCallback).toHaveBeenCalledTimes(1);
    expect(mocks.cancelPendingCallback).toHaveBeenCalledWith(expect.any(String), undefined);
    expect(hasPendingAuth(id.serverName, runtime)).toBe(false);
    expect(await getOAuthState(id)).toBeUndefined();
  });

  it("blocks a detached SDK token write after authentication cancellation", async () => {
    let releaseTokenExchange!: () => void;
    let markTokenExchangeStarted!: () => void;
    const tokenExchange = new Promise<void>((resolve) => {
      releaseTokenExchange = resolve;
    });
    const tokenExchangeStarted = new Promise<void>((resolve) => {
      markTokenExchangeStarted = resolve;
    });
    mockRedirectOnce(mocks.sdkAuth);
    mocks.sdkAuth.mockImplementationOnce(async (provider) => {
      markTokenExchangeStarted();
      await tokenExchange;
      await provider.saveTokens({ access_token: "late-token", token_type: "Bearer" });
      return "AUTHORIZED";
    });
    mocks.waitForCallback.mockResolvedValueOnce({ code: "manual-code" });
    const controller = new AbortController();
    const reason = new Error("request cancelled");
    const runtime = scope.createRuntime();
    const id = scope.identity("cancel-token");

    const authentication = authenticate(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth" },
      { runtime, signal: controller.signal },
    );
    await tokenExchangeStarted;
    controller.abort(reason);
    await expect(authentication).rejects.toBe(reason);

    releaseTokenExchange();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect((await getAuthForUrl(id))?.tokens).toBeUndefined();
  });

  it("releases callback state after direct completeAuth and forwards discovery probe", async () => {
    const resourceMetadataUrl = "https://api.example.com/.well-known/oauth-protected-resource";
    mocks.fetch.mockResolvedValueOnce(
      new Response(null, {
        headers: {
          "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}", scope="mcp:read"`,
        },
      }),
    );
    let oauthState: string | undefined;
    mocks.sdkAuth.mockImplementationOnce(async (provider) => {
      assert(provider.state !== undefined);
      oauthState = await provider.state();
      await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
      return "REDIRECT";
    });
    const runtime = scope.createRuntime();
    const id = scope.identity("direct-complete");

    await startAuth(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth", headers: { "X-Tenant": "tenant-a" } },
      { runtime },
    );
    expect(oauthState).toBeDefined();
    expect(await getOAuthState(id)).toBeUndefined();

    await expect(completeAuth(id.serverName, "auth-code", { runtime })).resolves.toBe(
      "authenticated",
    );

    const probeInit = mocks.fetch.mock.calls[0]?.[1];
    assert(probeInit !== undefined && typeof probeInit.body === "string");
    expect(new Headers(probeInit.headers).get("x-tenant")).toBe("tenant-a");
    expect(JSONRPCMessageSchema.parse(JSON.parse(probeInit.body))).toHaveProperty(
      "method",
      "server/discover",
    );
    expect(new Headers(probeInit.headers).get("mcp-protocol-version")).toBe("2026-07-28");
    const startCall = mocks.sdkAuth.mock.calls[0];
    assert(startCall !== undefined);
    expect(typeof startCall[1].fetchFn).toBe("function");
    expect(startCall[1]).toEqual({
      serverUrl: DEFAULT_SERVER_URL,
      fetchFn: startCall[1].fetchFn,
      resourceMetadataUrl: new URL(resourceMetadataUrl),
      scope: "mcp:read",
    });
    expect(mocks.sdkAuth).toHaveBeenNthCalledWith(2, expect.anything(), {
      serverUrl: DEFAULT_SERVER_URL,
      authorizationCode: "auth-code",
      fetchFn: startCall[1].fetchFn,
      resourceMetadataUrl: new URL(resourceMetadataUrl),
      scope: "mcp:read",
    });
    expect(mocks.cancelPendingCallback).toHaveBeenCalledWith(oauthState, undefined);
    expect(await getOAuthState(id)).toBeUndefined();
  });

  it("prefers a configured scope over discovery for start and completion", async () => {
    mocks.fetch.mockResolvedValueOnce(
      new Response(null, {
        headers: { "www-authenticate": 'Bearer scope="session:role:all"' },
      }),
    );
    mockRedirectOnce(mocks.sdkAuth);
    const runtime = scope.createRuntime();
    const id = scope.identity("configured-scope");

    await startAuth(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth", oauth: { scope: "session:role:MCP_ROLE" } },
      { runtime },
    );
    await expect(completeAuth(id.serverName, "auth-code", { runtime })).resolves.toBe(
      "authenticated",
    );

    const startCall = mocks.sdkAuth.mock.calls[0];
    assert(startCall !== undefined);
    expect(typeof startCall[1].fetchFn).toBe("function");
    expect(startCall[1]).toEqual({
      serverUrl: DEFAULT_SERVER_URL,
      fetchFn: startCall[1].fetchFn,
      scope: "session:role:MCP_ROLE",
    });
    expect(mocks.sdkAuth).toHaveBeenNthCalledWith(2, expect.anything(), {
      serverUrl: DEFAULT_SERVER_URL,
      authorizationCode: "auth-code",
      fetchFn: startCall[1].fetchFn,
      scope: "session:role:MCP_ROLE",
    });
  });
});
