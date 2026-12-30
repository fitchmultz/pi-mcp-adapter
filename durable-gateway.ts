import type { ToolPrefix } from "./config-types.ts";
import { durableTextResult, toStrictJsonValue } from "./durable-pools.ts";
import { formatDurableAuthRequiredMessage } from "./durable-prompt.ts";
import { normalizeDurableInputSchema } from "./durable-schema.ts";
import {
  ambiguousToolResult,
  collectGatewayToolMatches,
  resolveGatewayToolMatches,
  type DurableGatewayToolMatch,
} from "./durable-tool-matching.ts";
import type {
  DurableGatewayHost,
  DurableGatewayTarget,
  DurableServerCatalogView,
  DurableToolRuntimeHost,
} from "./durable-tools.ts";
import type {
  DurableJsonValue,
  DurableToolExecutionResult,
  DurableToolRegistration,
} from "./durable-types.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { normalizeSearchText, paginate } from "./search-ranking.ts";
import { isServerToolAllowed, resolveToolPrefix } from "./tool-names.ts";
import type { McpTool } from "./types.ts";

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

export function pageLimit(args: Record<string, unknown>): number {
  return typeof args["limit"] === "number" ? args["limit"] : 12;
}

export function pageOffset(args: Record<string, unknown>): number {
  return typeof args["offset"] === "number" ? args["offset"] : 0;
}

export function trimArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

export function optionalTrimArg(args: Record<string, unknown>, key: string): string | undefined {
  const trimmed = trimArg(args, key);
  return trimmed !== "" ? trimmed : undefined;
}

export function asArgsRecord(args: unknown): Record<string, unknown> {
  const record = asObjectRecord(args);
  return record && !Array.isArray(record) ? record : {};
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
    args: asObjectRecord(target.args["args"]) ?? {},
    api: target.api,
    context: target.context,
    hasOutputSchema: false,
    resolveOutputSchema: true,
    preserveStructuredContent: true,
  });
}

function extractAuthCompleteInput(args: Record<string, unknown>): string | undefined {
  const nested = asObjectRecord(args["args"]);
  const rawInput =
    nested?.["redirectUrl"] ??
    nested?.["code"] ??
    nested?.["input"] ??
    args["redirectUrl"] ??
    args["code"] ??
    args["input"];
  return typeof rawInput === "string" && rawInput.trim() !== "" ? rawInput.trim() : undefined;
}

function extractAuthCompleteWait(args: Record<string, unknown>): boolean {
  return asObjectRecord(args["args"])?.["waitForCallback"] === true;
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
        asObjectRecord(target.args["args"]),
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
      includeSchemas: target.args["includeSchemas"] === true,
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

function prepareGatewayArgs(args: unknown): unknown {
  const record = asObjectRecord(args);
  if (!record || Array.isArray(record)) {
    return args;
  }
  if (record["action"] === "resources") {
    return { ...record, action: "list-resources" };
  }
  if (record["action"] === "prompts") {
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

export function buildGatewayTool(host: DurableToolRuntimeHost): DurableToolRegistration {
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
