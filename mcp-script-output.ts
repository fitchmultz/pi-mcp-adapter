import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/pi-ai";
import { Type, type Static, type TUnsafe } from "typebox";
import { freezeMetadata, snapshotSchema } from "./metadata-freeze.ts";
import { toolErrorOverride } from "./error-signal.ts";
import { asObjectRecord, isUnknownArray } from "./mcp-output-values.ts";
import type { ProxyToolResult } from "./proxy-result.ts";

/**
 * MCP content blocks as one compact schema covering the fields codemode scripts inspect most,
 * matching Pi's built-in MCP CallToolResult schema.
 */
const CONTENT_BLOCK_SCHEMA = {
  title: "McpContent",
  type: "object",
  properties: {
    type: { enum: ["text", "image", "audio", "resource_link", "resource"] },
    text: { type: "string" },
    data: { type: "string" },
    mimeType: { type: "string" },
  },
  required: ["type"],
  additionalProperties: true,
};
freezeMetadata(CONTENT_BLOCK_SCHEMA);

const CONTENT_ARRAY_SCHEMA = { type: "array", items: CONTENT_BLOCK_SCHEMA };
freezeMetadata(CONTENT_ARRAY_SCHEMA);

const BOOLEAN_SCHEMA = { type: "boolean" };
freezeMetadata(BOOLEAN_SCHEMA);

const REQUIRED_CONTENT = ["content"];
freezeMetadata(REQUIRED_CONTENT);

