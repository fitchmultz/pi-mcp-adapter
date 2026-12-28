import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  cloneMcpConfig,
  copyServerDefinitionScope,
  loadMcpConfig,
  loadMcpConfigWithBase,
} from "./config.ts";
import { translateRegisteredMcpServers } from "./config-native-pi.ts";
import { isBuiltinMcpActive } from "./host-contract.ts";
import type { McpAdapterOptions } from "./host-types.ts";
import type { McpConfig, ServerEntry } from "./types.ts";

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
      copyServerDefinitionScope(definition, original);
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
