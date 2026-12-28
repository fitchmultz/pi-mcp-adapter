import { hash } from "node:crypto";
import { isServerDisabled } from "./config-protocol.ts";
import type { ServerEntry, ToolPrefix } from "./config-types.ts";
import { durableTextResult } from "./durable-pools.ts";
import {
  buildDurableMcpPromptSection,
  formatDurableNamespaceDescription,
  type DurablePromptSnapshot,
} from "./durable-prompt.ts";
import type {
  DurableContext,
  DurableExecutionEnv,
  DurableExtension,
  DurableMcpAdapterOptions,
  DurableToolExecutionApi,
  DurableToolExecutionResult,
  DurableToolNamespace,
  DurableToolRegistration,
} from "./durable-types.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { normalizeSearchText, paginate } from "./search-ranking.ts";
import {
  disambiguateToolName,
  getToolNameCandidates,
  isServerToolAllowed,
  MAX_PROVIDER_TOOL_NAME_LENGTH,
  matchesToolPattern,
  resolveToolExposure,
  resolveToolPrefix,
} from "./tool-names.ts";
import type { McpResource, McpResourceTemplate, McpStatusSnapshot, McpTool } from "./types.ts";

export {
  durableTextResult,
  ensurePrivateOutputDirectory,
  formatDurableResourceOutcome,
  formatDurableToolCallOutcome,
  readDurableSavedResult,
  toDurableContentBlocks,
  toStrictJsonValue,
} from "./durable-pools.ts";

export interface DurableToolCallTarget {
  readonly serverName: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly api: DurableToolExecutionApi;
  readonly context: DurableContext;
  readonly hasOutputSchema: boolean;
}

export interface DurableGatewayTarget {
  readonly args: Record<string, unknown>;
  readonly api: DurableToolExecutionApi;
  readonly context: DurableContext;
}

export interface DurableResourceListTarget {
  readonly server?: string;
  readonly api: DurableToolExecutionApi;
  readonly context: DurableContext;
}

export interface DurableResourceReadTarget {
  readonly server: string;
  readonly uri: string;
  readonly api: DurableToolExecutionApi;
  readonly context: DurableContext;
}

export interface DurableServerCatalogView {
  readonly serverName: string;
  readonly alias: string;
  readonly namespaceName: string;
  readonly definition: ServerEntry;
  readonly globalToolPrefix?: ToolPrefix | undefined;
  readonly tools: readonly McpTool[];
  readonly resources: readonly McpResource[];
  readonly resourceTemplates: readonly McpResourceTemplate[];
  readonly instructions: string | undefined;
  readonly pending: boolean;
  readonly connected?: boolean;
  readonly exposesResources: boolean;
}

export interface DurableToolRuntimeHost {
  readonly extensionName: string;
  readonly includeGatewayTool: boolean;
  readonly includeResourceTools: boolean;
  readonly markDirectForRoam: boolean;
  readonly globalDirectTools: boolean | undefined;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly getServerCatalogViews: () => readonly DurableServerCatalogView[];
  readonly getPromptSnapshot: () => DurablePromptSnapshot;
  readonly executeServerTool: (
    target: DurableToolCallTarget,
  ) => Promise<DurableToolExecutionResult>;
  readonly executeGateway: (target: DurableGatewayTarget) => Promise<DurableToolExecutionResult>;
  readonly executeListResources: (
    target: DurableResourceListTarget,
  ) => Promise<DurableToolExecutionResult>;
  readonly executeListResourceTemplates: (
    target: DurableResourceListTarget,
  ) => Promise<DurableToolExecutionResult>;
  readonly executeReadResource: (
    target: DurableResourceReadTarget,
  ) => Promise<DurableToolExecutionResult>;
}

