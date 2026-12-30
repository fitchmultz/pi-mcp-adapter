import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import {
  DecryptedServerSecrets,
  hasControlCharacters,
  httpUrlOrigin,
  IDLE_TIMEOUT_RANGE,
  isTimeoutInRange,
  isValidBearerToken,
  isValidSettingEntryName,
  type PublicMcpServer,
  REQUEST_TIMEOUT_RANGE,
  setOwnRecordValue,
  type UpsertHttpServer,
  type UpsertMcpServer,
  type UpsertStdioServer,
} from "./settings-contract.ts";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const SENSITIVE_PLAIN_HEADER_NAMES = new Set(["authorization", "proxy-authorization", "cookie"]);

export interface SecretMetadata {
  readonly hasBearerToken: boolean;
  readonly secretHeaderNames: readonly string[];
  readonly secretEnvNames: readonly string[];
}

export function validateServerName(raw: string): string {
  const name = raw.trim();
  if (name === "" || CONTROL_CHARS.test(name)) {
    throw invalid("args", "Enter a valid MCP server name.");
  }
  return name;
}

function validateHttpUrl(raw: string): string {
  const url = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid("args", "Enter a valid http:// or https:// MCP server URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalid("args", "MCP server URLs must use http:// or https://.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw invalid(
      "args",
      "Do not include credentials in the server URL. Use the Bearer token or secret header fields instead.",
    );
  }
  return url;
}

function validateCommand(raw: string): string {
  const command = raw.trim();
  if (command === "" || CONTROL_CHARS.test(command)) {
    throw invalid("args", "Enter a valid command for the stdio MCP server.");
  }
  return command;
}

function trimmedKeys(
  raw: Readonly<Record<string, string>> | undefined,
  caseInsensitive = false,
): Set<string> {
  const keys = new Set<string>();
  if (raw === undefined) {
    return keys;
  }
  for (const key of Object.keys(raw)) {
    const trimmed = key.trim();
    if (trimmed !== "") {
      keys.add(caseInsensitive ? trimmed.toLowerCase() : trimmed);
    }
  }
  return keys;
}

function deleteMatchingKey(
  record: Record<string, string>,
  target: string,
  caseInsensitive: boolean,
): void {
  if (!caseInsensitive) {
    delete record[target];
    return;
  }
  const needle = target.toLowerCase();
  for (const existingKey of Object.keys(record)) {
    if (existingKey.toLowerCase() === needle) {
      delete record[existingKey];
    }
  }
}

type EntryKind = "header" | "environment variable";

function validateEntryValue(
  value: string,
  label: string,
  key: string,
  secret: boolean,
  header: boolean,
): void {
  if (secret && value === "") {
    throw invalid("args", `Enter a value for ${label} "${key}".`);
  }
  if (header && hasControlCharacters(value)) {
    throw invalid("args", `The value for ${label} "${key}" cannot contain control characters.`);
  }
  if (!header && value.includes("\0")) {
    throw invalid("args", `The value for ${label} "${key}" cannot contain NUL characters.`);
  }
}

function sanitizeKeyValueMap(
  raw: Readonly<Record<string, string>> | undefined,
  kind: EntryKind,
  options: { secret?: boolean; excludeKeys?: ReadonlySet<string> } = {},
): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const secret = options.secret === true;
  const label = secret ? `secret ${kind}` : kind;
  const isHttpHeaders = kind === "header";
  const result: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!isValidSettingEntryName(rawKey, isHttpHeaders)) {
      throw invalid("args", `Invalid ${label} name.`);
    }
    const normalized = isHttpHeaders ? key.toLowerCase() : key;
    if (seen.has(normalized)) {
      throw invalid("args", `Duplicate ${label} name "${key}".`);
    }
    seen.add(normalized);
    validateEntryValue(value, label, key, secret, isHttpHeaders);
    if (isHttpHeaders && !secret && SENSITIVE_PLAIN_HEADER_NAMES.has(normalized)) {
      throw invalid(
        "args",
        `Do not put "${key}" in plain custom headers. Use the Bearer token or Secret headers fields instead.`,
      );
    }
    if (options.excludeKeys?.has(normalized) === true) {
      continue;
    }
    setOwnRecordValue(result, key, value);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function hasAnySecret(payload: DecryptedServerSecrets): boolean {
  return (
    (payload.bearerToken !== undefined && payload.bearerToken !== "") ||
    (payload.headers !== undefined && Object.keys(payload.headers).length > 0) ||
    (payload.env !== undefined && Object.keys(payload.env).length > 0)
  );
}

function isDecryptedServerSecrets(value: unknown): value is DecryptedServerSecrets {
  return checkValue(DecryptedServerSecrets, value) === undefined;
}

