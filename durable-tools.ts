import { hash } from "node:crypto";
import { isServerDisabled } from "./config-protocol.ts";
import type { McpConfig, ServerEntry, ToolPrefix } from "./config-types.ts";
import {
  durableTextResult,
  ensurePrivateOutputDirectory,
  toDurableContentBlocks,
  toStrictJsonValue,
} from "./durable-pools.ts";
import {
  buildDurableMcpPromptSection,
  formatDurableAuthRequiredMessage,
  formatDurableNamespaceDescription,
  type DurablePromptSnapshot,
} from "./durable-prompt.ts";
import type {
  DurableContext,
  DurableExecutionEnv,
  DurableExtension,
  DurableJsonValue,
  DurableMcpAdapterOptions,
  DurableToolExecutionApi,
  DurableToolExecutionResult,
  DurableToolNamespace,
  DurableToolRegistration,
} from "./durable-types.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  guardMcpOutput,
  guardedMcpDetails,
  resolveMcpOutputGuardOptions,
} from "./mcp-output-guard.ts";
import { isDurableToolSchemaDeclarable, normalizeDurableInputSchema } from "./durable-schema.ts";
export { isDurableToolSchemaDeclarable, normalizeDurableInputSchema } from "./durable-schema.ts";
import { normalizeSearchText, paginate } from "./search-ranking.ts";
import {
  getToolNameCandidates,
  isServerToolAllowed,
  matchesToolPattern,
  resolveToolExposure,
  resolveToolPrefix,
} from "./tool-names.ts";
import {
  ambiguousToolResult,
  collectGatewayToolMatches,
  namedServerTools,
  resolveGatewayToolMatches,
  type DurableGatewayToolMatch,
  type DurableNamedServerTools,
} from "./durable-tool-matching.ts";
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
  readonly resolveOutputSchema?: true;
  readonly preserveStructuredContent?: true;
}

export interface DurableGatewayTarget {
  readonly args: Record<string, unknown>;
  readonly api: DurableToolExecutionApi;
  readonly context: DurableContext;
}

