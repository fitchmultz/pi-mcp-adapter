import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOAuthRuntime,
  extractOAuthConfig,
  shutdownOAuth,
  startAuth,
  type McpOAuthRuntime,
} from "../mcp-auth-flow.ts";
import { clearAllCredentials, getAuthForUrl, type AuthEntry } from "../mcp-auth.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { McpServerManager } from "../server-manager.ts";
import type { OAuthConfig, ServerEntry } from "../types.ts";
import {
  decodeJwt,
  jwtClaimsSchema,
  machineDocumentSchema,
  machineMessageSchema,
  machineResult,
  requiredFormValue,
  MachineHttpServer,
  machineJson as json,
  readMachineBody as body,
  type MachineMessage,
} from "./fixtures/oauth-machine-wire.ts";

export type CrossAppStage = "idp-discovery" | "idp-token" | "mcp-token";
export type CrossAppIdentity = "secret" | "public" | "private" | "private-cimd";

export interface CrossAppGate {
  started: Promise<void>;
  release: () => void;
  aborted: Promise<void>;
  wasAborted: () => boolean;
  hold: (res: ServerResponse) => Promise<void>;
}

export interface CrossAppFixtureState {
  idToken: string;
  prm: boolean;
  wrongResource: boolean;
  wrongIssuer: boolean;
  wrongIdp: boolean;
  idpError: unknown;
  idpStatus: number;
  rejectTokens: boolean;
  publicMcp: boolean;
  forbidden: boolean;
  toolFailure: number;
  metadata: boolean;
  rejectResourceTokens: boolean;
  heldTool: CrossAppGate | undefined;
  cancelledWork: boolean;
}

export interface CrossAppFixture {
  name: string;
  runtime: McpOAuthRuntime;
  manager: McpServerManager;
  definition: ServerEntry & { url: string };
  oauth: OAuthConfig & { crossAppAccess: NonNullable<OAuthConfig["crossAppAccess"]> };
  state: CrossAppFixtureState;
  stored: () => Promise<AuthEntry | undefined>;
  idp: string;
  as: string;
  resource: string;
  id: string;
  idpRequests: Array<{ path: string; headers: IncomingMessage["headers"]; form?: URLSearchParams }>;
  exchanges: Array<{ headers: IncomingMessage["headers"]; form: URLSearchParams }>;
  requests: Array<MachineMessage & { headers: IncomingMessage["headers"] }>;
  documents: string[];
  registrations: unknown[];
  connect: (signal?: AbortSignal) => ReturnType<McpServerManager["connect"]>;
  start: (signal?: AbortSignal) => ReturnType<typeof startAuth>;
  provider: () => McpOAuthProvider;
  hold: (stage: CrossAppStage) => CrossAppGate;
  holdTool: () => CrossAppGate;
  expire: () => void;
  rotate: () => string;
}

export interface CrossAppHarness {
  fixture: (identity?: CrossAppIdentity) => Promise<CrossAppFixture>;
  scratch: () => string;
  cleanup: () => Promise<void>;
}

