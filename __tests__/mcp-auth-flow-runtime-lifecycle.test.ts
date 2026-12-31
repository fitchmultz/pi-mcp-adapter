import assert from "node:assert/strict";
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
  completeAuthFromInput,
  hasPendingAuth,
  pendingAuthState,
  shutdownOAuth,
  startAuth,
} from "../mcp-auth-flow.ts";
import {
  getAuthForUrl,
  getOAuthState,
  saveAuthEntry,
  updateClientInfo,
  updateTokens,
  type AuthEntry,
} from "../mcp-auth.ts";
import type { OAuthConfig } from "../types.ts";
import {
  createAuthFlowTestScope,
  DEFAULT_AUTH_URL,
  DEFAULT_SERVER_URL,
  mockRedirectOnce,
  resetAuthFlowMocks,
} from "./mcp-auth-flow-harness.ts";

const scope = createAuthFlowTestScope();

function mockStatefulRedirects() {
  const states: string[] = [];
  const verifiers: string[] = [];
  mocks.sdkAuth.mockImplementation(async (provider, options) => {
    if (options.authorizationCode !== undefined) {
      verifiers.push(await provider.codeVerifier());
      return "AUTHORIZED";
    }
    assert(provider.state !== undefined);
    const state = await provider.state();
    states.push(state);
    await provider.saveCodeVerifier(`verifier-${states.length}`);
    await provider.redirectToAuthorization(new URL(`${DEFAULT_AUTH_URL}?state=${state}`));
    return "REDIRECT";
  });
  return { states, verifiers };
}

