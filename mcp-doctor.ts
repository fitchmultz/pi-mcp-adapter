import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { McpExtensionState } from "./state.ts";
import { inspectMcpConfigSnapshot, type LoadMcpConfigOptions } from "./config.ts";
import { getDefaultMcpLogPath } from "./mcp-log.ts";
import { inspectAuthForUrl } from "./mcp-auth.ts";
import { authEligibility } from "./mcp-auth-commands.ts";
import { isProcessLocalAuthStore } from "./keyring-store.ts";
import { getFailureAgeSeconds, getFailureMessage } from "./init-catalog.ts";
import { isTokenExpired } from "./auth-record-types.ts";
import {
  failureAgeSeconds,
  inspectionStatus,
  serverFailureBackoffMs,
  serverStage,
} from "./server-status.ts";
import { isServerDisabled, type McpConfigValidationError, type ServerEntry } from "./types.ts";
import { isLiteralBearerToken, isLiteralRecordKey } from "./literal-secrets.ts";
import {
  getMissingEnvVars,
  hasServerUrl,
  interpolateSecretExpression,
  isCommandSecret,
  resolveBearerToken,
  resolveServerUrl,
  sanitizeTerminalText,
} from "./utils.ts";
import { resolveConfiguredCallbackPort } from "./connection-stdio.ts";
import { findUnavailableServerTarget, sanitizeCommandText } from "./mcp-inspection-commands.ts";

export interface DoctorOptions {
  readonly configOverridePath?: string | undefined;
  readonly discoveryOptions?:
    | Pick<LoadMcpConfigOptions, "includeNativePi" | "includeNativePiProject">
    | undefined;
}

function mergeValidationErrors(
  stateErrors: readonly McpConfigValidationError[] | undefined,
  snapshotErrors: readonly McpConfigValidationError[],
): McpConfigValidationError[] {
  const seen = new Set<string>();
  const combined: McpConfigValidationError[] = [];
  for (const error of [...(stateErrors ?? []), ...snapshotErrors]) {
    const key = `${error.severity}\0${error.kind}\0${error.filePath}\0${error.serverName ?? ""}\0${error.field ?? ""}\0${error.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(error);
    }
  }
  return combined;
}

function formatTransportSummary(entry: ServerEntry): string {
  if (typeof entry.url === "string" && entry.url.length > 0) {
    return entry.url;
  }
  if (typeof entry.socket === "string" && entry.socket.length > 0) {
    return `unix://${entry.socket}`;
  }
  if (typeof entry.command === "string" && entry.command.length > 0) {
    return [entry.command, ...(entry.args ?? [])].join(" ");
  }
  return "override/unspecified";
}

async function formatStoredCredentialStatus(name: string, url: string): Promise<string> {
  const status = await inspectAuthForUrl({ serverName: name, serverUrl: url });
  const displayName = sanitizeTerminalText(name);
  if (status.status === "unavailable") {
    return `  • ${displayName}: keyring error — ${sanitizeTerminalText(status.message)}`;
  }
  if (status.status === "absent" || !status.entry.tokens) {
    return `  • ${displayName}: unauthenticated (run /mcp-auth ${displayName})`;
  }
  if (isTokenExpired(status.entry.tokens)) {
    return `  • ${displayName}: stored OAuth token expired (refresh/re-auth may be required)`;
  }
  return `  • ${displayName}: authenticated`;
}

async function formatCredentialHealthLine(name: string, entry: ServerEntry): Promise<string> {
  const displayName = sanitizeTerminalText(name);
  if (entry.auth === "bearer") {
    return formatBearerCredentialStatus(displayName, entry);
  }
  if (authEligibility(entry) !== "eligible") {
    const authorizationHeader = hasServerUrl(entry)
      ? inspectAuthorizationHeader(entry.headers)
      : { kind: "absent" as const };
    if (authorizationHeader.kind === "configured") {
      return `  • ${displayName}: explicit Authorization header configured`;
    }
    if (authorizationHeader.kind === "missing") {
      return `  • ${displayName}: explicit Authorization header missing (unset environment variables: ${authorizationHeader.missingEnvVars.join(", ")})`;
    }
    return `  • ${displayName}: non-OAuth`;
  }
  let url: string | undefined;
  try {
    url = resolveServerUrl(entry);
  } catch (error) {
    const reason = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
    return `  • ${displayName}: invalid URL (${reason})`;
  }
  if (url === undefined || url.length === 0) {
    return `  • ${displayName}: OAuth URL unavailable`;
  }
  return formatStoredCredentialStatus(name, url);
}

