import {
  OAuthError,
  OAuthErrorCode,
  type OAuthDiscoveryState,
  type StoredOAuthTokens,
  type StoredOAuthClientInformation,
} from "@modelcontextprotocol/client";
import type { AuthEntry, StoredTokens, StoredClientInfo } from "./mcp-auth.ts";
import { isNonInteractiveOAuth } from "./types.ts";
import {
  loopbackRedirectsMatch,
  issuersMatch,
  oauthModeLabel,
  type McpOAuthConfig,
} from "./mcp-oauth-config.ts";
import sharedClientMetadata from "./docs/client-metadata.json" with { type: "json" };

export function matchesStoredRedirect(info: StoredClientInfo, redirect: string): boolean {
  const uris = info.redirectUris;
  return (
    Array.isArray(uris) &&
    (uris.includes(redirect) ||
      (info.registrationType === "cimd" &&
        uris.some((uri) => loopbackRedirectsMatch(redirect, uri))))
  );
}

function isConfiguredClientStub(clientInfo: StoredClientInfo): boolean {
  return (
    clientInfo.configPreRegistered === true ||
    (clientInfo.clientSecret === undefined &&
      clientInfo.clientIdIssuedAt === undefined &&
      clientInfo.clientSecretExpiresAt === undefined &&
      clientInfo.redirectUris === undefined)
  );
}

function validateStoredRegistration(clientInfo: StoredClientInfo, config: McpOAuthConfig): void {
  if (!(config.privateKeyJwt || isNonInteractiveOAuth(config))) {
    return;
  }
  if (
    clientInfo.registrationType === "cimd" &&
    clientInfo.clientId === sharedClientMetadata.client_id
  ) {
    throw new OAuthError(
      OAuthErrorCode.InvalidRequest,
      `OAuth ${oauthModeLabel(config)} cannot use the saved shared browser registration; configure its own clientId or replace that login`,
    );
  }
}

export function canUseStoredClient(
  clientInfo: StoredClientInfo,
  config: McpOAuthConfig,
  issuer?: string,
): boolean {
  if (isConfiguredClientStub(clientInfo)) {
    return false;
  }
  if (config.clientRegistration === "cimd" && clientInfo.registrationType !== "cimd") {
    return false;
  }
  validateStoredRegistration(clientInfo, config);
  const expires = clientInfo.clientSecretExpiresAt;
  if (expires !== undefined && expires !== 0 && expires < Date.now() / 1000) {
    return false;
  }
  return compatibleIssuer(clientInfo.issuer, issuer);
}

export function assertCimdRegistrationAllowed(
  config: McpOAuthConfig,
  serverName: string,
  clientMetadataUrl: string | undefined,
  discoveryState: OAuthDiscoveryState | undefined,
): void {
  if (config.clientRegistration !== "cimd") {
    return;
  }
  if (clientMetadataUrl === undefined) {
    throw new OAuthError(
      OAuthErrorCode.InvalidClientMetadata,
      `OAuth clientRegistration "cimd" is configured for ${serverName}, but no eligible Client ID Metadata Document URL is available`,
    );
  }
  if (
    discoveryState !== undefined &&
    discoveryState.authorizationServerMetadata?.client_id_metadata_document_supported !== true
  ) {
    throw new OAuthError(
      OAuthErrorCode.InvalidClientMetadata,
      `OAuth server for ${serverName} does not support Client ID Metadata Documents; refusing dynamic client registration because clientRegistration is "cimd"`,
    );
  }
}

function compatibleIssuer(stored: string | undefined, current: string | undefined): boolean {
  if (stored === undefined || stored === "" || current === undefined || current === "") {
    return true;
  }
  return issuersMatch(stored, current);
}

export function hasStoredIssuerMismatch(
  entry: AuthEntry | undefined,
  issuer: string | undefined,
): boolean {
  if (!entry || issuer === undefined || issuer === "") {
    return false;
  }
  const storedIssuers = [entry.clientInfo?.issuer, entry.tokens?.issuer].filter(
    (storedIssuer): storedIssuer is string => storedIssuer !== undefined,
  );
  return storedIssuers.some((storedIssuer) => !issuersMatch(storedIssuer, issuer));
}