describe("mcp-auth-flow registration and runtime lifecycle", () => {
  beforeEach(() => {
    resetAuthFlowMocks(mocks);
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(async () => {
    await scope.cleanup();
    vi.unstubAllGlobals();
  });

  it.each<{
    label: string;
    serverName: string;
    stored: AuthEntry;
    oauth?: OAuthConfig;
    expectedRedirectUris: string[];
    expectedCallbackBinding: Record<string, unknown>;
  }>([
    {
      label: "only stale client info is stored",
      serverName: "stale",
      stored: {
        clientInfo: { clientId: "stale-client" },
        codeVerifier: "old-verifier",
        oauthState: "old-state",
      },
      expectedRedirectUris: ["http://localhost:19876/callback"],
      expectedCallbackBinding: { strictPort: false, reserveState: true },
    },
    {
      label: "cached redirect URIs are stale",
      serverName: "stale-redirect",
      stored: {
        clientInfo: {
          clientId: "stale-client",
          clientSecret: "stale-secret",
          redirectUris: ["http://localhost:19876/callback"],
        },
        tokens: { accessToken: "old-access", refreshToken: "old-refresh" },
        codeVerifier: "old-verifier",
        oauthState: "old-state",
      },
      oauth: { redirectUri: "http://localhost:3118/callback" },
      expectedRedirectUris: ["http://localhost:3118/callback"],
      expectedCallbackBinding: {
        strictPort: true,
        port: 3118,
        callbackHost: "localhost",
        callbackPath: "/callback",
        reserveState: true,
      },
    },
    {
      label: "cached redirect URI metadata is missing",
      serverName: "missing-redirect-metadata",
      stored: {
        clientInfo: { clientId: "legacy-client", clientSecret: "legacy-secret" },
        tokens: { accessToken: "old-access", refreshToken: "old-refresh" },
      },
      expectedRedirectUris: ["http://localhost:19876/callback"],
      expectedCallbackBinding: { strictPort: false, reserveState: true },
    },
    {
      label: "cached redirect URI metadata is malformed",
      serverName: "malformed-redirect-metadata",
      stored: {
        serverUrl: DEFAULT_SERVER_URL,
        clientInfo: {
          clientId: "legacy-client",
          clientSecret: "legacy-secret",
          redirectUris: "http://localhost:19876/callback",
        },
        tokens: { accessToken: "old-access", refreshToken: "old-refresh" },
      },
      expectedRedirectUris: ["http://localhost:19876/callback"],
      expectedCallbackBinding: { strictPort: false, reserveState: true },
    },
  ])(
    "re-registers dynamic OAuth clients when $label",
    async ({ serverName, stored, oauth, expectedRedirectUris, expectedCallbackBinding }) => {
      mocks.sdkAuth.mockImplementationOnce(async (provider) => {
        expect(await provider.clientInformation()).toBeUndefined();
        assert(provider.saveClientInformation !== undefined);
        await provider.saveClientInformation({
          client_id: "fresh-client",
          client_secret: "fresh-secret",
        });
        await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
        return "REDIRECT";
      });
      const runtime = scope.createRuntime();
      const id = scope.identity(serverName);
      await saveAuthEntry(id, stored);

      const result = await startAuth(
        id.serverName,
        id.serverUrl,
        { url: id.serverUrl, auth: "oauth", ...(oauth ? { oauth } : {}) },
        { runtime },
      );

      expect(result.authorizationUrl).toBe(DEFAULT_AUTH_URL);
      const updated = await getAuthForUrl(id);
      expect(updated?.clientInfo?.clientId).toBe("fresh-client");
      expect(updated?.clientInfo?.redirectUris).toEqual(expectedRedirectUris);
      expect(updated?.tokens).toBeUndefined();
      expect(updated?.codeVerifier).toBeUndefined();
      expect(await getOAuthState(id)).not.toBe("old-state");
      const callbackBinding = mocks.ensureCallbackServer.mock.calls[0]?.[0];
      expect(callbackBinding).toMatchObject(expectedCallbackBinding);
      expect(callbackBinding?.oauthState).toBeTypeOf("string");
    },
  );

  it("preserves stored dynamic client info when tokens exist", async () => {
    mocks.sdkAuth.mockImplementationOnce(async (provider) => {
      expect(await provider.clientInformation()).toEqual({
        client_id: "stored-client",
        client_secret: "stored-secret",
        redirect_uris: ["http://localhost:19876/callback"],
      });
      await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
      return "REDIRECT";
    });
    const runtime = scope.createRuntime();
    const id = scope.identity("tokened");

    await updateClientInfo(id, {
      clientId: "stored-client",
      clientSecret: "stored-secret",
      redirectUris: ["http://localhost:19876/callback"],
    });
    await updateTokens(id, { accessToken: "access", refreshToken: "refresh" });

    await startAuth(id.serverName, id.serverUrl, { url: id.serverUrl, auth: "oauth" }, { runtime });

    expect((await getAuthForUrl(id))?.clientInfo?.clientId).toBe("stored-client");
  });

  it("preserves pre-registered OAuth client behavior over stored dynamic client info", async () => {
    mocks.sdkAuth.mockImplementationOnce(async (provider) => {
      expect(await provider.clientInformation()).toEqual({
        client_id: "registered-client",
        client_secret: undefined,
      });
      await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
      return "REDIRECT";
    });
    const runtime = scope.createRuntime();
    const id = scope.identity("registered");

    await updateClientInfo(id, { clientId: "stored-dynamic-client" });

    await startAuth(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth", oauth: { clientId: "registered-client" } },
      { runtime },
    );

    expect((await getAuthForUrl(id))?.clientInfo?.clientId).toBe("stored-dynamic-client");
  });

  it("merges configured authorizationParams and rejects overriding flow parameters", async () => {
    mockRedirectOnce(mocks.sdkAuth, `${DEFAULT_AUTH_URL}?client_id=abc`);
    mockRedirectOnce(mocks.sdkAuth, `${DEFAULT_AUTH_URL}?state=flow-state`);
    const runtime = scope.createRuntime();
    const googleId = scope.identity("google", "https://gmailmcp.googleapis.com/mcp/v1");
    const badId = scope.identity("bad-param");

    const result = await startAuth(
      googleId.serverName,
      googleId.serverUrl,
      {
        url: googleId.serverUrl,
        auth: "oauth",
        oauth: { authorizationParams: { access_type: "offline", prompt: "consent" } },
      },
      { runtime },
    );
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.get("client_id")).toBe("abc");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");

    await expect(
      startAuth(
        badId.serverName,
        badId.serverUrl,
        {
          url: badId.serverUrl,
          auth: "oauth",
          oauth: { authorizationParams: { state: "config-state" } },
        },
        { runtime },
      ),
    ).rejects.toThrow(
      "OAuth authorizationParams.state cannot override an authorization flow parameter",
    );
  });

  it.each<{
    label: string;
    serverName: string;
    oauth?: OAuthConfig;
    expectedRedirectUrl: string;
    expectedMetadata: Record<string, unknown>;
    expectedCallbackBinding: Record<string, unknown>;
  }>([
    {
      label: "explicit redirect URI and client metadata",
      serverName: "explicit-redirect",
      oauth: {
        redirectUri: "http://127.0.0.1:3118/callback",
        clientName: "Custom MCP",
        clientUri: "https://example.com/custom-mcp",
      },
      expectedRedirectUrl: "http://127.0.0.1:3118/callback",
      expectedMetadata: {
        redirect_uris: ["http://127.0.0.1:3118/callback"],
        client_name: "Custom MCP",
        client_uri: "https://example.com/custom-mcp",
      },
      expectedCallbackBinding: {
        strictPort: true,
        port: 3118,
        callbackHost: "127.0.0.1",
        callbackPath: "/callback",
        reserveState: true,
      },
    },
    {
      label: "pre-registered client strict callback port",
      serverName: "strict-registered",
      oauth: { clientId: "registered-client" },
      expectedRedirectUrl: "http://localhost:19876/callback",
      expectedMetadata: { redirect_uris: ["http://localhost:19876/callback"] },
      expectedCallbackBinding: { strictPort: true, reserveState: true },
    },
    {
      label: "dynamic registration callback port fallback",
      serverName: "dynamic-fallback",
      expectedRedirectUrl: "http://localhost:19876/callback",
      expectedMetadata: { redirect_uris: ["http://localhost:19876/callback"] },
      expectedCallbackBinding: { strictPort: false, reserveState: true },
    },
  ])(
    "configures callback server binding and metadata for $label",
    async ({
      serverName,
      oauth,
      expectedRedirectUrl,
      expectedMetadata,
      expectedCallbackBinding,
    }) => {
      let observedRedirectUrl: string | URL | undefined;
      let observedMetadata: unknown;
      mocks.sdkAuth.mockImplementationOnce(async (provider) => {
        observedRedirectUrl = provider.redirectUrl;
        observedMetadata = provider.clientMetadata;
        await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
        return "REDIRECT";
      });
      const runtime = scope.createRuntime();
      const id = scope.identity(serverName);

      const result = await startAuth(
        id.serverName,
        id.serverUrl,
        { url: id.serverUrl, auth: "oauth", ...(oauth ? { oauth } : {}) },
        { runtime },
      );

      expect(result.authorizationUrl).toBe(DEFAULT_AUTH_URL);
      expect(observedRedirectUrl).toBe(expectedRedirectUrl);
      expect(observedMetadata).toMatchObject(expectedMetadata);
      const callbackBinding = mocks.ensureCallbackServer.mock.calls[0]?.[0];
      expect(callbackBinding).toMatchObject(expectedCallbackBinding);
      expect(callbackBinding?.oauthState).toBeTypeOf("string");
      expect(mocks.open).not.toHaveBeenCalled();
    },
  );

  it("reuses a pending manual OAuth flow instead of starting a new one", async () => {
    mockRedirectOnce(mocks.sdkAuth, `${DEFAULT_AUTH_URL}?client_id=first`);
    const runtime = scope.createRuntime();
    const id = scope.identity("manual-repeat");
    const definition = { url: id.serverUrl, auth: "oauth" as const };

    const first = await startAuth(id.serverName, id.serverUrl, definition, { runtime });
    const second = await startAuth(id.serverName, id.serverUrl, definition, { runtime });

    expect(first.authorizationUrl).toBe(`${DEFAULT_AUTH_URL}?client_id=first`);
    expect(second).toEqual(first);
    expect(hasPendingAuth(id.serverName, runtime)).toBe(true);
    expect(mocks.sdkAuth).toHaveBeenCalledTimes(1);
  });

  it("releases a failed start's callback reservation while older flow stays pending", async () => {
    let firstState = "";
    mocks.sdkAuth
      .mockImplementationOnce(async (provider) => {
        assert(provider.state !== undefined);
        firstState = await provider.state();
        await provider.redirectToAuthorization(new URL(DEFAULT_AUTH_URL));
        return "REDIRECT";
      })
      .mockImplementationOnce(async () => {
        throw new Error("authorization server unavailable");
      });
    const runtime = scope.createRuntime();
    const id = scope.identity("leaky");

    await startAuth(id.serverName, id.serverUrl, { auth: "oauth" }, { runtime });
    expect(hasPendingAuth(id.serverName, runtime)).toBe(true);

    await expect(
      startAuth(id.serverName, "https://api.example.com/other", { auth: "oauth" }, { runtime }),
    ).rejects.toThrow("authorization server unavailable");

    expect(hasPendingAuth(id.serverName, runtime)).toBe(true);
    expect(pendingAuthState(runtime, id.serverName)).toBe(firstState);
    expect(mocks.cancelPendingCallback.mock.calls.map(([state]) => state)).not.toContain(
      firstState,
    );
    const reservedStates = mocks.ensureCallbackServer.mock.calls
      .map((call) => call[0]?.oauthState)
      .filter((state) => typeof state === "string");
    const failedState = reservedStates.find((state) => state !== firstState);
    assert(failedState !== undefined);
    expect(mocks.cancelPendingCallback).toHaveBeenCalledWith(failedState, undefined);
  });

  it("isolates same-name pending flows across runtimes while sharing credentials", async () => {
    let call = 0;
    mocks.sdkAuth.mockImplementation(async (provider) => {
      call++;
      if (call <= 2) {
        assert(provider.saveClientInformation !== undefined);
        await provider.saveClientInformation({ client_id: `client-${call}` });
        await provider.redirectToAuthorization(
          new URL(`https://auth.example.com/authorize-${call}`),
        );
        return "REDIRECT";
      }
      await provider.saveTokens({ access_token: "token-b", token_type: "Bearer" });
      return "AUTHORIZED";
    });
    const runtimeA = scope.createRuntime();
    const runtimeB = scope.createRuntime();
    const id = scope.identity("shared-creds");

    await startAuth(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth" },
      { runtime: runtimeA },
    );
    await startAuth(
      id.serverName,
      id.serverUrl,
      { url: id.serverUrl, auth: "oauth" },
      { runtime: runtimeB },
    );

    expect(await getOAuthState(id)).toBeUndefined();
    await completeAuthFromInput(id.serverName, "code-b", { runtime: runtimeB });
    expect((await getAuthForUrl(id))?.tokens?.accessToken).toBe("token-b");
  });

  it("isolates concurrent OAuth runtimes and refcounts callback server shutdown", async () => {
    const { states, verifiers } = mockStatefulRedirects();
    const runtimeA = scope.createRuntime();
    const runtimeB = scope.createRuntime();
    const idA = scope.identity("shared", "https://a.example.com/mcp");
    const idB = scope.identity("shared", "https://b.example.com/mcp");

    await startAuth(idA.serverName, idA.serverUrl, { auth: "oauth" }, { runtime: runtimeA });
    await startAuth(idB.serverName, idB.serverUrl, { auth: "oauth" }, { runtime: runtimeB });

    expect(states).toHaveLength(2);
    const [stateA, stateB] = states;
    assert(stateA !== undefined && stateB !== undefined);
    expect(stateA).not.toBe(stateB);
    expect(hasPendingAuth(idA.serverName, runtimeA)).toBe(true);
    expect(hasPendingAuth(idB.serverName, runtimeB)).toBe(true);

    await expect(
      completeAuthFromInput(idA.serverName, `code=code-a&state=${stateA}`, { runtime: runtimeA }),
    ).resolves.toBe("authenticated");
    await expect(
      completeAuthFromInput(idB.serverName, `code=code-b&state=${stateB}`, { runtime: runtimeB }),
    ).resolves.toBe("authenticated");
    expect(verifiers).toEqual(["verifier-1", "verifier-2"]);

    await shutdownOAuth(runtimeA);
    await shutdownOAuth(runtimeA);
    expect(hasPendingAuth(idA.serverName, runtimeA)).toBe(false);
    expect(mocks.stopCallbackServer).not.toHaveBeenCalled();

    await shutdownOAuth(runtimeB);
    expect(hasPendingAuth(idB.serverName, runtimeB)).toBe(false);
    expect(mocks.stopCallbackServer).toHaveBeenCalledTimes(1);
  });

  it("cancels only the stopped runtime's callback while another flow remains active", async () => {
    const { states } = mockStatefulRedirects();
    const runtimeA = scope.createRuntime();
    const runtimeB = scope.createRuntime();
    const idA = scope.identity("shared-stop", "https://a.example.com/mcp");
    const idB = scope.identity("shared-stop", "https://b.example.com/mcp");

    await startAuth(idA.serverName, idA.serverUrl, { auth: "oauth" }, { runtime: runtimeA });
    await startAuth(idB.serverName, idB.serverUrl, { auth: "oauth" }, { runtime: runtimeB });
    await shutdownOAuth(runtimeA);

    expect(mocks.cancelPendingCallback).toHaveBeenCalledWith(states[0]);
    expect(hasPendingAuth(idB.serverName, runtimeB)).toBe(true);
    expect(mocks.stopCallbackServer).not.toHaveBeenCalled();
    const remainingState = states[1];
    assert(remainingState !== undefined);
    await expect(
      completeAuthFromInput(idB.serverName, `code=code-b&state=${remainingState}`, {
        runtime: runtimeB,
      }),
    ).resolves.toBe("authenticated");
  });

  it("does not reactivate a stopped runtime after a stale auth call", async () => {
    const staleRuntime = scope.createRuntime();
    await shutdownOAuth(staleRuntime);
    mocks.stopCallbackServer.mockClear();

    await expect(
      startAuth("stale-stopped", DEFAULT_SERVER_URL, { auth: "oauth" }, { runtime: staleRuntime }),
    ).rejects.toThrow("OAuth runtime stopped");

    const liveRuntime = scope.createRuntime();
    await shutdownOAuth(liveRuntime);
    expect(mocks.stopCallbackServer).toHaveBeenCalledTimes(1);
  });
});
