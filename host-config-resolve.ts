import { basename, dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "./agent-dir.ts";
import { cloneMcpConfig, loadMcpConfig, loadMcpConfigWithBase } from "./config.ts";
import { translateRegisteredMcpServers } from "./config-native-pi.ts";
import { copyNativeOAuthCallbackUrl } from "./config-native-pi-oauth.ts";
import { isGlobalServerDefinition, setGlobalServerDefinition } from "./config-server-scope.ts";
import { isBuiltinMcpActive } from "./host-contract.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import { getLiteralSecretFingerprint, setLiteralSecretFields } from "./literal-secrets.ts";
import type { McpConfig, ServerEntry } from "./types.ts";

export function explicitSessionAgentDir(
  sessionManager: ExtensionContext["sessionManager"] | undefined,
): string | undefined {
  if (
    sessionManager === undefined ||
    typeof sessionManager.getSessionDir !== "function" ||
    typeof sessionManager.getCwd !== "function"
  ) {
    return undefined;
  }
  const dir = sessionManager.getSessionDir();
  if (isAbsolute(dir) && basename(dirname(dir)) === "sessions") {
    const encoded = sessionManager
      .getCwd()
      .replace(/^[/\\]/, "")
      .replace(/[/\\:]/g, "-");
    if (basename(dir) === `--${encoded}--`) {
      return dirname(dirname(dir));
    }
  }
  return undefined;
}

export function sessionAgentDir(
  sessionManager: ExtensionContext["sessionManager"] | undefined,
): string {
  return explicitSessionAgentDir(sessionManager) ?? getAgentDir();
}

function matchingLiteralKeys(
  target: Readonly<Record<string, string>> | undefined,
  source: Readonly<Record<string, string>> | undefined,
  keys: readonly string[],
): string[] {
  if (target === undefined || source === undefined) {
    return [];
  }
  return keys.filter(
    (key) =>
      Object.hasOwn(target, key) && Object.hasOwn(source, key) && target[key] === source[key],
  );
}

function copyMatchingLiteralSecrets(target: ServerEntry, source: ServerEntry): void {
  const literal = getLiteralSecretFingerprint(source);
  if (literal === undefined) {
    return;
  }
  const bearerToken =
    literal.bearerToken &&
    target.bearerToken !== undefined &&
    target.bearerToken === source.bearerToken;
  const headers = matchingLiteralKeys(target.headers, source.headers, literal.headers);
  const env = matchingLiteralKeys(target.env, source.env, literal.env);
  setLiteralSecretFields(target, {
    ...(bearerToken ? { bearerToken: true } : {}),
    ...(headers.length > 0 ? { headers } : {}),
    ...(env.length > 0 ? { env } : {}),
  });
}

function endpointAndOAuthFingerprint(definition: ServerEntry): Record<string, unknown> {
  return {
    url: definition.url,
    command: definition.command,
    args: definition.args,
    socket: definition.socket,
    auth: definition.auth,
    oauth: definition.oauth,
  };
}

function transformHostConfig(
  config: McpConfig,
  ctx: ExtensionContext,
  transform: NonNullable<McpAdapterOptions["transformConfig"]>,
): McpConfig {
  const transformed = structuredClone(transform(structuredClone(config), ctx));
  for (const [name, definition] of Object.entries(transformed.mcpServers)) {
    const original = config.mcpServers[name];
    if (
      original !== undefined &&
      isDeepStrictEqual(
        endpointAndOAuthFingerprint(original),
        endpointAndOAuthFingerprint(definition),
      )
    ) {
      copyNativeOAuthCallbackUrl(definition.oauth, original.oauth);
      setGlobalServerDefinition(definition, isGlobalServerDefinition(original));
      copyMatchingLiteralSecrets(definition, original);
    }
  }
  return transformed;
}

export interface ResolvedHostConfig {
  readonly config: McpConfig;
  readonly configPath: string | undefined;
}

/** Resolve effective MCP config without importing metadata-cache machinery. */
export function resolveRawHostConfig(input: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly options: McpAdapterOptions;
  readonly sessionConfig: McpConfig | undefined;
}): ResolvedHostConfig {
  const { pi, ctx, options, sessionConfig } = input;
  let config: McpConfig;
  let configPath: string | undefined;
  if (sessionConfig !== undefined) {
    config = cloneMcpConfig(sessionConfig);
  } else {
    const flag = pi.getFlag("mcp-config");
    configPath = options.configPath ?? (typeof flag === "string" ? flag : undefined);
    const builtinActive = isBuiltinMcpActive(pi);
    const loadOptions = {
      includeProject: ctx.isProjectTrusted(),
      ...(builtinActive ? { includeNativePi: false } : {}),
    };
    if (builtinActive) {
      config = loadMcpConfig(configPath, ctx.cwd, loadOptions);
    } else {
      const registered = typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
      config =
        registered.length > 0
          ? loadMcpConfigWithBase(
              configPath,
              ctx.cwd,
              loadOptions,
              translateRegisteredMcpServers(registered, ctx.cwd),
            )
          : loadMcpConfig(configPath, ctx.cwd, loadOptions);
    }
  }
  return {
    config: options.transformConfig
      ? transformHostConfig(config, ctx, options.transformConfig)
      : config,
    configPath,
  };
}