export class InvalidSecretPayloadError extends Error {
  constructor() {
    super("Stored MCP server secret payload is invalid or corrupted.");
    this.name = "InvalidSecretPayloadError";
  }
}

export function httpOriginChanged(existingUrl: string, nextUrl: string): boolean {
  const previousOrigin = httpUrlOrigin(existingUrl);
  const nextOrigin = httpUrlOrigin(nextUrl);
  return previousOrigin === undefined || nextOrigin === undefined || previousOrigin !== nextOrigin;
}

export function decodeSecretPayload(bytes: Uint8Array): DecryptedServerSecrets {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
      !isDecryptedServerSecrets(parsed) ||
      (parsed.bearerToken !== undefined && !isValidBearerToken(parsed.bearerToken))
    ) {
      throw new InvalidSecretPayloadError();
    }
    const headers = sanitizeKeyValueMap(parsed.headers, "header", { secret: true });
    const env = sanitizeKeyValueMap(parsed.env, "environment variable", { secret: true });
    return {
      ...(parsed.bearerToken !== undefined ? { bearerToken: parsed.bearerToken } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(env !== undefined ? { env } : {}),
    };
  } catch {
    throw new InvalidSecretPayloadError();
  }
}

export function metadataOfServer(server: PublicMcpServer | undefined): SecretMetadata {
  if (server === undefined) {
    return { hasBearerToken: false, secretHeaderNames: [], secretEnvNames: [] };
  }
  if (server.kind === "http") {
    return {
      hasBearerToken: server.hasBearerToken,
      secretHeaderNames: server.secretHeaderNames,
      secretEnvNames: [],
    };
  }
  return {
    hasBearerToken: false,
    secretHeaderNames: [],
    secretEnvNames: server.secretEnvNames,
  };
}

export function metadataOfPayload(payload: DecryptedServerSecrets): SecretMetadata {
  return {
    hasBearerToken: payload.bearerToken !== undefined && payload.bearerToken !== "",
    secretHeaderNames: Object.keys(payload.headers ?? {}).sort((a, b) => a.localeCompare(b)),
    secretEnvNames: Object.keys(payload.env ?? {}).sort((a, b) => a.localeCompare(b)),
  };
}

function hasExistingHttpSecretChange(
  existing: PublicMcpServer | undefined,
  server: UpsertHttpServer,
): boolean {
  if (existing === undefined) {
    return false;
  }
  if (existing.kind !== "http") {
    return existing.secretEnvNames.length > 0;
  }
  const existingHasSecrets = existing.hasBearerToken || existing.secretHeaderNames.length > 0;
  if (existingHasSecrets && httpOriginChanged(existing.url, server.url)) {
    return true;
  }
  if (existing.secretHeaderNames.length === 0) {
    return false;
  }
  const plainKeys = trimmedKeys(server.headers, true);
  return existing.secretHeaderNames.some((key) => plainKeys.has(key.toLowerCase()));
}

function hasHttpSecretMutation(
  existing: PublicMcpServer | undefined,
  server: UpsertHttpServer,
): boolean {
  if (
    (server.bearerToken !== undefined && server.bearerToken !== "") ||
    server.clearBearerToken === true ||
    Object.keys(server.secretHeaders ?? {}).length > 0 ||
    (server.removeSecretHeaders?.length ?? 0) > 0
  ) {
    return true;
  }
  return hasExistingHttpSecretChange(existing, server);
}

function hasStdioSecretMutation(
  existing: PublicMcpServer | undefined,
  server: UpsertStdioServer,
): boolean {
  if (Object.keys(server.secretEnv ?? {}).length > 0 || (server.removeSecretEnv?.length ?? 0) > 0) {
    return true;
  }
  if (existing !== undefined && existing.kind !== "stdio") {
    return existing.hasBearerToken || existing.secretHeaderNames.length > 0;
  }
  if (existing?.kind === "stdio" && existing.secretEnvNames.length > 0) {
    const plainKeys = trimmedKeys(server.env);
    return existing.secretEnvNames.some((key) => plainKeys.has(key));
  }
  return false;
}

export function hasSecretMutation(
  existing: PublicMcpServer | undefined,
  server: UpsertMcpServer,
): boolean {
  return server.kind === "http"
    ? hasHttpSecretMutation(existing, server)
    : hasStdioSecretMutation(existing, server);
}