export interface DurableGatewayHost {
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly getScopedStatus: (
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<McpStatusSnapshot>;
  readonly getScopedCatalogViews: (
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<readonly DurableServerCatalogView[]>;
  readonly ensureToolsDiscovered: (
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<void>;
  readonly executeServerTool: (
    target: DurableToolCallTarget,
  ) => Promise<DurableToolExecutionResult>;
  readonly readSavedResult: (args: Record<string, unknown>) => Promise<DurableToolExecutionResult>;
  readonly listResources: (
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    templatesOnly: boolean,
  ) => Promise<DurableToolExecutionResult>;
  readonly readResource: (
    server: string,
    uri: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<DurableToolExecutionResult>;
  readonly listPrompts: (
    server: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<DurableToolExecutionResult>;
  readonly getPrompt: (
    server: string,
    prompt: string,
    args: Record<string, unknown> | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<DurableToolExecutionResult>;
  readonly connectServer: (
    server: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
    forceReconnect: boolean,
  ) => Promise<DurableToolExecutionResult>;
  readonly authStart: (
    server: string,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<DurableToolExecutionResult>;
  readonly authComplete: (
    server: string,
    input: string | undefined,
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<DurableToolExecutionResult>;
}

const GATEWAY_ACTIONS = [
  "status",
  "search",
  "describe",
  "call",
  "read-result",
  "list-resources",
  "read-resource",
  "list-prompts",
  "get-prompt",
  "connect",
  "reconnect",
  "auth-start",
  "auth-complete",
] as const;

const GATEWAY_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...GATEWAY_ACTIONS],
      description: "MCP gateway action to perform.",
    },
    server: { type: "string", description: "Target MCP server name." },
    tool: { type: "string", description: "Tool name for describe or call." },
    query: { type: "string", description: "Search query for search." },
    args: {
      type: "object",
      additionalProperties: true,
      description: "Arguments for call, get-prompt, or auth-complete.",
    },
    uri: { type: "string", description: "Resource URI for read-resource." },
    prompt: { type: "string", description: "Prompt name for get-prompt." },
    ref: { type: "string", description: "Saved output reference path for read-result." },
    path: { type: "string", description: "RFC 6901 JSON Pointer for read-result." },
    fields: {
      type: "array",
      items: { type: "string" },
      description: "Immediate object keys to select in read-result.",
    },
    includeSchemas: { type: "boolean", description: "Include input schemas in search results." },
    limit: { type: "number", description: "Maximum items or characters per page." },
    offset: { type: "number", description: "Zero-based pagination offset." },
    format: {
      type: "string",
      enum: ["structured"],
      description: "Optional structured output format for read-result.",
    },
    readAll: {
      type: "boolean",
      description: "Return full selected JSON for read-result with format='structured'.",
    },
  },
  required: ["action"],
  additionalProperties: false,
};

const LIST_RESOURCES_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    server: { type: "string", description: "Optional MCP server name to filter resources." },
  },
  additionalProperties: false,
};

const READ_RESOURCE_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    server: { type: "string", description: "MCP server name that owns the resource." },
    uri: { type: "string", description: "URI of the MCP resource to read." },
  },
  required: ["server", "uri"],
  additionalProperties: false,
};

export function sanitizeDurableNamespaceSegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return sanitized !== "" ? sanitized : "server";
}

export function buildDurableNamespaceName(alias: string): string {
  return `mcp__${sanitizeDurableNamespaceSegment(alias)}`;
}

export function resolveDurableAliases(
  servers: Readonly<Record<string, ServerEntry>>,
  resolve: DurableMcpAdapterOptions["resolveServerNamespace"],
): (name: string) => string {
  const groups = new Map<string, string[]>();
  const aliases = new Map<string, string>();
  for (const [name, definition] of Object.entries(servers)) {
    if (isServerDisabled(definition)) {
      continue;
    }
    const custom = resolve?.(name, definition)?.trim();
    const alias = custom !== undefined && custom !== "" ? custom : name;
    const segment = sanitizeDurableNamespaceSegment(alias);
    aliases.set(name, segment);
    const group = groups.get(segment) ?? [];
    group.push(name);
    groups.set(segment, group);
  }
  const reserved = new Set(groups.keys());
  for (const [segment, group] of groups) {
    if (group.length === 1) {
      continue;
    }
    for (const name of group.sort((a, b) => (a < b ? -1 : 1))) {
      let alias = `${segment}_${hash("sha256", name, "hex").slice(0, 6)}`;
      let salt = 0;
      while (reserved.has(alias)) {
        alias = `${segment}_${hash("sha256", `${name}\0${salt}`, "hex").slice(0, 6)}`;
        salt += 1;
      }
      reserved.add(alias);
      aliases.set(name, alias);
    }
  }
  return (name) => aliases.get(name) ?? name;
}

