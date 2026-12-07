import { Type } from "typebox";
import { Value } from "typebox/value";
import { asObjectRecord } from "./mcp-output-values.ts";
import { MAX_PAGE_SIZE, MAX_TOOL_NAME_LENGTH, isServerDisabled, type McpConfig } from "./types.ts";

export function buildProxyDescription(config: McpConfig): string {
  const servers = Object.entries(config.mcpServers)
    .filter(([, definition]) => !isServerDisabled(definition))
    .map(([name]) => name)
    .sort();
  return [
    "MCP gateway. Typed MCP tools are separate Pi tools: tool_search loads them and codemode can call them directly.",
    `Configured servers: ${servers.length > 0 ? servers.join(", ") : "none"}. Catalog discovery is lazy.`,
    "Actions: status; list/search/describe; call (tool,args,server?); connect (server); instructions (server); resources (server); read-resource (server,uri); prompts (server?); get-prompt (server,prompt,args?); read-result (ref,path?,fields?,offset?,limit?,readAll?); auth-start/auth-complete (server,args?); ui-messages.",
    "Use call when a discovered direct tool is unavailable in this host. read-result reads a retained response without repeating the remote operation.",
    'In codemode, set format: "structured" on call and read-result for provider data, retained refs, and readback pages without display notices (add readAll: true on read-result to return the full selection in one call).',
  ].join("\n");
}

const actions = [
  "status",
  "search",
  "list",
  "describe",
  "call",
  "connect",
  "instructions",
  "resources",
  "read-resource",
  "prompts",
  "get-prompt",
  "read-result",
  "auth-start",
  "auth-complete",
  "ui-messages",
] as const;
export type GatewayArguments = {
  action: (typeof actions)[number];
  server?: string;
  tool?: string;
  prompt?: string;
  args?: Record<string, unknown>;
  query?: string;
  includeSchemas?: boolean;
  limit?: number;
  offset?: number;
  uri?: string;
  ref?: string;
  path?: string;
  fields?: string[];
  format?: "structured";
  readAll?: boolean;
};

const requirements: Partial<Record<GatewayArguments["action"], string[]>> = {
  search: ["query"],
  list: ["server"],
  describe: ["tool"],
  call: ["tool"],
  connect: ["server"],
  instructions: ["server"],
  resources: ["server"],
  "read-resource": ["server", "uri"],
  "get-prompt": ["server", "prompt"],
  "read-result": ["ref"],
  "auth-start": ["server"],
  "auth-complete": ["server"],
};

export const gatewayParameters = Type.Object(
  {
    action: Type.Unsafe<GatewayArguments["action"]>({ type: "string", enum: [...actions] }),
    server: Type.Optional(
      Type.String({
        description: "MCP server; required for server, resource, and get-prompt actions.",
      }),
    ),
    tool: Type.Optional(
      Type.String({
        maxLength: MAX_TOOL_NAME_LENGTH,
        description: "Exact tool name for call or describe. Use server to disambiguate.",
      }),
    ),
    prompt: Type.Optional(
      Type.String({
        description: "Exact MCP prompt name for get-prompt.",
      }),
    ),
    args: Type.Optional(
      Type.Unsafe<Record<string, unknown>>(
        Type.Object(
          {},
          {
            additionalProperties: true,
            description: "Tool or prompt arguments, or {redirectUrl} for auth-complete.",
          },
        ),
      ),
    ),
    query: Type.Optional(
      Type.String({ description: "Search terms. Prefer tool_search to load typed tools." }),
    ),
    includeSchemas: Type.Optional(
      Type.Boolean({ description: "Include complete schemas in search results (default false)." }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "Page size (default 12, max 100); for read-result, characters of selected output.",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        description:
          "Zero-based item offset; for read-result, character offset in selected output.",
      }),
    ),
    uri: Type.Optional(Type.String({ description: "Exact MCP resource URI for read-resource." })),
    ref: Type.Optional(
      Type.String({
        description:
          "Saved result reference returned by an earlier MCP call; read-result never calls the server again.",
      }),
    ),
    path: Type.Optional(
      Type.String({
        description:
          "JSON Pointer from the saved artifact root (e.g. /structuredContent/rows or /content/0/text) or directly into a JSON payload inside a text block.",
      }),
    ),
    fields: Type.Optional(
      Type.Array(Type.String(), {
        description: "Immediate object fields to retain when reading a saved result.",
      }),
    ),
    format: Type.Optional(
      Type.Literal("structured", {
        description:
          "Opt in to machine-readable output in codemode for call or read-result. Omit for display text.",
      }),
    ),
    readAll: Type.Optional(
      Type.Boolean({
        description:
          'Return the entire selected saved result in one codemode read-result call (requires format: "structured"; cannot combine with offset or limit).',
      }),
    ),
  },
  { additionalProperties: false },
);

