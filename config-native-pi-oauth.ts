import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import type { McpConfig, OAuthConfig, ServerEntry } from "./config-types.ts";
import { isConfigObject } from "./config-validation.ts";
import { writeTerminalWarn } from "./logger.ts";
import { getConfiguredOAuthCallbackPort } from "./mcp-oauth-callback-config.ts";

export interface NativeEntryContext {
  readonly filePath: string;
  readonly serverName: string;
}

export type NativeStdioServerConfig = Extract<McpServerConfig, { command: string }>;
export type NativeHttpServerConfig = Extract<McpServerConfig, { url: string }>;
export type NativeOAuthConfig = NonNullable<NativeHttpServerConfig["oauth"]>;
type ClientRegistration = NonNullable<NativeOAuthConfig["clientRegistration"]>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// In-memory provenance only: config files and caller-supplied definitions cannot assert this.
const nativeOAuthCallbackUrls = new WeakMap<OAuthConfig, string>();

export function getNativeOAuthCallbackUrl(
  oauth: OAuthConfig | false | undefined,
): string | undefined {
  return oauth !== false && oauth !== undefined ? nativeOAuthCallbackUrls.get(oauth) : undefined;
}

export function copyNativeOAuthCallbackUrl(
  target: OAuthConfig | false | undefined,
  source: OAuthConfig | false | undefined,
): void {
  if (target === false || target === undefined) {
    return;
  }
  const callbackUrl = getNativeOAuthCallbackUrl(source);
  if (callbackUrl === undefined) {
    nativeOAuthCallbackUrls.delete(target);
    return;
  }
  nativeOAuthCallbackUrls.set(target, callbackUrl);
}

export function warnNativeEntry(ctx: NativeEntryContext, reason: string): null {
  writeTerminalWarn(
    `Ignoring native Pi MCP entry "${ctx.serverName}" in ${ctx.filePath}: ${reason}`,
  );
  return null;
}

export function warnNativeEntryFalse(ctx: NativeEntryContext, reason: string): false {
  writeTerminalWarn(
    `Ignoring native Pi MCP entry "${ctx.serverName}" in ${ctx.filePath}: ${reason}`,
  );
  return false;
}

export function warnNativeField(ctx: NativeEntryContext, detail: string): void {
  writeTerminalWarn(`Native Pi MCP entry "${ctx.serverName}" in ${ctx.filePath}: ${detail}`);
}