/** Wrap an already-isolated schema as a TypeBox TUnsafe without deep-cloning frozen subtrees. */
export function asUnsafeSchema(schema: Record<string, unknown>): TUnsafe<Record<string, unknown>> {
  const wrapper = Type.Unsafe<Record<string, unknown>>({});
  if (Object.isFrozen(wrapper)) {
    return Type.Unsafe<Record<string, unknown>>(schema);
  }
  for (const [key, value] of Object.entries(schema)) {
    Object.defineProperty(wrapper, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return wrapper;
}

let standardOutputSchema: TUnsafe<Record<string, unknown>> | undefined;

function getStandardMcpOutputSchema(): TUnsafe<Record<string, unknown>> {
  if (standardOutputSchema === undefined) {
    const schema = asUnsafeSchema({
      type: "object",
      properties: {
        content: CONTENT_ARRAY_SCHEMA,
        structuredContent: {},
        isError: BOOLEAN_SCHEMA,
      },
      required: REQUIRED_CONTENT,
      additionalProperties: true,
    });
    freezeMetadata(schema);
    standardOutputSchema = schema;
  }
  return standardOutputSchema;
}

/** JSON Schema keywords whose values are literal data rather than subschemas. */
const SCHEMA_DATA_KEYWORDS = new Set(["const", "enum", "default", "examples"]);
/** JSON Schema keywords whose entries map arbitrary names to subschemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
  "$defs",
  "definitions",
]);
/** Default base URI matching `@earendil-works/pi-schema` when a root schema omits `$id`. */
const DEFAULT_ROOT_BASE = "https://json-schema.invalid/root.json";
const STRUCTURED_CONTENT_POINTER = "#/properties/structuredContent";

interface RelocateScope {
  readonly base: string;
  readonly rootDoc: string;
  readonly isRoot: boolean;
  readonly hoistedAnchor?: string | undefined;
}

function documentOfUri(uri: string): string {
  const hash = uri.indexOf("#");
  return hash < 0 ? uri : uri.slice(0, hash);
}

function resolveSchemaUri(ref: string, base: string): string {
  try {
    return new URL(ref, base).href;
  } catch {
    return ref.startsWith("#") ? `${documentOfUri(base)}${ref}` : ref;
  }
}

function decodeAnchorFragment(raw: string): string | undefined {
  if (raw.length === 0 || raw.startsWith("/")) {
    return undefined;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function relocateRef(value: string, base: string, rootDoc: string): string {
  const resolved = resolveSchemaUri(value, base);
  const doc = documentOfUri(resolved);
  if (doc !== rootDoc) {
    return value;
  }
  const rawFragment = resolved.length > doc.length ? resolved.slice(doc.length + 1) : "";
  if (rawFragment !== "" && !rawFragment.startsWith("/")) {
    return value;
  }
  const relocatedFragment = `${STRUCTURED_CONTENT_POINTER.slice(1)}${rawFragment}`;
  if (value.startsWith("#")) {
    return `#${relocatedFragment}`;
  }
  const hash = value.indexOf("#");
  const prefix = hash < 0 ? value : value.slice(0, hash);
  return `${prefix}#${relocatedFragment}`;
}

function advanceNestedScope(
  node: Record<string, unknown>,
  scope: RelocateScope,
): { readonly nextBase: string; readonly fragmentAnchor: string | undefined } {
  if (scope.isRoot || typeof node.$id !== "string") {
    return { nextBase: scope.base, fragmentAnchor: scope.hoistedAnchor };
  }
  if (node.$id.startsWith("#")) {
    return { nextBase: scope.base, fragmentAnchor: decodeAnchorFragment(node.$id.slice(1)) };
  }
  return {
    nextBase: documentOfUri(resolveSchemaUri(node.$id, scope.base)),
    fragmentAnchor: undefined,
  };
}

function relocateEntry(key: string, value: unknown, childScope: RelocateScope): unknown {
  if ((key === "$ref" || key === "$dynamicRef") && typeof value === "string") {
    return relocateRef(value, childScope.base, childScope.rootDoc);
  }
  if (SCHEMA_DATA_KEYWORDS.has(key)) {
    return value;
  }
  if (SCHEMA_MAP_KEYWORDS.has(key)) {
    const map = asObjectRecord(value);
    if (map !== undefined && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(map).map(([name, subschema]) => [
          name,
          relocateSchema(subschema, childScope),
        ]),
      );
    }
  }
  return relocateSchema(value, childScope);
}

function shouldStripId(key: string, value: unknown, isRoot: boolean): boolean {
  return key === "$id" && (isRoot || (typeof value === "string" && value.startsWith("#")));
}

/** Rewrite root-resource JSON Pointer `$ref`/`$dynamicRef` values below `structuredContent`. */
function relocateSchema(schema: unknown, scope: RelocateScope): unknown {
  if (Array.isArray(schema)) {
    const itemScope: RelocateScope = { base: scope.base, rootDoc: scope.rootDoc, isRoot: false };
    return schema.map((item) => relocateSchema(item, itemScope));
  }
  const node = asObjectRecord(schema);
  if (node === undefined) {
    return schema;
  }
  const { nextBase, fragmentAnchor } = advanceNestedScope(node, scope);
  const childScope: RelocateScope = { base: nextBase, rootDoc: scope.rootDoc, isRoot: false };
  const entries: Array<[string, unknown]> = [];
  if (fragmentAnchor !== undefined && typeof node.$anchor !== "string") {
    entries.push(["$anchor", fragmentAnchor]);
  }
  for (const [key, value] of Object.entries(node)) {
    if (!shouldStripId(key, value, scope.isRoot)) {
      entries.push([key, relocateEntry(key, value, childScope)]);
    }
  }
  return Object.fromEntries(entries);
}

function needsRelocation(schema: unknown): boolean {
  const record = asObjectRecord(schema);
  if (!record) {
    return false;
  }
  for (const key in record) {
    if (
      Object.hasOwn(record, key) &&
      (key === "$id" || key === "$ref" || key === "$dynamicRef" || needsRelocation(record[key]))
    ) {
      return true;
    }
  }
  return false;
}

function relocateRootSchema(source: Record<string, unknown>): {
  readonly hoistedId: string | undefined;
  readonly structuredContent: unknown;
} {
  const schema = snapshotSchema(source);
  if (!needsRelocation(schema)) {
    return { hoistedId: undefined, structuredContent: schema };
  }
  let hoistedId: string | undefined;
  let rootDoc = DEFAULT_ROOT_BASE;
  let rootAnchor: string | undefined;
  if (typeof schema.$id === "string") {
    if (schema.$id.startsWith("#")) {
      rootAnchor = decodeAnchorFragment(schema.$id.slice(1));
    } else {
      const resolved = resolveSchemaUri(schema.$id, DEFAULT_ROOT_BASE);
      rootDoc = documentOfUri(resolved);
      const hash = schema.$id.indexOf("#");
      hoistedId = hash < 0 ? schema.$id : schema.$id.slice(0, hash);
      if (resolved.length > rootDoc.length + 1) {
        rootAnchor = decodeAnchorFragment(resolved.slice(rootDoc.length + 1));
      }
    }
  }
  return {
    hoistedId,
    structuredContent: relocateSchema(schema, {
      base: rootDoc,
      rootDoc,
      isRoot: true,
      hoistedAnchor: rootAnchor,
    }),
  };
}

/**
 * CallToolResult output schema for every direct and deferred MCP tool, matching Fitch Pi's
 * `createMcpResultSchema`. The published `@earendil-works/pi-mcp` helper only rewrites local
 * JSON Pointer references; the adapter also hoists the root `$id` and preserves nested `$id`
 * resource boundaries.
 */
export function nativeMcpOutputSchema(
  structuredContentSchema?: Record<string, unknown>,
): TUnsafe<Record<string, unknown>> {
  if (structuredContentSchema === undefined) {
    return getStandardMcpOutputSchema();
  }
  const { hoistedId, structuredContent } = relocateRootSchema(structuredContentSchema);
  return asUnsafeSchema({
    ...(hoistedId !== undefined ? { $id: hoistedId } : {}),
    type: "object",
    properties: {
      content: CONTENT_ARRAY_SCHEMA,
      structuredContent,
      isError: BOOLEAN_SCHEMA,
    },
    required: REQUIRED_CONTENT,
    additionalProperties: true,
  });
}

const scriptContentBlock = Type.Object(
  {
    type: Type.String(),
    text: Type.Optional(Type.String()),
    data: Type.Optional(Type.String()),
    mimeType: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

export const mcpScriptOutputSchema = Type.Object({
  mcpResult: Type.Optional(
    Type.Object(
      {
        content: Type.Optional(Type.Array(scriptContentBlock)),
        contents: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
        structuredContent: Type.Optional(Type.Unknown()),
        isError: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: true, description: "Inline provider result without protocol _meta." },
    ),
  ),
  mcpAdapter: Type.Object({
    omitted: Type.Boolean({ description: "No provider result is available inline." }),
    resultRef: Type.Optional(Type.String({ description: "Saved MCP protocol envelope." })),
    outputPath: Type.Optional(
      Type.String({ description: "Saved rendered text, not an MCP envelope." }),
    ),
    error: Type.Optional(Type.String()),
    message: Type.Optional(Type.String({ description: "Human-readable diagnostic." })),
  }),
  isError: Type.Optional(Type.Literal(true)),
});

export const mcpReadPageSchema = Type.Object({
  text: Type.String({ description: "Page text without the display notice." }),
  ref: Type.String(),
  path: Type.Optional(Type.String()),
  offset: Type.Integer(),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
  totalCharacters: Type.Integer(),
});
export type McpReadPage = Static<typeof mcpReadPageSchema>;

/** Untruncated raw MCP payloads held transiently in memory so `details` stays bounded for JSONL. */
const rawMcpResults = new WeakMap<object, Record<string, unknown>>();

export function attachRawMcpResult<T extends AgentToolResult<Record<string, unknown>>>(
  result: T,
  raw: Record<string, unknown>,
): T {
  rawMcpResults.set(result, raw);
  return result;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  const record = asObjectRecord(value);
  return record !== undefined && Object.values(record).every(isJsonValue);
}

/** Narrow already-JSON MCP payloads to JsonValue without pulling Zod into cold startup or stripping own __proto__ keys. */
function asJsonValue(value: unknown): JsonValue | undefined {
  if (isJsonValue(value)) {
    return value;
  }
  try {
    const serialized: unknown = JSON.stringify(value);
    if (typeof serialized !== "string") {
      return undefined;
    }
    const parsed: unknown = JSON.parse(serialized);
    return isJsonValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function receiptFields(details: Record<string, unknown>) {
  return {
    ...(typeof details.resultRef === "string" ? { resultRef: details.resultRef } : {}),
    ...(typeof details.error === "string" ? { error: details.error } : {}),
  };
}

function withoutBlockMetadata(value: unknown): unknown {
  const raw = asObjectRecord(value);
  if (raw === undefined) {
    return value;
  }
  const { _meta: _private, ...block } = raw;
  const resource = asObjectRecord(block.resource);
  if (block.type === "resource" && resource !== undefined) {
    const { _meta: _resourceMetadata, ...contents } = resource;
    return { ...block, resource: contents };
  }
  return block;
}

function toScriptCallToolResult(value: unknown): JsonValue | undefined {
  const raw = asObjectRecord(value);
  // The guard's compact summary has neither content nor structuredContent.
  if (raw === undefined || (!Array.isArray(raw.content) && raw.structuredContent === undefined)) {
    return undefined;
  }
  const { _meta: _private, ...payload } = raw;
  payload.content = isUnknownArray(payload.content)
    ? payload.content.map(withoutBlockMetadata)
    : [];
  return asJsonValue(payload);
}

function inlinePayload(value: unknown): JsonValue | undefined {
  const raw = asObjectRecord(value);
  // The guard's compact summary has neither of the MCP tool/resource result block arrays.
  if (
    raw === undefined ||
    !(
      Array.isArray(raw.content) ||
      Array.isArray(raw.contents) ||
      raw.structuredContent !== undefined
    )
  ) {
    return undefined;
  }
  const { _meta: _private, ...payload } = raw;
  if (isUnknownArray(payload.content)) {
    payload.content = payload.content.map(withoutBlockMetadata);
  }
  if (isUnknownArray(payload.contents)) {
    payload.contents = payload.contents.map(withoutBlockMetadata);
  }
  return asJsonValue(payload);
}

function buildAdapterReceipt(
  result: AgentToolResult<Record<string, unknown>>,
  payload: JsonValue | undefined,
): Record<string, JsonValue> {
  const { details } = result;
  const receipt = receiptFields(details);
  const outputPath = asObjectRecord(details.outputGuard)?.fullOutputPath;
  const diagnostic = result.content[0];
  const message =
    payload === undefined && receipt.error !== undefined && diagnostic?.type === "text"
      ? diagnostic.text
      : undefined;
  return {
    omitted: payload === undefined,
    ...receipt,
    ...(typeof outputPath === "string" ? { outputPath } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

export function withMcpScriptOutput(result: ProxyToolResult): ProxyToolResult {
  const payload = inlinePayload(rawMcpResults.get(result) ?? result.details.mcpResult);
  const isError = result.isError === true || toolErrorOverride(result.details) !== undefined;
  return {
    ...result,
    structuredContent: {
      ...(payload !== undefined ? { mcpResult: payload } : {}),
      mcpAdapter: buildAdapterReceipt(result, payload),
      ...(isError ? { isError: true } : {}),
    },
  };
}

export function nativeMcpResult(
  result: AgentToolResult<Record<string, unknown>>,
  detailsOverride?: Record<string, unknown>,
): AgentToolResult<Record<string, unknown>> {
  const details = detailsOverride ?? result.details;
  const payload = toScriptCallToolResult(rawMcpResults.get(result) ?? details.mcpResult);
  if (payload !== undefined) {
    return {
      ...result,
      details,
      ...toolErrorOverride(details),
      structuredContent: payload,
    };
  }
  return {
    ...result,
    details,
    isError: true,
  };
}