type AuthorizationHeaderStatus =
  | { readonly kind: "configured" }
  | { readonly kind: "missing"; readonly missingEnvVars: readonly string[] }
  | { readonly kind: "absent" };

function inspectSingleAuthorizationHeader(
  headers: Record<string, string> | undefined,
  key: string,
  authorization: string,
): AuthorizationHeaderStatus {
  if (isLiteralRecordKey(headers, key)) {
    const trimmed = authorization.trim();
    return trimmed.length === 0 || trimmed.toLowerCase() === "bearer"
      ? { kind: "absent" }
      : { kind: "configured" };
  }
  if (!isCommandSecret(authorization)) {
    const missingEnvVars = getMissingEnvVars(authorization);
    if (missingEnvVars.length > 0) {
      return { kind: "missing", missingEnvVars };
    }
  }
  const interpolated = interpolateSecretExpression(authorization).trim();
  return interpolated.length === 0 || interpolated.toLowerCase() === "bearer"
    ? { kind: "absent" }
    : { kind: "configured" };
}

function inspectAuthorizationHeader(
  headers: Record<string, string> | undefined,
): AuthorizationHeaderStatus {
  const missingEnvVars = new Set<string>();
  for (const [key, authorization] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== "authorization") {
      continue;
    }
    const status = inspectSingleAuthorizationHeader(headers, key, authorization);
    if (status.kind === "configured") {
      return status;
    }
    if (status.kind === "missing") {
      for (const envVar of status.missingEnvVars) {
        missingEnvVars.add(envVar);
      }
    }
  }
  if (missingEnvVars.size > 0) {
    return { kind: "missing", missingEnvVars: [...missingEnvVars] };
  }
  return { kind: "absent" };
}

function formatBearerCredentialStatus(displayName: string, entry: ServerEntry): string {
  if (
    entry.bearerToken !== undefined &&
    !isLiteralBearerToken(entry) &&
    isCommandSecret(entry.bearerToken)
  ) {
    return `  • ${displayName}: bearer token auth (command secret configured)`;
  }
  const token = resolveBearerToken(entry);
  if (token !== undefined && token.trim() !== "") {
    return `  • ${displayName}: bearer token auth (configured)`;
  }
  const authorizationHeader = inspectAuthorizationHeader(entry.headers);
  if (authorizationHeader.kind === "configured") {
    return `  • ${displayName}: bearer token auth (explicit Authorization header)`;
  }
  const missingBearerTokenEnvVars =
    entry.bearerToken === undefined ? [] : getMissingEnvVars(entry.bearerToken);
  if (missingBearerTokenEnvVars.length > 0) {
    return `  • ${displayName}: bearer credentials missing (unset environment variables: ${missingBearerTokenEnvVars.join(", ")})`;
  }
  if (authorizationHeader.kind === "missing") {
    return `  • ${displayName}: bearer credentials missing (unset environment variables: ${authorizationHeader.missingEnvVars.join(", ")})`;
  }
  if (entry.bearerToken !== undefined) {
    return `  • ${displayName}: bearer credentials missing (bearerToken resolved empty)`;
  }
  if (entry.bearerTokenEnv !== undefined && entry.bearerTokenEnv !== "") {
    return `  • ${displayName}: bearer credentials missing (environment variable ${sanitizeTerminalText(entry.bearerTokenEnv)} is not set)`;
  }
  return `  • ${displayName}: bearer credentials missing (set bearerToken or bearerTokenEnv)`;
}

