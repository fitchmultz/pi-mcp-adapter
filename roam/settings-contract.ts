import {
  admin,
  arr,
  bool,
  type IdOf,
  int,
  lit,
  map,
  method,
  nul,
  obj,
  oneOf,
  opt,
  Server,
  SessionId,
  type Static,
  str,
  union,
  viewer,
} from "@earendil-works/pi-roam/v1";
import type { McpSettings, ServerEntry } from "../config-types.ts";
import type { DurableMcpSettingsOverlay } from "../durable-types.ts";
import type { LiteralSecretFields } from "../literal-secrets.ts";
import { messages } from "./messages.ts";
import { mcpAdapterPlugin } from "./plugin.ts";

export const HOST_CONFIG_DISCOVERY_MODES = ["off", "on"] as const;
export const TOOL_PREFIXES = ["server", "none", "short", "mcp"] as const;
export const SERVER_LIFECYCLES = ["lazy", "lazy-keep-alive", "keep-alive", "eager"] as const;
export const PROTOCOL_VERSIONS = ["auto", "legacy", "2025-11-25", "2026-07-28"] as const;
export const LEGACY_SERVER_REVISION = 0;

// User-keyed records stay safe even for names like "__proto__" and "constructor".
export function getOwnRecordValue<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function setOwnRecordValue<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

// Larger Node timer delays are coerced to 1 ms. Idle timeout 0 disables the timer.
export const REQUEST_TIMEOUT_RANGE = { min: 1, max: 2_147_483_647 } as const;
export const IDLE_TIMEOUT_RANGE = {
  min: 0,
  max: Math.floor(REQUEST_TIMEOUT_RANGE.max / 60_000),
} as const;

export function isTimeoutInRange(value: number, range: { min: number; max: number }): boolean {
  return Number.isSafeInteger(value) && value >= range.min && value <= range.max;
}

const nullableBool = union([bool(), nul()]);
const nullableHostDiscovery = union([oneOf(...HOST_CONFIG_DISCOVERY_MODES), nul()]);
const nullableToolPrefix = union([oneOf(...TOOL_PREFIXES), nul()]);
const idleTimeout = int(IDLE_TIMEOUT_RANGE);
const requestTimeoutMs = int(REQUEST_TIMEOUT_RANGE);
const nullableIdleTimeout = union([idleTimeout, nul()]);
const nullableRequestTimeoutMs = union([requestTimeoutMs, nul()]);

export const settingFields = {
  includeNativePi: nullableBool,
  hostConfigDiscovery: nullableHostDiscovery,
  toolPrefix: nullableToolPrefix,
  disableProxyTool: nullableBool,
  directTools: nullableBool,
  freezeDirectTools: nullableBool,
  exposeResources: nullableBool,
  exposeSkills: nullableBool,
  autoAuth: nullableBool,
  traceEnabled: nullableBool,
  idleTimeout: nullableIdleTimeout,
  requestTimeoutMs: nullableRequestTimeoutMs,
};

export const SETTING_FIELD_NAMES = [
  "includeNativePi",
  "hostConfigDiscovery",
  "toolPrefix",
  "disableProxyTool",
  "directTools",
  "freezeDirectTools",
  "exposeResources",
  "exposeSkills",
  "autoAuth",
  "traceEnabled",
  "idleTimeout",
  "requestTimeoutMs",
] as const;

export const SettingsValues = obj(settingFields);
export type McpAdapterSettingsValues = Static<typeof SettingsValues>;

export const DEFAULT_SETTINGS_VALUES: McpAdapterSettingsValues = {
  includeNativePi: null,
  hostConfigDiscovery: null,
  toolPrefix: null,
  disableProxyTool: null,
  directTools: null,
  freezeDirectTools: null,
  exposeResources: null,
  exposeSkills: null,
  autoAuth: null,
  traceEnabled: null,
  idleTimeout: null,
  requestTimeoutMs: null,
};

