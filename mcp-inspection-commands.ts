import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpExtensionState } from "./state.ts";
import {
  getPiGlobalWriteTarget,
  inspectMcpConfigSnapshot,
  type BlockedServerInfo,
  type LoadMcpConfigOptions,
  type McpDiscoverySummary,
} from "./config.ts";
import { loadOnboardingState } from "./onboarding-state.ts";
import {
  isServerDisabled,
  type McpConfig,
  type McpConfigValidationError,
  type PromptMetadata,
  type ServerProvenance,
} from "./types.ts";
import { estimateToolTokens, formatTokenCount } from "./tool-metadata.ts";
import { getFailureAgeSeconds, getFailureMessage } from "./init-catalog.ts";
import { inspectionStatus, serverStage } from "./server-status.ts";
import { sanitizeTerminalText } from "./utils.ts";
import { isMcpToolDemoted, mcpSchemaDemotionNote } from "./mcp-tool-demotion.ts";

export interface PanelNoticeInput {
  readonly discoverySummary?: McpDiscoverySummary;
  readonly errors?: readonly McpConfigValidationError[];
  readonly blockedServers?: readonly BlockedServerInfo[];
}

export interface PanelNoticesResult {
  readonly noticeLines: string[];
  readonly sharedConfigHintShown: boolean;
}

export interface UnavailableServerTarget {
  readonly kind: "blocked" | "invalid";
  readonly level: "warning" | "error";
  readonly message: string;
}

/** Keep printable command text as supplied while preventing it from introducing terminal controls or rows. */
export function sanitizeCommandText(text: string): string {
  return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) ? sanitizeTerminalText(text) : text;
}

/**
 * Explain why a configured server name is absent from effective config: blocked project config
 * or a rejected config entry should never be reported as a plain typo or unknown name.
 */
export function findUnavailableServerTarget(input: {
  state: McpExtensionState;
  ctx: ExtensionContext;
  targetServer: string;
  snapshot?: ReturnType<typeof inspectMcpConfigSnapshot> | undefined;
}): UnavailableServerTarget | undefined {
  const { state, ctx, targetServer } = input;
  const snapshot =
    input.snapshot ??
    (state.programmaticConfig === true
      ? undefined
      : inspectMcpConfigSnapshot(state.configPath, ctx.cwd, {
          includeProject: ctx.isProjectTrusted(),
          ...(state.includeNativePi === false ? { includeNativePi: false } : {}),
        }));
  const blocked = snapshot?.blockedServers.find((entry) => entry.name === targetServer);
  if (blocked !== undefined) {
    return {
      kind: "blocked",
      level: "warning",
      message: `Server "${sanitizeCommandText(targetServer)}" is blocked in ${sanitizeTerminalText(blocked.sourcePath)}: ${sanitizeTerminalText(blocked.reason)}`,
    };
  }
  const matchingErrors = [...(snapshot?.errors ?? []), ...(state.configErrors ?? [])].filter(
    (error) => error.serverName === targetServer,
  );
  const invalid = matchingErrors.find((error) => error.severity === "error") ?? matchingErrors[0];
  if (invalid !== undefined) {
    return {
      kind: "invalid",
      level: "error",
      message: `Server "${sanitizeCommandText(targetServer)}" was rejected by config validation: ${sanitizeTerminalText(invalid.message)}`,
    };
  }
  return undefined;
}

function formatSharedConfigNotice(
  discovery: McpDiscoverySummary | undefined,
  sharedConfigHintShownBefore: boolean,
): string[] {
  if (!discovery || !discovery.hasSharedServers || sharedConfigHintShownBefore) {
    return [];
  }
  const sharedSources = discovery.sources.filter(
    (source) => source.kind === "shared" && source.serverCount > 0,
  );
  const sourceList = sharedSources.map((source) => sanitizeCommandText(source.path)).join(", ");
  return [
    `Using standard MCP config from ${sourceList}.`,
    "Pi only writes compatibility imports and adapter-specific overrides into Pi-owned files when needed.",
  ];
}