export function normalizeDurableInputSchema(schema: unknown): Record<string, unknown> {
  const record = Array.isArray(schema) ? {} : (asObjectRecord(schema) ?? {});
  return { properties: {}, ...record, type: record.type ?? "object" };
}

export function isDurableToolSchemaDeclarable(schema: unknown): boolean {
  if (Array.isArray(schema)) {
    return schema.every(isDurableToolSchemaDeclarable);
  }
  return Object.entries(asObjectRecord(schema) ?? {}).every(([key, value]) => {
    if (["enum", "const", "examples", "default"].includes(key)) {
      return true;
    }
    const properties =
      key === "properties" && !Array.isArray(value) ? asObjectRecord(value) : undefined;
    return properties
      ? Object.entries(properties).every(
          ([name, property]) =>
            /^[a-zA-Z0-9_.-]{1,64}$/.test(name) && isDurableToolSchemaDeclarable(property),
        )
      : isDurableToolSchemaDeclarable(value);
  });
}

function scoreToolMatch(
  queryLower: string,
  tokens: readonly string[],
  server: string,
  tool: McpTool,
): number {
  const haystack = normalizeSearchText(`${server} ${tool.name} ${tool.description ?? ""}`);
  if (tool.name.toLowerCase() === queryLower) {
    return 100;
  }
  let score = 0;
  for (const token of tokens) {
    if (tool.name.toLowerCase().includes(token)) {
      score += 20;
    } else if (server.toLowerCase().includes(token)) {
      score += 10;
    } else if (haystack.includes(token)) {
      score += 5;
    }
  }
  return score;
}

function searchCatalogViews(options: {
  readonly views: readonly DurableServerCatalogView[];
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly query: string;
  readonly serverFilter: string | undefined;
  readonly includeSchemas: boolean;
  readonly limit: number;
  readonly offset: number;
}): DurableToolExecutionResult {
  const { views, globalToolPrefix, query, serverFilter, includeSchemas, limit, offset } = options;
  const queryLower = query.toLowerCase();
  const tokens = normalizeSearchText(query)
    .split(" ")
    .filter((token) => token !== "");
  const ranked: Array<{ readonly server: string; readonly tool: McpTool; readonly score: number }> =
    [];
  for (const view of views) {
    if (serverFilter !== undefined && serverFilter !== "" && view.serverName !== serverFilter) {
      continue;
    }
    const prefix = resolveToolPrefix(view.definition, view.globalToolPrefix ?? globalToolPrefix);
    for (const tool of view.tools) {
      if (!isServerToolAllowed(tool.name, view.serverName, prefix, view.definition)) {
        continue;
      }
      const score =
        tokens.length === 0 ? 1 : scoreToolMatch(queryLower, tokens, view.serverName, tool);
      if (score > 0) {
        ranked.push({ server: view.serverName, tool, score });
      }
    }
  }
  ranked.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.tool.name.localeCompare(b.tool.name),
  );
  const page = paginate(ranked, offset, limit);
  const body = page.items
    .map(({ server, tool }) =>
      includeSchemas
        ? JSON.stringify(
            {
              server,
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            },
            null,
            2,
          )
        : `- ${server}/${tool.name}${tool.description !== undefined ? ` - ${tool.description}` : ""}`,
    )
    .join("\n");
  return durableTextResult(
    page.total === 0 ? `No tools matching "${query}".` : `Found ${page.total} tools:\n${body}`,
    {
      mode: "search",
      query,
      count: page.total,
      hasMore: page.hasMore,
      nextOffset: page.nextOffset,
      matches: page.items.map((m) => ({ server: m.server, tool: m.tool.name, score: m.score })),
    },
  );
}