function legacyAction(value: Record<string, unknown>): GatewayArguments["action"] {
  const aliases = [
    { field: "tool", action: "call" },
    { field: "connect", action: "connect" },
    { field: "describe", action: "describe" },
    { field: "instructions", action: "instructions" },
  ] satisfies Array<{ field: string; action: GatewayArguments["action"] }>;
  const match = aliases.find(({ field }) => Boolean(value[field]));
  if (match) {
    return match.action;
  }
  if (value.search !== undefined) {
    return "search";
  }
  const hasServer = Boolean(value.server);
  return hasServer ? "list" : "status";
}

function isAction(value: unknown): value is GatewayArguments["action"] {
  return actions.some((action) => action === value);
}

function migrateLegacy(
  value: Record<string, unknown>,
  action: GatewayArguments["action"],
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...value };
  if (value.action === undefined) {
    const mappings: Partial<Record<GatewayArguments["action"], "server" | "tool" | "query">> = {
      connect: "server",
      describe: "tool",
      instructions: "server",
      search: "query",
    };
    const destination = mappings[action];
    if (destination !== undefined) {
      result[destination] = value[action];
    }
  }
  for (const key of ["connect", "describe", "instructions", "search"]) {
    delete result[key];
  }
  result.action = action;
  return result;
}

function parseArgs(value: unknown): Record<string, unknown> | undefined {
  let parsed: unknown = value;
  if (typeof value === "string") {
    parsed = value === "" ? undefined : JSON.parse(value);
  }
  if (parsed === undefined) {
    return;
  }
  const record = asObjectRecord(parsed);
  if (record === undefined || Array.isArray(parsed)) {
    throw new Error("Invalid args: expected a JSON object");
  }
  return record;
}

/** Migrate stored v5 calls before host validation; the advertised schema stays explicit. */
export function prepareGatewayArguments(input: unknown): Record<string, unknown> {
  const value = asObjectRecord(input);
  if (value === undefined || Array.isArray(input)) {
    throw new Error("MCP arguments must be an object");
  }
  const action: unknown = value.action === undefined ? legacyAction(value) : value.action;
  if (!isAction(action)) {
    throw new Error(`Unknown MCP action: ${String(action)}`);
  }
  const result = migrateLegacy(value, action);
  if (result.args === null) {
    delete result.args;
  } else if (result.args !== undefined) {
    const parsedArgs = parseArgs(result.args);
    if (parsedArgs === undefined) {
      delete result.args;
    } else {
      result.args = parsedArgs;
    }
  }
  validateGatewayConstraints(result, action);
  return result;
}

/** Narrow native-validated execution input without preempting the host's coercion step. */
export function parseGatewayArguments(input: unknown): GatewayArguments {
  if (!Value.Check(gatewayParameters, input)) {
    throw new Error("Invalid MCP arguments");
  }
  validateGatewayConstraints(input, input.action);
  return input;
}

const pagedActions = new Set<GatewayArguments["action"]>([
  "search",
  "list",
  "connect",
  "resources",
  "prompts",
]);

function validateRequirements(
  result: Record<string, unknown>,
  action: GatewayArguments["action"],
): void {
  for (const field of requirements[action] ?? []) {
    if (typeof result[field] !== "string" || (field !== "query" && result[field] === "")) {
      throw new Error(`${action} requires ${field}`);
    }
  }
}

function validatePageLimit(
  result: Record<string, unknown>,
  action: GatewayArguments["action"],
): void {
  if (
    pagedActions.has(action) &&
    typeof result.limit === "number" &&
    result.limit > MAX_PAGE_SIZE
  ) {
    throw new Error(`${action} limit must be at most ${MAX_PAGE_SIZE}`);
  }
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function validateFormat(result: Record<string, unknown>, action: GatewayArguments["action"]): void {
  if (isPresent(result.format) && action !== "call" && action !== "read-result") {
    throw new Error('format is only supported for "call" and "read-result" actions');
  }
}

function validateReadAll(
  result: Record<string, unknown>,
  action: GatewayArguments["action"],
): void {
  if (result.readAll !== true) {
    return;
  }
  if (action !== "read-result") {
    throw new Error('readAll is only supported for the "read-result" action');
  }
  if (result.format !== "structured") {
    throw new Error('readAll requires format: "structured"');
  }
  if (isPresent(result.offset) || isPresent(result.limit)) {
    throw new Error("readAll cannot be combined with offset or limit");
  }
}

function validateGatewayConstraints(
  result: Record<string, unknown>,
  action: GatewayArguments["action"],
): void {
  validateRequirements(result, action);
  validatePageLimit(result, action);
  validateFormat(result, action);
  validateReadAll(result, action);
}