function formatConfigErrorNotices(errors: readonly McpConfigValidationError[]): string[] {
  const lines = errors.slice(0, 3).map((err) => {
    const scope = [err.serverName, err.field].filter(Boolean).join(".");
    const loc = scope.length > 0 ? `${err.filePath} (${scope})` : err.filePath;
    return `Config ${err.severity}: ${sanitizeTerminalText(err.message)} — ${sanitizeTerminalText(loc)}`;
  });
  if (errors.length > 3) {
    lines.push(`… +${errors.length - 3} more config issues (run /mcp doctor)`);
  }
  return lines;
}

function resolveNoticeInputs(
  configOverridePath: string | undefined,
  cwd: string,
  discoveryOptions:
    | Pick<LoadMcpConfigOptions, "includeNativePi" | "includeNativePiProject">
    | undefined,
  precomputed: PanelNoticeInput | undefined,
): {
  discovery: McpDiscoverySummary | undefined;
  errors: readonly McpConfigValidationError[];
  blocked: readonly BlockedServerInfo[];
} {
  if (precomputed?.discoverySummary !== undefined) {
    return {
      discovery: precomputed.discoverySummary,
      errors: precomputed.errors ?? [],
      blocked: precomputed.blockedServers ?? [],
    };
  }
  const snapshot = inspectMcpConfigSnapshot(configOverridePath, cwd, discoveryOptions);
  return {
    discovery: snapshot.discoverySummary,
    errors: precomputed?.errors ?? snapshot.errors,
    blocked: precomputed?.blockedServers ?? snapshot.blockedServers,
  };
}

export function buildPanelNotices(
  configOverridePath: string | undefined,
  cwd: string,
  discoveryOptions?: Pick<LoadMcpConfigOptions, "includeNativePi" | "includeNativePiProject">,
  precomputed?: PanelNoticeInput,
): PanelNoticesResult {
  const { discovery, errors, blocked } = resolveNoticeInputs(
    configOverridePath,
    cwd,
    discoveryOptions,
    precomputed,
  );
  const onboardingState = loadOnboardingState();
  const sharedLines = formatSharedConfigNotice(discovery, onboardingState.sharedConfigHintShown);
  const noticeLines = formatConfigErrorNotices(errors);
  if (blocked.length > 0) {
    noticeLines.push(
      `Blocked (untrusted project): ${blocked.map((entry) => sanitizeTerminalText(entry.name)).join(", ")}`,
    );
  }
  noticeLines.push(...sharedLines);
  return { noticeLines, sharedConfigHintShown: sharedLines.length > 0 };
}

export function buildSharedConfigNoticeLines(
  configOverridePath: string | undefined,
  cwd: string,
  discoveryOptions?: Pick<LoadMcpConfigOptions, "includeNativePi" | "includeNativePiProject">,
  precomputed?: PanelNoticeInput,
): string[] {
  return buildPanelNotices(configOverridePath, cwd, discoveryOptions, precomputed).noticeLines;
}

export function withFallbackServerProvenance(
  config: McpConfig,
  provenance: Map<string, ServerProvenance>,
  overridePath: string | undefined,
  cwd = process.cwd(),
): Map<string, ServerProvenance> {
  const { writePath, aliasesSharedProject } = getPiGlobalWriteTarget(overridePath, cwd);
  const kind = aliasesSharedProject ? "project" : "user";
  for (const serverName of Object.keys(config.mcpServers)) {
    if (!provenance.has(serverName)) {
      provenance.set(serverName, { path: writePath, kind });
    }
  }
  return provenance;
}

function statusLabel(state: McpExtensionState, name: string): ReturnType<typeof inspectionStatus> {
  const failedAgo = getFailureAgeSeconds(state, name);
  const stage = serverStage({
    definition: state.config.mcpServers[name],
    transport: state.manager.getConnection(name)?.status,
    failedAgoSeconds: failedAgo,
    catalogKnown: state.toolMetadata.get(name) !== undefined,
  });
  return inspectionStatus(stage, failedAgo, getFailureMessage(state, name));
}