function describeCatalogTool(
  views: readonly DurableServerCatalogView[],
  globalToolPrefix: ToolPrefix | undefined,
  toolName: string,
  serverFilter: string | undefined,
): DurableToolExecutionResult {
  for (const view of views) {
    if (serverFilter !== undefined && serverFilter !== "" && view.serverName !== serverFilter) {
      continue;
    }
    const prefix = resolveToolPrefix(view.definition, view.globalToolPrefix ?? globalToolPrefix);
    const match = view.tools.find(
      (tool) =>
        isServerToolAllowed(tool.name, view.serverName, prefix, view.definition) &&
        (tool.name === toolName ||
          `${view.namespaceName}__${tool.name}` === toolName ||
          `mcp__${view.serverName}__${tool.name}` === toolName),
    );
    if (match) {
      const descriptor = {
        server: view.serverName,
        namespace: view.namespaceName,
        name: match.name,
        description: match.description ?? "",
        inputSchema: normalizeDurableInputSchema(match.inputSchema),
        ...(match.outputSchema !== undefined ? { outputSchema: match.outputSchema } : {}),
        ...(view.instructions !== undefined ? { serverInstructions: view.instructions } : {}),
      };
      return durableTextResult(JSON.stringify(descriptor, null, 2), {
        mode: "describe",
        ...descriptor,
      });
    }
  }
  return durableTextResult(
    `Tool "${toolName}" not found.`,
    { mode: "describe", error: "tool_not_found", tool: toolName },
    true,
  );
}

function trimArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

function optionalTrimArg(args: Record<string, unknown>, key: string): string | undefined {
  const trimmed = trimArg(args, key);
  return trimmed !== "" ? trimmed : undefined;
}

async function handleGatewayCall(
  host: DurableGatewayHost,
  target: DurableGatewayTarget,
  signal: AbortSignal | undefined,
): Promise<DurableToolExecutionResult> {
  const toolName = trimArg(target.args, "tool");
  if (toolName === "") {
    return durableTextResult('call requires "tool".', { error: "missing_tool" }, true);
  }
  let serverName = trimArg(target.args, "server");
  let resolvedToolName = toolName;
  if (serverName === "") {
    let views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
    if (views.some((view) => view.connected !== true && view.tools.length === 0)) {
      await host.ensureToolsDiscovered(undefined, target.api.env, target.context, signal);
      views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
    }
    const matches: Array<{ readonly serverName: string; readonly toolName: string }> = [];
    for (const view of views) {
      const prefix = resolveToolPrefix(
        view.definition,
        view.globalToolPrefix ?? host.globalToolPrefix,
      );
      const found = view.tools.find(
        (t) =>
          isServerToolAllowed(t.name, view.serverName, prefix, view.definition) &&
          (t.name === toolName || `${view.namespaceName}__${t.name}` === toolName),
      );
      if (found) {
        matches.push({ serverName: view.serverName, toolName: found.name });
      }
    }
    if (matches.length > 1) {
      const servers = matches.map((m) => m.serverName);
      return durableTextResult(
        `Tool "${toolName}" matches multiple servers (${servers.join(", ")}). Pass "server" explicitly.`,
        { error: "ambiguous_tool", tool: toolName, servers },
        true,
      );
    }
    if (matches[0] !== undefined) {
      serverName = matches[0].serverName;
      resolvedToolName = matches[0].toolName;
    }
  }
  if (serverName === "") {
    return durableTextResult(
      `Could not determine server for tool "${toolName}". Pass "server" explicitly.`,
      { error: "server_required", tool: toolName },
      true,
    );
  }
  return host.executeServerTool({
    serverName,
    toolName: resolvedToolName,
    args: asObjectRecord(target.args.args) ?? {},
    api: target.api,
    context: target.context,
    hasOutputSchema: false,
  });
}

function extractAuthCompleteInput(args: Record<string, unknown>): string | undefined {
  const nested = asObjectRecord(args.args);
  const rawInput =
    nested?.redirectUrl ??
    nested?.code ??
    nested?.input ??
    args.redirectUrl ??
    args.code ??
    args.input;
  return typeof rawInput === "string" && rawInput.trim() !== "" ? rawInput.trim() : undefined;
}

