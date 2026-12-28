import {
  discoverAndRequestJwtAuthGrant,
  type FetchLike,
  createPrivateKeyJwtAuth,
  OAuthError,
  OAuthErrorCode,
  type AddClientAuthentication,
  type StoredOAuthClientInformation,
} from "@modelcontextprotocol/client";
import { isRecord } from "./mcp-oauth-config.ts";
import { resolveCommandSecret } from "./utils.ts";
import type { OAuthPrivateKeyJwtConfig, OAuthCrossAppAccessConfig } from "./types.ts";

export async function requestCrossAppGrant(
  config: OAuthCrossAppAccessConfig,
  binding: { audience: string; resource: string; scope: string | undefined; signal?: AbortSignal },
  fetchFn: FetchLike,
): ReturnType<typeof discoverAndRequestJwtAuthGrant> {
  const { audience, resource, scope, signal } = binding;
  const [idpUrl, clientId, idToken, clientSecret] = await Promise.all([
    resolveCommandSecret(config.idpUrl, "OAuth crossAppAccess.idpUrl", signal),
    resolveCommandSecret(config.clientId, "OAuth crossAppAccess.clientId", signal),
    resolveCommandSecret(config.idToken, "OAuth crossAppAccess.idToken", signal),
    resolveCommandSecret(config.clientSecret, "OAuth crossAppAccess.clientSecret", signal),
  ]);
  return await discoverAndRequestJwtAuthGrant({
    idpUrl,
    clientId,
    idToken,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    audience,
    resource,
    ...(scope !== undefined && scope !== "" ? { scope } : {}),
    fetchFn,
  });
}

async function resolvePrivateKey(
  jwt: OAuthPrivateKeyJwtConfig,
  signal?: AbortSignal,
): Promise<OAuthPrivateKeyJwtConfig["privateKey"]> {
  if (typeof jwt.privateKey !== "string") {
    return jwt.privateKey;
  }
  try {
    return await resolveCommandSecret(jwt.privateKey, "OAuth privateKeyJwt.privateKey", signal);
  } catch (error) {
    // This resolver reports outcomes without command text or output.
    throw new OAuthError(
      OAuthErrorCode.InvalidRequest,
      error instanceof Error ? error.message : "OAuth privateKeyJwt private-key resolution failed",
    );
  }
}

function parsePrivateKey(
  key: OAuthPrivateKeyJwtConfig["privateKey"],
): OAuthPrivateKeyJwtConfig["privateKey"] {
  if (typeof key !== "string" || !key.trimStart().startsWith("{")) {
    return key;
  }
  const parsed: unknown = JSON.parse(key);
  if (isRecord(parsed)) {
    return parsed;
  }
  throw new Error("Invalid JWK object");
}

export function privateKeyAuthentication(
  jwt: OAuthPrivateKeyJwtConfig,
  client: StoredOAuthClientInformation,
  signal?: AbortSignal,
): AddClientAuthentication {
  return async (headers, params, url, metadata) => {
    if (client.client_secret !== undefined) {
      throw new OAuthError(
        OAuthErrorCode.InvalidRequest,
        "OAuth privateKeyJwt cannot use a shared-secret client",
      );
    }
    const key = await resolvePrivateKey(jwt, signal);
    try {
      const { algorithm, ...options } = jwt;
      await createPrivateKeyJwtAuth({
        ...options,
        privateKey: parsePrivateKey(key),
        alg: algorithm,
        issuer: client.client_id,
        subject: client.client_id,
      })(headers, params, url, metadata);
    } catch {
      throw new OAuthError(
        OAuthErrorCode.InvalidRequest,
        "OAuth privateKeyJwt could not sign an assertion; check the private key and algorithm",
      );
    }
  };
}