export interface DurableResourceListTarget {
  readonly server?: string;
  readonly limit: number;
  readonly offset: number;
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

export interface DurableScopedStatus {
  readonly snapshot: McpStatusSnapshot;
  readonly errors: ReadonlyMap<string, string>;
}

export interface DurableGatewayHost {
  readonly globalToolPrefix: ToolPrefix | undefined;
  readonly getScopedStatus: (
    env: DurableExecutionEnv | undefined,
    context: DurableContext,
    signal: AbortSignal | undefined,
  ) => Promise<DurableScopedStatus>;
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
    limit: number,
    offset: number,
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
    limit: number,
    offset: number,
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
    waitForCallback?: boolean,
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

const GATEWAY_STRUCTURED_OUTPUT_SCHEMA: Record<string, unknown> = {};
const GATEWAY_STRUCTURED_DETAIL_KEYS = new Set(
  "offset limit total count hasMore nextOffset outputGuard savedResult resultRef resultWriteError payloadFiles".split(
    " ",
  ),
);

const LIST_RESOURCES_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    server: { type: "string", description: "Optional MCP server name to filter resources." },
    limit: { type: "number", description: "Maximum items per page." },
    offset: { type: "number", description: "Zero-based pagination offset." },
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

export function resolveDurableToolOutputSchema(
  tool: Pick<McpTool, "outputSchema"> | undefined,
): Record<string, unknown> | undefined {
  const record = asObjectRecord(tool?.outputSchema);
  return record !== undefined && !Array.isArray(record) ? { ...record } : undefined;
}

export function withResolvedOutputSchema(
  target: DurableToolCallTarget,
  tools: readonly McpTool[] | undefined,
): DurableToolCallTarget {
  if (target.resolveOutputSchema !== true) {
    return target;
  }
  const tool = tools?.find((candidate) => candidate.name === target.toolName);
  return {
    ...target,
    hasOutputSchema: resolveDurableToolOutputSchema(tool) !== undefined,
  };
}

export function unavailableDurableListingServer(server: string): DurableToolExecutionResult {
  return durableTextResult(
    `Server "${server}" is not available.`,
    { error: "server_unavailable", server },
    true,
  );
}

export async function guardDurableListingResult(
  result: DurableToolExecutionResult,
  settings: McpConfig["settings"],
  outputDirectory: string,
  ownsOutputDirectory = false,
): Promise<DurableToolExecutionResult> {
  if (result.isError === true) {
    return result;
  }
  const outputDir = ensurePrivateOutputDirectory(outputDirectory, ownsOutputDirectory);
  const guarded = await guardMcpOutput(
    result.output ?? [],
    resolveMcpOutputGuardOptions(settings, outputDir),
  );
  const details = asObjectRecord(result.details) ?? {};
  return {
    ...result,
    output: toDurableContentBlocks(guarded.content),
    details: toStrictJsonValue({
      ...details,
      ...guardedMcpDetails(guarded),
    }),
  };
}

function pageLimit(args: Record<string, unknown>): number {
  return typeof args.limit === "number" ? args.limit : 12;
}

function pageOffset(args: Record<string, unknown>): number {
  return typeof args.offset === "number" ? args.offset : 0;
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
  const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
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
  let text: string;
  if (page.total === 0) {
    text = `No tools matching "${query}".`;
  } else if (page.items.length === 0) {
    text = `Offset ${safeOffset} is past the end of ${page.total} matching tools. Restart with offset 0.`;
  } else {
    const start = safeOffset + 1;
    const end = safeOffset + page.items.length;
    const next = page.hasMore && page.nextOffset !== null ? `; next offset ${page.nextOffset}` : "";
    text = `Found ${page.total} tools (showing ${start}-${end} of ${page.total}${next}):\n${body}`;
  }
  return durableTextResult(text, {
    mode: "search",
    query,
    count: page.total,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
    matches: page.items.map((m) => ({ server: m.server, tool: m.tool.name, score: m.score })),
  });
}

function describeCatalogMatch(match: DurableGatewayToolMatch): DurableToolExecutionResult {
  const { view, tool } = match;
  const descriptor = {
    server: view.serverName,
    namespace: view.namespaceName,
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: normalizeDurableInputSchema(tool.inputSchema),
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    ...(view.instructions !== undefined ? { serverInstructions: view.instructions } : {}),
  };
  return durableTextResult(JSON.stringify(descriptor, null, 2), {
    mode: "describe",
    ...descriptor,
  });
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
    const matches = await resolveGatewayToolMatches(host, target, signal, toolName);
    if (matches.length > 1) {
      return ambiguousToolResult(toolName, matches);
    }
    const match = matches[0];
    if (match !== undefined) {
      serverName = match.view.serverName;
      resolvedToolName = match.tool.name;
    }
  } else {
    const connected = await host.connectServer(
      serverName,
      target.api.env,
      target.context,
      signal,
      false,
    );
    if (connected.isError === true) {
      return connected;
    }
    const views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
    const { matches } = collectGatewayToolMatches(
      views,
      host.globalToolPrefix,
      toolName,
      serverName,
    );
    if (matches.length > 1) {
      return ambiguousToolResult(toolName, matches);
    }
    const match = matches[0];
    if (match !== undefined) {
      resolvedToolName = match.tool.name;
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
    resolveOutputSchema: true,
    preserveStructuredContent: true,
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

function extractAuthCompleteWait(args: Record<string, unknown>): boolean {
  return asObjectRecord(args.args)?.waitForCallback === true;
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
      return host.listResources(
        serverOpt,
        target.api.env,
        target.context,
        signal,
        false,
        pageLimit(target.args),
        pageOffset(target.args),
      );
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
      return host.listPrompts(
        serverOpt,
        target.api.env,
        target.context,
        signal,
        pageLimit(target.args),
        pageOffset(target.args),
      );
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
        extractAuthCompleteWait(target.args),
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
    const { snapshot: snap, errors } = await host.getScopedStatus(
      target.api.env,
      target.context,
      signal,
    );
    const lines = [
      `MCP: ${snap.connectedCount}/${snap.servers.length - snap.disabledCount} connected, ${snap.totalTools} tools available`,
    ];
    for (const server of snap.servers) {
      let line = `- ${server.name}: ${server.status} (${server.toolCount} tools)`;
      if (server.status === "failed" || server.status === "needs-auth") {
        const message = errors.get(server.name);
        if (message !== undefined) {
          line += ` — ${message}`;
        }
        if (server.status === "failed") {
          line += `; run mcp({ action: "connect", server: ${JSON.stringify(server.name)} }) to retry.`;
        } else {
          line += `; ${formatDurableAuthRequiredMessage(server.name)}`;
        }
      }
      lines.push(line);
    }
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
      limit: pageLimit(target.args),
      offset: pageOffset(target.args),
    });
  }
  if (action === "describe") {
    const toolName = trimArg(target.args, "tool");
    if (toolName === "") {
      return durableTextResult('describe requires "tool".', { error: "missing_tool" }, true);
    }
    let matches: readonly DurableGatewayToolMatch[];
    if (serverOpt !== undefined) {
      await host.ensureToolsDiscovered(serverOpt, target.api.env, target.context, signal);
      const views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
      matches = collectGatewayToolMatches(
        views,
        host.globalToolPrefix,
        toolName,
        serverOpt,
      ).matches;
    } else {
      matches = await resolveGatewayToolMatches(host, target, signal, toolName);
    }
    if (matches.length > 1) {
      return ambiguousToolResult(toolName, matches);
    }
    const match = matches[0];
    return match === undefined
      ? durableTextResult(
          `Tool "${toolName}" not found.`,
          { mode: "describe", error: "tool_not_found", tool: toolName },
          true,
        )
      : describeCatalogMatch(match);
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

function buildServerTools(
  host: DurableToolRuntimeHost,
  { view, tools: namedTools }: DurableNamedServerTools,
  namespace: DurableToolNamespace,
): DurableToolRegistration[] {
  const tools: DurableToolRegistration[] = [];
  for (const { tool, registeredName } of namedTools) {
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
    const structuredOutputSchema = resolveDurableToolOutputSchema(tool);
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

function gatewayStructuredFallback(result: DurableToolExecutionResult): DurableJsonValue {
  const output = result.output ?? [];
  let fallback: DurableJsonValue = "";
  if (output.length > 1) {
    fallback = toStrictJsonValue(output);
  } else if (output[0] !== undefined) {
    fallback = output[0].type === "text" ? output[0].text : toStrictJsonValue(output[0]);
  }
  const details = asObjectRecord(result.details);
  const metadata: Record<string, DurableJsonValue> = {};
  for (const key of GATEWAY_STRUCTURED_DETAIL_KEYS) {
    const value = details?.[key];
    if (value !== undefined) {
      metadata[key] = toStrictJsonValue(value);
    }
  }
  if (Object.keys(metadata).length === 0) {
    return fallback;
  }
  return {
    ...(typeof fallback === "string" ? { text: fallback } : { output: fallback }),
    ...metadata,
  };
}

function finalizeGatewayResult(result: DurableToolExecutionResult): DurableToolExecutionResult {
  if (result.isError === true || result.structuredOutput !== undefined) {
    return result;
  }
  return { ...result, structuredOutput: gatewayStructuredFallback(result) };
}

function buildGatewayTool(host: DurableToolRuntimeHost): DurableToolRegistration {
  return {
    name: "mcp",
    description:
      "Inspect, search, describe, connect, authenticate, and call configured MCP servers, resources, prompts, and saved results.",
    parameters: GATEWAY_PARAMETERS,
    structuredOutputSchema: GATEWAY_STRUCTURED_OUTPUT_SCHEMA,
    replay: "unsafe",
    ...(host.markDirectForRoam ? { direct: true as const } : {}),
    prepareArguments: prepareGatewayArgs,
    execute: async (args, api, context) =>
      finalizeGatewayResult(await host.executeGateway({ args: asArgsRecord(args), api, context })),
  };
}

function buildResourceTools(host: DurableToolRuntimeHost): DurableToolRegistration[] {
  return [
    {
      name: "mcp_list_resources",
      description: "List available resources from configured MCP servers.",
      parameters: LIST_RESOURCES_PARAMETERS,
      replay: "safe",
      deferred: true,
      execute: (args, api, context) => {
        const record = asArgsRecord(args);
        const server = optionalTrimArg(record, "server");
        return host.executeListResources({
          ...(server !== undefined ? { server } : {}),
          limit: pageLimit(record),
          offset: pageOffset(record),
          api,
          context,
        });
      },
    },
    {
      name: "mcp_list_resource_templates",
      description: "List available resource URI templates from configured MCP servers.",
      parameters: LIST_RESOURCES_PARAMETERS,
      replay: "safe",
      deferred: true,
      execute: (args, api, context) => {
        const record = asArgsRecord(args);
        const server = optionalTrimArg(record, "server");
        return host.executeListResourceTemplates({
          ...(server !== undefined ? { server } : {}),
          limit: pageLimit(record),
          offset: pageOffset(record),
          api,
          context,
        });
      },
    },
    {
      name: "mcp_read_resource",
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
  const views = host.getServerCatalogViews();
  const namespaces: DurableToolNamespace[] = [];
  const tools: DurableToolRegistration[] = [];

  if (host.includeGatewayTool) {
    tools.push(buildGatewayTool(host));
  }
  if (host.includeResourceTools && views.some((view) => view.exposesResources)) {
    tools.push(...buildResourceTools(host));
  }
  for (const server of namedServerTools(views, host.globalToolPrefix)) {
    const namespace = buildNamespaceObject(server.view);
    namespaces.push(namespace);
    tools.push(...buildServerTools(host, server, namespace));
  }
  return {
    name: host.extensionName,
    namespaces,
    tools,
    sections: [buildDurableMcpPromptSection(() => host.getPromptSnapshot())],
  };
}