async function dispatchGatewayReadOrAuth(
  host: DurableGatewayHost,
  action: string,
  target: DurableGatewayTarget,
  signal: AbortSignal | undefined,
): Promise<DurableToolExecutionResult> {
  const serverOpt = optionalTrimArg(target.args, "server");
  const server = trimArg(target.args, "server");
  switch (action) {
    case "read-result":
      return host.readSavedResult(target.args);
    case "list-resources":
      return host.listResources(serverOpt, target.api.env, target.context, signal, false);
    case "read-resource": {
      const uri = trimArg(target.args, "uri");
      if (server === "" || uri === "") {
        return durableTextResult(
          'read-resource requires "server" and "uri".',
          { error: "missing_args" },
          true,
        );
      }
      return host.readResource(server, uri, target.api.env, target.context, signal);
    }
    case "list-prompts":
      return host.listPrompts(serverOpt, target.api.env, target.context, signal);
    case "get-prompt": {
      const prompt = trimArg(target.args, "prompt");
      if (server === "" || prompt === "") {
        return durableTextResult(
          'get-prompt requires "server" and "prompt".',
          { error: "missing_args" },
          true,
        );
      }
      return host.getPrompt(
        server,
        prompt,
        asObjectRecord(target.args.args),
        target.api.env,
        target.context,
        signal,
      );
    }
    case "connect":
      return host.connectServer(server, target.api.env, target.context, signal, false);
    case "reconnect":
      return host.connectServer(server, target.api.env, target.context, signal, true);
    case "auth-start":
      return host.authStart(server, target.api.env, target.context, signal);
    case "auth-complete":
      return host.authComplete(
        server,
        extractAuthCompleteInput(target.args),
        target.api.env,
        target.context,
        signal,
      );
    default:
      return durableTextResult(
        `Unknown mcp gateway action "${action}".`,
        { error: "invalid_action", action },
        true,
      );
  }
}

export async function dispatchDurableGatewayAction(
  host: DurableGatewayHost,
  target: DurableGatewayTarget,
  signal: AbortSignal | undefined,
): Promise<DurableToolExecutionResult> {
  const action = trimArg(target.args, "action");
  const serverOpt = optionalTrimArg(target.args, "server");
  if (action === "status") {
    const snap = await host.getScopedStatus(target.api.env, target.context, signal);
    const lines = [
      `MCP: ${snap.connectedCount}/${snap.servers.length - snap.disabledCount} connected, ${snap.totalTools} tools available`,
      ...snap.servers.map((s) => `- ${s.name}: ${s.status} (${s.toolCount} tools)`),
    ];
    return durableTextResult(lines.join("\n"), { mode: "status", ...snap });
  }
  if (action === "search") {
    await host.ensureToolsDiscovered(serverOpt, target.api.env, target.context, signal);
    return searchCatalogViews({
      views: await host.getScopedCatalogViews(target.api.env, target.context, signal),
      globalToolPrefix: host.globalToolPrefix,
      query: trimArg(target.args, "query"),
      serverFilter: serverOpt,
      includeSchemas: target.args.includeSchemas === true,
      limit: typeof target.args.limit === "number" ? target.args.limit : 12,
      offset: typeof target.args.offset === "number" ? target.args.offset : 0,
    });
  }
  if (action === "describe") {
    const toolName = trimArg(target.args, "tool");
    if (toolName === "") {
      return durableTextResult('describe requires "tool".', { error: "missing_tool" }, true);
    }
    if (serverOpt !== undefined) {
      await host.ensureToolsDiscovered(serverOpt, target.api.env, target.context, signal);
    }
    let views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
    let described = describeCatalogTool(views, host.globalToolPrefix, toolName, serverOpt);
    if (described.isError === true && serverOpt === undefined) {
      await host.ensureToolsDiscovered(undefined, target.api.env, target.context, signal);
      views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
      described = describeCatalogTool(views, host.globalToolPrefix, toolName, undefined);
    }
    return described;
  }
  return action === "call"
    ? handleGatewayCall(host, target, signal)
    : dispatchGatewayReadOrAuth(host, action, target, signal);
}

type ResolvedDurableExposure = "codemode" | "deferred" | "direct" | "hidden";