export const SettingsPatch = obj({
  includeNativePi: opt(settingFields.includeNativePi),
  hostConfigDiscovery: opt(settingFields.hostConfigDiscovery),
  toolPrefix: opt(settingFields.toolPrefix),
  disableProxyTool: opt(settingFields.disableProxyTool),
  directTools: opt(settingFields.directTools),
  freezeDirectTools: opt(settingFields.freezeDirectTools),
  exposeResources: opt(settingFields.exposeResources),
  exposeSkills: opt(settingFields.exposeSkills),
  autoAuth: opt(settingFields.autoAuth),
  traceEnabled: opt(settingFields.traceEnabled),
  idleTimeout: opt(settingFields.idleTimeout),
  requestTimeoutMs: opt(settingFields.requestTimeoutMs),
});
export type McpAdapterSettingsPatch = Static<typeof SettingsPatch>;

export const ServerAuthMode = union([oneOf("auto", "oauth", "bearer"), lit(false)]);
export type ServerAuthMode = Static<typeof ServerAuthMode>;

const commonServerFields = {
  description: opt(str()),
  lifecycle: opt(oneOf(...SERVER_LIFECYCLES)),
  disabled: opt(bool()),
  directTools: opt(bool()),
  exposeResources: opt(bool()),
  exposeSkills: opt(bool()),
  toolPrefix: opt(oneOf(...TOOL_PREFIXES)),
  idleTimeout: opt(idleTimeout),
  requestTimeoutMs: opt(requestTimeoutMs),
  protocolVersion: opt(oneOf(...PROTOCOL_VERSIONS)),
};

/** Public HTTP server state exposed to readers; secrets are represented only by booleans and key names. */
export const PublicHttpServer = obj({
  kind: lit("http"),
  url: str({ min: 1 }),
  auth: opt(ServerAuthMode),
  headers: opt(map(str())),
  hasBearerToken: bool(),
  secretHeaderNames: arr(str()),
  revision: opt(int({ min: 0 })),
  ...commonServerFields,
});
export type PublicHttpServer = Static<typeof PublicHttpServer>;

/** Public stdio server state exposed to readers; secret env values are represented only by key names. */
export const PublicStdioServer = obj({
  kind: lit("stdio"),
  command: str({ min: 1 }),
  args: arr(str()),
  cwd: opt(str()),
  env: opt(map(str())),
  secretEnvNames: arr(str()),
  revision: opt(int({ min: 0 })),
  ...commonServerFields,
});
export type PublicStdioServer = Static<typeof PublicStdioServer>;

export const PublicMcpServer = union([PublicHttpServer, PublicStdioServer]);
export type PublicMcpServer = Static<typeof PublicMcpServer>;

export const UpsertHttpServer = obj({
  kind: lit("http"),
  url: str({ min: 1 }),
  auth: opt(ServerAuthMode),
  headers: opt(map(str())),
  bearerToken: opt(str()),
  clearBearerToken: opt(bool()),
  secretHeaders: opt(map(str())),
  removeSecretHeaders: opt(arr(str())),
  ...commonServerFields,
});
export type UpsertHttpServer = Static<typeof UpsertHttpServer>;

export const UpsertStdioServer = obj({
  kind: lit("stdio"),
  command: str({ min: 1 }),
  args: arr(str()),
  cwd: opt(str()),
  env: opt(map(str())),
  secretEnv: opt(map(str())),
  removeSecretEnv: opt(arr(str())),
  ...commonServerFields,
});
export type UpsertStdioServer = Static<typeof UpsertStdioServer>;

export const UpsertMcpServer = union([UpsertHttpServer, UpsertStdioServer]);
export type UpsertMcpServer = Static<typeof UpsertMcpServer>;

export const UpsertServerInput = obj({
  name: str({ min: 1 }),
  previousName: opt(str({ min: 1 })),
  expectedServerRevision: opt(int({ min: 0 })),
  server: UpsertMcpServer,
});
export type UpsertServerInput = Static<typeof UpsertServerInput>;

export const RemoveServerInput = obj({
  name: str({ min: 1 }),
  expectedServerRevision: opt(int({ min: 0 })),
});
export type RemoveServerInput = Static<typeof RemoveServerInput>;

export const UI_SETTING_FIELD_NAMES = [
  "includeNativePi",
  "hostConfigDiscovery",
  "toolPrefix",
  "disableProxyTool",
  "directTools",
  "exposeResources",
  "traceEnabled",
  "idleTimeout",
  "requestTimeoutMs",
] as const;

