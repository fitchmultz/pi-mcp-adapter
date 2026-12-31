import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { auth, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/client";
import { extractOAuthConfig } from "../mcp-auth-flow.ts";
import { saveAuthEntry } from "../mcp-auth.ts";
import sharedDocument from "../docs/client-metadata.json" with { type: "json" };
import { clientCapabilities } from "./fixtures/oauth-machine-wire.ts";
import { createPrivateKeyJwtHarness, generateTestKey } from "./oauth-private-key-jwt-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<() => void>() }));
vi.mock("open", () => ({ default: browser.open }));

const harness = createPrivateKeyJwtHarness(() => {
  browser.open();
});

afterEach(async () => {
  await harness.cleanup();
  browser.open.mockReset();
});

it.each(["ES256", "RS256", "PS256", "EdDSA", "Ed25519"])(
  "authenticates native %s signatures then uses the MCP tool",
  async (algorithm) => {
    const pair = generateTestKey(algorithm);
    pair.jwk["kid"] = "fixture-kid";
    const f = await harness.fixture(
      {
        privateKeyJwt: { privateKey: algorithm.startsWith("Ed") ? pair.jwk : pair.pem, algorithm },
      },
      pair,
    );
    expect(await f.start()).toEqual({ authorizationUrl: "" });
    const connection = await f.connect();
    expect(connection.status).toBe("connected");
    expect(await connection.client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "signed tool" }],
    });
    const first = f.exchanges[0];
    assert(first?.claims !== undefined);
    const { claims, params } = first;
    expect(claims).toMatchObject({ iss: f.id, sub: f.id, aud: f.origin });
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.jti).toBeTruthy();
    expect(params.get("scope")).toBe("tools");
    expect(f.registrations).toHaveLength(0);
    expect(f.authorizations).toHaveLength(0);
    const stored = JSON.stringify(await f.stored());
    assert(typeof pair.jwk.d === "string");
    expect(stored).not.toContain(pair.pem);
    expect(stored).not.toContain(pair.jwk.d);
    expect(stored).not.toContain(params.get("client_assertion"));
  },
);

it.each(["PEM", "JWK"])(
  "resolves a %s command afresh after test-key rotation, with SDK-owned claims",
  async (format) => {
    const dir = harness.scratch();
    const file = join(dir, "key");
    const counter = join(dir, "reads");
    const pair = generateTestKey();
    writeFileSync(file, format === "PEM" ? pair.pem : JSON.stringify(pair.jwk));
    const f = await harness.fixture(
      {
        privateKeyJwt: {
          privateKey: `!printf x >> '${counter}'; cat '${file}'`,
          algorithm: "ES256",
          audience: "urn:jwt-audience",
          lifetimeSeconds: 90,
          claims: {
            role: "test",
            iss: "wrong",
            sub: "wrong",
            aud: "wrong",
            iat: 1,
            exp: 2,
            jti: "wrong",
          },
        },
      },
      pair,
    );
    const provider = f.provider();
    expect(provider.clientMetadata.token_endpoint_auth_method).toBe("private_key_jwt");
    expect(JSON.stringify(provider.clientMetadata)).not.toContain(file);
    await provider.clientInformation();
    expect(existsSync(counter)).toBe(false);
    expect(await f.start()).toEqual({ authorizationUrl: "" });
    const next = generateTestKey();
    f.state.verificationKey = next.publicJwk;
    writeFileSync(file, format === "PEM" ? next.pem : JSON.stringify(next.jwk));
    expect(await f.start()).toEqual({ authorizationUrl: "" });
    expect(readFileSync(counter, "utf8")).toBe("xx");
    const [first, second] = f.exchanges;
    assert(first !== undefined && second !== undefined);
    expect(first.params.get("client_assertion")).not.toBe(second.params.get("client_assertion"));
    for (const { claims } of f.exchanges) {
      assert(claims !== undefined);
      expect(claims).toMatchObject({ iss: f.id, sub: f.id, aud: "urn:jwt-audience", role: "test" });
      expect(claims.exp - claims.iat).toBe(90);
      expect(claims.jti).not.toBe("wrong");
      expect(claims.iat).toBeGreaterThan(2);
    }
  },
);

