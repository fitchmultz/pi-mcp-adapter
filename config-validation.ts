import type {
  ServerEntry,
  McpSettings,
  OAuthConfig,
  OAuthPrivateKeyJwtConfig,
  OAuthCrossAppAccessConfig,
  McpTraceSettings,
  McpOutputGuardSettings,
  ImportKind,
  NativeToolExposure,
} from "./config-types.ts";

export function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

export function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null =>
  value === null || isString(value);
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const isPositiveNumber = (value: unknown): value is number =>
  isFiniteNumber(value) && value > 0;
export const isNonNegativeNumber = (value: unknown): value is number =>
  isFiniteNumber(value) && value >= 0;
export const isStringArray = (value: unknown): value is string[] =>
  isUnknownArray(value) && value.every(isString);
export const isStringRecord = (value: unknown): value is Record<string, string> =>
  isConfigObject(value) && Object.values(value).every(isString);
const isToolSelection = (value: unknown): value is boolean | string[] =>
  isBoolean(value) || isStringArray(value);
const isFalseOrString = (value: unknown): value is false | string =>
  value === false || isString(value);

function isOneOf<const T extends readonly unknown[]>(
  values: T,
): (value: unknown) => value is T[number] {
  return (value: unknown): value is T[number] => (values as readonly unknown[]).includes(value);
}

export const SERVER_PROTOCOL_VERSIONS = ["auto", "legacy", "2025-11-25", "2026-07-28"] as const;
export const SERVER_AUTH_MODES = ["oauth", "bearer"] as const;
export const SERVER_LIFECYCLES = ["keep-alive", "lazy", "lazy-keep-alive", "eager"] as const;
export const TOOL_PREFIXES = ["none", "server", "mcp", "short"] as const;
export const UI_VIEWERS = ["auto", "browser", "glimpse", "none"] as const;
export const UI_TOOL_CONSENTS = ["once-per-server", "always", "never"] as const;
export const FOOTER_STATUSES = ["full", "compact", "off"] as const;
export const HOST_CONFIG_DISCOVERY_MODES = ["off", "on"] as const;
export const OAUTH_GRANT_TYPES = ["authorization_code", "client_credentials"] as const;
export const OAUTH_CLIENT_REGISTRATION_MODES = ["auto", "dcr", "cimd"] as const;
export const NATIVE_TOOL_EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;

const isToolPrefix = isOneOf(TOOL_PREFIXES);
const isUiViewer = isOneOf(UI_VIEWERS);
const isUiToolConsent = isOneOf(UI_TOOL_CONSENTS);
const isClientRegistration = isOneOf(OAUTH_CLIENT_REGISTRATION_MODES);
const isNativeToolExposure = isOneOf(NATIVE_TOOL_EXPOSURES);
const isToolExposureMap = (value: unknown): value is Record<string, NativeToolExposure> =>
  isConfigObject(value) && Object.values(value).every(isNativeToolExposure);

// Check each declared field without stripping extension properties or rebuilding the input.
// The mapped type requires a validator for every optional property in the public contract.
type OptionalFields<T> = {
  [K in keyof T]-?: (value: unknown) => value is Exclude<T[K], undefined>;
};
function matchesOptionalFields(
  value: Record<string, unknown>,
  fields: Record<string, (entry: unknown) => boolean>,
): boolean {
  return Object.entries(fields).every(
    ([key, check]) => !Object.hasOwn(value, key) || check(value[key]),
  );
}

export const privateKeyJwtFields = {
  privateKey: (value: unknown): value is string | Record<string, unknown> =>
    isString(value) || isConfigObject(value),
  algorithm: isString,
  audience: isString,
  lifetimeSeconds: isPositiveNumber,
  claims: isConfigObject,
};
export const privateKeyJwtRequiredFields = ["privateKey", "algorithm"] as const;

function isPrivateKeyJwt(value: unknown): value is OAuthPrivateKeyJwtConfig {
  if (!isConfigObject(value)) {
    return false;
  }
  return (
    privateKeyJwtFields.privateKey(value["privateKey"]) &&
    privateKeyJwtFields.algorithm(value["algorithm"]) &&
    matchesOptionalFields(value, {
      audience: privateKeyJwtFields.audience,
      lifetimeSeconds: privateKeyJwtFields.lifetimeSeconds,
      claims: privateKeyJwtFields.claims,
    } satisfies OptionalFields<Omit<OAuthPrivateKeyJwtConfig, "privateKey" | "algorithm">>)
  );
}
export const crossAppAccessFields = {
  idpUrl: isString,
  clientId: isString,
  idToken: isString,
  clientSecret: isString,
};
export const crossAppAccessRequiredFields = ["idpUrl", "clientId", "idToken"] as const;