export const SETTINGS_UI_READ = [...UI_SETTING_FIELD_NAMES, "servers", "revision"] as const;

export const SETTINGS_READ = [
  ...SETTING_FIELD_NAMES,
  "servers",
  "revision",
  "secretsRevision",
] as const;

export const ConfigureResult = obj({ revision: int({ min: 0 }) });

export const McpAdapterSettingsKind = mcpAdapterPlugin.thing("settings", {
  version: 1,
  make: { atLeast: admin },
  placeAtLeast: admin,
  override: true,
  state: {
    ...settingFields,
    servers: map(PublicMcpServer),
    secretsRevision: str(),
    revision: int({ min: 0 }),
  },
  methods: {
    configure: method(SettingsPatch, ConfigureResult),
    upsertServer: method(UpsertServerInput),
    removeServer: method(RemoveServerInput),
  },
  ticks: {
    read: {
      label: messages.message("tickRead"),
      gives: SETTINGS_READ,
      atLeast: viewer,
    },
    edit: {
      label: messages.message("tickEdit"),
      for: "people",
      gives: ["read", "configure", "upsertServer", "removeServer"],
      atLeast: admin,
    },
  },
  input: SettingsPatch,
  seed: { name: "Fitch MCP Adapter", input: {} },
});

export type McpAdapterSettingsId = IdOf<typeof McpAdapterSettingsKind>;
export const McpAdapterSettingsId = str<McpAdapterSettingsId>();

export const AdapterSettingsSnapshot = obj({
  values: SettingsValues,
  servers: map(PublicMcpServer),
  secretsRevision: str(),
  revision: int({ min: 0 }),
});
export type McpAdapterSettingsSnapshot = Static<typeof AdapterSettingsSnapshot>;

export const DecryptedServerSecrets = obj({
  bearerToken: opt(str({ min: 1 })),
  headers: opt(map(str({ min: 1 }))),
  env: opt(map(str({ min: 1 }))),
});
export type DecryptedServerSecrets = Static<typeof DecryptedServerSecrets>;

export const McpAdapterServerSecrets = mcpAdapterPlugin.remote("server-secrets", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    read: method(
      obj({ thing: McpAdapterSettingsId }),
      obj({
        snapshot: AdapterSettingsSnapshot,
        secrets: map(DecryptedServerSecrets),
        unavailable: arr(str()),
      }),
    ),
  },
});

const DYNAMIC_ENV_SYNTAX_RE = /\$\{[^}]*\}|\$env:\w+|\{env:[^}]*\}/u;
// Control characters (including ASCII tabs/newlines stripped by WHATWG URL) are disallowed in authority.
const AUTHORITY_CONTROL_RE = /[\u0000-\u001f\u007f]/u;

function rawUrlAuthority(trimmed: string): string | undefined {
  if (AUTHORITY_CONTROL_RE.test(trimmed)) {
    return undefined;
  }
  const match = /^(https?):\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(trimmed);
  return match?.[2];
}

/** Return the canonical `origin` for a static `http://` or `https://` URL, or `undefined` if invalid or dynamic. */
export function httpUrlOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  const authority = rawUrlAuthority(trimmed);
  if (authority === undefined || DYNAMIC_ENV_SYNTAX_RE.test(authority)) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function assignCommonServerFields(target: ServerEntry, server: PublicMcpServer): void {
  if (server.description !== undefined && server.description !== "") {
    target.description = server.description;
  }
  if (server.lifecycle !== undefined) {
    target.lifecycle = server.lifecycle;
  }
  if (server.disabled !== undefined) {
    target.disabled = server.disabled;
  }
  if (server.directTools !== undefined) {
    target.directTools = server.directTools;
  }
  if (server.exposeResources !== undefined) {
    target.exposeResources = server.exposeResources;
  }
  if (server.exposeSkills !== undefined) {
    target.exposeSkills = server.exposeSkills;
  }
  if (server.toolPrefix !== undefined) {
    target.toolPrefix = server.toolPrefix;
  }
  if (server.idleTimeout !== undefined) {
    target.idleTimeout = server.idleTimeout;
  }
  if (server.requestTimeoutMs !== undefined) {
    target.requestTimeoutMs = server.requestTimeoutMs;
  }
  if (server.protocolVersion !== undefined) {
    target.protocolVersion = server.protocolVersion;
  }
}