export function storedTokenInformation(tokens: StoredTokens): StoredOAuthTokens {
  return {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    refresh_token: tokens.refreshToken,
    expires_in:
      tokens.expiresAt !== undefined && tokens.expiresAt !== 0
        ? Math.max(0, Math.floor(tokens.expiresAt - Date.now() / 1000))
        : undefined,
    scope: tokens.scope,
    ...(tokens.issuer !== undefined ? { issuer: tokens.issuer } : {}),
  };
}

export function toStoredTokens(
  tokens: StoredOAuthTokens,
  issuer: string | undefined,
): StoredTokens {
  return {
    accessToken: tokens.access_token,
    ...(tokens.refresh_token !== undefined && tokens.refresh_token !== ""
      ? { refreshToken: tokens.refresh_token }
      : {}),
    // Preserve expiry even when expires_in is 0 (e.g. the SDK re-saving an
    // already-expired token) so expired tokens stay expired instead of
    // being persisted as never-expiring.
    ...(tokens.expires_in !== undefined
      ? { expiresAt: Date.now() / 1000 + tokens.expires_in }
      : {}),
    ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
    ...(issuer !== undefined ? { issuer } : {}),
  };
}

export function clientRegistration(
  info: StoredOAuthClientInformation,
  details: {
    issuer: string | undefined;
    redirectUrl: string | undefined;
    clientMetadataUrl: string | undefined;
    documentSupported: boolean;
  },
): StoredClientInfo {
  const redirectUris = registrationRedirects(info, details.redirectUrl);
  const tokenEndpointAuthMethod =
    "token_endpoint_auth_method" in info &&
    typeof info.token_endpoint_auth_method === "string" &&
    info.token_endpoint_auth_method !== ""
      ? info.token_endpoint_auth_method
      : undefined;
  const clientInfo: StoredClientInfo = {
    clientId: info.client_id,
    ...(info.client_secret !== undefined ? { clientSecret: info.client_secret } : {}),
    ...(info.client_id_issued_at !== undefined
      ? { clientIdIssuedAt: info.client_id_issued_at }
      : {}),
    ...(info.client_secret_expires_at !== undefined
      ? { clientSecretExpiresAt: info.client_secret_expires_at }
      : {}),
    ...(tokenEndpointAuthMethod !== undefined ? { tokenEndpointAuthMethod } : {}),
    redirectUris,
    // Native CIMD saves only client_id + issuer; DCR's full schema requires redirect_uris.
    ...(info.client_id === details.clientMetadataUrl &&
    !("redirect_uris" in info) &&
    details.documentSupported
      ? { registrationType: "cimd" as const }
      : {}),
    ...(details.issuer !== undefined ? { issuer: details.issuer } : {}),
  };
  return clientInfo;
}

function registrationRedirects(info: StoredOAuthClientInformation, redirectUrl?: string): unknown {
  return (
    ("redirect_uris" in info ? info.redirect_uris : undefined) ??
    (redirectUrl !== undefined && redirectUrl !== "" ? [redirectUrl] : [])
  );
}

export function storedClientInformation(
  clientInfo: StoredClientInfo,
): StoredOAuthClientInformation {
  return {
    client_id: clientInfo.clientId,
    client_secret: clientInfo.clientSecret,
    ...(clientInfo.tokenEndpointAuthMethod !== undefined
      ? { token_endpoint_auth_method: clientInfo.tokenEndpointAuthMethod }
      : {}),
    ...(clientInfo.clientIdIssuedAt !== undefined
      ? { client_id_issued_at: clientInfo.clientIdIssuedAt }
      : {}),
    ...(clientInfo.clientSecretExpiresAt !== undefined
      ? { client_secret_expires_at: clientInfo.clientSecretExpiresAt }
      : {}),
    ...(clientInfo.redirectUris !== undefined ? { redirect_uris: clientInfo.redirectUris } : {}),
    ...(clientInfo.issuer !== undefined ? { issuer: clientInfo.issuer } : {}),
  };
}