function appendValidationErrorsSection(
  lines: string[],
  errors: readonly McpConfigValidationError[],
): void {
  lines.push(
    errors.length === 0 ? "Config Validation: none" : `Config Validation (${errors.length}):`,
  );
  for (const err of errors) {
    const scope = [err.serverName, err.field].filter(Boolean).join(".");
    const loc = scope.length > 0 ? `${err.filePath} (${scope})` : err.filePath;
    lines.push(
      `  • [${err.severity}] ${sanitizeTerminalText(loc)}: ${sanitizeTerminalText(err.message)}`,
    );
  }
}

function appendConfigSourcesSection(
  lines: string[],
  sources: ReturnType<typeof inspectMcpConfigSnapshot>["sources"],
): void {
  const activeSources = sources.filter((source) => source.status !== "missing");
  lines.push("Config Sources:");
  if (activeSources.length === 0) {
    lines.push("  • none detected");
    return;
  }
  for (const source of activeSources) {
    let detail = `${source.status}, ${source.serverCount} server(s)`;
    if (source.status === "blocked") {
      detail = `blocked (${sanitizeTerminalText(source.blockedReason ?? "untrusted project")})`;
    } else if (source.status === "excluded") {
      detail = `excluded (${sanitizeTerminalText(source.excludedReason ?? "disabled by host")})`;
    }
    lines.push(
      `  • [${sanitizeTerminalText(source.scope)}] ${sanitizeTerminalText(source.path)} — ${detail}`,
    );
  }
}

function appendProvenanceSection(
  lines: string[],
  snapshot: ReturnType<typeof inspectMcpConfigSnapshot>,
  state: McpExtensionState,
  targetServer: string | undefined,
): void {
  const serverNames =
    targetServer !== undefined && targetServer.length > 0
      ? [targetServer]
      : Object.keys(state.config.mcpServers);
  if (serverNames.length === 0) {
    return;
  }
  lines.push("Server Provenance:");
  for (const name of serverNames) {
    const prov = snapshot.provenance.get(name);
    if (!prov) {
      const source = Object.hasOwn(snapshot.config.mcpServers, name)
        ? "in-memory config (no file source)"
        : "unavailable (not in file snapshot)";
      lines.push(`  • ${sanitizeTerminalText(name)}: ${source}`);
      continue;
    }
    const via = prov.importKind !== undefined ? `${prov.kind}/${prov.importKind}` : prov.kind;
    lines.push(
      `  • ${sanitizeTerminalText(name)}: ${sanitizeTerminalText(prov.path)} (${sanitizeTerminalText(via)})`,
    );
  }
}

function appendProgrammaticProvenanceSection(
  lines: string[],
  state: McpExtensionState,
  targetServer: string | undefined,
): void {
  const serverNames = Object.keys(state.config.mcpServers).filter((name) =>
    matchesTargetServer(name, targetServer),
  );
  if (serverNames.length === 0) {
    lines.push("Server Provenance: unavailable (in-memory programmatic config)");
    return;
  }
  lines.push("Server Provenance:");
  for (const name of serverNames) {
    lines.push(`  • ${sanitizeTerminalText(name)}: in-memory programmatic config`);
  }
}

function appendConfigSections(
  lines: string[],
  state: McpExtensionState,
  snapshot: ReturnType<typeof inspectMcpConfigSnapshot> | undefined,
  targetServer: string | undefined,
): void {
  if (snapshot === undefined) {
    lines.push("Config Sources: in-memory programmatic config (file discovery disabled)");
    appendProgrammaticProvenanceSection(lines, state, targetServer);
    appendValidationErrorsSection(lines, state.configErrors ?? []);
    return;
  }

  appendConfigSourcesSection(lines, snapshot.sources);
  appendProvenanceSection(lines, snapshot, state, targetServer);
  appendValidationErrorsSection(lines, mergeValidationErrors(state.configErrors, snapshot.errors));
}