function isValidAuthMetadataUrl(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

function parseLoopbackUrl(value: string): URL | null {
  if (value.includes("?") || value.includes("#")) {
    return null;
  }
  const url = URL.parse(value);
  return url !== null &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    url.port !== "0"
    ? url
    : null;
}

function explicitLoopbackPort(value: string, parsed: URL): number | undefined {
  // WHATWG URL removes the default HTTP port. Read the original authority to distinguish :80 from no port.
  const trimmed = value.trim().replaceAll(/[\t\n\r]/g, "");
  const afterScheme = trimmed.slice(trimmed.indexOf(":") + 1);
  const port = /^[/\\]*[^/\\]*:(\d+)(?:[/\\]|$)/.exec(afterScheme)?.[1] ?? parsed.port;
  return port === "" ? undefined : Number(port);
}

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function fixedClientCallbackPort(clientId: unknown): number | undefined {
  return typeof clientId === "string" && clientId !== ""
    ? getConfiguredOAuthCallbackPort()
    : undefined;
}

type NativeOAuthCallback =
  | { readonly field: "redirectUri"; readonly value: string }
  | { readonly field: "callbackUrl"; readonly value: string };

function resolveNativeCallback(
  oauth: Record<string, unknown>,
  ctx: NativeEntryContext,
): NativeOAuthCallback | null | undefined {
  const { callbackUrl, callbackPort } = oauth;
  if (callbackPort !== undefined && !isValidPort(callbackPort)) {
    return warnNativeEntry(ctx, "oauth.callbackPort must be an integer port");
  }
  if (callbackUrl === undefined) {
    return callbackPort !== undefined
      ? { field: "redirectUri", value: `http://127.0.0.1:${callbackPort}/callback` }
      : undefined;
  }
  if (typeof callbackUrl !== "string") {
    return warnNativeEntry(
      ctx,
      "oauth.callbackUrl must be a loopback http URI without query or fragment",
    );
  }
  const parsed = parseLoopbackUrl(callbackUrl);
  if (!parsed) {
    return warnNativeEntry(
      ctx,
      "oauth.callbackUrl must be a loopback http URI without query or fragment",
    );
  }
  const explicitPort = explicitLoopbackPort(callbackUrl, parsed);
  if (explicitPort !== undefined && callbackPort !== undefined && explicitPort !== callbackPort) {
    return warnNativeEntry(ctx, "oauth.callbackUrl and oauth.callbackPort name different ports");
  }
  if (explicitPort !== undefined && explicitPort !== 80) {
    return { field: "redirectUri", value: callbackUrl };
  }
  const port = explicitPort ?? callbackPort ?? fixedClientCallbackPort(oauth["clientId"]);
  if (port !== undefined) {
    return { field: "redirectUri", value: `http://${parsed.hostname}:${port}${parsed.pathname}` };
  }
  return { field: "callbackUrl", value: parsed.toString() };
}

function validateNativeOAuthFields(
  oauth: Record<string, unknown>,
  ctx: NativeEntryContext,
): boolean {
  for (const field of ["clientId", "clientSecret", "scope"] as const) {
    if (oauth[field] !== undefined && typeof oauth[field] !== "string") {
      return warnNativeEntryFalse(ctx, `oauth.${field} must be a string`);
    }
  }
  if (
    oauth["clientName"] !== undefined &&
    (typeof oauth["clientName"] !== "string" || oauth["clientName"].trim() === "")
  ) {
    return warnNativeEntryFalse(ctx, "oauth.clientName must be a non-empty string");
  }
  if (oauth["authServerMetadataUrl"] === undefined) {
    return true;
  }
  if (!isValidAuthMetadataUrl(oauth["authServerMetadataUrl"])) {
    return warnNativeEntryFalse(
      ctx,
      "oauth.authServerMetadataUrl must be an https or loopback http URL",
    );
  }
  warnNativeField(
    ctx,
    "oauth.authServerMetadataUrl is not supported by Fitch MCP Adapter and was ignored",
  );
  return true;
}

function validateClientRegistration(
  oauth: Record<string, unknown>,
  ctx: NativeEntryContext,
): ClientRegistration | null | undefined {
  const registration = oauth["clientRegistration"];
  if (registration === undefined) {
    return undefined;
  }
  if (registration !== "auto" && registration !== "dcr" && registration !== "cimd") {
    return warnNativeEntry(ctx, 'oauth.clientRegistration must be "auto", "dcr", or "cimd"');
  }
  if (
    registration === "cimd" &&
    (oauth["clientId"] !== undefined ||
      oauth["clientName"] !== undefined ||
      oauth["clientSecret"] !== undefined)
  ) {
    return warnNativeEntry(
      ctx,
      'oauth.clientRegistration "cimd" cannot be combined with oauth.clientId, oauth.clientName, or oauth.clientSecret',
    );
  }
  return registration;
}

function validateCimdCallback(
  raw: Record<string, unknown>,
  callback: NativeOAuthCallback | undefined,
  ctx: NativeEntryContext,
): boolean {
  const candidate =
    callback?.value ?? (typeof raw["callbackUrl"] === "string" ? raw["callbackUrl"] : undefined);
  if (candidate === undefined) {
    return true;
  }
  const parsed = parseLoopbackUrl(candidate);
  if (!parsed || parsed.pathname !== "/callback") {
    return warnNativeEntryFalse(
      ctx,
      'oauth.clientRegistration "cimd" requires a /callback redirect path',
    );
  }
  return true;
}

function buildMappedOAuth(
  raw: Record<string, unknown>,
  registration: ClientRegistration | undefined,
  callback: NativeOAuthCallback | undefined,
): OAuthConfig {
  const oauth: OAuthConfig = {};
  if (typeof raw["clientId"] === "string") {
    oauth.clientId = raw["clientId"];
  }
  if (typeof raw["clientSecret"] === "string") {
    oauth.clientSecret = raw["clientSecret"];
  }
  if (typeof raw["scope"] === "string") {
    oauth.scope = raw["scope"];
  }
  if (typeof raw["clientName"] === "string") {
    oauth.clientName = raw["clientName"];
  }
  if (callback?.field === "redirectUri") {
    oauth.redirectUri = callback.value;
  } else if (callback?.field === "callbackUrl") {
    nativeOAuthCallbackUrls.set(oauth, callback.value);
  }
  if (registration === "dcr") {
    oauth.clientMetadataUrl = false;
  } else if (registration === "cimd") {
    oauth.clientRegistration = "cimd";
  }
  return oauth;
}

type NativeSharedServerKey = Extract<
  keyof ServerEntry,
  keyof NativeStdioServerConfig | keyof NativeHttpServerConfig
>;
type AdapterOnlyServerKey = Exclude<keyof ServerEntry, NativeSharedServerKey>;
const ADAPTER_ONLY_SERVER_KEY_MAP: Record<AdapterOnlyServerKey, true> = {
  socket: true,
  protocolVersion: true,
  retryOnTransportFailure: true,
  bearerToken: true,
  bearerTokenEnv: true,
  lifecycle: true,
  idleTimeout: true,
  requestTimeoutMs: true,
  exposeResources: true,
  exposeSkills: true,
  directTools: true,
  toolPrefix: true,
  includeTools: true,
  excludeTools: true,
  approveTools: true,
  uiViewer: true,
  uiToolConsent: true,
  debug: true,
  trace: true,
  disabled: true,
};
const ADAPTER_ONLY_SERVER_KEYS = Object.keys(ADAPTER_ONLY_SERVER_KEY_MAP);

type NativeSharedOAuthKey = Extract<keyof OAuthConfig, keyof NativeOAuthConfig>;
type AdapterOnlyOAuthKey = Exclude<keyof OAuthConfig, NativeSharedOAuthKey>;
const ADAPTER_ONLY_OAUTH_KEY_MAP: Record<AdapterOnlyOAuthKey, true> = {
  skipIssuerMetadataValidation: true,
  grantType: true,
  privateKeyJwt: true,
  crossAppAccess: true,
  authorizationParams: true,
  redirectUri: true,
  clientUri: true,
  clientMetadataUrl: true,
};
const ADAPTER_ONLY_OAUTH_KEYS = Object.keys(ADAPTER_ONLY_OAUTH_KEY_MAP);

type AdapterOnlyTopLevelKey = Exclude<keyof McpConfig, "mcpServers" | "configErrors">;
const ADAPTER_ONLY_TOP_LEVEL_KEY_MAP: Record<AdapterOnlyTopLevelKey, true> = {
  imports: true,
  settings: true,
};
const ADAPTER_ONLY_TOP_LEVEL_KEYS = Object.keys(ADAPTER_ONLY_TOP_LEVEL_KEY_MAP);

export function findAdapterOnlyTopLevelKeys(raw: Record<string, unknown>): string[] {
  return ADAPTER_ONLY_TOP_LEVEL_KEYS.filter((key) => Object.hasOwn(raw, key));
}

export function findAdapterOnlyServerKeys(raw: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const key of ADAPTER_ONLY_SERVER_KEYS) {
    if (Object.hasOwn(raw, key)) {
      found.push(key);
    }
  }
  if (typeof raw["auth"] === "string" || raw["auth"] === false) {
    found.push("auth");
  }
  if (raw["oauth"] === false || raw["oauth"] === null) {
    found.push("oauth");
  }
  if (isConfigObject(raw["oauth"])) {
    for (const key of ADAPTER_ONLY_OAUTH_KEYS) {
      if (Object.hasOwn(raw["oauth"], key)) {
        found.push(`oauth.${key}`);
      }
    }
  }
  return found;
}

export function mapNativeOAuth(
  raw: unknown,
  ctx: NativeEntryContext,
): OAuthConfig | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isConfigObject(raw)) {
    return warnNativeEntry(ctx, "oauth must be an object");
  }
  const registration = validateClientRegistration(raw, ctx);
  if (registration === null || !validateNativeOAuthFields(raw, ctx)) {
    return null;
  }
  const callback = resolveNativeCallback(raw, ctx);
  if (callback === null) {
    return null;
  }
  if (registration === "cimd" && !validateCimdCallback(raw, callback, ctx)) {
    return null;
  }
  return buildMappedOAuth(raw, registration, callback);
}