it.each(["${JWT_TEST_KEY}", "$env:JWT_TEST_KEY", "{env:JWT_TEST_KEY}"])(
  "resolves JWK environment source %s only at authentication",
  async (source) => {
    const pair = generateTestKey();
    const f = await harness.fixture(
      { privateKeyJwt: { privateKey: source, algorithm: pair.algorithm } },
      pair,
    );
    const provider = f.provider();
    expect(extractOAuthConfig(f.definition).privateKeyJwt?.privateKey).toBe(source);
    process.env["JWT_TEST_KEY"] = JSON.stringify(pair.jwk);
    try {
      expect(await auth(provider, { serverUrl: f.definition.url })).toBe("AUTHORIZED");
    } finally {
      delete process.env["JWT_TEST_KEY"];
    }
  },
);

it.each([false, true])("signs browser PKCE and refresh with custom document=%s", async (custom) => {
  const f = await harness.fixture({
    grantType: "authorization_code",
    ...(custom ? { clientMetadataUrl: "https://jwt.example/client.json" } : {}),
  });
  await f.login();
  expect(await f.start()).toEqual({ authorizationUrl: "" });
  expect(f.exchanges.map((e) => e.params.get("grant_type"))).toEqual([
    "authorization_code",
    "refresh_token",
  ]);
  expect(f.exchanges.every((e) => e.claims?.iss === f.id && e.claims.sub === f.id)).toBe(true);
  expect(f.authorizations).toHaveLength(1);
  expect(f.registrations).toHaveLength(0);
  expect(f.documentFetches).toHaveLength(custom ? 2 : 0);
  expect(await (await f.connect()).client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "signed tool" }],
  });
});

it("round-trips private-key custom CIMD client_credentials without shared document", async () => {
  const f = await harness.fixture({ clientMetadataUrl: "https://jwt.example/machine.json" });
  expect(await f.start()).toEqual({ authorizationUrl: "" });
  f.oauth.clientMetadataUrl = "https://jwt.example/changed.json";
  expect(await f.start()).toEqual({ authorizationUrl: "" });
  expect((await f.stored())?.clientInfo).toMatchObject({
    clientId: f.id,
    registrationType: "cimd",
    redirectUris: [],
  });
  expect(f.exchanges.every((e) => e.claims?.iss === f.id)).toBe(true);
  expect(f.documentFetches).toEqual([f.id, f.id]);
  expect(f.registrations).toHaveLength(0);
});

it.each([
  [
    "!printf 'COMMAND_SECRET_SENTINEL' >&2; exit 7",
    ["privateKeyJwt", "command exited with code 7"],
  ],
  ["!true", ["privateKeyJwt", "command returned empty output"]],
  ["!printf '{PRIVATE_KEY_SENTINEL}'", ["privateKeyJwt"]],
  ["!printf 'PRIVATE_KEY_SENTINEL'", ["privateKeyJwt"]],
  ["!printf '[]'", ["privateKeyJwt"]],
  ["!printf 'COMMAND_SECRET_SENTINEL'\0", ["privateKeyJwt"]],
] as const)(
  "fails refresh privately without token request, consent or invalidation: case %#",
  async (source, messages) => {
    const f = await harness.fixture({ grantType: "authorization_code" });
    await f.login();
    const before = await f.stored();
    assert(f.oauth.privateKeyJwt !== undefined);
    f.oauth.privateKeyJwt.privateKey = source;
    const error = await f.start().catch((cause: unknown) => cause);
    assert(error instanceof OAuthError);
    expect(error.code).toBe(OAuthErrorCode.InvalidRequest);
    for (const message of messages) {
      expect(error.message).toContain(message);
    }
    expect(String(error)).not.toContain("SENTINEL");
    expect(error.cause).toBeUndefined();
    expect(f.exchanges).toHaveLength(1);
    expect(f.authorizations).toHaveLength(1);
    expect(await f.stored()).toEqual(before);
    expect(browser.open).not.toHaveBeenCalled();
  },
);

