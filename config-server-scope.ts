import { isDeepStrictEqual } from "node:util";
import { copyNativeOAuthCallbackUrl, getNativeOAuthCallbackUrl } from "./config-native-pi-oauth.ts";
import type { McpConfig, ServerEntry } from "./config-types.ts";
import { copyLiteralSecretFields, getLiteralSecretFingerprint } from "./literal-secrets.ts";

export function authBindingFingerprint(definition: ServerEntry): Record<string, unknown> {
  const nativeCallbackUrl = getNativeOAuthCallbackUrl(definition.oauth);
  const literal = getLiteralSecretFingerprint(definition);
  const literalAuth =
    literal !== undefined && (literal.bearerToken || literal.headers.length > 0)
      ? { bearerToken: literal.bearerToken, headers: literal.headers }
      : undefined;
  return {
    url: definition.url,
    headers: definition.headers,
    auth: definition.auth,
    bearerToken: definition.bearerToken,
    bearerTokenEnv: definition.bearerTokenEnv,
    oauth: definition.oauth,
    ...(nativeCallbackUrl !== undefined ? { nativeCallbackUrl } : {}),
    ...(literalAuth !== undefined ? { literalAuth } : {}),
  };
}

export function serverDefinitionsEqual(
  left: ServerEntry | undefined,
  right: ServerEntry | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    isDeepStrictEqual(left, right) &&
    getNativeOAuthCallbackUrl(left.oauth) === getNativeOAuthCallbackUrl(right.oauth) &&
    isDeepStrictEqual(getLiteralSecretFingerprint(left), getLiteralSecretFingerprint(right))
  );
}

export function serverToolExposureOrderEqual(
  left: ServerEntry | undefined,
  right: ServerEntry | undefined,
): boolean {
  return (
    left?.toolExposure === undefined ||
    isDeepStrictEqual(Object.entries(left.toolExposure), Object.entries(right?.toolExposure ?? {}))
  );
}

export function connectionFingerprint(definition: ServerEntry): Record<string, unknown> {
  const literal = getLiteralSecretFingerprint(definition);
  const literalEnv = literal !== undefined && literal.env.length > 0 ? literal.env : undefined;
  return {
    command: definition.command,
    args: definition.args,
    socket: definition.socket,
    env: definition.env,
    cwd: definition.cwd,
    protocolVersion: definition.protocolVersion,
    retryOnTransportFailure: definition.retryOnTransportFailure,
    ...authBindingFingerprint(definition),
    ...(literalEnv !== undefined ? { literalEnv } : {}),
    debug: definition.debug,
    trace: definition.trace,
    requestTimeoutMs: definition.requestTimeoutMs,
  };
}

// In-memory provenance only: config files and caller-supplied definitions cannot assert this flag.
const globalDefinitions = new WeakSet<ServerEntry>();

export function isGlobalServerDefinition(entry: ServerEntry): boolean {
  return globalDefinitions.has(entry);
}

export function setGlobalServerDefinition(entry: ServerEntry, global: boolean): ServerEntry {
  if (global) {
    globalDefinitions.add(entry);
  } else {
    globalDefinitions.delete(entry);
  }
  return entry;
}

export function copyServerDefinitionScope(target: ServerEntry, source: ServerEntry): ServerEntry {
  copyNativeOAuthCallbackUrl(target.oauth, source.oauth);
  copyLiteralSecretFields(target, source);
  return setGlobalServerDefinition(target, isGlobalServerDefinition(source));
}

export function cloneMcpConfig(config: McpConfig): McpConfig {
  const clone = structuredClone(config);
  for (const [name, definition] of Object.entries(clone.mcpServers)) {
    const source = config.mcpServers[name];
    if (source !== undefined) {
      copyServerDefinitionScope(definition, source);
    }
  }
  return clone;
}