/** Whether updating this server must preserve any already-stored secret values from Pi Secrets. */
export function preservesAnyExistingSecret(
  existing: PublicMcpServer | undefined,
  server: UpsertMcpServer,
): boolean {
  if (existing === undefined || existing.kind !== server.kind) {
    return false;
  }
  if (server.kind === "http" && existing.kind === "http") {
    if (httpOriginChanged(existing.url, server.url)) {
      return false;
    }
    const keepsBearer =
      existing.hasBearerToken &&
      server.clearBearerToken !== true &&
      (server.bearerToken === undefined || server.bearerToken === "");
    const removed = new Set(
      (server.removeSecretHeaders ?? []).map((key) => key.trim().toLowerCase()),
    );
    const replaced = trimmedKeys(server.secretHeaders, true);
    const demoted = trimmedKeys(server.headers, true);
    const keepsHeader = existing.secretHeaderNames.some((key) => {
      const lower = key.toLowerCase();
      return !removed.has(lower) && !replaced.has(lower) && !demoted.has(lower);
    });
    return keepsBearer || keepsHeader;
  }
  if (server.kind === "stdio" && existing.kind === "stdio") {
    const removed = new Set((server.removeSecretEnv ?? []).map((key) => key.trim()));
    const replaced = trimmedKeys(server.secretEnv);
    const demoted = trimmedKeys(server.env);
    return existing.secretEnvNames.some(
      (key) => !removed.has(key) && !replaced.has(key) && !demoted.has(key),
    );
  }
  return false;
}