/** Whether an HTTP server actively uses its stored bearer token (explicit Auto/OAuth/None keeps it dormant). */
export function serverUsesBearerToken(server: PublicHttpServer): boolean {
  return server.hasBearerToken && (server.auth === "bearer" || server.auth === undefined);
}

/** Whether a server actively requires decrypted secrets from Pi Secrets on reconcile. */
export function serverNeedsActiveSecrets(server: PublicMcpServer): boolean {
  if (server.kind === "stdio") {
    return server.secretEnvNames.length > 0;
  }
  return serverUsesBearerToken(server) || server.secretHeaderNames.length > 0;
}

export function hasRequiredServerSecrets(
  server: PublicMcpServer,
  payload: DecryptedServerSecrets | undefined,
): boolean {
  if (server.kind === "stdio") {
    const env = payload?.env ?? {};
    return server.secretEnvNames.every((name) => Boolean(getOwnRecordValue(env, name)));
  }
  const bearerToken = payload?.bearerToken;
  if (serverUsesBearerToken(server) && (bearerToken === undefined || bearerToken === "")) {
    return false;
  }
  const names = new Set(
    Object.entries(payload?.headers ?? {})
      .filter(([, value]) => value !== "")
      .map(([name]) => name.toLowerCase()),
  );
  return server.secretHeaderNames.every((name) => names.has(name.toLowerCase()));
}

function buildLiteralHttpSecrets(
  hasBearer: boolean,
  secretHeaders: Readonly<Record<string, string>> | undefined,
): LiteralSecretFields | undefined {
  const headers = secretHeaders !== undefined ? Object.keys(secretHeaders) : [];
  if (!hasBearer && headers.length === 0) {
    return undefined;
  }
  return {
    ...(hasBearer ? { bearerToken: true } : {}),
    ...(headers.length > 0 ? { headers } : {}),
  };
}

function toHttpServerEntry(
  server: PublicHttpServer,
  secrets: DecryptedServerSecrets | undefined,
): { readonly entry: ServerEntry; readonly literal?: LiteralSecretFields | undefined } {
  const entry: ServerEntry = { url: server.url };
  assignCommonServerFields(entry, server);
  if (server.auth !== undefined && server.auth !== "auto") {
    entry.auth = server.auth;
  }
  const secretHeaders = secrets?.headers;
  const headers: Record<string, string> = {
    ...server.headers,
    ...secretHeaders,
  };
  if (Object.keys(headers).length > 0) {
    entry.headers = headers;
  }
  const bearerToken =
    serverUsesBearerToken(server) &&
    secrets?.bearerToken !== undefined &&
    secrets.bearerToken !== ""
      ? secrets.bearerToken
      : undefined;
  if (bearerToken !== undefined) {
    entry.bearerToken = bearerToken;
    if (entry.auth === undefined) {
      entry.auth = "bearer";
    }
  }
  return { entry, literal: buildLiteralHttpSecrets(bearerToken !== undefined, secretHeaders) };
}

function toStdioServerEntry(
  server: PublicStdioServer,
  secrets: DecryptedServerSecrets | undefined,
): { readonly entry: ServerEntry; readonly literal?: LiteralSecretFields | undefined } {
  const entry: ServerEntry = { command: server.command };
  assignCommonServerFields(entry, server);
  if (server.args.length > 0) {
    entry.args = [...server.args];
  }
  if (server.cwd !== undefined && server.cwd !== "") {
    entry.cwd = server.cwd;
  }
  const secretEnv = secrets?.env;
  const env: Record<string, string> = {
    ...server.env,
    ...secretEnv,
  };
  if (Object.keys(env).length > 0) {
    entry.env = env;
  }
  const literalEnvKeys = secretEnv !== undefined ? Object.keys(secretEnv) : [];
  const literal: LiteralSecretFields | undefined =
    literalEnvKeys.length > 0 ? { env: literalEnvKeys } : undefined;
  return { entry, literal };
}

