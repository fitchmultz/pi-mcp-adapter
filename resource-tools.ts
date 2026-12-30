import type { McpExtensionState } from "./state.ts";
import type { ProxyToolResult, ProxyToolUpdateCallback } from "./proxy-result.ts";
import {
  isServerDisabled,
  type McpOperationContext,
  type McpToolCallIdentity,
  type McpResource,
  type McpResourceTemplate,
  type ServerDefinition,
} from "./types.ts";
import { executeCall, prepareMcpConnection } from "./proxy-modes.ts";
import { paginate } from "./search-ranking.ts";
import { throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { isUiResourceUri } from "./tool-metadata.ts";

export async function executeResourceList(
  state: McpExtensionState,
  {
    server,
    limit = 12,
    offset = 0,
    signal,
    onUpdate,
  }: {
    server: string;
    limit?: number | undefined;
    offset?: number | undefined;
    signal?: AbortSignal | undefined;
    onUpdate?: ProxyToolUpdateCallback | undefined;
  },
): Promise<ProxyToolResult> {
  throwIfAborted(combineAbortSignals(state.owner.signal, signal));
  const definition = resolveResourceServerDefinition(state, server);
  if (!definition || isServerDisabled(definition)) {
    return unavailableResourceList(server, definition !== undefined);
  }
  if (definition.exposeResources === false) {
    return emptyResourceList(server, offset, limit);
  }
  if (needsResourceDiscovery(state, server)) {
    const prepared = await prepareMcpConnection(state, server, signal, onUpdate);
    if (prepared.error) {
      return {
        ...prepared.error,
        details: { ...prepared.error.details, mode: "resources" },
      };
    }
    await refreshStaleResourceTemplates(state, server, signal);
    const currentDefinition = resolveResourceServerDefinition(state, server);
    if (!currentDefinition || isServerDisabled(currentDefinition)) {
      return unavailableResourceList(server, currentDefinition !== undefined);
    }
    if (currentDefinition.exposeResources === false) {
      return emptyResourceList(server, offset, limit);
    }
  }
  const page = paginate(listExposedResources(state, server), offset, limit);
  const resourceTemplates = listExposedResourceTemplates(state, server);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ server, ...page, resourceTemplates }, null, 2),
      },
    ],
    details: { mode: "resources", server, ...page, resourceTemplates },
  };
}

function resolveResourceServerDefinition(
  state: McpExtensionState,
  server: string,
): ServerDefinition | undefined {
  return Object.hasOwn(state.config.mcpServers, server)
    ? state.config.mcpServers[server]
    : undefined;
}

function emptyResourceList(server: string, offset: number, limit: number): ProxyToolResult {
  const empty = { ...paginate<McpResource>([], offset, limit), resourceTemplates: [] };
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ server, ...empty }, null, 2) }],
    details: { mode: "resources", server, ...empty },
  };
}

function needsResourceDiscovery(state: McpExtensionState, server: string): boolean {
  return (
    !state.toolMetadata.has(server) || state.manager.getConnection(server)?.status === "connected"
  );
}

async function refreshStaleResourceTemplates(
  state: McpExtensionState,
  server: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  await state.manager.refreshStaleResourceCatalogs(server, ownedSignal);
  throwIfAborted(ownedSignal);
}

function unavailableResourceList(server: string, configured: boolean): ProxyToolResult {
  return {
    content: [
      {
        type: "text",
        text: `Server "${server}" is ${configured ? "disabled" : "not configured"}.`,
      },
    ],
    details: {
      mode: "resources",
      server,
      error: configured ? "server_disabled" : "server_not_found",
    },
  };
}

function listExposedResources(
  state: McpExtensionState,
  server: string,
): Array<Pick<McpResource, "uri" | "description">> {
  const connection = state.manager.getConnection(server);
  if (connection?.status === "connected") {
    return connection.resources.filter(
      (resource) => resource.name !== "" && resource.uri !== "" && !isUiResourceUri(resource.uri),
    );
  }
  const tools = state.toolMetadata.get(server) ?? [];
  return tools.flatMap((tool) => {
    if (tool.resourceUri === undefined || isUiResourceUri(tool.resourceUri)) {
      return [];
    }
    return [tool.resourceDescriptor ?? { uri: tool.resourceUri, description: tool.description }];
  });
}

function listExposedResourceTemplates(
  state: McpExtensionState,
  server: string,
): McpResourceTemplate[] {
  const connection = state.manager.getConnection(server);
  const templates =
    connection?.status === "connected"
      ? (connection.resourceTemplates ?? [])
      : (state.resourceTemplates.get(server) ?? []);
  return templates.filter(
    (template) =>
      template.name !== "" && template.uriTemplate !== "" && !isUiResourceUri(template.uriTemplate),
  );
}

export async function executeResourceRead(
  state: McpExtensionState,
  {
    server,
    uri,
    signal,
    onUpdate,
    identity = {},
    beforeDispatch,
  }: {
    server: string;
    uri: string;
    signal?: AbortSignal | undefined;
    onUpdate?: ProxyToolUpdateCallback | undefined;
    identity?: McpToolCallIdentity | undefined;
    beforeDispatch?:
      | ((signal: AbortSignal | undefined, operation: McpOperationContext) => Promise<void>)
      | undefined;
  },
): ReturnType<typeof executeCall> {
  return executeCall(state, {
    toolName: uri,
    args: {},
    serverOverride: server,
    signal,
    onUpdate,
    identity,
    beforeDispatch,
    options: { resourceUri: uri },
  });
}