function readServerStderrTail(state: McpExtensionState, name: string): string {
  try {
    const live = state.manager.getStderrTail(name);
    if (live.length > 0) {
      return live;
    }
  } catch {
    // Fall back to remembered stderr when a mocked manager omits getStderrTail.
  }
  return state.recentStderr?.get(name) ?? "";
}

function formatDoctorServerLine(
  state: McpExtensionState,
  name: string,
  entry: ServerEntry,
): string {
  const failedAgo = getFailureAgeSeconds(state, name);
  const stage = serverStage({
    definition: entry,
    transport: state.manager.getConnection(name)?.status,
    failedAgoSeconds: failedAgo,
    catalogKnown: state.toolMetadata.has(name),
  });
  const info = inspectionStatus(stage, failedAgo, getFailureMessage(state, name));
  const metadata = state.toolMetadata.get(name);
  const tools = metadata?.filter((tool) => tool.resourceUri === undefined).length ?? 0;
  let suffix = "";
  if (!info.failed && stage !== "disabled") {
    suffix =
      metadata === undefined ? " (undiscovered)" : ` (${tools} tool${tools === 1 ? "" : "s"})`;
  }
  const transport = sanitizeTerminalText(formatTransportSummary(entry));
  return `  ${info.statusIcon} ${sanitizeCommandText(name)}: ${info.status}${suffix} [${transport}]`;
}

function matchesTargetServer(name: string, targetServer: string | undefined): boolean {
  return targetServer === undefined || targetServer.length === 0 || name === targetServer;
}

function appendRecentStderrSection(
  lines: string[],
  state: McpExtensionState,
  configuredNames: readonly string[],
): void {
  const hasContent = (line: string): boolean => line.length > 0;
  const stderrEntries = configuredNames.flatMap((name) => {
    const sanitized = readServerStderrTail(state, name)
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map(sanitizeTerminalText);
    const first = sanitized.findIndex(hasContent);
    return first === -1
      ? []
      : [{ name, tail: sanitized.slice(first, sanitized.findLastIndex(hasContent) + 1) }];
  });
  lines.push(stderrEntries.length === 0 ? "Recent Stderr: none" : "Recent Stderr:");
  for (const { name, tail } of stderrEntries) {
    const indented = tail.map((line) => `    ${line}`).join("\n");
    lines.push(`  • ${sanitizeTerminalText(name)}:\n${indented}`);
  }
}

function appendServerAndStderrSections(
  lines: string[],
  state: McpExtensionState,
  snapshot: ReturnType<typeof inspectMcpConfigSnapshot> | undefined,
  targetServer: string | undefined,
): void {
  const configuredNames = Object.keys(state.config.mcpServers).filter((name) =>
    matchesTargetServer(name, targetServer),
  );
  const blocked = (snapshot?.blockedServers ?? []).filter(
    (entry) =>
      !Object.hasOwn(state.config.mcpServers, entry.name) &&
      matchesTargetServer(entry.name, targetServer),
  );

  lines.push("Servers:");
  if (configuredNames.length === 0 && blocked.length === 0) {
    lines.push("  • none configured");
  }
  for (const name of configuredNames) {
    const entry = state.config.mcpServers[name];
    if (entry) {
      lines.push(formatDoctorServerLine(state, name, entry));
    }
  }
  for (const entry of blocked) {
    lines.push(
      `  ⊘ ${sanitizeTerminalText(entry.name)}: blocked — ${sanitizeTerminalText(entry.reason)} (${sanitizeTerminalText(entry.sourcePath)})`,
    );
  }

  const logPath = getDefaultMcpLogPath();
  lines.push(
    `Server Log: ${sanitizeCommandText(logPath)} (${existsSync(logPath) ? "present" : "not created"})`,
  );
  appendRecentStderrSection(lines, state, configuredNames);
}

