import { isDeepStrictEqual } from "node:util";
import type { McpConfig, ServerEntry, ToolPrefix } from "./config-types.ts";
import { isServerDisabled, startsAtBoot } from "./config-protocol.ts";
import type {
  DurableExecutionEnv,
  DurableExtension,
  DurablePromptSection,
  DurableRegistry,
  DurableServerInfo,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import {
  failureAgeSeconds,
  failureBackoffMs,
  formatFailureSummary,
  runtimeStatus,
  serverStage,
} from "./server-status.ts";
import { isUiResourceUri } from "./tool-metadata.ts";
import { isServerToolAllowed, resolveToolPrefix } from "./tool-names.ts";
import { resolveServerUrl, supportsOAuth } from "./utils.ts";
import {
  MCP_STATUS_SNAPSHOT_VERSION,
  type McpPrompt,
  type McpResource,
  type McpResourceTemplate,
  type McpServerStatusSnapshot,
  type McpStatusSnapshot,
  type McpTool,
} from "./types.ts";

/** System prompt section key matching Pi's built-in MCP extension. */
export const DURABLE_MCP_SERVERS_SECTION = "mcp_servers";

const MAX_SERVER_SUMMARY_CHARS = 220;
const MAX_NAMESPACE_DESCRIPTION_CHARS = 96;
const MAX_SERVERS_SECTION_CHARS = 4096;

export interface DurablePromptServerEntry {
  readonly serverName: string;
  readonly namespaceName: string;
  readonly aliased: boolean;
  readonly status: "connected" | "cached" | "connecting" | "needs-auth" | "failed" | "lazy";
  readonly description: string | undefined;
  readonly instructions: string | undefined;
  readonly demotedCount: number;
  readonly failureMessage: string | undefined;
}

export interface DurablePromptSnapshot {
  readonly includeGatewayTool: boolean;
  readonly servers: readonly DurablePromptServerEntry[];
}

function truncateLine(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 1) {
    return "";
  }
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatDurableServerSummary(
  description: string | undefined,
  instructions: string | undefined,
  maxChars = MAX_SERVER_SUMMARY_CHARS,
): string {
  const configured = description?.trim() ?? "";
  const lines = (configured !== "" ? configured : (instructions?.trim() ?? ""))
    .split("\n")
    .map((line) => line.trim());
  const summary = lines.find((line) => line !== "" && !line.endsWith(":")) ?? lines[0] ?? "";
  return truncateLine(summary.replace(/\s+/g, " "), maxChars);
}

export function formatDurableNamespaceDescription(
  serverName: string,
  description: string | undefined,
  instructions: string | undefined,
): string {
  const summary = formatDurableServerSummary(
    description,
    instructions,
    MAX_NAMESPACE_DESCRIPTION_CHARS,
  );
  return summary !== "" ? summary : `MCP server "${serverName}"`;
}

function formatServerStatusNote(entry: DurablePromptServerEntry): string {
  const parts: string[] = [entry.status];
  if (entry.aliased) {
    parts.push(`namespace: ${entry.namespaceName}`);
  }
  if (entry.demotedCount > 0) {
    parts.push(`${entry.demotedCount} codemode-only`);
  }
  if (entry.status === "failed" && entry.failureMessage !== undefined) {
    parts.push(truncateLine(entry.failureMessage.replace(/\s+/g, " ").trim(), 80));
  }
  return parts.join(", ");
}

function renderServerLine(entry: DurablePromptServerEntry, summaryBudget: number): string {
  const head = `- ${entry.serverName} (${formatServerStatusNote(entry)})`;
  if (summaryBudget <= 0) {
    return head;
  }
  const summary = formatDurableServerSummary(entry.description, entry.instructions, summaryBudget);
  return summary !== "" ? `${head}: ${summary}` : head;
}

function omittedLine(count: number): string[] {
  if (count <= 0) {
    return [];
  }
  return [
    `- … ${count} more server${count === 1 ? "" : "s"}; inspect with \`mcp({ action: "status" })\``,
  ];
}

export function renderDurableMcpServersSection(
  snapshot: DurablePromptSnapshot,
): string | undefined {
  if (snapshot.servers.length === 0) {
    return undefined;
  }
  const sorted = [...snapshot.servers].sort((left, right) =>
    left.serverName.localeCompare(right.serverName),
  );
  const intro = snapshot.includeGatewayTool
    ? "Configured MCP servers. Load deferred tools with `tool_search`, call namespaced tools from `codemode`, or inspect/connect servers with `mcp`."
    : "Configured MCP servers. Load deferred tools with `tool_search` or call namespaced tools from `codemode`.";

  const heads = sorted.map((entry) => `- ${entry.serverName} (${formatServerStatusNote(entry)})`);
  const measure = (kept: number): number =>
    [intro, ...heads.slice(0, kept), ...omittedLine(sorted.length - kept)].join("\n").length;

  let kept = sorted.length;
  while (kept > 0 && measure(kept) > MAX_SERVERS_SECTION_CHARS) {
    kept -= 1;
  }

  const perServer =
    kept === 0
      ? 0
      : Math.min(
          MAX_SERVER_SUMMARY_CHARS,
          Math.floor((MAX_SERVERS_SECTION_CHARS - measure(kept)) / kept) - 2,
        );

  const lines = sorted.slice(0, kept).map((entry) => renderServerLine(entry, perServer));
  return [intro, ...lines, ...omittedLine(sorted.length - kept)].join("\n");
}

export function buildDurableMcpPromptSection(
  getSnapshot: () => DurablePromptSnapshot,
): DurablePromptSection {
  return {
    key: DURABLE_MCP_SERVERS_SECTION,
    tag: true,
    render: () => renderDurableMcpServersSection(getSnapshot()),
  };
}

export function buildDurableServerStatusSnapshot(input: {
  readonly name: string;
  readonly definition: ServerEntry | undefined;
  readonly transportStatus: "connected" | "needs-auth" | "closed" | undefined;
  readonly liveToolCount: number | undefined;
  readonly cachedToolCount: number | undefined;
  readonly liveResourceCount: number | undefined;
  readonly cachedResourceCount: number | undefined;
  readonly failure: { readonly timestamp: number; readonly failures: number } | undefined;
}): McpServerStatusSnapshot {
  const {
    name,
    definition,
    transportStatus,
    liveToolCount,
    cachedToolCount,
    liveResourceCount,
    cachedResourceCount,
    failure,
  } = input;
  if (isServerDisabled(definition)) {
    return { name, status: "disabled", toolCount: 0, catalogKnown: false, disabled: true };
  }
  const connected = transportStatus === "connected";
  const toolCount = connected ? (liveToolCount ?? 0) : (cachedToolCount ?? 0);
  const resourceCount = connected ? liveResourceCount : cachedResourceCount;
  const failedAgoSeconds = failure
    ? failureAgeSeconds(failure.timestamp, Date.now(), failureBackoffMs(failure.failures))
    : null;
  const catalogKnown = cachedToolCount !== undefined || connected;
  const status = runtimeStatus(
    serverStage({ definition, transport: transportStatus, failedAgoSeconds, catalogKnown }),
  );
  return {
    name,
    status,
    toolCount,
    catalogKnown,
    ...(resourceCount !== undefined ? { resourceCount } : {}),
    ...(status === "failed" && failedAgoSeconds !== null ? { failedAgoSeconds } : {}),
    disabled: false,
  };
}

export function buildDurableStatusSnapshot(
  serverNames: readonly string[],
  getServer: (name: string) => McpServerStatusSnapshot,
): McpStatusSnapshot {
  const servers = serverNames.map((name) => getServer(name));
  return {
    version: MCP_STATUS_SNAPSHOT_VERSION,
    servers,
    totalTools: servers.reduce((sum, s) => sum + s.toolCount, 0),
    totalResources: servers.reduce((sum, s) => sum + (s.resourceCount ?? 0), 0),
    connectedCount: servers.filter((s) => s.status === "connected").length,
    disabledCount: servers.filter((s) => s.disabled).length,
  };
}

export function formatDurableResourcesPayload(
  views: ReadonlyArray<{
    readonly serverName: string;
    readonly resources: readonly McpResource[];
    readonly resourceTemplates: readonly McpResourceTemplate[];
  }>,
  server: string | undefined,
  templatesOnly: boolean,
): DurableToolExecutionResult {
  const matching = views.filter((view) => server === undefined || view.serverName === server);
  const resourceTemplates = matching.flatMap((view) =>
    view.resourceTemplates.map((template) => ({
      server: view.serverName,
      uriTemplate: template.uriTemplate,
      name: template.name,
      description: template.description ?? "",
    })),
  );
  const payload = templatesOnly
    ? { resourceTemplates }
    : {
        resources: matching.flatMap((view) =>
          view.resources.map((resource) => ({
            server: view.serverName,
            uri: resource.uri,
            name: resource.name,
            description: resource.description ?? "",
          })),
        ),
        resourceTemplates,
      };
  return {
    output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

export function formatDurablePromptsPayload(
  config: McpConfig,
  server: string | undefined,
  getPrompts: (serverName: string) => readonly McpPrompt[],
): DurableToolExecutionResult {
  const prompts = Object.entries(config.mcpServers).flatMap(([name, definition]) => {
    if (isServerDisabled(definition) || (server !== undefined && server !== name)) {
      return [];
    }
    return getPrompts(name).map((prompt) => ({
      server: name,
      name: prompt.name,
      description: prompt.description ?? "",
    }));
  });
  return {
    output: [{ type: "text", text: JSON.stringify({ prompts }, null, 2) }],
    details: { mode: "list-prompts", prompts },
  };
}

export function formatDurableConnectOutcome(input: {
  readonly server: string;
  readonly forceReconnect: boolean;
  readonly status: "connected" | "needs-auth" | "closed" | undefined;
  readonly toolCount: number;
  readonly resourceCount: number;
  readonly failureMessage: string | undefined;
}): DurableToolExecutionResult {
  const mode = input.forceReconnect ? "reconnect" : "connect";
  if (input.status !== "connected") {
    const reason = input.failureMessage ?? "connection failed";
    return {
      output: [{ type: "text", text: `Failed to connect to "${input.server}": ${reason}` }],
      isError: true,
      details: {
        error: input.status === "needs-auth" ? "auth_required" : "connect_failed",
        server: input.server,
        message: reason,
      },
    };
  }
  return {
    output: [
      {
        type: "text",
        text: `Connected to "${input.server}" (${input.toolCount} tools, ${input.resourceCount} resources).`,
      },
    ],
    details: { mode, server: input.server, toolCount: input.toolCount },
  };
}

export interface DurableFailureRecord {
  readonly timestamp: number;
  readonly message: string;
  readonly failures: number;
}

export interface DurableConnectionSummary {
  readonly status: string;
  readonly tools: readonly McpTool[];
  readonly resources: readonly McpResource[];
  readonly resourceTemplates?: readonly McpResourceTemplate[];
  readonly instructions?: string;
  readonly hasResourceCapability: boolean;
}

export function toDurableConnectionSummary(
  conn:
    | {
        readonly status: string;
        readonly tools: readonly McpTool[];
        readonly resources: readonly McpResource[];
        readonly resourceTemplates?: readonly McpResourceTemplate[];
        readonly instructions?: string;
        readonly client: {
          readonly getServerCapabilities: () => { readonly resources?: unknown } | undefined;
        };
      }
    | undefined,
): DurableConnectionSummary | undefined {
  if (!conn) {
    return undefined;
  }
  return {
    status: conn.status,
    tools: conn.tools,
    resources: conn.resources,
    ...(conn.resourceTemplates !== undefined ? { resourceTemplates: conn.resourceTemplates } : {}),
    ...(conn.instructions !== undefined ? { instructions: conn.instructions } : {}),
    hasResourceCapability: conn.client.getServerCapabilities()?.resources !== undefined,
  };
}

export function isDurableActiveStatus(status: string | undefined): boolean {
  return status === "connected" || status === "needs-auth";
}

export function createStaleGenerationError(): Error {
  const err = new Error("MCP adapter reconciled or closed while initializing scoped pool.");
  err.name = "AbortError";
  return err;
}

export class DurablePublicationHub {
  private readonly registries = new Set<DurableRegistry>();
  private busyCount = 0;
  private readonly extensionName: string;
  private readonly onExtensionChange: ((extension: DurableExtension) => void) | undefined;
  private readonly onBusyChange: ((busyCount: number) => void) | undefined;

  constructor(
    extensionName: string,
    onExtensionChange: ((extension: DurableExtension) => void) | undefined,
    onBusyChange: ((busyCount: number) => void) | undefined,
  ) {
    this.extensionName = extensionName;
    this.onExtensionChange = onExtensionChange;
    this.onBusyChange = onBusyChange;
  }

  attach(registry: DurableRegistry, getCurrent: () => DurableExtension): () => void {
    this.registries.add(registry);
    registry.install(getCurrent());
    let detached = false;
    return () => {
      if (detached) {
        return;
      }
      detached = true;
      this.registries.delete(registry);
      this.teardownOne(registry, getCurrent());
    };
  }

  publish(next: DurableExtension): void {
    for (const registry of this.registries) {
      registry.install(next);
    }
    try {
      this.onExtensionChange?.(next);
    } catch {
      // Never allow observer callbacks to break runtime state updates.
    }
  }

  teardownAll(current: DurableExtension): void {
    for (const registry of this.registries) {
      this.teardownOne(registry, current);
    }
    this.registries.clear();
  }

  async withBusy<T>(fn: () => Promise<T>): Promise<T> {
    this.busyCount += 1;
    this.emitBusy();
    try {
      return await fn();
    } finally {
      this.busyCount = Math.max(0, this.busyCount - 1);
      this.emitBusy();
    }
  }

  resetBusy(): void {
    if (this.busyCount !== 0) {
      this.busyCount = 0;
      this.emitBusy();
    }
  }

  private teardownOne(registry: DurableRegistry, current: DurableExtension): void {
    try {
      if (registry.uninstall !== undefined) {
        registry.uninstall(current);
      } else {
        registry.install({ name: this.extensionName, namespaces: [], tools: [], sections: [] });
      }
    } catch {
      // Best-effort teardown so one throwing registry never blocks closing resources.
    }
  }

  private emitBusy(): void {
    try {
      this.onBusyChange?.(this.busyCount);
    } catch {
      // Never allow busy observer exceptions to corrupt busy accounting.
    }
  }
}

export class DurableCatalogState {
  readonly toolMetadata = new Map<string, McpTool[]>();
  readonly resourceMetadata = new Map<string, McpResource[]>();
  readonly resourceTemplates = new Map<string, McpResourceTemplate[]>();
  readonly promptMetadata = new Map<string, McpPrompt[]>();
  readonly serverInstructions = new Map<string, string>();
  readonly pendingServers = new Set<string>();
  readonly failureTracker = new Map<string, DurableFailureRecord>();

  clearServer(name: string): void {
    this.toolMetadata.delete(name);
    this.resourceMetadata.delete(name);
    this.resourceTemplates.delete(name);
    this.promptMetadata.delete(name);
    this.serverInstructions.delete(name);
    this.pendingServers.delete(name);
    this.failureTracker.delete(name);
  }

  hydrateWith(
    config: McpConfig,
    enabled: boolean,
    hydrate: (target: {
      readonly toolMetadata: Map<string, McpTool[]>;
      readonly resourceMetadata: Map<string, McpResource[]>;
      readonly resourceTemplates: Map<string, McpResourceTemplate[]>;
      readonly promptMetadata: Map<string, McpPrompt[]>;
      readonly serverInstructions: Map<string, string>;
    }) => void,
  ): void {
    if (enabled) {
      hydrate({
        toolMetadata: this.toolMetadata,
        resourceMetadata: this.resourceMetadata,
        resourceTemplates: this.resourceTemplates,
        promptMetadata: this.promptMetadata,
        serverInstructions: this.serverInstructions,
      });
    }
    this.seedPending(config);
  }

  seedPending(config: McpConfig): void {
    for (const [name, definition] of Object.entries(config.mcpServers)) {
      if (isServerDisabled(definition)) {
        this.pendingServers.delete(name);
      } else if (startsAtBoot(definition) && !this.toolMetadata.has(name)) {
        this.pendingServers.add(name);
      }
    }
  }

  recordConnected(
    serverName: string,
    data: {
      readonly tools: McpTool[];
      readonly resources: McpResource[];
      readonly resourceTemplates?: McpResourceTemplate[];
      readonly prompts: McpPrompt[];
      readonly instructions?: string;
    },
  ): void {
    this.failureTracker.delete(serverName);
    this.toolMetadata.set(serverName, data.tools);
    this.resourceMetadata.set(serverName, data.resources);
    this.resourceTemplates.set(serverName, data.resourceTemplates ?? []);
    this.promptMetadata.set(serverName, data.prompts);
    if (data.instructions !== undefined) {
      this.serverInstructions.set(serverName, data.instructions);
    } else {
      this.serverInstructions.delete(serverName);
    }
  }

  recordFailure(serverName: string, message: string): void {
    const previous = this.failureTracker.get(serverName);
    this.failureTracker.set(serverName, {
      timestamp: Date.now(),
      message,
      failures: (previous?.failures ?? 0) + 1,
    });
  }

  buildViews<TView extends { readonly serverName: string }>(input: {
    readonly config: McpConfig;
    readonly useCache: boolean;
    readonly fallbackToolPrefix: ToolPrefix | undefined;
    readonly resolveAlias: (serverName: string, definition: ServerEntry) => string;
    readonly buildNamespaceName: (alias: string) => string;
    readonly getConnection: (serverName: string) => DurableConnectionSummary | undefined;
    readonly wrap: (entry: ReturnType<typeof buildDurableServerCatalogEntry>) => TView;
  }): readonly TView[] {
    return buildCatalogViewsForConfig({
      config: input.config,
      globalToolPrefix: input.config.settings?.toolPrefix ?? input.fallbackToolPrefix,
      resolveAlias: input.resolveAlias,
      buildNamespaceName: input.buildNamespaceName,
      getConnection: input.getConnection,
      getCachedTools: (name) => (input.useCache ? this.toolMetadata.get(name) : undefined),
      getCachedResources: (name) => (input.useCache ? this.resourceMetadata.get(name) : undefined),
      getCachedTemplates: (name) => (input.useCache ? this.resourceTemplates.get(name) : undefined),
      getCachedInstructions: (name) =>
        input.useCache ? this.serverInstructions.get(name) : undefined,
      isPending: (name) => (input.useCache ? this.pendingServers.has(name) : false),
      wrap: input.wrap,
    });
  }

  buildPromptSnapshot(input: {
    readonly includeGatewayTool: boolean;
    readonly globalToolPrefix: ToolPrefix | undefined;
    readonly views: ReadonlyArray<{
      readonly serverName: string;
      readonly alias: string;
      readonly namespaceName: string;
      readonly definition: ServerEntry;
      readonly tools: readonly McpTool[];
      readonly instructions: string | undefined;
    }>;
    readonly isSchemaDeclarable: (schema: unknown) => boolean;
    readonly getStatus: (serverName: string) => string | undefined;
  }): DurablePromptSnapshot {
    return buildDurablePromptSnapshotFromViews({
      ...input,
      isPending: (name) => this.pendingServers.has(name),
      isCached: (name) => this.toolMetadata.has(name),
      getFailureMessage: (name) => this.failureTracker.get(name)?.message,
    });
  }

  buildStatusSnapshot(
    config: McpConfig,
    getConnection: (name: string) => DurableConnectionSummary | undefined,
    useBaseMetadata = true,
  ): McpStatusSnapshot {
    return buildDurableStatusSnapshot(Object.keys(config.mcpServers), (name) => {
      const conn = getConnection(name);
      const live = conn?.status === "connected";
      return buildDurableServerStatusSnapshot({
        name,
        definition: config.mcpServers[name],
        transportStatus: normalizeDurableTransportStatus(conn?.status),
        liveToolCount: live ? conn.tools.length : undefined,
        cachedToolCount: useBaseMetadata ? this.toolMetadata.get(name)?.length : undefined,
        liveResourceCount: live ? conn.resources.length : undefined,
        cachedResourceCount: useBaseMetadata ? this.resourceMetadata.get(name)?.length : undefined,
        failure: useBaseMetadata ? this.failureTracker.get(name) : undefined,
      });
    });
  }
}

export function buildCatalogViewsForConfig<TView extends { readonly serverName: string }>(input: {
  readonly config: McpConfig;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly resolveAlias: (serverName: string, definition: ServerEntry) => string;
  readonly buildNamespaceName: (alias: string) => string;
  readonly getConnection: (serverName: string) =>
    | {
        readonly status: string;
        readonly tools: readonly McpTool[];
        readonly resources: readonly McpResource[];
        readonly resourceTemplates?: readonly McpResourceTemplate[];
        readonly instructions?: string;
        readonly hasResourceCapability: boolean;
      }
    | undefined;
  readonly getCachedTools: (serverName: string) => readonly McpTool[] | undefined;
  readonly getCachedResources: (serverName: string) => readonly McpResource[] | undefined;
  readonly getCachedTemplates: (serverName: string) => readonly McpResourceTemplate[] | undefined;
  readonly getCachedInstructions: (serverName: string) => string | undefined;
  readonly isPending: (serverName: string) => boolean;
  readonly wrap: (entry: ReturnType<typeof buildDurableServerCatalogEntry>) => TView;
}): readonly TView[] {
  return Object.entries(input.config.mcpServers).flatMap(([serverName, definition]) => {
    if (isServerDisabled(definition)) {
      return [];
    }
    const alias = input.resolveAlias(serverName, definition);
    const conn = input.getConnection(serverName);
    const live = conn?.status === "connected";
    return [
      input.wrap(
        buildDurableServerCatalogEntry({
          serverName,
          alias,
          namespaceName: input.buildNamespaceName(alias),
          definition,
          globalToolPrefix: input.globalToolPrefix,
          live,
          liveTools: live ? conn.tools : undefined,
          cachedTools: input.getCachedTools(serverName),
          liveResources: live ? conn.resources : undefined,
          cachedResources: input.getCachedResources(serverName),
          liveTemplates: live ? conn.resourceTemplates : undefined,
          cachedTemplates: input.getCachedTemplates(serverName),
          liveInstructions: live ? conn.instructions : undefined,
          cachedInstructions: input.getCachedInstructions(serverName),
          hasResourceCapability: conn?.hasResourceCapability ?? false,
          pending: input.isPending(serverName),
        }),
      ),
    ];
  });
}

export function buildDurablePromptSnapshotFromViews(input: {
  readonly includeGatewayTool: boolean;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly views: ReadonlyArray<{
    readonly serverName: string;
    readonly alias: string;
    readonly namespaceName: string;
    readonly definition: ServerEntry;
    readonly tools: readonly McpTool[];
    readonly instructions: string | undefined;
  }>;
  readonly isSchemaDeclarable: (schema: unknown) => boolean;
  readonly getStatus: (serverName: string) => string | undefined;
  readonly isPending: (serverName: string) => boolean;
  readonly isCached: (serverName: string) => boolean;
  readonly getFailureMessage: (serverName: string) => string | undefined;
}): DurablePromptSnapshot {
  return {
    includeGatewayTool: input.includeGatewayTool,
    servers: input.views.map((view) => {
      const status = input.getStatus(view.serverName);
      return buildDurablePromptServerEntry({
        serverName: view.serverName,
        alias: view.alias,
        namespaceName: view.namespaceName,
        definition: view.definition,
        tools: view.tools,
        instructions: view.instructions,
        globalToolPrefix: input.globalToolPrefix,
        isSchemaDeclarable: input.isSchemaDeclarable,
        connected: status === "connected",
        pending: input.isPending(view.serverName),
        needsAuth: status === "needs-auth",
        cached: input.isCached(view.serverName),
        failureMessage: input.getFailureMessage(view.serverName),
      });
    }),
  };
}

export function shouldCloseOnReconcile(
  prevDef: ServerEntry,
  nextDef: ServerEntry | undefined,
  cwdOrEnvChanged: boolean,
  isCwdSensitive: (definition: ServerEntry) => boolean,
): boolean {
  return (
    nextDef === undefined ||
    isServerDisabled(nextDef) ||
    !isDeepStrictEqual(prevDef, nextDef) ||
    (cwdOrEnvChanged && isCwdSensitive(prevDef))
  );
}

export function resolveDurableScopeMeta(input: {
  readonly baseCwd: string;
  readonly activeEnv: DurableExecutionEnv | undefined;
  readonly env: DurableExecutionEnv | undefined;
  readonly server: string | undefined;
  readonly hasTransportHooks: boolean;
  readonly isRemote: boolean;
}): {
  readonly effectiveEnv: DurableExecutionEnv | undefined;
  readonly targetCwd: string;
  readonly envId: string;
  readonly isBaseWorkspace: boolean;
  readonly distinctScope: boolean;
} {
  const effectiveEnv = input.env ?? input.activeEnv;
  const targetCwd = input.env !== undefined ? input.env.cwd : input.baseCwd;
  const envId = effectiveEnv?.id ?? "local";
  const isBaseWorkspace = targetCwd === input.baseCwd && envId === (input.activeEnv?.id ?? "local");
  const distinctScope =
    input.isRemote || !isBaseWorkspace || (input.server !== undefined && input.hasTransportHooks);
  return { effectiveEnv, targetCwd, envId, isBaseWorkspace, distinctScope };
}

export function computeReconcileTarget(input: {
  readonly currentCwd: string;
  readonly currentEnv: DurableExecutionEnv | undefined;
  readonly currentTrusted: boolean | undefined;
  readonly nextCwd: string | undefined;
  readonly nextEnv: DurableExecutionEnv | undefined;
  readonly nextTrusted: boolean | undefined;
}): {
  readonly env: DurableExecutionEnv | undefined;
  readonly cwd: string;
  readonly projectTrusted: boolean | undefined;
  readonly scopeChanged: boolean;
} {
  const env = input.nextEnv !== undefined ? input.nextEnv : input.currentEnv;
  const cwd = input.nextCwd ?? input.nextEnv?.cwd ?? input.currentCwd;
  const projectTrusted = input.nextTrusted !== undefined ? input.nextTrusted : input.currentTrusted;
  const scopeChanged =
    cwd !== input.currentCwd || (env?.id ?? "local") !== (input.currentEnv?.id ?? "local");
  return { env, cwd, projectTrusted, scopeChanged };
}

export function buildDurableServerInfo(
  name: string,
  definition: ServerEntry | undefined,
  failureMessage?: string,
): DurableServerInfo | undefined {
  if (!definition) {
    return undefined;
  }
  const error = formatDurableFailureReason(failureMessage);
  let authTarget: string | undefined;
  try {
    authTarget = resolveServerUrl(definition);
  } catch {
    // Status remains available even when the transport cannot resolve its URL.
  }
  return {
    name,
    supportsAuth: authTarget !== undefined && supportsOAuth(definition),
    ...(definition.description !== undefined && definition.description !== ""
      ? { description: definition.description }
      : {}),
    ...(error !== undefined ? { error } : {}),
    ...(authTarget !== undefined ? { authTarget } : {}),
  };
}

export function normalizeDurableTransportStatus(
  status: string | undefined,
): "connected" | "needs-auth" | "closed" | undefined {
  return status === "connected" || status === "needs-auth" || status === "closed"
    ? status
    : undefined;
}

export function selectDurableRefreshTargets(
  config: McpConfig,
  serverName: string | undefined,
  isConnected: (name: string) => boolean,
): string[] {
  if (serverName !== undefined && serverName !== "") {
    return [serverName];
  }
  return Object.keys(config.mcpServers).filter((name) => {
    const def = config.mcpServers[name];
    return def !== undefined && !isServerDisabled(def) && (isConnected(name) || startsAtBoot(def));
  });
}

export function formatDurablePoolError(
  serverName: string,
  definition: ServerEntry | undefined,
  scoped: boolean,
): DurableToolExecutionResult {
  const msg = scoped
    ? `MCP server "${serverName}" is not configured or is disabled in this workspace.`
    : `MCP server "${serverName}" is ${definition ? "disabled" : "not configured"}.`;
  return {
    output: [{ type: "text", text: msg }],
    isError: true,
    details: { error: definition ? "server_disabled" : "server_not_found", server: serverName },
  };
}

export function formatDurableConnectionError(
  serverName: string,
  status: string,
): DurableToolExecutionResult {
  if (status === "needs-auth") {
    return {
      output: [
        {
          type: "text",
          text: `MCP server "${serverName}" requires OAuth authentication. Run mcp({ action: "auth-start", server: ${JSON.stringify(serverName)} }).`,
        },
      ],
      isError: true,
      details: { error: "auth_required", server: serverName },
    };
  }
  return {
    output: [{ type: "text", text: `MCP server "${serverName}" is not connected.` }],
    isError: true,
    details: { error: "server_unavailable", server: serverName },
  };
}

export function formatDurableConnectFailure(
  serverName: string,
  message: string,
): DurableToolExecutionResult {
  return {
    output: [{ type: "text", text: `Failed to connect to MCP server "${serverName}": ${message}` }],
    isError: true,
    details: { error: "connect_failed", server: serverName, message },
  };
}

export function formatDurableFailureReason(message: string | undefined): string | undefined {
  return message !== undefined ? (formatFailureSummary(message) ?? undefined) : undefined;
}

export function buildDurableServerCatalogEntry(input: {
  readonly serverName: string;
  readonly alias: string;
  readonly namespaceName: string;
  readonly definition: ServerEntry;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly live: boolean;
  readonly liveTools: readonly McpTool[] | undefined;
  readonly cachedTools: readonly McpTool[] | undefined;
  readonly liveResources: readonly McpResource[] | undefined;
  readonly cachedResources: readonly McpResource[] | undefined;
  readonly liveTemplates: readonly McpResourceTemplate[] | undefined;
  readonly cachedTemplates: readonly McpResourceTemplate[] | undefined;
  readonly liveInstructions: string | undefined;
  readonly cachedInstructions: string | undefined;
  readonly hasResourceCapability: boolean;
  readonly pending: boolean;
}): {
  readonly serverName: string;
  readonly alias: string;
  readonly namespaceName: string;
  readonly definition: ServerEntry;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly tools: readonly McpTool[];
  readonly resources: readonly McpResource[];
  readonly resourceTemplates: readonly McpResourceTemplate[];
  readonly instructions: string | undefined;
  readonly pending: boolean;
  readonly connected: boolean;
  readonly exposesResources: boolean;
} {
  const tools = input.live ? (input.liveTools ?? []) : (input.cachedTools ?? []);
  const resources = (
    input.live ? (input.liveResources ?? []) : (input.cachedResources ?? [])
  ).filter((resource) => !isUiResourceUri(resource.uri));
  const resourceTemplates = (
    input.live ? (input.liveTemplates ?? []) : (input.cachedTemplates ?? [])
  ).filter((template) => !isUiResourceUri(template.uriTemplate));
  const instructions = input.live ? input.liveInstructions : input.cachedInstructions;
  const exposesResources =
    input.definition.exposeResources !== false &&
    (resources.length > 0 || resourceTemplates.length > 0 || input.hasResourceCapability);
  return {
    serverName: input.serverName,
    alias: input.alias,
    namespaceName: input.namespaceName,
    definition: input.definition,
    globalToolPrefix: input.globalToolPrefix,
    tools,
    resources,
    resourceTemplates,
    instructions,
    pending: input.pending,
    connected: input.live,
    exposesResources,
  };
}

export function buildDurablePromptServerEntry(input: {
  readonly serverName: string;
  readonly alias: string;
  readonly namespaceName: string;
  readonly definition: ServerEntry;
  readonly tools: readonly McpTool[];
  readonly instructions: string | undefined;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly isSchemaDeclarable: (schema: unknown) => boolean;
  readonly connected: boolean;
  readonly pending: boolean;
  readonly needsAuth: boolean;
  readonly cached: boolean;
  readonly failureMessage: string | undefined;
}): DurablePromptServerEntry {
  const prefix = resolveToolPrefix(input.definition, input.globalToolPrefix);
  const demotedCount = input.tools.filter(
    (tool) =>
      isServerToolAllowed(tool.name, input.serverName, prefix, input.definition) &&
      !input.isSchemaDeclarable(tool.inputSchema),
  ).length;
  return {
    serverName: input.serverName,
    namespaceName: input.namespaceName,
    aliased: input.alias !== input.serverName,
    status: resolveDurablePromptStatus({
      connected: input.connected,
      pending: input.pending,
      needsAuth: input.needsAuth,
      cached: input.cached,
      failed: input.failureMessage !== undefined,
    }),
    description: input.definition.description,
    instructions: input.instructions,
    demotedCount,
    failureMessage: formatDurableFailureReason(input.failureMessage),
  };
}

export function resolveDurablePromptStatus(input: {
  readonly connected: boolean;
  readonly pending: boolean;
  readonly needsAuth: boolean;
  readonly cached: boolean;
  readonly failed: boolean;
}): DurablePromptServerEntry["status"] {
  if (input.connected) {
    return "connected";
  }
  if (input.pending) {
    return "connecting";
  }
  if (input.needsAuth) {
    return "needs-auth";
  }
  if (input.cached) {
    return "cached";
  }
  return input.failed ? "failed" : "lazy";
}