function isCrossAppAccess(value: unknown): value is OAuthCrossAppAccessConfig {
  if (!isConfigObject(value)) {
    return false;
  }
  return (
    crossAppAccessFields.idpUrl(value["idpUrl"]) &&
    crossAppAccessFields.clientId(value["clientId"]) &&
    crossAppAccessFields.idToken(value["idToken"]) &&
    matchesOptionalFields(value, {
      clientSecret: crossAppAccessFields.clientSecret,
    } satisfies OptionalFields<Pick<OAuthCrossAppAccessConfig, "clientSecret">>)
  );
}
export const oauthFields = {
  skipIssuerMetadataValidation: isBoolean,
  grantType: isOneOf(OAUTH_GRANT_TYPES),
  clientId: isString,
  clientSecret: isString,
  privateKeyJwt: isPrivateKeyJwt,
  crossAppAccess: isCrossAppAccess,
  scope: isString,
  authorizationParams: isStringRecord,
  redirectUri: isString,
  clientName: isString,
  clientUri: isString,
  clientMetadataUrl: isFalseOrString,
  clientRegistration: isClientRegistration,
} satisfies OptionalFields<OAuthConfig>;
function isOAuth(value: unknown): value is OAuthConfig | false {
  return value === false || (isConfigObject(value) && matchesOptionalFields(value, oauthFields));
}
export const serverFields = {
  description: isString,
  command: isNullableString,
  args: isStringArray,
  socket: isNullableString,
  env: isStringRecord,
  cwd: isString,
  protocolVersion: isOneOf(SERVER_PROTOCOL_VERSIONS),
  retryOnTransportFailure: isBoolean,
  url: isNullableString,
  headers: isStringRecord,
  auth: (value: unknown): value is "oauth" | "bearer" | false =>
    value === false || isOneOf(SERVER_AUTH_MODES)(value),
  bearerToken: isString,
  bearerTokenEnv: isString,
  oauth: isOAuth,
  lifecycle: isOneOf(SERVER_LIFECYCLES),
  idleTimeout: isNonNegativeNumber,
  requestTimeoutMs: isFiniteNumber,
  exposeResources: isBoolean,
  exposeSkills: isBoolean,
  directTools: isToolSelection,
  toolPrefix: isToolPrefix,
  includeTools: isStringArray,
  excludeTools: isStringArray,
  toolExposure: isToolExposureMap,
  approveTools: isToolSelection,
  uiViewer: isUiViewer,
  uiToolConsent: isUiToolConsent,
  debug: isBoolean,
  trace: isBoolean,
  disabled: isBoolean,
} satisfies OptionalFields<ServerEntry>;
export function isServerEntry(value: unknown): value is ServerEntry {
  return isConfigObject(value) && matchesOptionalFields(value, serverFields);
}
export const outputGuardFields = {
  maxBytes: isNonNegativeNumber,
  maxLines: isNonNegativeNumber,
  detailsMaxBytes: isNonNegativeNumber,
} satisfies OptionalFields<McpOutputGuardSettings>;

function isOutputGuard(value: unknown): value is McpOutputGuardSettings | boolean {
  return (
    isBoolean(value) || (isConfigObject(value) && matchesOptionalFields(value, outputGuardFields))
  );
}
export const traceFields = {
  enabled: isBoolean,
  file: isNullableString,
  maxBytes: isNonNegativeNumber,
  maxEvents: isNonNegativeNumber,
} satisfies OptionalFields<McpTraceSettings>;

function isTrace(value: unknown): value is McpTraceSettings {
  return isConfigObject(value) && matchesOptionalFields(value, traceFields);
}
export const settingsFields = {
  toolPrefix: isToolPrefix,
  showStatusIcon: isBoolean,
  mcpFooterStatus: isOneOf(FOOTER_STATUSES),
  hostConfigDiscovery: isOneOf(HOST_CONFIG_DISCOVERY_MODES),
  idleTimeout: isNonNegativeNumber,
  requestTimeoutMs: isFiniteNumber,
  directTools: isBoolean,
  approveTools: isToolSelection,
  uiViewer: isUiViewer,
  uiToolConsent: isUiToolConsent,
  disableProxyTool: isBoolean,
  freezeDirectTools: isBoolean,
  autoAuth: isBoolean,
  sampling: isBoolean,
  samplingAutoApprove: isBoolean,
  elicitation: isBoolean,
  exposeSkills: isBoolean,
  outputGuard: isOutputGuard,
  trace: isTrace,
  authRequiredMessage: isString,
} satisfies OptionalFields<McpSettings>;
export function isMcpSettings(value: unknown): value is McpSettings {
  return isConfigObject(value) && matchesOptionalFields(value, settingsFields);
}
export function isImportKind(value: unknown): value is ImportKind {
  return (
    value === "cursor" ||
    value === "claude-code" ||
    value === "claude-desktop" ||
    value === "codex" ||
    value === "opencode" ||
    value === "windsurf" ||
    value === "vscode"
  );
}

export function recognizedImportKinds(value: unknown): ImportKind[] {
  return isUnknownArray(value) ? value.filter(isImportKind) : [];
}

export function configuredTransportFields(
  entry: Pick<ServerEntry, "command" | "url" | "socket">,
): Array<"command" | "url" | "socket"> {
  const fields: Array<"command" | "url" | "socket"> = [];
  if (typeof entry.command === "string" && entry.command.trim() !== "") {
    fields.push("command");
  }
  if (typeof entry.url === "string" && entry.url.trim() !== "") {
    fields.push("url");
  }
  if (typeof entry.socket === "string" && entry.socket.trim() !== "") {
    fields.push("socket");
  }
  return fields;
}