function toServerEntry(
  server: PublicMcpServer,
  secrets: DecryptedServerSecrets | undefined,
): { readonly entry: ServerEntry; readonly literal?: LiteralSecretFields | undefined } {
  return server.kind === "http"
    ? toHttpServerEntry(server, secrets)
    : toStdioServerEntry(server, secrets);
}

function buildOverlayMcpSettings(values: McpAdapterSettingsValues): Partial<McpSettings> {
  const settings: Partial<McpSettings> = {};
  if (values.hostConfigDiscovery !== null) {
    settings.hostConfigDiscovery = values.hostConfigDiscovery;
  }
  if (values.toolPrefix !== null) {
    settings.toolPrefix = values.toolPrefix;
  }
  if (values.disableProxyTool !== null) {
    settings.disableProxyTool = values.disableProxyTool;
  }
  if (values.directTools !== null) {
    settings.directTools = values.directTools;
  }
  if (values.freezeDirectTools !== null) {
    settings.freezeDirectTools = values.freezeDirectTools;
  }
  if (values.exposeSkills !== null) {
    settings.exposeSkills = values.exposeSkills;
  }
  if (values.autoAuth !== null) {
    settings.autoAuth = values.autoAuth;
  }
  if (values.traceEnabled !== null) {
    settings.trace = { enabled: values.traceEnabled };
  }
  if (values.idleTimeout !== null) {
    settings.idleTimeout = values.idleTimeout;
  }
  if (values.requestTimeoutMs !== null) {
    settings.requestTimeoutMs = values.requestTimeoutMs;
  }
  return settings;
}

export function snapshotHasSecrets(snapshot: McpAdapterSettingsSnapshot): boolean {
  return Object.values(snapshot.servers).some(serverNeedsActiveSecrets);
}

export interface SettingsLayerRead {
  readonly snapshot: McpAdapterSettingsSnapshot;
  readonly secrets: Readonly<Record<string, DecryptedServerSecrets>>;
  readonly unavailable: readonly string[];
}

/**
 * Merge readable settings layers from outermost (Global) to nearest (workspace):
 * - Nearest layer wins for adapter-wide options and limits.
 * - Servers merge outermost -> nearest, pairing each server strictly with secrets from its owning thing
 *   so ancestor credentials never leak into a same-name workspace override.
 */
export function mergeSettingsLayers(layers: readonly SettingsLayerRead[]):
  | {
      readonly snapshot: McpAdapterSettingsSnapshot;
      readonly secrets: Readonly<Record<string, DecryptedServerSecrets>>;
      readonly unavailable: ReadonlySet<string>;
    }
  | undefined {
  const nearest = layers.at(-1);
  if (nearest === undefined) {
    return undefined;
  }
  const servers: Record<string, PublicMcpServer> = {};
  const secrets: Record<string, DecryptedServerSecrets> = {};
  const unavailable = new Set<string>();
  const revisions: string[] = [];

  for (const layer of layers) {
    revisions.push(layer.snapshot.secretsRevision);
    const layerUnavailable = new Set(layer.unavailable);
    for (const [name, server] of Object.entries(layer.snapshot.servers)) {
      setOwnRecordValue(servers, name, server);
      if (layerUnavailable.has(name)) {
        unavailable.add(name);
        delete secrets[name];
      } else {
        unavailable.delete(name);
        const ownedSecrets = getOwnRecordValue(layer.secrets, name);
        if (ownedSecrets !== undefined) {
          setOwnRecordValue(secrets, name, ownedSecrets);
        } else {
          delete secrets[name];
        }
      }
    }
  }

  return {
    snapshot: {
      values: nearest.snapshot.values,
      servers,
      secretsRevision: revisions.join("|"),
      revision: nearest.snapshot.revision,
    },
    secrets,
    unavailable,
  };
}

