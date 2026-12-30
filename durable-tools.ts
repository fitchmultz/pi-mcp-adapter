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
import {
  guardMcpOutput,
  guardedMcpDetails,
  resolveMcpOutputGuardOptions,
} from "./mcp-output-guard.ts";
import { isDurableToolSchemaDeclarable, normalizeDurableInputSchema } from "./durable-schema.ts";
export { isDurableToolSchemaDeclarable, normalizeDurableInputSchema } from "./durable-schema.ts";
import {
  asArgsRecord,
  buildGatewayTool,
  optionalTrimArg,
  pageLimit,
  pageOffset,
  trimArg,
} from "./durable-gateway.ts";
export { dispatchDurableGatewayAction } from "./durable-gateway.ts";
import {
  getToolNameCandidates,
  matchesToolPattern,
  resolveToolExposure,
  resolveToolPrefix,
} from "./tool-names.ts";
import { namedServerTools, type DurableNamedServerTools } from "./durable-tool-matching.ts";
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
