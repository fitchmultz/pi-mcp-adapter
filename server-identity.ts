import { hash } from "node:crypto";
import { asObjectRecord } from "./mcp-output-values.ts";
import type { McpConfig, ServerEntry } from "./types.ts";
import {
  interpolateEnvRecord,
  interpolateSecretExpression,
  resolveBearerToken,
  resolveConfigPath,
  resolveServerUrl,
} from "./utils.ts";

function normalizeHashValue(value: unknown): unknown {
  if (typeof value === "string") {
    return interpolateSecretExpression(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeHashValue);
  }
  const record = asObjectRecord(value);
  if (record !== undefined) {
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [key, normalizeHashValue(entry)]),
    );
  }
  return value;
}

const defaultStdioDirectories = new WeakMap<ServerEntry, string>();

export function getServerDefaultCwd(definition: ServerEntry): string {
  return defaultStdioDirectories.get(definition) ?? process.cwd();
}

/** Record the transport's default cwd without turning it into an explicit config override. */
export function bindServerWorkingDirectories(config: McpConfig, cwd: string): McpConfig {
  for (const definition of Object.values(config.mcpServers)) {
    if (
      typeof definition.command === "string" &&
      definition.command !== "" &&
      definition.cwd === undefined
    ) {
      defaultStdioDirectories.set(definition, cwd);
    }
  }
  return config;
}

export type ServerIdentity = {
  [
    Key in
      | "command"
      | "args"
      | "auth"
      | "bearerTokenEnv"
      | "exposeResources"
      | "exposeSkills"
      | "includeTools"
      | "excludeTools"
  ]: ServerEntry[Key];
} & {
  socket: string | undefined;
  env: Record<string, string> | undefined;
  cwd: string | undefined;
  url: string | undefined;
  headers: Record<string, string> | undefined;
  oauth: unknown;
  bearerToken: string | undefined;
  toolExposure?: [string, NonNullable<ServerEntry["toolExposure"]>[string]][];
};

export function resolveServerIdentity(definition: ServerEntry): ServerIdentity {
  // Hash only fields that affect server identity and tool/resource output.
  // Exclude lifecycle, idleTimeout, requestTimeoutMs, debug — those are runtime behavior settings
  // that don't change which tools a server exposes.
  return {
    command: definition.command,
    args: definition.args,
    socket: resolveConfigPath(definition.socket),
    env: interpolateEnvRecord(definition.env),
    cwd: resolveConfigPath(definition.cwd),
    url: resolveServerUrl(definition),
    headers: interpolateEnvRecord(definition.headers),
    auth: definition.auth,
    oauth: normalizeHashValue(definition.oauth),
    bearerToken: resolveBearerToken(definition),
    bearerTokenEnv: definition.bearerTokenEnv,
    exposeResources: definition.exposeResources,
    exposeSkills: definition.exposeSkills,
    includeTools: definition.includeTools,
    excludeTools: definition.excludeTools,
    ...(definition.toolExposure !== undefined
      ? { toolExposure: Object.entries(definition.toolExposure) }
      : {}),
  };
}

export function hashServerIdentity(identity: ServerIdentity): string {
  return hash("sha256", stableStringify(identity), "hex");
}

function currentServerHash(
  identity: ServerIdentity,
  definition: ServerEntry,
  defaultCwd: string,
): string {
  const currentIdentity = {
    ...identity,
    cwd:
      identity.cwd ??
      (typeof definition.command === "string" && definition.command !== ""
        ? defaultCwd
        : undefined),
    protocolVersion: definition.protocolVersion,
  };
  return hashServerIdentity(currentIdentity);
}

export function computeServerHash(
  definition: ServerEntry,
  defaultCwd = getServerDefaultCwd(definition),
  identity = resolveServerIdentity(definition),
): string {
  return currentServerHash(identity, definition, defaultCwd);
}

export function computeSafeServerHash(definition: ServerEntry): string | undefined {
  try {
    return computeServerHash(definition);
  } catch {
    return undefined;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const serialized: unknown = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(asObjectRecord(value) ?? {}).sort(([left], [right]) =>
    left < right ? -1 : Number(left > right),
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}
