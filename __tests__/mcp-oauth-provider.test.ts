import { afterEach, describe, expect, it } from "vitest";
import { catalogAuthHash } from "../catalog-auth.ts";
import { clearAllCredentials, getAuthForUrl, saveAuthEntry } from "../mcp-auth.ts";
import { McpOAuthProvider, type McpOAuthConfig } from "../mcp-oauth-provider.ts";

const serverUrl = "https://api.example.com/mcp";
const tokenEndpoint = new URL("https://auth.example.com/token");
const createdIdentities: Array<{ serverName: string; serverUrl: string }> = [];

function createIdentity(prefix: string): { serverName: string; serverUrl: string } {
  const identity = { serverName: `${prefix}-${crypto.randomUUID()}`, serverUrl };
  createdIdentities.push(identity);
  return identity;
}

function createProvider(
  prefix: string,
  config: McpOAuthConfig = {},
  identity = createIdentity(prefix),
): McpOAuthProvider {
  return new McpOAuthProvider({
    ...identity,
    config,
    callbacks: {
      onRedirect: async () => {
        // Provider-only tests do not open a browser.
      },
    },
  });
}

function issuerMetadata(
  issuer: string,
  authMethods?: string[],
): {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  response_types_supported: string[];
  grant_types_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
} {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    response_types_supported: ["code"],
    ...(authMethods !== undefined
      ? {
          grant_types_supported: ["authorization_code"],
          token_endpoint_auth_methods_supported: authMethods,
        }
      : {}),
  };
}

afterEach(async () => {
  for (const identity of createdIdentities.splice(0)) {
    await clearAllCredentials(identity);
  }
});

describe("McpOAuthProvider clientMetadata scope", () => {
  it.each([
    {
      label: "includes configured scope",
      config: { scope: "api://resource/.default openid" },
      expected: "api://resource/.default openid",
    },
    {
      label: "omits scope when not configured",
      config: {},
      expected: undefined,
    },
  ] satisfies Array<{ label: string; config: McpOAuthConfig; expected: string | undefined }>)(
    "$label in authorization_code client metadata",
    ({ config, expected }) => {
      const provider = createProvider("scope", config);
      expect(provider.clientMetadata.scope).toBe(expected);
      expect("scope" in provider.clientMetadata).toBe(expected !== undefined);
    },
  );
});

