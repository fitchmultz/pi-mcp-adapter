import assert from "node:assert/strict";
import {
  constants,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  verify,
  type JsonWebKey,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  completeAuthFromInput,
  createOAuthRuntime,
  extractOAuthConfig,
  shutdownOAuth,
  startAuth,
  type McpOAuthRuntime,
} from "../mcp-auth-flow.ts";
import { clearAllCredentials, getAuthForUrl, type AuthEntry } from "../mcp-auth.ts";
import { ensureCallbackServer } from "../mcp-callback-server.ts";
import { getOAuthCallbackPort, McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { McpServerManager } from "../server-manager.ts";
import type { OAuthConfig, ServerEntry } from "../types.ts";
import {
  decodeJwt,
  machineDocumentSchema,
  machineMessageSchema,
  machineResult,
  MachineHttpServer,
  machineJson,
  privateKeyClaimsSchema,
  readMachineBody,
  requiredFormValue,
  type MachineMessage,
} from "./fixtures/oauth-machine-wire.ts";

export interface TestKeyPair {
  pem: string;
  jwk: JsonWebKey;
  publicJwk: JsonWebKey;
  algorithm: string;
}

export type PrivateKeyJwtClaims = z.infer<typeof privateKeyClaimsSchema>;

export type SigningFixtureConfig = Omit<OAuthConfig, "privateKeyJwt"> & {
  privateKeyJwt?: OAuthConfig["privateKeyJwt"];
};

export interface PrivateKeyJwtExchange {
  params: URLSearchParams;
  authorization?: string | undefined;
  claims?: PrivateKeyJwtClaims;
  header?: Record<string, unknown>;
}

export interface PrivateKeyJwtFixture {
  name: string;
  origin: string;
  pair: TestKeyPair;
  id: string;
  definition: ServerEntry & { url: string };
  oauth: OAuthConfig;
  runtime: McpOAuthRuntime;
  manager: McpServerManager;
  exchanges: PrivateKeyJwtExchange[];
  requests: MachineMessage[];
  authorizations: URL[];
  registrations: object[];
  documentFetches: string[];
  state: { verificationKey: JsonWebKey; issuer: string | undefined; publicMcp: boolean };
  stored: () => Promise<AuthEntry | undefined>;
  start: () => ReturnType<typeof startAuth>;
  provider: (signal?: AbortSignal) => McpOAuthProvider;
  expire: () => void;
  connect: () => ReturnType<McpServerManager["connect"]>;
  login: () => Promise<void>;
}

export interface PrivateKeyJwtHarness {
  fixture: (config?: SigningFixtureConfig, pair?: TestKeyPair) => Promise<PrivateKeyJwtFixture>;
  scratch: () => string;
  cleanup: () => Promise<void>;
}

export function generateTestKey(algorithm = "ES256"): TestKeyPair {
  let pair: ReturnType<typeof generateKeyPairSync>;
  if (algorithm.startsWith("Ed")) {
    pair = generateKeyPairSync("ed25519");
  } else if (algorithm.startsWith("ES")) {
    pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  } else {
    pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  }
  return {
    pem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    jwk: pair.privateKey.export({ format: "jwk" }),
    publicJwk: pair.publicKey.export({ format: "jwk" }),
    algorithm,
  };
}

function buildOAuthConfig(
  config: SigningFixtureConfig,
  id: string,
  pair: TestKeyPair,
): OAuthConfig {
  const { privateKeyJwt, ...options } = config;
  const signing =
    "privateKeyJwt" in config ? privateKeyJwt : { privateKey: pair.pem, algorithm: pair.algorithm };
  const oauth: OAuthConfig = {
    clientId: id,
    grantType: "client_credentials",
    ...options,
    ...(signing === undefined ? {} : { privateKeyJwt: signing }),
  };
  if (
    typeof config.clientMetadataUrl === "string" &&
    config.clientMetadataUrl !== "" &&
    config.clientId === undefined
  ) {
    delete oauth.clientId;
  }
  return oauth;
}

export function createPrivateKeyJwtHarness(onRedirect: () => void): PrivateKeyJwtHarness {
  const cleanups: Array<() => void | Promise<void>> = [];

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-jwt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function fixture(
    config: SigningFixtureConfig = {},
    pair = generateTestKey(),
  ): Promise<PrivateKeyJwtFixture> {
    const name = `jwt-${crypto.randomUUID()}`;
    const runtime = createOAuthRuntime();
    const manager = new McpServerManager();
    manager.setOAuthRuntime(runtime);
    const id =
      config.clientId ??
      (typeof config.clientMetadataUrl === "string"
        ? config.clientMetadataUrl
        : "configured-jwt-client");
    const oauth = buildOAuthConfig(config, id, pair);
    let origin = "";
    const state: PrivateKeyJwtFixture["state"] = {
      verificationKey: pair.publicJwk,
      issuer: undefined,
      publicMcp: false,
    };
    const exchanges: PrivateKeyJwtExchange[] = [];
    const requests: MachineMessage[] = [];
    const authorizations: URL[] = [];
    const documentFetches: string[] = [];
    const registrations: object[] = [];
    const codes = new Map<string, URL>();
    const refreshes = new Set<string>();
    const tokens = new Set<string>();

    function handleMetadata(url: URL, res: ServerResponse): boolean {
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        machineJson(res, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["tools"],
        });
        return true;
      }
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
        machineJson(res, {
          issuer: state.issuer ?? origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
          token_endpoint_auth_signing_alg_values_supported: [pair.algorithm],
          authorization_response_iss_parameter_supported: true,
          client_id_metadata_document_supported: true,
        });
        return true;
      }
      // The AS hosts this document. The adapter never fetches the HTTPS client_id.
      if (url.pathname === "/document") {
        documentFetches.push(requiredFormValue(url.searchParams, "id"));
        machineJson(res, {
          client_id: id,
          token_endpoint_auth_method: "private_key_jwt",
          jwks: { keys: [state.verificationKey] },
        });
        return true;
      }
      if (url.pathname !== "/authorize") {
        return false;
      }
      authorizations.push(url);
      const callback = new URL(requiredFormValue(url.searchParams, "redirect_uri"));
      const code = `code-${authorizations.length}`;
      codes.set(code, url);
      callback.searchParams.set("state", requiredFormValue(url.searchParams, "state"));
      callback.searchParams.set("iss", origin);
      callback.searchParams.set("code", code);
      res.writeHead(302, { location: callback.href }).end();
      return true;
    }

    async function resolvePublicKey(params: URLSearchParams) {
      if (!id.startsWith("https:")) {
        return createPublicKey({ key: state.verificationKey, format: "jwk" });
      }
      const encodedId = encodeURIComponent(requiredFormValue(params, "client_id"));
      const docUrl = `${origin}/document?id=${encodedId}`;
      const doc = machineDocumentSchema.parse(await (await fetch(docUrl)).json());
      assert.equal(doc.client_id, params.get("client_id"));
      assert.equal(doc.token_endpoint_auth_method, "private_key_jwt");
      const first = doc.jwks.keys[0];
      assert(first !== undefined);
      return createPublicKey({ key: first, format: "jwk" });
    }

    async function recordAndValidateAssertion(
      params: URLSearchParams,
      authorization: string | undefined,
    ) {
      const exchange: PrivateKeyJwtExchange = { params, authorization };
      exchanges.push(exchange);
      if (!oauth.privateKeyJwt) {
        assert.deepEqual(
          {
            id: params.get("client_id"),
            assertion: params.has("client_assertion"),
            secret: params.has("client_secret"),
          },
          { id, assertion: false, secret: false },
        );
        return;
      }
      const decoded = decodeJwt(requiredFormValue(params, "client_assertion"));
      const header = decoded.header;
      const claims = privateKeyClaimsSchema.parse(decoded.payload);
      exchange.header = header;
      exchange.claims = claims;
      const valid = verify(
        pair.algorithm.startsWith("Ed") ? null : "sha256",
        decoded.input,
        {
          key: await resolvePublicKey(params),
          dsaEncoding: "ieee-p1363",
          ...(pair.algorithm.startsWith("PS")
            ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }
            : {}),
        },
        decoded.signature,
      );
      assert(valid, "fixture JWT signature");
      assert(claims.exp > Date.now() / 1000, "fixture JWT expiry");
      assert.deepEqual(
        {
          algorithm: header.alg,
          type: header.typ,
          kid: header.kid,
          issuer: claims.iss,
          subject: claims.sub,
          audience: claims.aud,
          client: params.get("client_id"),
          resource: params.get("resource"),
          secret: params.has("client_secret"),
          authorization,
          assertionType: params.get("client_assertion_type"),
        },
        {
          algorithm: pair.algorithm,
          type: "JWT",
          kid: undefined,
          issuer: id,
          subject: id,
          audience: oauth.privateKeyJwt.audience ?? origin,
          client: id,
          resource: `${origin}/mcp`,
          secret: false,
          authorization: undefined,
          assertionType: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        },
      );
    }

    function validateGrant(params: URLSearchParams) {
      const grant = params.get("grant_type");
      if (grant === "authorization_code") {
        const authorization = codes.get(requiredFormValue(params, "code"));
        assert(authorization !== undefined, "fixture authorization code");
        assert.equal(authorization.searchParams.get("client_id"), id);
        assert.equal(
          authorization.searchParams.get("code_challenge"),
          createHash("sha256")
            .update(requiredFormValue(params, "code_verifier"))
            .digest("base64url"),
        );
        assert.equal(authorization.searchParams.get("redirect_uri"), params.get("redirect_uri"));
      } else if (grant === "refresh_token") {
        assert(refreshes.has(requiredFormValue(params, "refresh_token")), "fixture refresh token");
      } else {
        assert.equal(grant, "client_credentials");
      }
    }

    const server = new MachineHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (handleMetadata(url, res)) {
        return;
      }
      const data = await readMachineBody(req);
      if (url.pathname === "/register") {
        registrations.push(z.record(z.string(), z.unknown()).parse(JSON.parse(data)));
        machineJson(res, { error: "registration_not_supported" }, 400);
        return;
      }
      if (url.pathname === "/token") {
        const params = new URLSearchParams(data);
        try {
          await recordAndValidateAssertion(params, req.headers.authorization);
          validateGrant(params);
        } catch {
          machineJson(
            res,
            { error: "invalid_request", error_description: "fixture rejected client assertion" },
            400,
          );
          return;
        }
        const accessToken = `access-${exchanges.length}`;
        const refreshToken = `refresh-${exchanges.length}`;
        tokens.add(accessToken);
        refreshes.add(refreshToken);
        machineJson(res, {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "tools",
        });
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const message = machineMessageSchema.parse(JSON.parse(data));
      requests.push(message);
      const bearer = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (!state.publicMcp && !tokens.has(bearer)) {
        const prmUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
        res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${prmUrl}"` }).end();
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      assert("id" in message, "Expected an MCP request");
      machineJson(res, {
        jsonrpc: "2.0",
        id: message.id,
        result: machineResult(message.method, "jwt", "signed tool"),
      });
    });

    origin = await server.listen();
    const definition: ServerEntry & { url: string } = {
      url: `${origin}/mcp`,
      auth: "oauth",
      oauth,
    };
    const start = (): ReturnType<typeof startAuth> =>
      startAuth(name, definition.url, definition, { runtime });
    const stored = (): Promise<AuthEntry | undefined> =>
      getAuthForUrl({ serverName: name, serverUrl: definition.url });

    cleanups.push(async () => {
      await manager.closeAll();
      await shutdownOAuth(runtime);
      await clearAllCredentials({ serverName: name, serverUrl: definition.url });
      await server.close();
    });

    if (oauth.grantType === "authorization_code" && oauth.redirectUri === undefined) {
      await ensureCallbackServer({ callbackHost: "127.0.0.1", callbackPath: "/callback" });
      oauth.redirectUri = `http://127.0.0.1:${getOAuthCallbackPort()}/callback`;
    }

    return {
      name,
      origin,
      pair,
      id,
      definition,
      oauth,
      runtime,
      manager,
      exchanges,
      requests,
      authorizations,
      registrations,
      documentFetches,
      state,
      stored,
      start,
      provider: (signal?: AbortSignal) =>
        new McpOAuthProvider({
          serverName: name,
          serverUrl: definition.url,
          config: extractOAuthConfig(definition),
          callbacks: { onRedirect },
          runtimeSignal: signal,
          initialState: "fixture-state",
        }),
      expire: () => {
        tokens.clear();
      },
      connect: () => manager.connect(name, definition),
      login: async () => {
        const { authorizationUrl } = await start();
        const location = (await fetch(authorizationUrl, { redirect: "manual" })).headers.get(
          "location",
        );
        assert(location !== null);
        assert.equal((await fetch(location)).status, 200);
        assert.equal(await completeAuthFromInput(name, location, { runtime }), "authenticated");
      },
    };
  }

  async function cleanup(): Promise<void> {
    for (const run of cleanups.reverse()) {
      await run();
    }
    cleanups.length = 0;
  }

  return { fixture, scratch, cleanup };
}
