import { Type } from "typebox";
import { Value } from "typebox/value";
import { asObjectRecord } from "./mcp-output-values.ts";
import { MAX_PAGE_SIZE, MAX_TOOL_NAME_LENGTH } from "./types.ts";

export const GATEWAY_PROMPT_SNIPPET =
  "MCP server operations, resources, prompts, result readback, fallback calls";

export function buildProxyDescription(): string {
  return [
    "MCP gateway. Prefer tool_search or codemode for typed MCP tools; server catalogs load lazily (connect loads undiscovered servers; call invokes tools unavailable directly).",
    "Actions: status, ui-messages; connect|list|instructions|resources(server); read-resource(server,uri); prompts(server?); get-prompt(server,prompt,args?); search(query,server?); describe(tool,server?); call(tool,args?,server?,format?); read-result(ref,path?,fields?,offset?,limit?,format?,readAll?); auth-start(server); auth-complete(server,args?).",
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
        description:
          "MCP server; required for server, resource, and get-prompt actions; disambiguates tool.",
      }),
    ),
    tool: Type.Optional(
      Type.String({
        maxLength: MAX_TOOL_NAME_LENGTH,
        description: "Exact tool name for call/describe.",
      }),
    ),
    prompt: Type.Optional(
      Type.String({
        description: "Prompt name for get-prompt.",
      }),
    ),
    args: Type.Optional(
      Type.Unsafe<Record<string, unknown>>(
        Type.Object(
          {},
          {
            additionalProperties: true,
            description: "Tool/prompt args, or {redirectUrl} for auth-complete.",
          },
        ),
      ),
    ),
    query: Type.Optional(Type.String({ description: "Search terms for search." })),
    includeSchemas: Type.Optional(
      Type.Boolean({ description: "Include full schemas in search (default false)." }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "Max items (default 12, max 100), or chars for read-result.",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: "0-based item offset, or char offset for read-result.",
      }),
    ),
    uri: Type.Optional(Type.String({ description: "Resource URI for read-resource." })),
    ref: Type.Optional(
      Type.String({
        description: "Saved result ref; read-result reads locally without re-calling.",
      }),
    ),
    path: Type.Optional(
      Type.String({
        description:
          "JSON Pointer into saved result (/structuredContent/rows, /content/0/text, or text JSON).",
      }),
    ),
    fields: Type.Optional(
      Type.Array(Type.String(), {
        description: "Immediate object keys to keep on read-result.",
      }),
    ),
    format: Type.Optional(
      Type.Literal("structured", {
        description:
          "Codemode: return structured data/refs/pages without display notices (call/read-result).",
      }),
    ),
    readAll: Type.Optional(
      Type.Boolean({
        description:
          'Codemode read-result: return full selection (requires format: "structured"; no offset/limit).',
      }),
    ),
  },
  { additionalProperties: false },
);

function isAction(value: unknown): value is GatewayArguments["action"] {
  return actions.some((action) => action === value);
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

/** Normalize gateway arguments before host validation; action must be explicit. */
export function prepareGatewayArguments(input: unknown): Record<string, unknown> {
  const value = asObjectRecord(input);
  if (value === undefined || Array.isArray(input)) {
    throw new Error("MCP arguments must be an object");
  }
  const { action } = value;
  if (!isAction(action)) {
    throw new Error(`Unknown MCP action: ${String(action)}`);
  }
  const result: Record<string, unknown> = { ...value };
  if (result["args"] === null) {
    delete result["args"];
  } else if (result["args"] !== undefined) {
    const parsedArgs = parseArgs(result["args"]);
    if (parsedArgs === undefined) {
      delete result["args"];
    } else {
      result["args"] = parsedArgs;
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
    const value = result[field];
    if (typeof value !== "string" || (field !== "query" && value.trim() === "")) {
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
    typeof result["limit"] === "number" &&
    result["limit"] > MAX_PAGE_SIZE
  ) {
    throw new Error(`${action} limit must be at most ${MAX_PAGE_SIZE}`);
  }
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function validateFormat(result: Record<string, unknown>, action: GatewayArguments["action"]): void {
  if (isPresent(result["format"]) && action !== "call" && action !== "read-result") {
    throw new Error('format is only supported for "call" and "read-result" actions');
  }
}

function validateReadAll(
  result: Record<string, unknown>,
  action: GatewayArguments["action"],
): void {
  if (result["readAll"] !== true) {
    return;
  }
  if (action !== "read-result") {
    throw new Error('readAll is only supported for the "read-result" action');
  }
  if (result["format"] !== "structured") {
    throw new Error('readAll requires format: "structured"');
  }
  if (isPresent(result["offset"]) || isPresent(result["limit"])) {
    throw new Error("readAll cannot be combined with offset or limit");
  }
}

function validateGatewayConstraints(
  result: Record<string, unknown>,
  action: GatewayArguments["action"],
): void {
  validateRequirements(result, action);
  for (const field of ["offset", "limit"]) {
    const value = result[field];
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new Error(`${action} ${field} must be a safe integer`);
    }
  }
  validatePageLimit(result, action);
  validateFormat(result, action);
  validateReadAll(result, action);
}
