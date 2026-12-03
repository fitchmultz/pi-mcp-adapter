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
  ToolPrefix,
  McpUiViewer,
  McpUiToolConsent,
} from "./config-types.ts";

export function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
const isToolPrefix = (value: unknown): value is ToolPrefix =>
  value === "none" || value === "server" || value === "mcp" || value === "short";
const isUiViewer = (value: unknown): value is McpUiViewer =>
  value === "auto" || value === "browser" || value === "glimpse" || value === "none";
const isUiToolConsent = (value: unknown): value is McpUiToolConsent =>
  value === "once-per-server" || value === "always" || value === "never";
const isClientRegistration = (
  value: unknown,
): value is Exclude<OAuthConfig["clientRegistration"], undefined> =>
  value === "auto" || value === "dcr" || value === "cimd";
const isNativeToolExposure = (value: unknown): value is NativeToolExposure =>
  value === "codemode" || value === "deferred" || value === "direct" || value === "hidden";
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
  return Object.entries(fields).every(([key, check]) => !(key in value) || check(value[key]));
}

function isPrivateKeyJwt(value: unknown): value is OAuthPrivateKeyJwtConfig {
  if (!isConfigObject(value)) {
    return false;
  }
  return (
    (isString(value.privateKey) || isConfigObject(value.privateKey)) &&
    isString(value.algorithm) &&
    matchesOptionalFields(value, {
      audience: isString,
      lifetimeSeconds: isPositiveNumber,
      claims: isConfigObject,
    } satisfies OptionalFields<Omit<OAuthPrivateKeyJwtConfig, "privateKey" | "algorithm">>)
  );
}
function isCrossAppAccess(value: unknown): value is OAuthCrossAppAccessConfig {
  if (!isConfigObject(value)) {
    return false;
  }
  return (
    isString(value.idpUrl) &&
    isString(value.clientId) &&
    isString(value.idToken) &&
    matchesOptionalFields(value, { clientSecret: isString } satisfies OptionalFields<
      Pick<OAuthCrossAppAccessConfig, "clientSecret">
    >)
  );
}
export const oauthFields = {
  skipIssuerMetadataValidation: isBoolean,
  grantType: (value: unknown): value is OAuthConfig["grantType"] & string =>
    value === "authorization_code" || value === "client_credentials",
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
function isOAuth(value: unknown): value is OAuthConfig | false | null {
  return (
    value === false ||
    value === null ||
    (isConfigObject(value) && matchesOptionalFields(value, oauthFields))
  );
}
export const serverFields = {
  description: isString,
  command: isNullableString,
  args: isStringArray,
  socket: isNullableString,
  env: isStringRecord,
  cwd: isString,
  protocolVersion: (value: unknown): value is NonNullable<ServerEntry["protocolVersion"]> =>
    value === "auto" || value === "legacy" || value === "2025-11-25" || value === "2026-07-28",
  retryOnTransportFailure: isBoolean,
  url: isNullableString,
  headers: isStringRecord,
  auth: (value: unknown): value is "oauth" | "bearer" | false =>
    value === "oauth" || value === "bearer" || value === false,
  bearerToken: isString,
  bearerTokenEnv: isString,
  oauth: isOAuth,
  lifecycle: (value: unknown): value is Exclude<ServerEntry["lifecycle"], undefined> =>
    value === "keep-alive" || value === "lazy" || value === "lazy-keep-alive" || value === "eager",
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
  disabled: (value: unknown): value is boolean | string => isBoolean(value) || isString(value),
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
  mcpFooterStatus: (value: unknown): value is "full" | "compact" | "off" =>
    value === "full" || value === "compact" || value === "off",
  hostConfigDiscovery: (value: unknown): value is "off" | "on" => value === "off" || value === "on",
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
  oauthDir: isString,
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