function appendSharedCallbackPortLines(
  lines: string[],
  state: McpExtensionState,
  targetServer: string | undefined,
): void {
  const byPort = new Map<number, string[]>();
  for (const [name, entry] of Object.entries(state.config.mcpServers)) {
    if (isServerDisabled(entry)) {
      continue;
    }
    const port = resolveConfiguredCallbackPort(entry);
    if (port !== undefined) {
      const list = byPort.get(port) ?? [];
      list.push(name);
      byPort.set(port, list);
    }
  }
  for (const [port, servers] of byPort) {
    if (servers.length < 2 || !servers.some((name) => matchesTargetServer(name, targetServer))) {
      continue;
    }
    lines.push(
      `  • shared callback port ${port}: ${servers.map(sanitizeTerminalText).join(", ")} (authenticate one server at a time or configure distinct callback ports if EADDRINUSE occurs)`,
    );
  }
}

async function appendCredentialHealthSection(
  lines: string[],
  state: McpExtensionState,
  targetServer: string | undefined,
): Promise<void> {
  const testStore = process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"] ?? "";
  const storeMode = isProcessLocalAuthStore()
    ? `process-local (${sanitizeCommandText(testStore)})`
    : "OS keyring";
  lines.push(`OAuth / Keyring Health (${storeMode}):`);
  const urlServers = Object.entries(state.config.mcpServers).filter(
    ([name, entry]) => !isServerDisabled(entry) && matchesTargetServer(name, targetServer),
  );
  if (urlServers.length === 0) {
    lines.push("  • no active servers to inspect");
    return;
  }
  const healthLines = await Promise.all(
    urlServers.map(([name, entry]) => formatCredentialHealthLine(name, entry)),
  );
  lines.push(...healthLines);
  appendSharedCallbackPortLines(lines, state, targetServer);
}

function hasDoctorFailures(
  state: McpExtensionState,
  snapshot: ReturnType<typeof inspectMcpConfigSnapshot> | undefined,
  targetServer: string | undefined,
): boolean {
  const hasStateErrors = state.configErrors?.some((err) => err.severity === "error") ?? false;
  const hasSnapshotErrors = snapshot?.errors.some((err) => err.severity === "error") ?? false;
  if (hasStateErrors || hasSnapshotErrors) {
    return true;
  }
  return Object.entries(state.config.mcpServers)
    .filter(([name, entry]) => !isServerDisabled(entry) && matchesTargetServer(name, targetServer))
    .some(
      ([name]) =>
        failureAgeSeconds(
          state.failureTracker.get(name),
          Date.now(),
          serverFailureBackoffMs(state, name),
        ) !== null,
    );
}

export async function showDoctor(
  state: McpExtensionState,
  ctx: ExtensionContext,
  options: DoctorOptions = {},
  targetServer?: string,
): Promise<void> {
  if (!ctx.hasUI) {
    return;
  }
  const snapshot =
    state.programmaticConfig === true
      ? undefined
      : inspectMcpConfigSnapshot(options.configOverridePath ?? state.configPath, ctx.cwd, {
          ...options.discoveryOptions,
          ...(options.discoveryOptions?.includeNativePi === undefined &&
          state.includeNativePi === false
            ? { includeNativePi: false }
            : {}),
          includeProject: ctx.isProjectTrusted(),
        });
  if (
    targetServer !== undefined &&
    targetServer.length > 0 &&
    !Object.hasOwn(state.config.mcpServers, targetServer)
  ) {
    const unavailable = findUnavailableServerTarget({ state, ctx, targetServer, snapshot });
    if (unavailable !== undefined) {
      ctx.ui.notify(unavailable.message, unavailable.level);
      return;
    }
    ctx.ui.notify(`Server "${sanitizeCommandText(targetServer)}" not found in config`, "error");
    return;
  }

  const lines: string[] = ["MCP Doctor:", ""];
  appendConfigSections(lines, state, snapshot, targetServer);
  lines.push("");
  await appendCredentialHealthSection(lines, state, targetServer);
  lines.push("");
  appendServerAndStderrSections(lines, state, snapshot, targetServer);
  ctx.ui.notify(
    lines.join("\n"),
    hasDoctorFailures(state, snapshot, targetServer) ? "warning" : "info",
  );
}