function mergeSecretRecord(input: {
  readonly existing: Readonly<Record<string, string>> | undefined;
  readonly updates: Readonly<Record<string, string>> | undefined;
  readonly removals: readonly string[] | undefined;
  readonly plainKeys: ReadonlySet<string>;
  readonly kind: EntryKind;
}): Record<string, string> | undefined {
  const next: Record<string, string> = { ...input.existing };
  const caseInsensitive = input.kind === "header";
  for (const rawName of input.removals ?? []) {
    deleteMatchingKey(next, rawName.trim(), caseInsensitive);
  }
  for (const plainKey of input.plainKeys) {
    deleteMatchingKey(next, plainKey, caseInsensitive);
  }
  const updates = sanitizeKeyValueMap(input.updates, input.kind, { secret: true });
  for (const [key, value] of Object.entries(updates ?? {})) {
    deleteMatchingKey(next, key, caseInsensitive);
    setOwnRecordValue(next, key, value);
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function mergeHttpSecrets(
  existing: DecryptedServerSecrets,
  server: UpsertHttpServer,
): DecryptedServerSecrets {
  if (
    server.bearerToken !== undefined &&
    server.bearerToken !== "" &&
    !isValidBearerToken(server.bearerToken)
  ) {
    throw invalid(
      "args",
      "Enter a non-empty bearer token without control characters or leave the field blank to keep the existing token.",
    );
  }
  let bearerToken = existing.bearerToken;
  if (server.clearBearerToken === true) {
    bearerToken = undefined;
  } else if (server.bearerToken !== undefined && server.bearerToken !== "") {
    bearerToken = server.bearerToken;
  }
  const plainKeys = trimmedKeys(server.headers, true);
  for (const key of trimmedKeys(server.secretHeaders, true)) {
    plainKeys.delete(key);
  }
  const headers = mergeSecretRecord({
    existing: existing.headers,
    updates: server.secretHeaders,
    removals: server.removeSecretHeaders,
    plainKeys,
    kind: "header",
  });
  return {
    ...(bearerToken !== undefined && bearerToken !== "" ? { bearerToken } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

export function mergeStdioSecrets(
  existing: DecryptedServerSecrets,
  server: UpsertStdioServer,
): DecryptedServerSecrets {
  const plainKeys = trimmedKeys(server.env);
  for (const key of trimmedKeys(server.secretEnv)) {
    plainKeys.delete(key);
  }
  const env = mergeSecretRecord({
    existing: existing.env,
    updates: server.secretEnv,
    removals: server.removeSecretEnv,
    plainKeys,
    kind: "environment variable",
  });
  return env !== undefined ? { env } : {};
}

function validateTimeouts(server: UpsertMcpServer): void {
  if (
    server.idleTimeout !== undefined &&
    !isTimeoutInRange(server.idleTimeout, IDLE_TIMEOUT_RANGE)
  ) {
    throw invalid(
      "args",
      `Idle timeout must be a whole number from ${IDLE_TIMEOUT_RANGE.min} to ${IDLE_TIMEOUT_RANGE.max} minutes.`,
    );
  }
  if (
    server.requestTimeoutMs !== undefined &&
    !isTimeoutInRange(server.requestTimeoutMs, REQUEST_TIMEOUT_RANGE)
  ) {
    throw invalid(
      "args",
      `Request timeout must be a whole number from ${REQUEST_TIMEOUT_RANGE.min} to ${REQUEST_TIMEOUT_RANGE.max} milliseconds.`,
    );
  }
}

function commonFieldsOf(
  server: UpsertMcpServer,
): Pick<
  PublicMcpServer,
  | "description"
  | "lifecycle"
  | "disabled"
  | "directTools"
  | "exposeResources"
  | "exposeSkills"
  | "toolPrefix"
  | "idleTimeout"
  | "requestTimeoutMs"
  | "protocolVersion"
> {
  const description = server.description?.trim();
  return {
    ...(description !== undefined && description !== "" ? { description } : {}),
    ...(server.lifecycle !== undefined ? { lifecycle: server.lifecycle } : {}),
    ...(server.disabled !== undefined ? { disabled: server.disabled } : {}),
    ...(server.directTools !== undefined ? { directTools: server.directTools } : {}),
    ...(server.exposeResources !== undefined ? { exposeResources: server.exposeResources } : {}),
    ...(server.exposeSkills !== undefined ? { exposeSkills: server.exposeSkills } : {}),
    ...(server.toolPrefix !== undefined ? { toolPrefix: server.toolPrefix } : {}),
    ...(server.idleTimeout !== undefined ? { idleTimeout: server.idleTimeout } : {}),
    ...(server.requestTimeoutMs !== undefined ? { requestTimeoutMs: server.requestTimeoutMs } : {}),
    ...(server.protocolVersion !== undefined ? { protocolVersion: server.protocolVersion } : {}),
  };
}

function buildPublicHttpServer(
  server: UpsertHttpServer,
  metadata: SecretMetadata,
  common: ReturnType<typeof commonFieldsOf>,
): PublicMcpServer {
  if (server.auth === "bearer" && !metadata.hasBearerToken) {
    throw invalid(
      "args",
      "Bearer authentication requires a bearer token. Enter a bearer token or choose another authentication mode.",
    );
  }
  const url = validateHttpUrl(server.url);
  const hasVaultedCredentials = metadata.hasBearerToken || metadata.secretHeaderNames.length > 0;
  if (hasVaultedCredentials && httpUrlOrigin(url) === undefined) {
    throw invalid(
      "args",
      "MCP servers with a stored bearer token or secret headers must use a fixed http:// or https:// host without environment-variable placeholders.",
    );
  }
  const headers = sanitizeKeyValueMap(server.headers, "header", {
    excludeKeys: new Set(metadata.secretHeaderNames.map((name) => name.toLowerCase())),
  });
  return {
    kind: "http",
    url,
    ...(server.auth !== undefined ? { auth: server.auth } : {}),
    ...(headers !== undefined ? { headers } : {}),
    hasBearerToken: metadata.hasBearerToken,
    secretHeaderNames: [...metadata.secretHeaderNames],
    ...common,
  };
}

export function buildPublicServer(
  server: UpsertMcpServer,
  metadata: SecretMetadata,
): PublicMcpServer {
  validateTimeouts(server);
  const common = commonFieldsOf(server);
  if (server.kind === "http") {
    return buildPublicHttpServer(server, metadata, common);
  }
  const command = validateCommand(server.command);
  const cwd = server.cwd?.trim();
  const env = sanitizeKeyValueMap(server.env, "environment variable", {
    excludeKeys: new Set(metadata.secretEnvNames),
  });
  return {
    kind: "stdio",
    command,
    args: [...server.args],
    ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    secretEnvNames: [...metadata.secretEnvNames],
    ...common,
  };
}

export function assertServerTargetName(
  servers: Readonly<Record<string, PublicMcpServer>>,
  name: string,
  previousName: string | undefined,
): void {
  if (previousName === undefined) {
    if (Object.hasOwn(servers, name)) {
      throw invalid("args", `An MCP server named "${name}" already exists.`);
    }
    return;
  }
  if (!Object.hasOwn(servers, previousName)) {
    throw invalid("args", `MCP server "${previousName}" no longer exists.`);
  }
  if (previousName !== name && Object.hasOwn(servers, name)) {
    throw invalid("args", `An MCP server named "${name}" already exists.`);
  }
}

function clonePublicServer(server: PublicMcpServer): PublicMcpServer {
  if (server.kind === "http") {
    return {
      ...server,
      ...(server.headers !== undefined ? { headers: { ...server.headers } } : {}),
      secretHeaderNames: [...server.secretHeaderNames],
    };
  }
  return {
    ...server,
    args: [...server.args],
    ...(server.env !== undefined ? { env: { ...server.env } } : {}),
    secretEnvNames: [...server.secretEnvNames],
  };
}

export function clonePublicServers(
  servers: Readonly<Record<string, PublicMcpServer>>,
): Record<string, PublicMcpServer> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, clonePublicServer(server)]),
  );
}
