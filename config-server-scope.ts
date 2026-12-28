import type { ServerEntry } from "./config-types.ts";

export function connectionFingerprint(definition: ServerEntry): Record<string, unknown> {
  return {
    command: definition.command,
    args: definition.args,
    socket: definition.socket,
    env: definition.env,
    cwd: definition.cwd,
    protocolVersion: definition.protocolVersion,
    retryOnTransportFailure: definition.retryOnTransportFailure,
    url: definition.url,
    headers: definition.headers,
    auth: definition.auth,
    bearerToken: definition.bearerToken,
    bearerTokenEnv: definition.bearerTokenEnv,
    oauth: definition.oauth,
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
  return setGlobalServerDefinition(target, isGlobalServerDefinition(source));
}