/** Convert a live Roam settings snapshot + worker-only decrypted secrets into a Durable overlay. */
export function settingsToOverlay(
  snapshot: McpAdapterSettingsSnapshot,
  decryptedSecrets: Readonly<Record<string, DecryptedServerSecrets>> = {},
  unavailableServers: ReadonlySet<string> = new Set(),
): DurableMcpSettingsOverlay {
  const settings = buildOverlayMcpSettings(snapshot.values);
  const servers: Record<string, ServerEntry> = {};
  const literalSecrets: Record<string, LiteralSecretFields> = {};
  for (const [name, server] of Object.entries(snapshot.servers)) {
    const secrets = getOwnRecordValue(decryptedSecrets, name);
    if (unavailableServers.has(name) || !hasRequiredServerSecrets(server, secrets)) {
      continue;
    }
    const built = toServerEntry(server, secrets);
    setOwnRecordValue(servers, name, built.entry);
    if (built.literal !== undefined) {
      setOwnRecordValue(literalSecrets, name, built.literal);
    }
  }
  return {
    ...(snapshot.values.includeNativePi !== null
      ? { includeNativePi: snapshot.values.includeNativePi }
      : {}),
    ...(snapshot.values.hostConfigDiscovery !== null
      ? { hostConfigDiscovery: snapshot.values.hostConfigDiscovery }
      : {}),
    ...(snapshot.values.exposeResources !== null
      ? { exposeResources: snapshot.values.exposeResources }
      : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(Object.keys(servers).length > 0 ? { servers } : {}),
    ...(Object.keys(literalSecrets).length > 0 ? { literalSecrets } : {}),
  };
}

interface ArgParserState {
  readonly words: string[];
  word: string | undefined;
  quote: "'" | '"' | undefined;
  at: number;
}

function stepQuotedChar(line: string, char: string, state: ArgParserState): void {
  if (state.quote === "'") {
    if (char === "'") {
      state.quote = undefined;
    } else {
      state.word = `${state.word ?? ""}${char}`;
    }
    return;
  }
  if (char === '"') {
    state.quote = undefined;
  } else if (char === "\\" && (line[state.at + 1] === '"' || line[state.at + 1] === "\\")) {
    state.at += 1;
    state.word = `${state.word ?? ""}${line[state.at] ?? ""}`;
  } else {
    state.word = `${state.word ?? ""}${char}`;
  }
}

function stepUnquotedChar(line: string, char: string, state: ArgParserState): boolean {
  if (/\s/u.test(char)) {
    if (state.word !== undefined) {
      state.words.push(state.word);
      state.word = undefined;
    }
    return true;
  }
  if (char === "'" || char === '"') {
    state.quote = char;
    state.word ??= "";
    return true;
  }
  if (char === "\\") {
    if (state.at + 1 === line.length) {
      return false;
    }
    state.at += 1;
    state.word = `${state.word ?? ""}${line[state.at] ?? ""}`;
    return true;
  }
  state.word = `${state.word ?? ""}${char}`;
  return true;
}

/** RFC 7230 HTTP header field-name token syntax (rejects colons, whitespace, and control chars). */
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

export function isValidHttpHeaderName(name: string): boolean {
  return HTTP_HEADER_NAME_PATTERN.test(name);
}

export function hasControlCharacters(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

export function isValidSettingEntryName(rawKey: string, isHttpHeader: boolean): boolean {
  const key = rawKey.trim();
  return (
    key !== "" && !hasControlCharacters(rawKey) && (!isHttpHeader || isValidHttpHeaderName(key))
  );
}

export function isValidBearerToken(value: string): boolean {
  return value.trim() !== "" && !hasControlCharacters(value);
}

export function isValidSecretValue(value: string): boolean {
  return value !== "" && !hasControlCharacters(value);
}

/** Parse shell-like argument words (single/double quotes and backslash escapes); undefined on syntax error. */
export function parseCommandArgs(line: string): string[] | undefined {
  const state: ArgParserState = { words: [], word: undefined, quote: undefined, at: 0 };
  for (; state.at < line.length; state.at += 1) {
    const char = line[state.at];
    if (char === undefined) {
      break;
    }
    if (state.quote !== undefined) {
      stepQuotedChar(line, char, state);
    } else if (!stepUnquotedChar(line, char, state)) {
      return undefined;
    }
  }
  if (state.quote !== undefined) {
    return undefined;
  }
  if (state.word !== undefined) {
    state.words.push(state.word);
  }
  return state.words;
}

/** Format an argument list back into a shell-like line that `parseCommandArgs` round-trips cleanly. */
export function formatCommandArgs(args: readonly string[]): string {
  return args
    .map((word) =>
      word !== "" && !/[\s'"\\]/u.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`,
    )
    .join(" ");
}