function secretAuthMethod(
  client: StoredOAuthClientInformation,
  metadata: TokenMetadata,
): "client_secret_basic" | "client_secret_post" | "none" {
  if (client.client_secret === undefined || client.client_secret === "") {
    return "none";
  }
  const registered =
    "token_endpoint_auth_method" in client ? client.token_endpoint_auth_method : undefined;
  if (
    registered === "client_secret_basic" ||
    registered === "client_secret_post" ||
    registered === "none"
  ) {
    return registered;
  }
  const supported = metadata?.token_endpoint_auth_methods_supported ?? [];
  if (supported.includes("client_secret_basic")) {
    return "client_secret_basic";
  }
  if (supported.includes("client_secret_post") || !supported.includes("none")) {
    return "client_secret_post";
  }
  return "none";
}

/** Form-urlencoding per RFC 6749 §2.3.1 + Appendix B (`application/x-www-form-urlencoded`). */
function formUrlEncode(value: string): string {
  return new URLSearchParams([[value, ""]]).toString().slice(0, -1);
}

type TokenMetadata = Parameters<AddClientAuthentication>[3];
export function secretAuthentication(
  client: StoredOAuthClientInformation,
  metadata?: TokenMetadata,
): AddClientAuthentication {
  const method = secretAuthMethod(client, metadata);
  return (headers, params) => {
    if (method === "client_secret_basic") {
      if (client.client_secret === undefined || client.client_secret === "") {
        throw new Error("client_secret_basic authentication requires a client_secret");
      }
      const credentials = `${formUrlEncode(client.client_id)}:${formUrlEncode(client.client_secret)}`;
      headers.set("Authorization", `Basic ${Buffer.from(credentials).toString("base64")}`);
      return;
    }
    if (!params.has("client_id")) {
      params.set("client_id", client.client_id);
    }
    if (
      method === "client_secret_post" &&
      client.client_secret !== undefined &&
      client.client_secret !== "" &&
      !params.has("client_secret")
    ) {
      params.set("client_secret", client.client_secret);
    }
  };
}

export async function prepareCrossAppTokenParams(
  config: OAuthCrossAppAccessConfig,
  binding: {
    audience: string | undefined;
    resource: string | undefined;
    scope: string | undefined;
    signal?: AbortSignal | undefined;
  },
  fetchFn: FetchLike,
  throwIfInactive: () => void,
): Promise<URLSearchParams> {
  throwIfInactive();
  const { audience, resource, scope, signal } = binding;
  if (audience === undefined || audience === "" || resource === undefined || resource === "") {
    throw new OAuthError(
      OAuthErrorCode.InvalidRequest,
      "OAuth crossAppAccess requires discovered MCP authorization server and protected resource metadata",
    );
  }
  try {
    const result = await requestCrossAppGrant(
      config,
      { audience, resource, scope, ...(signal ? { signal } : {}) },
      fetchFn,
    );
    throwIfInactive();
    const params = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: result.jwtAuthGrant,
    });
    if (scope !== undefined && scope !== "") {
      params.set("scope", scope);
    }
    return params;
  } catch {
    throwIfInactive();
    // IdP errors must not erase the MCP login or expose token-bearing responses/commands.
    throw new OAuthError(
      OAuthErrorCode.InvalidRequest,
      "OAuth crossAppAccess could not obtain an IdP grant; check the IdP configuration and ID-token source",
    );
  }
}

export function clientCredentialsTokenParams(scope: string | undefined): URLSearchParams {
  const params = new URLSearchParams({ grant_type: "client_credentials" });
  if (scope !== undefined && scope !== "") {
    params.set("scope", scope);
  }
  return params;
}

export function applyTokenClientAuthentication(
  jwt: OAuthPrivateKeyJwtConfig | undefined,
  clientInfo: StoredOAuthClientInformation,
  throwIfInactive: () => void,
  signal?: AbortSignal,
): AddClientAuthentication {
  return async (headers, params, url, metadata) => {
    if (jwt) {
      await privateKeyAuthentication(jwt, clientInfo, signal)(headers, params, url, metadata);
      throwIfInactive();
      params.set("client_id", clientInfo.client_id);
      return;
    }
    await secretAuthentication(clientInfo, metadata)(headers, params, url, metadata);
  };
}