function resolveDurableExposure(options: {
  readonly toolName: string;
  readonly serverName: string;
  readonly definition: ServerEntry;
  readonly globalDirectTools: boolean | undefined;
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly declarable: boolean;
}): ResolvedDurableExposure {
  const { toolName, serverName, definition, globalDirectTools, globalToolPrefix, declarable } =
    options;
  const configured = resolveToolExposure(toolName, definition.toolExposure);
  if (configured === "hidden") {
    return "hidden";
  }
  if (configured === "codemode") {
    return "codemode";
  }
  if (configured === "deferred") {
    return declarable ? "deferred" : "codemode";
  }
  if (configured === "direct") {
    return declarable ? "direct" : "codemode";
  }
  const directSetting = definition.directTools ?? globalDirectTools ?? false;
  if (directSetting === true) {
    return declarable ? "direct" : "codemode";
  }
  if (Array.isArray(directSetting)) {
    const prefix = resolveToolPrefix(definition, globalToolPrefix);
    const candidates = getToolNameCandidates(toolName, serverName, prefix);
    if (matchesToolPattern(candidates, directSetting)) {
      return declarable ? "direct" : "codemode";
    }
  }
  return declarable ? "deferred" : "codemode";
}

function asArgsRecord(args: unknown): Record<string, unknown> {
  const record = asObjectRecord(args);
  return record && !Array.isArray(record) ? record : {};
}

function buildNamespaceObject(view: DurableServerCatalogView): DurableToolNamespace {
  const instructions = view.instructions?.trim();
  return {
    name: view.namespaceName,
    description: formatDurableNamespaceDescription(
      view.serverName,
      view.definition.description,
      view.instructions,
    ),
    ...(instructions !== undefined && instructions !== "" ? { instructions } : {}),
    ...(view.pending ? { pending: true } : {}),
  };
}

function exposureFields(
  exposure: Exclude<ResolvedDurableExposure, "hidden">,
  markDirectForRoam: boolean,
): Pick<DurableToolRegistration, "callers" | "deferred" | "direct"> {
  if (exposure === "codemode") {
    return { callers: ["tools"], deferred: true };
  }
  if (exposure === "deferred") {
    return { deferred: true };
  }
  return markDirectForRoam ? { direct: true } : {};
}

function reserveToolName(view: DurableServerCatalogView, raw: string, used: Set<string>): string {
  const candidate = `${view.namespaceName}__${raw.replace(/[^A-Za-z0-9_]/g, "_")}`;
  let name = candidate;
  if (candidate.length > MAX_PROVIDER_TOOL_NAME_LENGTH || used.has(candidate)) {
    const identity = `${view.alias}\0${raw}`;
    name = disambiguateToolName(candidate, identity);
    let salt = 0;
    while (used.has(name)) {
      name = disambiguateToolName(candidate, `${identity}\0${salt}`);
      salt += 1;
    }
  }
  used.add(name);
  return name;
}

function buildServerTools(
  host: DurableToolRuntimeHost,
  view: DurableServerCatalogView,
  namespace: DurableToolNamespace,
  takenNames: Set<string>,
): DurableToolRegistration[] {
  const prefix = resolveToolPrefix(view.definition, view.globalToolPrefix ?? host.globalToolPrefix);
  const tools: DurableToolRegistration[] = [];
  for (const tool of view.tools.toSorted((a, b) => {
    if (a.name === b.name) {
      return 0;
    }
    return a.name < b.name ? -1 : 1;
  })) {
    if (
      tool.name === "" ||
      !isServerToolAllowed(tool.name, view.serverName, prefix, view.definition)
    ) {
      continue;
    }
    const parameters = normalizeDurableInputSchema(tool.inputSchema);
    const declarable = isDurableToolSchemaDeclarable(parameters);
    const exposure = resolveDurableExposure({
      toolName: tool.name,
      serverName: view.serverName,
      definition: view.definition,
      globalDirectTools: host.globalDirectTools,
      globalToolPrefix: host.globalToolPrefix,
      declarable,
    });
    if (exposure === "hidden") {
      continue;
    }
    const registeredName = reserveToolName(view, tool.name, takenNames);
    const outputSchemaRecord = asObjectRecord(tool.outputSchema);
    const structuredOutputSchema =
      outputSchemaRecord && !Array.isArray(outputSchemaRecord)
        ? { ...outputSchemaRecord }
        : undefined;
    const description =
      typeof tool.description === "string" && tool.description.trim() !== ""
        ? tool.description.trim()
        : `Call MCP tool "${tool.name}" on server "${view.serverName}".`;
    tools.push({
      name: registeredName,
      description,
      parameters,
      namespace,
      replay: "unsafe",
      ...exposureFields(exposure, host.markDirectForRoam),
      ...(structuredOutputSchema !== undefined ? { structuredOutputSchema } : {}),
      execute: (args, api, context) =>
        host.executeServerTool({
          serverName: view.serverName,
          toolName: tool.name,
          args: asArgsRecord(args),
          api,
          context,
          hasOutputSchema: structuredOutputSchema !== undefined,
        }),
    });
  }
  return tools;
}

