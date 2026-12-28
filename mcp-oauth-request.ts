import {
  InsufficientScopeError,
  UnauthorizedError,
  SdkHttpError,
  SseError,
  computeScopeUnion,
} from "@modelcontextprotocol/client";
import { issuersMatch } from "./mcp-oauth-config.ts";
import {
  getOAuthRequest,
  getRuntimeState,
  type McpOAuthRuntime,
  type OAuthRequest,
} from "./mcp-oauth-runtime.ts";
export { getOAuthRequest } from "./mcp-oauth-runtime.ts";

export function isOAuthChallenge(
  error: unknown,
): error is InsufficientScopeError | UnauthorizedError | SdkHttpError | SseError {
  return (
    error instanceof InsufficientScopeError ||
    error instanceof UnauthorizedError ||
    (error instanceof SdkHttpError && error.status === 401) ||
    (error instanceof SseError && error.code === 401)
  );
}

type OAuthRequestBinding = Pick<OAuthRequest, "serverName" | "serverUrl"> & {
  runtime: McpOAuthRuntime;
};

/** Observe native challenges only; no credential reads or auth work here. */
export function recordOAuthChallenge(binding: OAuthRequestBinding, error: unknown): void {
  const { serverName, serverUrl, runtime } = binding;
  if (runtime.signal.aborted || !isOAuthChallenge(error)) {
    return;
  }
  const previous = getOAuthRequest(serverName, serverUrl, runtime);
  const request: OAuthRequest = { ...previous, serverName, serverUrl };
  if (error instanceof InsufficientScopeError) {
    request.challenge = scopeChallenge(previous, error);
  }
  getRuntimeState(runtime).requests.set(serverName, request);
}

function scopeChallenge(
  previous: OAuthRequest | undefined,
  error: InsufficientScopeError,
): NonNullable<OAuthRequest["challenge"]> {
  const requiredScope = computeScopeUnion(previous?.challenge?.requiredScope, error.requiredScope);
  const resourceMetadataUrl = error.resourceMetadataUrl ?? previous?.challenge?.resourceMetadataUrl;
  return {
    ...(requiredScope !== undefined && requiredScope !== "" ? { requiredScope } : {}),
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
  };
}

export function bindOAuthRequestIssuer(binding: OAuthRequestBinding, issuer: string): void {
  const { serverName, serverUrl, runtime } = binding;
  const request = getOAuthRequest(serverName, serverUrl, runtime);
  if (!request) {
    return;
  }
  if (
    request.issuer !== undefined &&
    request.issuer !== "" &&
    !issuersMatch(request.issuer, issuer)
  ) {
    throw new Error(
      `OAuth authorization server issuer changed for ${serverName}; clear credentials before authenticating again`,
    );
  }
  request.issuer = issuer;
}