function formatStatusToolSuffix(input: {
  hasMetadata: boolean;
  toolCount: number;
  resourceCount: number;
  skillCount: number;
  status: string;
}): string {
  const { hasMetadata, toolCount, resourceCount, skillCount, status } = input;
  if (!hasMetadata) {
    return " (undiscovered)";
  }
  const toolLabel = `${toolCount} tool${toolCount === 1 ? "" : "s"}`;
  const resourceLabel = `${resourceCount} resource${resourceCount === 1 ? "" : "s"}`;
  const skillPart = skillCount > 0 ? `, ${skillCount} skill${skillCount === 1 ? "" : "s"}` : "";
  const cachedPart = status === "cached" ? ", cached" : "";
  return ` (${toolLabel}, ${resourceLabel}${skillPart}${cachedPart})`;
}

function schemaDemotionSuffix(state: McpExtensionState, name: string): string {
  const demoted =
    state.toolMetadata
      .get(name)
      ?.filter((tool) => isMcpToolDemoted(tool, state.config.mcpServers[name])).length ?? 0;
  return demoted > 0 ? ` — ${mcpSchemaDemotionNote(demoted)}` : "";
}

function serverStatusLine(state: McpExtensionState, name: string): string {
  const metadata = state.toolMetadata.get(name);
  const toolCount = metadata?.filter((tool) => tool.resourceUri === undefined).length ?? 0;
  const resourceCount = metadata?.filter((tool) => tool.resourceUri !== undefined).length ?? 0;
  const skillCount = state.skillMetadata?.get(name)?.length ?? 0;
  const { status, statusIcon, failed } = statusLabel(state, name);
  const displayName = sanitizeCommandText(name);
  const authHint = status === "needs auth" ? ` (run /mcp-auth ${displayName})` : "";
  const toolSuffix =
    failed || status === "needs auth"
      ? ""
      : formatStatusToolSuffix({
          hasMetadata: metadata !== undefined,
          toolCount,
          resourceCount,
          skillCount,
          status,
        });
  return `${statusIcon} ${displayName}: ${status}${authHint}${toolSuffix}${schemaDemotionSuffix(state, name)}`;
}

function blockedStatusEntries(state: McpExtensionState, ctx: ExtensionContext) {
  if (state.programmaticConfig === true || ctx.isProjectTrusted()) {
    return [];
  }
  return inspectMcpConfigSnapshot(state.configPath, ctx.cwd, {
    includeProject: false,
    ...(state.includeNativePi === false ? { includeNativePi: false } : {}),
  }).blockedServers;
}

export async function showStatus(state: McpExtensionState, ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) {
    return;
  }

  const lines: string[] = ["MCP Server Status:", ""];
  for (const [name, definition] of Object.entries(state.config.mcpServers)) {
    const displayName = sanitizeCommandText(name);
    lines.push(
      isServerDisabled(definition)
        ? `⊘ ${displayName}: disabled (run /mcp enable ${displayName})`
        : serverStatusLine(state, name),
    );
  }

  const blocked = blockedStatusEntries(state, ctx).filter(
    (entry) => !Object.hasOwn(state.config.mcpServers, entry.name),
  );
  for (const entry of blocked) {
    lines.push(
      `⊘ ${sanitizeTerminalText(entry.name)}: blocked (${sanitizeTerminalText(entry.reason)})`,
    );
  }

  if (Object.keys(state.config.mcpServers).length === 0 && blocked.length === 0) {
    lines.push("No MCP servers configured");
    if (state.programmaticConfig === true) {
      lines.push("MCP config is supplied in memory by createMcpAdapter().");
    } else if (!ctx.isProjectTrusted()) {
      lines.push("Trust this project to configure project MCP servers.");
    } else {
      lines.push("Run /mcp setup to adopt imports or scaffold a starter .mcp.json");
    }
  }

  const configErrors = state.configErrors ?? [];
  if (configErrors.length > 0) {
    lines.push("");
    lines.push(`Config validation issues (${configErrors.length} — run /mcp doctor for details):`);
    for (const err of configErrors.slice(0, 3)) {
      lines.push(`  • [${err.severity}] ${sanitizeCommandText(err.message)}`);
    }
  }

  ctx.ui.notify(lines.join("\n"), "info");
}

