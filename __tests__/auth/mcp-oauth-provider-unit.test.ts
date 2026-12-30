/**
 * Tests for mcp-oauth-provider.ts - OAuth provider implementation
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

// Set up isolated temp directory for tests
const TEST_DIR = join(tmpdir(), `mcp-oauth-test-${randomBytes(4).toString("hex")}`);

import {
  getOAuthCallbackPath,
  getOAuthCallbackPort,
  McpOAuthProvider,
  setOAuthCallbackPath,
  setOAuthCallbackPort,
  type McpOAuthConfig,
} from "../../mcp-oauth-provider.ts";
import {
  clearAllCredentials,
  getAuthForUrl,
  saveAuthEntry,
  updateClientInfo,
} from "../../mcp-auth.ts";
import { catalogGrantId } from "../../auth-record-types.ts";
import {
  UnauthorizedError,
  type OAuthClientInformationFull,
  type OAuthTokens,
} from "@modelcontextprotocol/client";

describe("McpOAuthProvider", () => {
  const serverName = "test-server";
  const serverUrl = "https://api.example.com";
  let redirectCaptured: URL | undefined;

  beforeAll(() => {
    // Ensure clean state
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true });
      }
      mkdirSync(TEST_DIR, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  afterAll(() => {
    // Clean up temp directory
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
    redirectCaptured = undefined;
  });

  function createProvider(config: McpOAuthConfig = {}) {
    return new McpOAuthProvider({
      serverName,
      serverUrl,
      config,
      callbacks: {
        onRedirect: async (url) => {
          redirectCaptured = url;
        },
      },
    });
  }

  describe("redirectUrl", () => {
    it("should return the correct redirect URL", () => {
      const provider = createProvider();
      expect(provider.redirectUrl).toBe("http://localhost:19876/callback");
    });

    it("should use a configured redirect URI", () => {
      const provider = createProvider({ redirectUri: "http://localhost:3118/slack/callback" });
      expect(provider.redirectUrl).toBe("http://localhost:3118/slack/callback");
    });

    it("should snapshot generated redirect URI at construction", () => {
      const originalPort = getOAuthCallbackPort();
      const originalPath = getOAuthCallbackPath();
      setOAuthCallbackPort(41234);
      setOAuthCallbackPath("/snapshot/callback");

      try {
        const provider = createProvider();
        setOAuthCallbackPort(52345);
        setOAuthCallbackPath("/changed/callback");

        expect(provider.redirectUrl).toBe("http://localhost:41234/snapshot/callback");
        expect(provider.clientMetadata.redirect_uris).toStrictEqual([
          "http://localhost:41234/snapshot/callback",
        ]);
      } finally {
        setOAuthCallbackPort(originalPort);
        setOAuthCallbackPath(originalPath);
      }
    });
  });

  describe("clientMetadata", () => {
    it("should return correct metadata for public client", () => {
      const provider = createProvider();
      const metadata = provider.clientMetadata;

      expect(metadata.redirect_uris).toStrictEqual(["http://localhost:19876/callback"]);
      expect(metadata.client_name).toBe("Pi Coding Agent");
      expect(metadata.client_uri).toBe("https://github.com/fitchmultz/pi-mcp-adapter");
      expect(metadata.grant_types).toStrictEqual(["authorization_code", "refresh_token"]);
      expect(metadata.response_types).toStrictEqual(["code"]);
      expect(metadata.token_endpoint_auth_method).toBe("none");
    });

    it("should return correct metadata for confidential client", () => {
      const provider = createProvider({ clientSecret: "secret" });
      const metadata = provider.clientMetadata;

      expect(metadata.token_endpoint_auth_method).toBe("client_secret_post");
    });

    it("should use configured redirect URI and client metadata", () => {
      const provider = createProvider({
        redirectUri: "http://localhost:3118/slack/callback",
        clientName: "Slack MCP",
        clientUri: "https://example.com/slack-mcp",
      });
      const metadata = provider.clientMetadata;

      expect(metadata.redirect_uris).toStrictEqual(["http://localhost:3118/slack/callback"]);
      expect(metadata.client_name).toBe("Slack MCP");
      expect(metadata.client_uri).toBe("https://example.com/slack-mcp");
    });

    it("should use configured client name for client_credentials", () => {
      const provider = createProvider({
        grantType: "client_credentials",
        clientName: "Service MCP",
      });
      const metadata = provider.clientMetadata;

      expect(metadata.client_name).toBe("Service MCP");
      expect(metadata.redirect_uris).toStrictEqual([]);
      expect(metadata.grant_types).toStrictEqual(["client_credentials"]);
    });
  });

  describe("clientInformation", () => {
    it("should return config clientId when provided", async () => {
      const provider = createProvider({ clientId: "config-client", clientSecret: "config-secret" });
      const info = await provider.clientInformation();

      expect(info?.client_id).toBe("config-client");
      expect(info?.client_secret).toBe("config-secret");
    });

    it("should return stored client info when no config", async () => {
      const provider = createProvider();

      // Save client info directly
      await saveAuthEntry(
        { serverName, serverUrl },
        {
          clientInfo: {
            clientId: "stored-client",
            clientSecret: "stored-secret",
            clientIdIssuedAt: Math.floor(Date.now() / 1000),
            clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
          serverUrl,
        },
      );

      const info = await provider.clientInformation();
      expect(info?.client_id).toBe("stored-client");
      expect(info?.client_secret).toBe("stored-secret");
    });

    it("should return undefined when URL doesn't match", async () => {
      await clearAllCredentials({ serverName, serverUrl });
      const provider = createProvider();

      // Save client info with different URL
      await saveAuthEntry(
        { serverName, serverUrl: "https://different.com" },
        {
          clientInfo: {
            clientId: "stored-client",
            clientSecret: "stored-secret",
          },
          serverUrl: "https://different.com",
        },
      );

      const info = await provider.clientInformation();
      expect(info).toBeUndefined();
    });

    it("should return undefined when client secret expired", async () => {
      const provider = createProvider();

      // Save client info with expired secret
      await saveAuthEntry(
        { serverName, serverUrl },
        {
          clientInfo: {
            clientId: "stored-client",
            clientSecret: "stored-secret",
            clientSecretExpiresAt: 1, // Expired in 1970
          },
          serverUrl,
        },
      );

      const info = await provider.clientInformation();
      expect(info).toBeUndefined();
    });

    it("should not serve a config-pre-registered stub when no config clientId is present", async () => {
      // Stub written by the config-clientId path of saveClientInformation
      // (SEP-2352 stamp-and-resave): {clientId, issuer} with the marker.
      const provider = createProvider();
      await saveAuthEntry(
        { serverName, serverUrl },
        {
          clientInfo: {
            clientId: "config-client",
            issuer: "https://auth.example.com",
            configPreRegistered: true,
          },
          serverUrl,
        },
      );

      expect(await provider.clientInformation()).toBeUndefined();
    });

    it("should not serve a legacy unmarked {clientId, issuer} stub when no config clientId is present", async () => {
      const provider = createProvider();
      await saveAuthEntry(
        { serverName, serverUrl },
        {
          clientInfo: {
            clientId: "config-client",
            issuer: "https://auth.example.com",
          },
          serverUrl,
        },
      );

      expect(await provider.clientInformation()).toBeUndefined();
    });

    it("should still serve a dynamically-registered public client (no secret) with registration metadata", async () => {
      const provider = createProvider();
      await saveAuthEntry(
        { serverName, serverUrl },
        {
          clientInfo: {
            clientId: "public-client",
            clientIdIssuedAt: Math.floor(Date.now() / 1000),
            redirectUris: ["http://localhost:19876/callback"],
          },
          serverUrl,
        },
      );

      const info = await provider.clientInformation();
      expect(info?.client_id).toBe("public-client");
      expect(info?.client_secret).toBeUndefined();
    });

    it("should prefer config over stored", async () => {
      const provider = createProvider({ clientId: "config-client" });

      // Save different client info
      await saveAuthEntry(
        { serverName, serverUrl },
        {
          clientInfo: {
            clientId: "stored-client",
            clientSecret: "stored-secret",
          },
          serverUrl,
        },
      );

      const info = await provider.clientInformation();
      expect(info?.client_id).toBe("config-client");
    });
  });

  describe("saveClientInformation", () => {
    it("should save client information", async () => {
      const provider = createProvider();
      const futureTime = Math.floor(Date.now() / 1000) + 3600;
      const info: OAuthClientInformationFull = {
        client_id: "new-client",
        client_secret: "new-secret",
        redirect_uris: ["http://localhost:3118/callback"],
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: futureTime,
      };

      await provider.saveClientInformation(info);

      const storedInfo = await provider.clientInformation();
      expect(storedInfo?.client_id).toBe("new-client");
      expect(storedInfo?.client_secret).toBe("new-secret");
      expect(
        (await getAuthForUrl({ serverName, serverUrl }))?.clientInfo?.redirectUris,
      ).toStrictEqual(["http://localhost:3118/callback"]);
    });

    it("should save the current redirect URL when registration omits redirect_uris", async () => {
      const provider = new McpOAuthProvider({
        serverName: "redirect-fallback",
        serverUrl,
        config: { redirectUri: "http://localhost:3118/custom" },
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });

      await provider.saveClientInformation({
        client_id: "fallback-client",
        client_secret: "fallback-secret",
      });

      expect(
        (await getAuthForUrl({ serverName: "redirect-fallback", serverUrl }))?.clientInfo
          ?.redirectUris,
      ).toStrictEqual(["http://localhost:3118/custom"]);
    });

    it("should return stored dynamic client info even when redirect URIs are stale", async () => {
      const provider = new McpOAuthProvider({
        serverName: "stale-redirect-client",
        serverUrl,
        config: { redirectUri: "http://localhost:3118/current" },
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });
      await saveAuthEntry(
        { serverName: "stale-redirect-client", serverUrl },
        {
          clientInfo: {
            clientId: "stored-client",
            clientSecret: "stored-secret",
            redirectUris: ["http://localhost:19876/callback"],
          },
          serverUrl,
        },
      );

      const info = await provider.clientInformation();
      expect(info?.client_id).toBe("stored-client");
      expect(info?.client_secret).toBe("stored-secret");
    });
  });

  describe("tokens / saveTokens", () => {
    it("should save and retrieve tokens", async () => {
      const provider = createProvider();
      const tokens: OAuthTokens = {
        access_token: "access-123",
        token_type: "Bearer",
        refresh_token: "refresh-456",
        expires_in: 3600,
        scope: "read write",
      };

      await provider.saveTokens(tokens);
      const stored = await provider.tokens();

      expect(stored?.access_token).toBe("access-123");
      expect(stored?.refresh_token).toBe("refresh-456");
      expect(stored?.scope).toBe("read write");
    });

    it("should calculate expires_in from stored expiresAt", async () => {
      const provider = createProvider();

      await provider.saveTokens({
        access_token: "access",
        token_type: "Bearer",
        expires_in: 3600,
      });

      const stored = await provider.tokens();
      expect(stored?.expires_in).toBeDefined();
      expect(stored?.expires_in).toBeGreaterThan(0);
      expect(stored?.expires_in).toBeLessThanOrEqual(3600);
    });

    it("should return undefined when URL doesn't match", async () => {
      await clearAllCredentials({ serverName, serverUrl });
      const provider = createProvider();

      // Save tokens with different URL
      await saveAuthEntry(
        { serverName, serverUrl: "https://different.com" },
        {
          tokens: {
            accessToken: "token",
          },
          serverUrl: "https://different.com",
        },
      );

      const stored = await provider.tokens();
      expect(stored).toBeUndefined();
    });

    it("should preserve stored refreshToken and scope when a same-issuer refresh omits them", async () => {
      await clearAllCredentials({ serverName, serverUrl });
      const provider = createProvider();

      await provider.saveTokens(
        {
          access_token: "access-1",
          token_type: "Bearer",
          refresh_token: "refresh-1",
          expires_in: 3600,
          scope: "read write",
        },
        { issuer: "https://auth.example.com" },
      );

      await provider.saveTokens(
        {
          access_token: "access-2",
          token_type: "Bearer",
          expires_in: 3600,
        },
        { issuer: "https://auth.example.com" },
      );

      const stored = (await getAuthForUrl({ serverName, serverUrl }))?.tokens;
      expect(stored?.accessToken).toBe("access-2");
      expect(stored?.refreshToken).toBe("refresh-1");
      expect(stored?.scope).toBe("read write");
      expect(stored?.issuer).toBe("https://auth.example.com");
    });

    it("should not preserve refreshToken across a different issuer", async () => {
      await clearAllCredentials({ serverName, serverUrl });
      const provider = createProvider();

      await provider.saveTokens(
        {
          access_token: "access-1",
          token_type: "Bearer",
          refresh_token: "refresh-1",
          scope: "read",
        },
        { issuer: "https://auth-a.example.com" },
      );

      await provider.saveTokens(
        {
          access_token: "access-2",
          token_type: "Bearer",
        },
        { issuer: "https://auth-b.example.com" },
      );

      const stored = (await getAuthForUrl({ serverName, serverUrl }))?.tokens;
      expect(stored?.accessToken).toBe("access-2");
      expect(stored?.refreshToken).toBeUndefined();
      expect(stored?.scope).toBeUndefined();
      expect(stored?.issuer).toBe("https://auth-b.example.com");
    });

    it("stamps issuer on legacy tokens while preserving legacy catalogGrantId", async () => {
      await clearAllCredentials({ serverName, serverUrl });
      const legacy = { accessToken: "legacy-access", refreshToken: "legacy-refresh" };
      const expectedGrantId = catalogGrantId(legacy);
      await saveAuthEntry({ serverName, serverUrl }, { tokens: legacy });

      const provider = createProvider();
      const loaded = await provider.tokens({ issuer: "https://auth.example.com" });

      expect(loaded?.access_token).toBe("legacy-access");
      expect(loaded?.issuer).toBe("https://auth.example.com");
      const persisted = (await getAuthForUrl({ serverName, serverUrl }))?.tokens;
      expect(persisted?.issuer).toBe("https://auth.example.com");
      expect(persisted?.catalogGrantId).toBe(expectedGrantId);
    });

    it("does not clobber a replacement stored client when stamping an in-flight client's issuer", async () => {
      const scopedName = "stamp-client-no-clobber";
      await clearAllCredentials({ serverName: scopedName, serverUrl });
      const provider = new McpOAuthProvider({
        serverName: scopedName,
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });
      await provider.saveClientInformation({
        client_id: "flow-client",
        redirect_uris: ["http://localhost:19876/callback"],
      });
      // Another session replaces storage with a newer registration before issuer discovery stamps.
      await updateClientInfo(
        { serverName: scopedName, serverUrl },
        { clientId: "other-session-client", redirectUris: ["http://localhost:19876/callback"] },
      );

      const info = await provider.clientInformation({ issuer: "https://auth.example.com" });
      expect(info?.client_id).toBe("flow-client");
      expect(info?.issuer).toBe("https://auth.example.com");
      const persisted = (await getAuthForUrl({ serverName: scopedName, serverUrl }))?.clientInfo;
      expect(persisted?.clientId).toBe("other-session-client");
      expect(persisted?.issuer).toBeUndefined();
    });
  });

  describe("redirectToAuthorization", () => {
    it("should call onRedirect with URL when a flow is in progress", async () => {
      const provider = new McpOAuthProvider({
        serverName: "redirect-with-state",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect: async (url) => {
            redirectCaptured = url;
          },
        },
        runtimeSignal: undefined,
        initialState: "state-abc",
      });
      const testUrl = new URL("https://example.com/auth");

      await provider.redirectToAuthorization(testUrl);

      expect(redirectCaptured).toBe(testUrl);
    });

    it("should throw UnauthorizedError when no flow is in progress", async () => {
      const provider = new McpOAuthProvider({
        serverName: "redirect-no-state",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });

      const error: unknown = await provider
        .redirectToAuthorization(new URL("https://example.com/auth"))
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect(error instanceof Error ? error.message : "").toMatch(/Re-authentication required/);
    });

    it("should ignore OAuth state saved for a different server URL before redirecting", async () => {
      let redirected = false;
      const provider = new McpOAuthProvider({
        serverName: "redirect-url-bound",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect: async () => {
            redirected = true;
          },
        },
      });
      await saveAuthEntry(
        { serverName: "redirect-url-bound", serverUrl: "https://different.example.com" },
        {
          oauthState: "stale-state",
          serverUrl: "https://different.example.com",
        },
      );

      const error: unknown = await provider
        .redirectToAuthorization(new URL("https://example.com/auth"))
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect(error instanceof Error ? error.message : "").toMatch(/Re-authentication required/);
      expect(redirected).toBe(false);
    });
  });

  describe("codeVerifier / saveCodeVerifier", () => {
    it("should save and retrieve code verifier", async () => {
      const provider = new McpOAuthProvider({
        serverName: "code-verifier-test",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });

      await provider.saveCodeVerifier("verifier-abc-123");

      const verifier = await provider.codeVerifier();
      expect(verifier).toBe("verifier-abc-123");
      expect(await getAuthForUrl({ serverName: "code-verifier-test", serverUrl })).toBeUndefined();
    });

    it("should throw when no code verifier", async () => {
      const provider = new McpOAuthProvider({
        serverName: "code-verifier-throw",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });

      await expect(provider.codeVerifier()).rejects.toThrow(/No code verifier saved/);
    });

    it("should ignore code verifiers saved for a different server URL", async () => {
      const provider = new McpOAuthProvider({
        serverName: "code-verifier-url-bound",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });
      await saveAuthEntry(
        { serverName: "code-verifier-url-bound", serverUrl: "https://different.example.com" },
        {
          codeVerifier: "stale-verifier",
          serverUrl: "https://different.example.com",
        },
      );

      await expect(provider.codeVerifier()).rejects.toThrow(/No code verifier saved/);
    });
  });

  describe("state / saveState", () => {
    it("should save and retrieve state", async () => {
      const provider = new McpOAuthProvider({
        serverName: "state-test-save",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });

      await provider.saveState("state-xyz-789");

      const state = await provider.state();
      expect(state).toBe("state-xyz-789");
      expect(await getAuthForUrl({ serverName: "state-test-save", serverUrl })).toBeUndefined();
    });

    it("should throw UnauthorizedError when no state is saved", async () => {
      const provider = new McpOAuthProvider({
        serverName: "state-test-throw",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });

      const error: unknown = await provider.state().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect(error instanceof Error ? error.message : "").toMatch(/Re-authentication required/);
    });

    it("should ignore OAuth state saved for a different server URL", async () => {
      const provider = new McpOAuthProvider({
        serverName: "state-url-bound",
        serverUrl,
        config: {},
        callbacks: {
          onRedirect() {
            throw new Error("Unexpected authorization redirect");
          },
        },
      });
      await saveAuthEntry(
        { serverName: "state-url-bound", serverUrl: "https://different.example.com" },
        {
          oauthState: "stale-state",
          serverUrl: "https://different.example.com",
        },
      );

      const error: unknown = await provider.state().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect(error instanceof Error ? error.message : "").toMatch(/Re-authentication required/);
    });
  });

  describe("invalidateCredentials", () => {
    it("should remove all credentials when type is 'all'", async () => {
      const provider = createProvider();

      await provider.saveTokens({
        access_token: "token",
        token_type: "Bearer",
      });
      await provider.saveClientInformation({
        client_id: "client",
        client_secret: "secret",
        redirect_uris: ["http://localhost/callback"],
      });

      await provider.invalidateCredentials("all");

      expect(await provider.tokens()).toBeUndefined();
      expect(await provider.clientInformation()).toBeUndefined();
    });

    it("should only remove tokens when type is 'tokens'", async () => {
      const provider = createProvider();
      const futureTime = Math.floor(Date.now() / 1000) + 3600;

      await provider.saveTokens({
        access_token: "token",
        token_type: "Bearer",
      });
      await provider.saveClientInformation({
        client_id: "client",
        client_secret: "secret",
        redirect_uris: ["http://localhost/callback"],
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: futureTime,
      });

      await provider.invalidateCredentials("tokens");

      expect(await provider.tokens()).toBeUndefined();
      const clientInfo = await provider.clientInformation();
      expect(clientInfo?.client_id).toBe("client");
    });

    it("should only remove client info when type is 'client'", async () => {
      const provider = createProvider();
      const futureTime = Math.floor(Date.now() / 1000) + 3600;

      await provider.saveTokens({
        access_token: "token",
        token_type: "Bearer",
      });
      await provider.saveClientInformation({
        client_id: "client",
        client_secret: "secret",
        redirect_uris: ["http://localhost/callback"],
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: futureTime,
      });

      await provider.invalidateCredentials("client");

      const tokens = await provider.tokens();
      expect(tokens?.access_token).toBe("token");
      expect(await provider.clientInformation()).toBeUndefined();
    });

    it("should not wipe newer tokens when invalidateCredentials('tokens') runs after another session refreshed", async () => {
      await clearAllCredentials({ serverName, serverUrl });
      const staleProvider = createProvider();
      const freshProvider = createProvider();

      await staleProvider.saveTokens({
        access_token: "stale-access",
        token_type: "Bearer",
        refresh_token: "stale-refresh",
        expires_in: 3600,
      });
      expect((await staleProvider.tokens())?.access_token).toBe("stale-access");

      // Simulate another session rotating tokens in storage before staleProvider invalidates.
      await freshProvider.saveTokens({
        access_token: "fresh-access",
        token_type: "Bearer",
        refresh_token: "fresh-refresh",
        expires_in: 3600,
      });

      await staleProvider.invalidateCredentials("tokens");

      const stored = (await getAuthForUrl({ serverName, serverUrl }))?.tokens;
      expect(stored?.accessToken).toBe("fresh-access");
      expect(stored?.refreshToken).toBe("fresh-refresh");
      expect((await staleProvider.tokens())?.access_token).toBe("fresh-access");
    });

    it("clears the in-memory PKCE code verifier when type is 'verifier'", async () => {
      const provider = createProvider();
      await provider.saveCodeVerifier("in-memory-verifier-123");
      expect(await provider.codeVerifier()).toBe("in-memory-verifier-123");

      await provider.invalidateCredentials("verifier");

      await expect(provider.codeVerifier()).rejects.toThrow(/No code verifier saved/);
    });
  });
});