describe("McpOAuthProvider addClientAuthentication", () => {
  const basicMetadata = issuerMetadata("https://auth.example.com", ["client_secret_basic"]);
  const rfc6749Encoded =
    "https%3A%2F%2Fclient.example%2Fapp%3Fenv%3Dprod%26v%3D1%2B2:sec%3Aret+%25%26%2B%21%27%28%29*%7E%C2%A3%E2%82%AC";

  it.each([
    {
      label: "adds configured scope and client_id to authorization_code params",
      config: { clientId: "my-client", scope: "api://res/.default" },
      initialParams: { grant_type: "authorization_code", code: "abc" },
      metadata: undefined,
      expectedAuth: null,
      expectedParams: {
        grant_type: "authorization_code",
        code: "abc",
        client_id: "my-client",
        scope: "api://res/.default",
      },
    },
    {
      label: "uses client_secret_basic when the token endpoint only supports basic auth",
      config: { clientId: "my-client", clientSecret: "my-secret", scope: "api://res/.default" },
      initialParams: { grant_type: "authorization_code", code: "abc" },
      metadata: basicMetadata,
      expectedAuth: `Basic ${Buffer.from("my-client:my-secret").toString("base64")}`,
      expectedParams: {
        grant_type: "authorization_code",
        code: "abc",
        scope: "api://res/.default",
      },
    },
    {
      label: "form-urlencodes client_id and client_secret before base64 in client_secret_basic",
      config: {
        clientId: "https://client.example/app?env=prod&v=1+2",
        clientSecret: "sec:ret %&+!'()*~\u00A3\u20AC",
      },
      initialParams: { grant_type: "authorization_code", code: "abc" },
      metadata: basicMetadata,
      expectedAuth: `Basic ${Buffer.from(rfc6749Encoded).toString("base64")}`,
      expectedParams: {
        grant_type: "authorization_code",
        code: "abc",
      },
    },
    {
      label: "uses client_secret_post when metadata is absent",
      config: { clientId: "my-client", clientSecret: "my-secret" },
      initialParams: { grant_type: "authorization_code", code: "abc" },
      metadata: undefined,
      expectedAuth: null,
      expectedParams: {
        grant_type: "authorization_code",
        code: "abc",
        client_id: "my-client",
        client_secret: "my-secret",
      },
    },
    {
      label: "does not overwrite token params that are already present",
      config: { clientId: "my-client", clientSecret: "my-secret", scope: "api://res/.default" },
      initialParams: {
        grant_type: "authorization_code",
        scope: "already-set",
        client_id: "already-set-id",
        client_secret: "already-set-secret",
      },
      metadata: undefined,
      expectedAuth: null,
      expectedParams: {
        grant_type: "authorization_code",
        scope: "already-set",
        client_id: "already-set-id",
        client_secret: "already-set-secret",
      },
    },
    {
      label: "does not add scope to refresh token requests",
      config: { clientId: "my-client", scope: "api://res/.default" },
      initialParams: { grant_type: "refresh_token", refresh_token: "refresh" },
      metadata: undefined,
      expectedAuth: null,
      expectedParams: {
        grant_type: "refresh_token",
        refresh_token: "refresh",
        client_id: "my-client",
      },
    },
  ])("$label", async ({ config, initialParams, metadata, expectedAuth, expectedParams }) => {
    const provider = createProvider("auth", config);
    const headers = new Headers();
    const params = new URLSearchParams(initialParams);

    await provider.addClientAuthentication(headers, params, tokenEndpoint, metadata);

    expect(headers.get("Authorization")).toBe(expectedAuth);
    expect(Object.fromEntries(params.entries())).toEqual(expectedParams);
  });

  it("does not mutate token request credentials or persist stubs after deactivation", async () => {
    const identity = createIdentity("auth-inactive");
    const provider = createProvider(
      "auth-inactive",
      { clientId: "my-client", clientSecret: "my-secret", scope: "api://res/.default" },
      identity,
    );
    const headers = new Headers();
    const params = new URLSearchParams({ grant_type: "authorization_code" });
    provider.deactivate();

    await expect(provider.addClientAuthentication(headers, params, tokenEndpoint)).rejects.toThrow(
      "OAuth flow is no longer active",
    );
    expect([...params.entries()]).toEqual([["grant_type", "authorization_code"]]);
    expect([...headers.entries()]).toEqual([]);

    await expect(
      provider.saveClientInformation({
        client_id: "my-client",
        issuer: "https://auth.example.com",
      }),
    ).rejects.toThrow("OAuth flow is no longer active");
    expect(await getAuthForUrl(identity)).toBeUndefined();
  });

  it.each(["client", "tokens"] as const)(
    "does not stamp %s credentials when deactivated during a read",
    async (kind) => {
      const identity = createIdentity(`inactive-read-${kind}`);
      await saveAuthEntry(identity, {
        clientInfo: { clientId: "my-client" },
        tokens: { accessToken: "access-token" },
      });
      const provider = createProvider(`inactive-read-${kind}`, { clientId: "my-client" }, identity);
      const context = { issuer: "https://auth.example.com" };
      const reading =
        kind === "client" ? provider.clientInformation(context) : provider.tokens(context);
      provider.deactivate();

      await expect(reading).rejects.toThrow("OAuth flow is no longer active");
      const stored = await getAuthForUrl(identity);
      expect(stored?.clientInfo?.issuer).toBeUndefined();
      expect(stored?.tokens?.issuer).toBeUndefined();
    },
  );
});

