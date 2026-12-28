import type { ToolPrefix } from "./config-types.ts";
import { durableTextResult } from "./durable-pools.ts";
import type {
  DurableGatewayHost,
  DurableGatewayTarget,
  DurableServerCatalogView,
} from "./durable-tools.ts";
import type { DurableToolExecutionResult } from "./durable-types.ts";
import {
  disambiguateToolName,
  isServerToolAllowed,
  MAX_PROVIDER_TOOL_NAME_LENGTH,
  resolveToolPrefix,
} from "./tool-names.ts";
import type { McpTool } from "./types.ts";

export interface DurableGatewayToolMatch {
  readonly view: DurableServerCatalogView;
  readonly tool: McpTool;
}

function compareToolNames(left: McpTool, right: McpTool): number {
  if (left.name === right.name) {
    return 0;
  }
  return left.name < right.name ? -1 : 1;
}

function orderedAllowedTools(
  view: DurableServerCatalogView,
  globalToolPrefix: ToolPrefix | undefined,
): readonly McpTool[] {
  const prefix = resolveToolPrefix(view.definition, view.globalToolPrefix ?? globalToolPrefix);
  return view.tools
    .toSorted(compareToolNames)
    .filter(
      (tool) =>
        tool.name !== "" &&
        isServerToolAllowed(tool.name, view.serverName, prefix, view.definition),
    );
}

export interface DurableNamedServerTools {
  readonly view: DurableServerCatalogView;
  readonly tools: readonly { tool: McpTool; registeredName: string }[];
}

export function namedServerTools(
  views: readonly DurableServerCatalogView[],
  globalToolPrefix: ToolPrefix | undefined,
): DurableNamedServerTools[] {
  const used = new Set<string>();
  return views
    .toSorted((left, right) => left.serverName.localeCompare(right.serverName))
    .map((view) => ({
      view,
      tools: orderedAllowedTools(view, globalToolPrefix).map((tool) => ({
        tool,
        registeredName: reserveToolName(view, tool.name, used),
      })),
    }));
}

export function collectGatewayToolMatches(
  views: readonly DurableServerCatalogView[],
  globalToolPrefix: ToolPrefix | undefined,
  toolName: string,
  serverFilter: string | undefined,
): { readonly exactRegistered: boolean; readonly matches: DurableGatewayToolMatch[] } {
  const raw: DurableGatewayToolMatch[] = [];
  const qualified: DurableGatewayToolMatch[] = [];
  for (const { view, tools } of namedServerTools(views, globalToolPrefix)) {
    if (serverFilter !== undefined && serverFilter !== "" && view.serverName !== serverFilter) {
      continue;
    }
    for (const { tool, registeredName } of tools) {
      if (registeredName === toolName) {
        return { exactRegistered: true, matches: [{ view, tool }] };
      }
      if (tool.name === toolName) {
        raw.push({ view, tool });
      } else if (
        `${view.namespaceName}__${tool.name}` === toolName ||
        `mcp__${view.serverName}__${tool.name}` === toolName
      ) {
        qualified.push({ view, tool });
      }
    }
  }
  return { exactRegistered: false, matches: raw.length > 0 ? raw : qualified };
}

export function ambiguousToolResult(
  toolName: string,
  matches: readonly DurableGatewayToolMatch[],
): DurableToolExecutionResult {
  const servers = matches.map((match) => match.view.serverName);
  return durableTextResult(
    `Tool "${toolName}" matches multiple servers (${servers.join(", ")}). Pass "server" explicitly.`,
    { error: "ambiguous_tool", tool: toolName, servers },
    true,
  );
}

export async function resolveGatewayToolMatches(
  host: DurableGatewayHost,
  target: DurableGatewayTarget,
  signal: AbortSignal | undefined,
  toolName: string,
): Promise<readonly DurableGatewayToolMatch[]> {
  let views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
  const initial = collectGatewayToolMatches(views, host.globalToolPrefix, toolName, undefined);
  if (initial.exactRegistered) {
    return initial.matches;
  }
  let matches = initial.matches;
  let emptyViews: readonly DurableServerCatalogView[] = [];
  if (matches.length > 0) {
    emptyViews = views.filter((view) => view.connected !== true && view.tools.length === 0);
    if (emptyViews.length === 0) {
      return matches;
    }
  } else if (!views.some((view) => view.connected !== true)) {
    return matches;
  }
  if (emptyViews.length > 0) {
    await Promise.allSettled(
      emptyViews.map((view) =>
        host.ensureToolsDiscovered(view.serverName, target.api.env, target.context, signal),
      ),
    );
  } else {
    await host.ensureToolsDiscovered(undefined, target.api.env, target.context, signal);
  }
  views = await host.getScopedCatalogViews(target.api.env, target.context, signal);
  matches = collectGatewayToolMatches(views, host.globalToolPrefix, toolName, undefined).matches;
  return matches;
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