it.each(["client", "tokens"])(
  "checks the stored %s issuer before resolving a key",
  async (binding) => {
    const marker = join(harness.scratch(), "ran");
    const f = await harness.fixture({
      privateKeyJwt: { privateKey: `!touch '${marker}'; printf sentinel`, algorithm: "ES256" },
      skipIssuerMetadataValidation: true,
    });
    await saveAuthEntry(
      { serverName: f.name, serverUrl: f.definition.url },
      {
        clientInfo: {
          clientId: f.id,
          configPreRegistered: true,
          issuer: binding === "client" ? "https://old.example" : f.origin,
        },
        tokens: {
          accessToken: "old",
          refreshToken: "old",
          issuer: binding === "tokens" ? "https://old.example" : f.origin,
        },
      },
    );
    const before = await f.stored();
    await expect(f.start()).rejects.toThrow("issuer changed");
    expect(existsSync(marker)).toBe(false);
    expect(f.exchanges).toHaveLength(0);
    expect(await f.stored()).toEqual(before);
  },
);

it("retains strict discovered issuer validation on the new signing path", async () => {
  const marker = join(harness.scratch(), "ran");
  const f = await harness.fixture({
    privateKeyJwt: { privateKey: `!touch '${marker}'; printf sentinel`, algorithm: "ES256" },
  });
  f.state.issuer = "https://wrong.example";
  await expect(f.start()).rejects.toThrow(/issuer/i);
  expect(existsSync(marker)).toBe(false);
  expect(f.exchanges).toHaveLength(0);
});

it.each(["auto", "legacy"] as const)(
  "encodes configured client-credentials capabilities on %s ordinary and discovery clients",
  async (protocolVersion) => {
    const f = await harness.fixture();
    f.definition.protocolVersion = protocolVersion;
    expect(await f.start()).toEqual({ authorizationUrl: "" });
    expect(await (await f.connect()).client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "signed tool" }],
    });
    const handshakes = f.requests.filter(
      (r) => r.method === (protocolVersion === "auto" ? "server/discover" : "initialize"),
    );
    expect(handshakes.length).toBeGreaterThanOrEqual(2);
    for (const r of handshakes) {
      expect(clientCapabilities(r, protocolVersion)?.extensions).toEqual({
        "io.modelcontextprotocol/oauth-client-credentials": {},
      });
    }
  },
);

it.each([
  [false, undefined, false],
  ["bearer", undefined, false],
  [undefined, { "X-Fixture": "test" }, false],
  [undefined, undefined, true],
  ["oauth", { "X-Fixture": "test" }, true],
] as const)(
  "advertises ordinary machine auth only when OAuth is enabled: auth=%s headers=%j",
  async (authMode, headers, enabled) => {
    const f = await harness.fixture();
    f.state.publicMcp = true;
    if (authMode === undefined) {
      delete f.definition.auth;
    } else {
      f.definition.auth = authMode;
    }
    if (headers === undefined) {
      delete f.definition.headers;
    } else {
      f.definition.headers = headers;
    }
    expect((await f.connect()).status).toBe("connected");
    const discover = f.requests.find((r) => r.method === "server/discover");
    assert(discover !== undefined);
    expect(clientCapabilities(discover)?.extensions).toEqual(
      enabled ? { "io.modelcontextprotocol/oauth-client-credentials": {} } : undefined,
    );
    expect(f.exchanges).toHaveLength(0);
  },
);

it("skips command resolution on discovery and machine-auth caps for browser clients", async () => {
  const marker = join(harness.scratch(), "ran");
  const f = await harness.fixture({
    grantType: "authorization_code",
    clientMetadataUrl: "https://jwt.example/browser.json",
    privateKeyJwt: { privateKey: `!touch '${marker}'; printf sentinel`, algorithm: "ES256" },
  });
  f.state.publicMcp = true;
  const { authorizationUrl } = await f.start();
  expect(authorizationUrl).toBeTruthy();
  expect((await f.connect()).status).toBe("connected");
  expect(existsSync(marker)).toBe(false);
  for (const r of f.requests) {
    expect(clientCapabilities(r)?.extensions).toBeUndefined();
  }
});

it("keeps ordinary-versus-explicit scope precedence without changing step-up policy", async () => {
  const ordinary = await harness.fixture({ scope: "configured-scope" });
  expect(await (await ordinary.connect()).client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "signed tool" }],
  });
  expect(ordinary.exchanges[0]?.params.get("scope")).toBe("tools");
  expect(ordinary.exchanges[0]?.params.get("resource")).toBe(`${ordinary.origin}/mcp`);
  const explicit = await harness.fixture({ scope: "configured-scope" });
  await explicit.start();
  expect(explicit.exchanges[0]?.params.get("scope")).toBe("configured-scope");
});

