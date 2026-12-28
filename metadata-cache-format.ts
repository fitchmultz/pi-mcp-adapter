import { Ajv, AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import {
  formatPromptCommandName,
  resolveToolPrefix,
  type CachedPrompt,
  type CachedResource,
  type CachedResourceTemplate,
  type CachedSkill,
  type CachedTool,
  type McpPrompt,
  type McpPromptArgument,
  type McpResource,
  type McpResourceTemplate,
  type McpTool,
  type MetadataCache,
  type PromptMetadata,
  type ServerCacheEntry,
  type ServerEntry,
  type SkillMetadata,
  type ToolPrefix,
} from "./types.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { cacheEntrySchema } from "./metadata-cache-validator.ts";

export { CACHE_MAX_AGE_MS } from "./metadata-cache-constants.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return asObjectRecord(value) !== undefined && !Array.isArray(value);
}

// The generated schema enforces date-time via its exact pattern. Require finite
// JSON numbers too, which the SDK's default non-strict engine does not.
const validator = new AjvJsonSchemaValidator(
  new Ajv({ strict: false, strictNumbers: true, validateSchema: false, validateFormats: false }),
);
// JSON.parse already guarantees recursive JSON values except numeric overflow,
// checked while freezing. Keep every typed descriptor constraint in both paths.
const parsedSchema = {
  ...cacheEntrySchema,
  $defs: { ...cacheEntrySchema.$defs, JSONValue: {} },
};
let parsedValidator: ReturnType<typeof validator.getValidator> | undefined;
export function isParsedCacheEntry(entry: unknown): entry is ServerCacheEntry {
  parsedValidator ??= validator.getValidator(parsedSchema);
  return parsedValidator(entry).valid;
}

let strictValidator: ReturnType<typeof validator.getValidator> | undefined;
export function isCacheEntry(entry: unknown): entry is ServerCacheEntry {
  strictValidator ??= validator.getValidator(cacheEntrySchema);
  return strictValidator(entry).valid;
}

export function readCacheEnvelope(
  raw: unknown,
): { version: number; servers: Record<string, unknown> } | null {
  if (!isRecord(raw) || raw.version !== 2 || !isRecord(raw.servers)) {
    return null;
  }
  return { version: raw.version, servers: raw.servers };
}

export function projectMetadataCache(raw: unknown): MetadataCache | null {
  const envelope = readCacheEnvelope(raw);
  if (!envelope) {
    return null;
  }
  const servers: Array<[string, ServerCacheEntry]> = [];
  for (const [name, entry] of Object.entries(envelope.servers)) {
    if (isCacheEntry(entry)) {
      servers.push([name, entry]);
    }
  }
  return { version: envelope.version, servers: Object.fromEntries(servers) };
}

export function serializeTools(tools: McpTool[]): CachedTool[] {
  return tools.filter((tool) => tool.name !== "");
}

export function serializeResources(resources: McpResource[]): CachedResource[] {
  return resources.filter((resource) => resource.name !== "" && resource.uri !== "");
}

export function serializeResourceTemplates(
  templates: McpResourceTemplate[],
): CachedResourceTemplate[] {
  return templates.filter((template) => template.name !== "" && template.uriTemplate !== "");
}

function copyPromptArguments(args: McpPromptArgument[]): NonNullable<CachedPrompt["arguments"]> {
  const result: NonNullable<CachedPrompt["arguments"]> = [];
  for (const argument of args) {
    if (argument.name !== "") {
      result.push({
        name: argument.name,
        ...(argument.description !== undefined ? { description: argument.description } : {}),
        ...(argument.required !== undefined ? { required: argument.required } : {}),
      });
    }
  }
  return result;
}

export function serializePrompts(prompts: McpPrompt[]): CachedPrompt[] {
  const result: CachedPrompt[] = [];
  for (const prompt of prompts) {
    if (prompt.name === "") {
      continue;
    }
    result.push({
      name: prompt.name,
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      ...(prompt.description !== undefined ? { description: prompt.description } : {}),
      ...(Array.isArray(prompt.arguments)
        ? { arguments: copyPromptArguments(prompt.arguments) }
        : {}),
    });
  }
  return result;
}

export function serializeSkills(skills: readonly SkillMetadata[]): CachedSkill[] {
  return skills
    .filter((skill) => skill.name !== "" && skill.uri !== "")
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      uri: skill.uri,
    }));
}

export function reconstructPromptMetadata(
  serverName: string,
  prompts: ReadonlyArray<McpPrompt | CachedPrompt>,
  prefix: ToolPrefix | undefined,
  definition?: Pick<ServerEntry, "toolPrefix">,
): PromptMetadata[] {
  const effectivePrefix = resolveToolPrefix(definition, prefix);
  const result: PromptMetadata[] = [];
  for (const prompt of prompts) {
    if (prompt.name === "") {
      continue;
    }
    result.push({
      serverName,
      originalName: prompt.name,
      commandName: formatPromptCommandName(prompt.name, serverName, effectivePrefix),
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      description: prompt.description ?? "",
      arguments: Array.isArray(prompt.arguments) ? copyPromptArguments(prompt.arguments) : [],
    });
  }
  return result;
}