function signEs256Jwt(payload: object, key: KeyObject, typ = "JWT"): string {
  const input = [
    Buffer.from(JSON.stringify({ alg: "ES256", typ })).toString("base64url"),
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
  ].join(".");
  const sig = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${sig.toString("base64url")}`;
}

function verifyEs256Claims(token: string, key: KeyObject) {
  const decoded = decodeJwt(token);
  assert(
    verify("sha256", decoded.input, { key, dsaEncoding: "ieee-p1363" }, decoded.signature),
    "fixture JWT signature",
  );
  return jwtClaimsSchema.parse(decoded.payload);
}

function createGate(): CrossAppGate {
  let enter!: () => void;
  let release!: () => void;
  let disconnected!: () => void;
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const aborted = new Promise<void>((resolve) => {
    disconnected = resolve;
  });
  let wasAborted = false;
  return {
    started,
    release,
    aborted,
    wasAborted: () => wasAborted,
    hold: async (res: ServerResponse) => {
      res.once("close", () => {
        if (!res.writableEnded) {
          wasAborted = true;
          disconnected();
        }
      });
      enter();
      await wait;
    },
  };
}

async function verifyMcpClientIdentity(options: {
  identity: CrossAppIdentity;
  id: string;
  asOrigin: string;
  mcpPublicKey: KeyObject;
  form: URLSearchParams;
  authorization: string | undefined;
}): Promise<void> {
  const { identity, id, asOrigin, mcpPublicKey, form, authorization } = options;
  if (identity === "secret") {
    assert.equal(authorization, `Basic ${Buffer.from(`${id}:mcp-secret`).toString("base64")}`);
    return;
  }
  assert.equal(form.get("client_id"), id);
  assert.equal(authorization, undefined);
  let publicKey = mcpPublicKey;
  if (id.startsWith("https:")) {
    const document = machineDocumentSchema.parse(
      await (await fetch(`${asOrigin}/document?id=${encodeURIComponent(id)}`)).json(),
    );
    assert.equal(document.client_id, id);
    assert.equal(
      document.token_endpoint_auth_method,
      identity === "public" ? "none" : "private_key_jwt",
    );
    const first = document.jwks.keys[0];
    assert(first !== undefined);
    publicKey = createPublicKey({ key: first, format: "jwk" });
  }
  if (identity === "public") {
    assert.equal(form.has("client_assertion"), false);
    return;
  }
  assert.partialDeepStrictEqual(
    verifyEs256Claims(requiredFormValue(form, "client_assertion"), publicKey),
    { iss: id, sub: id, aud: asOrigin },
  );
}

function buildCrossAppOAuthConfig(options: {
  identity: CrossAppIdentity;
  id: string;
  idp: string;
  idToken: string;
  mcpPrivateKey: KeyObject;
}): OAuthConfig & { crossAppAccess: NonNullable<OAuthConfig["crossAppAccess"]> } {
  const { identity, id, idp, idToken, mcpPrivateKey } = options;
  const oauth: OAuthConfig & { crossAppAccess: NonNullable<OAuthConfig["crossAppAccess"]> } = {
    crossAppAccess: { idpUrl: idp, clientId: "idp-client", idToken, clientSecret: "idp-secret" },
  };
  if (id.startsWith("https:")) {
    oauth.clientMetadataUrl = id;
  } else {
    oauth.clientId = id;
  }
  if (identity === "secret") {
    oauth.clientSecret = "mcp-secret";
  } else if (identity !== "public") {
    oauth.privateKeyJwt = {
      privateKey: mcpPrivateKey.export({ format: "jwk" }),
      algorithm: "ES256",
    };
  }
  return oauth;
}

export function createCrossAppHarness(onRedirect: () => void): CrossAppHarness {
  const cleanups: Array<() => void | Promise<void>> = [];

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-caa-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function fixture(identity: CrossAppIdentity = "secret"): Promise<CrossAppFixture> {
    const name = `caa-${crypto.randomUUID()}`;
    const runtime = createOAuthRuntime();
    const manager = new McpServerManager();
    manager.setOAuthRuntime(runtime);
    const idpKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const mcpKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
    let idp = "";
    let asOrigin = "";
    let resource = "";
    const id =
      identity.includes("cimd") || identity === "public"
        ? "https://caa.example/client.json"
        : "mcp-client";
    const holds = new Map<CrossAppStage, CrossAppGate>();
    const idpRequests: CrossAppFixture["idpRequests"] = [];
    const exchanges: CrossAppFixture["exchanges"] = [];
    const requests: CrossAppFixture["requests"] = [];
    const documents: string[] = [];
    const registrations: unknown[] = [];
    const tokens = new Set<string>();
    const state: CrossAppFixtureState = {
      idToken: "",
      prm: true,
      wrongResource: false,
      wrongIssuer: false,
      wrongIdp: false,
      idpError: undefined,
      idpStatus: 400,
      rejectTokens: false,
      publicMcp: false,
      forbidden: false,
      toolFailure: 0,
      metadata: true,
      rejectResourceTokens: false,
      heldTool: undefined,
      cancelledWork: false,
    };

    const idpServer = new MachineHttpServer(async (req, res) => {
      const path = req.url ?? "/";
      const row: CrossAppFixture["idpRequests"][number] = { path, headers: req.headers };
      idpRequests.push(row);
      if (path === "/.well-known/oauth-authorization-server") {
        res.writeHead(404).end();
        return;
      }
      if (path === "/.well-known/openid-configuration") {
        await holds.get("idp-discovery")?.hold(res);
        json(res, {
          issuer: state.wrongIdp ? "https://wrong-idp.example" : idp,
          authorization_endpoint: `${idp}/authorize`,
          token_endpoint: `${idp}/token`,
          jwks_uri: `${idp}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
        });
        return;
      }
      row.form = new URLSearchParams(await body(req));
      await holds.get("idp-token")?.hold(res);
      if (state.idpError !== undefined) {
        json(res, state.idpError, state.idpStatus);
        return;
      }
      try {
        assert.equal(path, "/token");
        assert.partialDeepStrictEqual(Object.fromEntries(row.form), {
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          requested_token_type: "urn:ietf:params:oauth:token-type:id-jag",
          subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
          audience: asOrigin,
          resource: `${resource}/mcp`,
          client_id: "idp-client",
          subject_token: state.idToken,
        });
        assert.equal(
          row.form.get("client_secret"),
          oauth.crossAppAccess.clientSecret === undefined ? null : "idp-secret",
        );
        const original = verifyEs256Claims(
          requiredFormValue(row.form, "subject_token"),
          idpKey.publicKey,
        );
        assert.equal(original.aud, "idp-client");
        json(res, {
          access_token: signEs256Jwt(
            {
              iss: idp,
              sub: "user",
              aud: asOrigin,
              resource: `${resource}/mcp`,
              client_id: id,
              exp: Math.floor(Date.now() / 1000) + 300,
            },
            idpKey.privateKey,
            "oauth-id-jag+jwt",
          ),
          issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
          token_type: "N_A",
        });
      } catch {
        json(
          res,
          { error: "invalid_request", error_description: "fixture identity rejection" },
          400,
        );
      }
    });
    idp = await idpServer.listen();

    const authMethod = {
      secret: "client_secret_basic",
      public: "none",
      private: "private_key_jwt",
      "private-cimd": "private_key_jwt",
    }[identity];

    const asServer = new MachineHttpServer(async (req, res) => {
      const urlPath = req.url ?? "/";
      if (urlPath.startsWith("/.well-known/")) {
        if (!state.metadata) {
          res.writeHead(404).end();
          return;
        }
        json(res, {
          issuer: state.wrongIssuer ? "https://wrong-as.example" : asOrigin,
          authorization_endpoint: `${asOrigin}/authorize`,
          token_endpoint: `${asOrigin}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
          token_endpoint_auth_methods_supported: [authMethod],
          client_id_metadata_document_supported: true,
        });
        return;
      }
      if (urlPath.startsWith("/document")) {
        const documentId = new URL(urlPath, asOrigin).searchParams.get("id");
        assert(documentId !== null);
        documents.push(documentId);
        json(res, {
          client_id: id,
          redirect_uris: [],
          grant_types: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
          token_endpoint_auth_method: identity === "public" ? "none" : "private_key_jwt",
          jwks: { keys: [mcpKey.publicKey.export({ format: "jwk" })] },
        });
        return;
      }
      const form = new URLSearchParams(await body(req));
      if (urlPath === "/register") {
        registrations.push(Object.fromEntries(form));
        json(res, { error: "unsupported" }, 400);
        return;
      }
      if (urlPath !== "/token") {
        res.writeHead(404).end();
        return;
      }
      exchanges.push({ headers: req.headers, form });
      await holds.get("mcp-token")?.hold(res);
      try {
        const grant = verifyEs256Claims(requiredFormValue(form, "assertion"), idpKey.publicKey);
        assert.partialDeepStrictEqual(grant, {
          aud: asOrigin,
          resource: `${resource}/mcp`,
          client_id: id,
          iss: idp,
        });
        assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        assert.equal(form.get("resource"), `${resource}/mcp`);
        assert.equal(form.has("subject_token"), false);
        assert.equal(form.has("client_secret"), false);
        await verifyMcpClientIdentity({
          identity,
          id,
          asOrigin,
          mcpPublicKey: mcpKey.publicKey,
          form,
          authorization: req.headers.authorization,
        });
        if (state.rejectTokens) {
          json(res, { error: "invalid_grant" }, 400);
          return;
        }
        const token = `access-${exchanges.length}`;
        tokens.add(token);
        json(res, {
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
          scope: form.get("scope") ?? undefined,
        });
      } catch {
        json(res, { error: "invalid_request", error_description: "fixture grant rejection" }, 400);
      }
    });
    asOrigin = await asServer.listen();

    function handleResourceMetadata(path: string, res: ServerResponse): boolean {
      if (path.startsWith("/.well-known/oauth-protected-resource")) {
        if (!state.prm) {
          res.writeHead(404).end();
          return true;
        }
        json(res, {
          resource: state.wrongResource ? "https://wrong-resource.example/mcp" : `${resource}/mcp`,
          authorization_servers: [asOrigin],
          scopes_supported: ["tools"],
        });
        return true;
      }
      // Missing PRM must still reach the same AS to isolate the absent resource.
      if (path.startsWith("/.well-known/")) {
        json(res, {
          issuer: resource,
          authorization_endpoint: `${asOrigin}/authorize`,
          token_endpoint: `${asOrigin}/token`,
          response_types_supported: ["code"],
        });
        return true;
      }
      return false;
    }

    async function handleTool(method: string, res: ServerResponse): Promise<boolean> {
      if (method !== "tools/call") {
        return false;
      }
      if (state.heldTool) {
        await state.heldTool.hold(res);
        if (state.cancelledWork) {
          res.writeHead(499).end();
          return true;
        }
      }
      if (state.forbidden) {
        res
          .writeHead(403, {
            "www-authenticate": 'Bearer error="insufficient_scope", scope="extra"',
          })
          .end();
        return true;
      }
      if (state.toolFailure++ === 0 && definition.retryOnTransportFailure === true) {
        res.writeHead(503).end("unavailable");
        return true;
      }
      return false;
    }

    const resourceServer = new MachineHttpServer(async (req, res) => {
      if (handleResourceMetadata(req.url ?? "/", res)) {
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const message = machineMessageSchema.parse(JSON.parse(await body(req)));
      requests.push({ ...message, headers: req.headers });
      if (
        !state.publicMcp &&
        (state.rejectResourceTokens ||
          !tokens.has(req.headers.authorization?.replace(/^Bearer /, "") ?? ""))
      ) {
        const prmUrl = `${resource}/.well-known/oauth-protected-resource/mcp`;
        res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${prmUrl}"` }).end();
        return;
      }
      if (message.method === "notifications/cancelled") {
        state.cancelledWork = true;
        state.heldTool?.release();
        res.writeHead(202).end();
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (await handleTool(message.method, res)) {
        return;
      }
      assert("id" in message, "Expected an MCP request");
      json(res, {
        jsonrpc: "2.0",
        id: message.id,
        result: machineResult(message.method, "caa", "enterprise tool"),
      });
    });
    resource = await resourceServer.listen();

    state.idToken = signEs256Jwt(
      { iss: idp, aud: "idp-client", sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 },
      idpKey.privateKey,
    );
    const oauth = buildCrossAppOAuthConfig({
      identity,
      id,
      idp,
      idToken: state.idToken,
      mcpPrivateKey: mcpKey.privateKey,
    });
    const definition: ServerEntry & { url: string } = {
      url: `${resource}/mcp`,
      auth: "oauth",
      headers: { "X-Resource-Only": "resource-secret" },
      oauth,
    };
    const stored = (): Promise<AuthEntry | undefined> =>
      getAuthForUrl({ serverName: name, serverUrl: definition.url });

    cleanups.push(async () => {
      for (const hold of holds.values()) {
        hold.release();
      }
      state.heldTool?.release();
      await manager.closeAll();
      await shutdownOAuth(runtime);
      await clearAllCredentials({ serverName: name, serverUrl: definition.url });
      for (const server of [resourceServer, asServer, idpServer]) {
        await server.close();
      }
    });

    return {
      name,
      runtime,
      manager,
      definition,
      oauth,
      state,
      stored,
      idp,
      as: asOrigin,
      resource,
      id,
      idpRequests,
      exchanges,
      requests,
      documents,
      registrations,
      connect: (signal?: AbortSignal) => manager.connect(name, definition, signal),
      start: (signal?: AbortSignal) =>
        startAuth(name, definition.url, definition, { runtime, ...(signal ? { signal } : {}) }),
      provider: () =>
        new McpOAuthProvider({
          serverName: name,
          serverUrl: definition.url,
          config: extractOAuthConfig(definition),
          callbacks: { onRedirect },
          runtimeSignal: runtime.signal,
        }),
      hold: (stage: CrossAppStage) => {
        const hold = createGate();
        holds.set(stage, hold);
        return hold;
      },
      holdTool: () => {
        const hold = createGate();
        state.heldTool = hold;
        return hold;
      },
      expire: () => {
        tokens.clear();
      },
      rotate: () => {
        state.idToken = signEs256Jwt(
          { iss: idp, aud: "idp-client", sub: "user", jti: crypto.randomUUID() },
          idpKey.privateKey,
        );
        return state.idToken;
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