it("stops failed signing on browser refresh without consent or wiping tokens", async () => {
  const f = await harness.fixture({ grantType: "authorization_code" });
  await f.login();
  const connection = await f.connect();
  const before = await f.stored();
  f.expire();
  assert(f.oauth.privateKeyJwt !== undefined);
  f.oauth.privateKeyJwt.privateKey = generateTestKey("RS256").pem;
  await expect(connection.client.callTool({ name: "echo" })).rejects.toThrow(/privateKeyJwt/);
  expect(f.exchanges).toHaveLength(1);
  expect(f.authorizations).toHaveLength(1);
  expect(await f.stored()).toEqual(before);
  expect(browser.open).not.toHaveBeenCalled();
});

it.each(["private-key-migration", "keyless-machine"] as const)(
  "refuses reusing a real saved shared browser login for %s",
  async (mode) => {
    const f = await harness.fixture({
      grantType: "authorization_code",
      clientMetadataUrl: sharedDocument.client_id,
      privateKeyJwt: undefined,
    });
    await f.login();
    const before = await f.stored();
    expect(before?.clientInfo).toMatchObject({
      clientId: sharedDocument.client_id,
      registrationType: "cimd",
    });
    const marker = join(harness.scratch(), "ran");
    if (mode === "private-key-migration") {
      f.oauth.clientMetadataUrl = "https://jwt.example/replacement.json";
      f.oauth.privateKeyJwt = {
        privateKey: `!touch '${marker}'; printf sentinel`,
        algorithm: "ES256",
      };
    } else {
      f.oauth.grantType = "client_credentials";
    }
    const error = await f.start().catch((cause: unknown) => cause);
    assert(error instanceof OAuthError);
    expect(error.code).toBe(OAuthErrorCode.InvalidRequest);
    expect(error.message).toMatch(
      mode === "keyless-machine" ? /shared browser registration/ : /privateKeyJwt|shared browser/,
    );
    expect(existsSync(marker)).toBe(false);
    expect(f.exchanges).toHaveLength(1);
    expect(f.authorizations).toHaveLength(1);
    expect(await f.stored()).toEqual(before);
  },
);

it.each(["configured", "opaque-dcr"])(
  "does not classify a %s client by its URL-shaped ID",
  async (kind) => {
    const f = await harness.fixture({
      clientId: sharedDocument.client_id,
      clientMetadataUrl: "https://jwt.example/unused.json",
    });
    if (kind === "opaque-dcr") {
      delete f.oauth.clientId;
      await saveAuthEntry(
        { serverName: f.name, serverUrl: f.definition.url },
        {
          clientInfo: { clientId: f.id, issuer: f.origin, redirectUris: [] },
          tokens: { accessToken: "old", issuer: f.origin },
        },
      );
    }
    expect(await f.start()).toEqual({ authorizationUrl: "" });
    expect(f.exchanges[0]?.claims).toMatchObject({ iss: f.id, sub: f.id });
    expect((await f.stored())?.clientInfo?.registrationType).toBeUndefined();
  },
);

it.each(["shared", "secret"])(
  "refuses a stored %s client before signing without rewriting credentials",
  async (kind) => {
    const marker = join(harness.scratch(), "ran");
    const f = await harness.fixture({
      clientMetadataUrl: "https://jwt.example/client.json",
      privateKeyJwt: { privateKey: `!touch '${marker}'; printf sentinel`, algorithm: "ES256" },
    });
    await saveAuthEntry(
      { serverName: f.name, serverUrl: f.definition.url },
      {
        clientInfo: {
          clientId: kind === "shared" ? sharedDocument.client_id : "stored",
          issuer: f.origin,
          redirectUris: [],
          ...(kind === "secret"
            ? { clientSecret: "SECRET_SENTINEL" }
            : { registrationType: "cimd" }),
        },
        tokens: { accessToken: "old", issuer: f.origin },
      },
    );
    const before = await f.stored();
    await expect(f.start()).rejects.toThrow(/privateKeyJwt/);
    expect(existsSync(marker)).toBe(false);
    expect(f.exchanges).toHaveLength(0);
    expect(await f.stored()).toEqual(before);
  },
);