function prepareGatewayArgs(args: unknown): unknown {
  const record = asObjectRecord(args);
  if (!record || Array.isArray(record)) {
    return args;
  }
  if (record.action === "resources") {
    return { ...record, action: "list-resources" };
  }
  if (record.action === "prompts") {
    return { ...record, action: "list-prompts" };
  }
  return record;
}

function buildGatewayTool(host: DurableToolRuntimeHost): DurableToolRegistration {
  return {
    name: "mcp",
    description:
      "Inspect, search, describe, connect, authenticate, and call configured MCP servers, resources, prompts, and saved results.",
    parameters: GATEWAY_PARAMETERS,
    replay: "unsafe",
    ...(host.markDirectForRoam ? { direct: true as const } : {}),
    prepareArguments: prepareGatewayArgs,
    execute: (args, api, context) =>
      host.executeGateway({ args: asArgsRecord(args), api, context }),
  };
}

function buildResourceTools(host: DurableToolRuntimeHost): DurableToolRegistration[] {
  return [
    {
      name: "list_mcp_resources",
      description: "List available resources from configured MCP servers.",
      parameters: LIST_RESOURCES_PARAMETERS,
      replay: "safe",
      deferred: true,
      execute: (args, api, context) => {
        const server = optionalTrimArg(asArgsRecord(args), "server");
        return host.executeListResources({
          ...(server !== undefined ? { server } : {}),
          api,
          context,
        });
      },
    },
    {
      name: "list_mcp_resource_templates",
      description: "List available resource URI templates from configured MCP servers.",
      parameters: LIST_RESOURCES_PARAMETERS,
      replay: "safe",
      deferred: true,
      execute: (args, api, context) => {
        const server = optionalTrimArg(asArgsRecord(args), "server");
        return host.executeListResourceTemplates({
          ...(server !== undefined ? { server } : {}),
          api,
          context,
        });
      },
    },
    {
      name: "read_mcp_resource",
      description: "Read a resource by URI from a configured MCP server.",
      parameters: READ_RESOURCE_PARAMETERS,
      replay: "unsafe",
      deferred: true,
      execute: (args, api, context) => {
        const record = asArgsRecord(args);
        return host.executeReadResource({
          server: trimArg(record, "server"),
          uri: trimArg(record, "uri"),
          api,
          context,
        });
      },
    },
  ];
}

export function buildDurableExtension(host: DurableToolRuntimeHost): DurableExtension {
  const views = [...host.getServerCatalogViews()].sort((left, right) =>
    left.serverName.localeCompare(right.serverName),
  );
  const namespaces: DurableToolNamespace[] = [];
  const tools: DurableToolRegistration[] = [];
  const takenNames = new Set<string>();

  if (host.includeGatewayTool) {
    const gateway = buildGatewayTool(host);
    takenNames.add(gateway.name);
    tools.push(gateway);
  }
  if (host.includeResourceTools && views.some((view) => view.exposesResources)) {
    for (const resourceTool of buildResourceTools(host)) {
      takenNames.add(resourceTool.name);
      tools.push(resourceTool);
    }
  }
  for (const view of views) {
    const namespace = buildNamespaceObject(view);
    namespaces.push(namespace);
    tools.push(...buildServerTools(host, view, namespace, takenNames));
  }
  return {
    name: host.extensionName,
    namespaces,
    tools,
    sections: [buildDurableMcpPromptSection(() => host.getPromptSnapshot())],
  };
}