function groupPromptLines(allPrompts: PromptMetadata[]): string[] {
  const lines: string[] = [];
  const grouped = new Map<string, PromptMetadata[]>();
  for (const prompt of allPrompts) {
    const list = grouped.get(prompt.serverName) ?? [];
    list.push(prompt);
    grouped.set(prompt.serverName, list);
  }
  for (const [serverName, prompts] of [...grouped.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    lines.push(`${sanitizeCommandText(serverName)}:`);
    for (const prompt of prompts.sort((a, b) => a.commandName.localeCompare(b.commandName))) {
      const args = prompt.arguments
        .map((argument) => {
          const name = sanitizeCommandText(argument.name);
          return argument.required === true ? `<${name}>` : `[${name}]`;
        })
        .join(" ");
      lines.push(
        `  /${sanitizeCommandText(prompt.commandName)}${args.length > 0 ? ` ${args}` : ""}`,
      );
      const description = sanitizeCommandText(prompt.description);
      if (description.length > 0) {
        lines.push(`      ${description}`);
      }
    }
    lines.push("");
  }

  return lines;
}

export async function showPrompts(state: McpExtensionState, ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) {
    return;
  }
  const allPrompts = [...state.promptMetadata.values()].flat();
  const failedPromptServers = [...state.manager.getAllConnections()]
    .filter(
      ([, connection]) =>
        connection.status === "connected" && connection.promptDiscoveryFailed === true,
    )
    .map(([serverName]) => serverName)
    .sort()
    .map(sanitizeCommandText);
  if (allPrompts.length === 0) {
    const failureNote =
      failedPromptServers.length > 0
        ? ` Prompt discovery failed for: ${failedPromptServers.join(", ")}.`
        : "";
    ctx.ui.notify(
      `No MCP prompts available. Prompts are discovered when servers with the \`prompts\` capability connect.${failureNote}`,
      "info",
    );
    return;
  }
  const lines = ["MCP Prompts:", ""];
  lines.push(...groupPromptLines(allPrompts));
  lines.push(`Total: ${allPrompts.length} prompt${allPrompts.length === 1 ? "" : "s"}`);
  if (failedPromptServers.length > 0) {
    lines.push(
      `Prompt discovery failed for: ${failedPromptServers.join(", ")}. Cached prompt metadata may be stale.`,
    );
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

function validateToolsServerTarget(
  state: McpExtensionState,
  ctx: ExtensionContext,
  targetServer: string | undefined,
): boolean {
  if (targetServer === undefined || targetServer.length === 0) {
    return true;
  }
  const displayName = sanitizeCommandText(targetServer);
  const entry = Object.hasOwn(state.config.mcpServers, targetServer)
    ? state.config.mcpServers[targetServer]
    : undefined;
  if (!entry) {
    const unavailable = findUnavailableServerTarget({ state, ctx, targetServer });
    if (unavailable !== undefined) {
      ctx.ui.notify(unavailable.message, unavailable.level);
      return false;
    }
    ctx.ui.notify(`Server "${displayName}" not found in config`, "error");
    return false;
  }
  if (isServerDisabled(entry)) {
    ctx.ui.notify(
      `Server "${displayName}" is disabled. Run /mcp enable ${displayName}.`,
      "warning",
    );
    return false;
  }
  return true;
}

function collectDiscoveredServerTools(
  state: McpExtensionState,
  targetServer: string | undefined,
): Array<{
  serverName: string;
  tools: Array<{ name: string; tokens: number }>;
  serverTokens: number;
}> {
  const hasFilter = targetServer !== undefined && targetServer.length > 0;
  return [...state.toolMetadata.entries()]
    .filter(([serverName]) => {
      if (hasFilter && serverName !== targetServer) {
        return false;
      }
      return (
        Object.hasOwn(state.config.mcpServers, serverName) &&
        !isServerDisabled(state.config.mcpServers[serverName])
      );
    })
    .map(([serverName, metadata]) => {
      const tools = metadata
        .filter((tool) => tool.resourceUri === undefined)
        .map((tool) => ({ name: tool.name, tokens: estimateToolTokens(tool) }));
      return {
        serverName,
        tools,
        serverTokens: tools.reduce((sum, tool) => sum + tool.tokens, 0),
      };
    })
    .filter((entry) => entry.tools.length > 0);
}

export async function showTools(
  state: McpExtensionState,
  ctx: ExtensionContext,
  targetServer?: string,
): Promise<void> {
  if (!ctx.hasUI || !validateToolsServerTarget(state, ctx, targetServer)) {
    return;
  }

  const serverEntries = collectDiscoveredServerTools(state, targetServer);
  const totalTools = serverEntries.reduce((sum, entry) => sum + entry.tools.length, 0);
  if (totalTools === 0) {
    notifyEmptyTools(state, ctx, targetServer);
    return;
  }

  const totalTokens = serverEntries.reduce((sum, entry) => sum + entry.serverTokens, 0);
  const lines = ["Discovered MCP Tools:", ""];
  for (const entry of serverEntries) {
    lines.push(
      `${sanitizeCommandText(entry.serverName)} (${entry.tools.length} tool${entry.tools.length === 1 ? "" : "s"}, ~${formatTokenCount(entry.serverTokens)} tokens):`,
    );
    for (const tool of entry.tools) {
      lines.push(`  ${sanitizeCommandText(tool.name)} (~${formatTokenCount(tool.tokens)} tokens)`);
    }
  }
  lines.push("");
  lines.push(
    `Total: ${totalTools} tool${totalTools === 1 ? "" : "s"} (~${formatTokenCount(totalTokens)} tokens)`,
  );

  ctx.ui.notify(lines.join("\n"), "info");
}

function notifyEmptyTools(
  state: McpExtensionState,
  ctx: ExtensionContext,
  targetServer: string | undefined,
): void {
  if (targetServer !== undefined && targetServer.length > 0) {
    const displayName = sanitizeCommandText(targetServer);
    if (state.manager.getConnection(targetServer)?.status === "needs-auth") {
      ctx.ui.notify(
        `Server "${displayName}" requires authentication. Run /mcp-auth ${displayName}.`,
        "warning",
      );
      return;
    }
    if (state.toolMetadata.has(targetServer)) {
      ctx.ui.notify(`Server "${displayName}" has a discovered catalog with 0 MCP tools.`, "info");
      return;
    }
    ctx.ui.notify(
      `No MCP tools discovered for "${displayName}". Run /mcp reconnect ${displayName} to connect and discover tools.`,
      "info",
    );
    return;
  }

  const enabledServers = Object.entries(state.config.mcpServers).filter(
    ([, definition]) => !isServerDisabled(definition),
  );
  if (enabledServers.length === 0) {
    ctx.ui.notify("No enabled MCP servers configured.", "info");
    return;
  }
  const knownCatalogs = enabledServers.filter(([name]) => state.toolMetadata.has(name)).length;
  if (knownCatalogs < enabledServers.length) {
    ctx.ui.notify(
      "No MCP tools discovered yet. Run /mcp reconnect to connect enabled servers and discover tools.",
      "info",
    );
    return;
  }
  ctx.ui.notify(
    "No MCP tools available. Enabled servers have discovered catalogs with 0 MCP tools.",
    "info",
  );
}