describe("McpOAuthProvider discovery state", () => {
  it("back-stamps legacy client information and tokens with the discovered issuer", async () => {
    const identity = createIdentity("legacy-binding");
    await saveAuthEntry(identity, {
      clientInfo: {
        clientId: "legacy-client",
        clientSecret: "legacy-secret",
        redirectUris: ["http://localhost:19876/callback"],
      },
      tokens: { accessToken: "legacy-access", refreshToken: "legacy-refresh" },
      serverUrl,
    });
    const provider = createProvider("legacy-binding", {}, identity);

    await provider.saveDiscoveryState({
      authorizationServerUrl: "https://auth.example.com",
      authorizationServerMetadata: issuerMetadata("https://auth.example.com"),
    });

    expect(await provider.clientInformation()).toMatchObject({
      client_id: "legacy-client",
      issuer: "https://auth.example.com",
    });
    expect(await provider.tokens()).toMatchObject({
      access_token: "legacy-access",
      issuer: "https://auth.example.com",
    });
    const persisted = await getAuthForUrl(identity);
    expect(persisted).toMatchObject({
      clientInfo: { issuer: "https://auth.example.com" },
      tokens: { issuer: "https://auth.example.com" },
    });
    expect(persisted?.tokens?.catalogGrantId).toBeTruthy();
    expect(
      catalogAuthHash(identity.serverName, { url: serverUrl }, provider.currentCachedTokens),
    ).toBe(catalogAuthHash(identity.serverName, { url: serverUrl }, persisted?.tokens));
  });

  it("rejects stored credentials when the issuer changes before refresh", async () => {
    const identity = createIdentity("changed-issuer");
    await saveAuthEntry(identity, {
      clientInfo: {
        clientId: "bound-client",
        clientSecret: "bound-secret",
        redirectUris: ["http://localhost:19876/callback"],
        issuer: "https://old-auth.example.com",
      },
      tokens: {
        accessToken: "bound-access",
        refreshToken: "bound-refresh",
        issuer: "https://old-auth.example.com",
      },
      serverUrl,
    });
    const provider = createProvider("changed-issuer", {}, identity);
    await provider.saveDiscoveryState({
      authorizationServerUrl: "https://new-auth.example.com",
      authorizationServerMetadata: issuerMetadata("https://new-auth.example.com"),
    });

    await expect(provider.clientInformation()).rejects.toThrow(
      "clear credentials before authenticating again",
    );
    await expect(provider.tokens()).rejects.toThrow(
      "clear credentials before authenticating again",
    );
  });

  it.each(["tokens", "client"] as const)(
    "does not stamp unbound %s when the paired record has a different issuer",
    async (unbound) => {
      const identity = createIdentity(`partial-${unbound}`);
      await saveAuthEntry(identity, {
        clientInfo: {
          clientId: "client-id",
          clientSecret: "client-secret",
          redirectUris: ["http://localhost:19876/callback"],
          ...(unbound === "tokens" ? { issuer: "https://old-auth.example.com" } : {}),
        },
        tokens: {
          accessToken: "access",
          refreshToken: "refresh",
          ...(unbound === "client" ? { issuer: "https://old-auth.example.com" } : {}),
        },
        serverUrl,
      });
      const provider = createProvider(`partial-${unbound}`, {}, identity);
      await provider.saveDiscoveryState({ authorizationServerUrl: "https://new-auth.example.com" });

      const reading = unbound === "tokens" ? provider.tokens() : provider.clientInformation();
      await expect(reading).rejects.toThrow("clear credentials before authenticating again");
      const stored = await getAuthForUrl(identity);
      expect(unbound === "tokens" ? stored?.tokens?.issuer : stored?.clientInfo?.issuer).toBe(
        undefined,
      );
    },
  );

  it("persists a pre-registered issuer binding without the config secret and fails closed on issuer change", async () => {
    const identity = createIdentity("pre-registered");
    const config: McpOAuthConfig = { clientId: "config-client", clientSecret: "config-secret" };
    const provider = createProvider("pre-registered", config, identity);
    await provider.saveDiscoveryState({
      authorizationServerUrl: "https://old-auth.example.com",
      authorizationServerMetadata: issuerMetadata("https://old-auth.example.com"),
    });

    expect(await provider.clientInformation()).toMatchObject({
      client_id: "config-client",
      client_secret: "config-secret",
      issuer: "https://old-auth.example.com",
    });
    expect((await getAuthForUrl(identity))?.clientInfo).toEqual({
      clientId: "config-client",
      issuer: "https://old-auth.example.com",
      configPreRegistered: true,
    });

    const changed = createProvider("pre-registered", config, identity);
    await changed.saveDiscoveryState({
      authorizationServerUrl: "https://new-auth.example.com",
      authorizationServerMetadata: issuerMetadata("https://new-auth.example.com"),
    });

    await expect(changed.clientInformation()).rejects.toThrow(
      "clear credentials before authenticating again",
    );
    expect((await getAuthForUrl(identity))?.clientInfo?.issuer).toBe(
      "https://old-auth.example.com",
    );
  });

  it("round-trips callback-leg discovery state and invalidates it independently", async () => {
    const identity = createIdentity("discovery-state");
    const provider = createProvider("discovery-state", {}, identity);
    const discoveryState = {
      authorizationServerUrl: "https://auth.example.com",
      resourceMetadataUrl: "https://api.example.com/.well-known/oauth-protected-resource/mcp",
      authorizationServerMetadata: issuerMetadata("https://auth.example.com"),
    };

    await provider.saveDiscoveryState(discoveryState);
    expect(await provider.discoveryState()).toEqual(discoveryState);

    const otherRuntimeProvider = createProvider("discovery-state", {}, identity);
    expect(await otherRuntimeProvider.discoveryState()).toBeUndefined();

    await provider.saveTokens({
      access_token: "access-token",
      token_type: "Bearer",
      issuer: "https://auth.example.com",
    });
    expect(await provider.discoveryState()).toBeUndefined();

    await provider.saveDiscoveryState(discoveryState);
    await provider.invalidateCredentials("discovery");

    expect(await provider.discoveryState()).toBeUndefined();
    expect((await provider.tokens())?.access_token).toBe("access-token");
  });
});
