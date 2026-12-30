import type { McpExtensionState } from "./state.ts";
import {
  type ProxyToolResult,
  type ProxyToolUpdateCallback,
  disabledResult,
  dynamicResourceTarget,
  resourcesDisabledResult,
} from "./proxy-result.ts";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import {
  type ToolMetadata,
  type ToolPrefix,
  type ServerEntry,
  type McpOperationContext,
  type McpToolCallIdentity,
  getServerToolPrefix,
  isServerDisabled,
  resolveToolPrefix,
} from "./types.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { throwIfAborted } from "./abort.ts";
import { rankSuggestions } from "./search-ranking.ts";
import { ensureToolCallApproved } from "./tool-approval.ts";
import { lazyConnect } from "./init-status.ts";
import { normalizeServerTarget } from "./utils.ts";
import { getAuthRequiredMessage, getConfiguredServer } from "./proxy-auth.ts";
import type { PreparedMcpConnection } from "./proxy-connection.ts";
import type { runToolCall } from "./proxy-call-runtime.ts";
import {
  approvalFailure,
  callPreparationError,
  invalidCallRequest,
  nativeToolCallResult,
  serverNotFoundResult,
  suggestedServerCallResult,
  validateCallTargetArguments,
} from "./proxy-call-validate.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import {
  catalogCoverage,
  matchesBackwardCompatibleToolName,
  selectScopedOriginalMatches,
  undiscoveredServersHint,
} from "./tool-metadata.ts";
export interface ExecuteCallOptions {
  exactOriginalName?: boolean;
  resourceUri?: string;
}

interface ExecuteCallRequest {
  toolName: string;
  args?: unknown;
  serverOverride?: string | undefined;
  getPiTools?: (() => ToolInfo[]) | undefined;
  signal?: AbortSignal | undefined;
  onUpdate?: ProxyToolUpdateCallback | undefined;
  identity?: McpToolCallIdentity | undefined;
  beforeDispatch?:
    | ((signal: AbortSignal | undefined, operation: McpOperationContext) => Promise<void>)
    | undefined;
  options?: ExecuteCallOptions | undefined;
}
interface CallRequest extends Omit<ExecuteCallRequest, "args"> {
  args: Record<string, unknown> | undefined;
  identity: McpToolCallIdentity;
  options: ExecuteCallOptions;
}
export async function executeCall(
  state: McpExtensionState,
  request: ExecuteCallRequest,
): Promise<ProxyToolResult> {
  const { toolName, args: rawArgs, signal } = request;
  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  throwIfAborted(ownedSignal);
  const trimmedServer =
    typeof request.serverOverride === "string"
      ? request.serverOverride.trim()
      : request.serverOverride;
  const invalid = invalidCallRequest(toolName, trimmedServer);
  if (invalid) {
    return invalid;
  }
  const input = {
    ...request,
    serverOverride: normalizeServerTarget(trimmedServer),
    identity: request.identity ?? {},
    options: request.options ?? {},
  };
  const args = asObjectRecord(rawArgs);
  if (rawArgs !== undefined && (args === undefined || Array.isArray(rawArgs))) {
    return {
      isError: true,
      content: [{ type: "text", text: "Tool arguments must be an object." }],
      details: { mode: "call", error: "invalid_arguments", requestedTool: toolName },
    };
  }
  return executeResolvedCall(state, { ...input, args }, ownedSignal);
}
class CallLookup {
  private readonly state: McpExtensionState;
  private readonly request: CallRequest;
  private readonly matchCache = new Map<
    string,
    {
      readonly metadata: ToolMetadata[] | undefined;
      readonly definition: ServerEntry | undefined;
      readonly prefix: ToolPrefix | undefined;
      readonly matches: ToolMetadata[];
    }
  >();
  constructor(state: McpExtensionState, request: CallRequest) {
    this.state = state;
    this.request = request;
  }
  resolve(): string | ProxyToolResult {
    const { state } = this;
    const { serverOverride } = this.request;
    const inferred = serverOverride ?? this.inferServer();
    if (typeof inferred === "object") {
      return inferred;
    }
    const serverName = inferred;
    if (serverName === undefined || serverName.length === 0) {
      return this.missing(serverName);
    }
    return (
      this.definitionError(serverName, getConfiguredServer(state, serverName)) ??
      this.cachedCatalogError(serverName) ??
      serverName
    );
  }
  private definitionError(
    serverName: string,
    definition: ServerEntry | undefined,
  ): ProxyToolResult | undefined {
    if (!definition) {
      return serverNotFoundResult(serverName, this.request.toolName);
    }
    if (isServerDisabled(definition)) {
      return disabledResult("call", serverName);
    }
    if (this.request.options.resourceUri !== undefined && definition.exposeResources === false) {
      return resourcesDisabledResult(serverName, this.request.options.resourceUri);
    }
    return undefined;
  }
  private cachedCatalogError(serverName: string): ProxyToolResult | undefined {
    const { state } = this;
    const { options } = this.request;
    const cached = state.toolMetadata.get(serverName);
    const matched = this.matches(cached, serverName);
    if (matched.length > 1) {
      return this.ambiguous(serverName);
    }
    if (cached && matched.length === 0 && options.resourceUri === undefined) {
      return this.missing(serverName);
    }

    return;
  }
  matches(metadata?: ToolMetadata[], serverName?: string): ToolMetadata[] {
    if (serverName !== undefined) {
      const definition = getConfiguredServer(this.state, serverName);
      const prefix = this.state.config.settings?.toolPrefix;
      const cached = this.matchCache.get(serverName);
      if (
        cached &&
        cached.metadata === metadata &&
        cached.definition === definition &&
        cached.prefix === prefix
      ) {
        return cached.matches;
      }
      const computed = this.computeMatches(metadata ?? [], serverName);
      this.matchCache.set(serverName, { metadata, definition, prefix, matches: computed });
      return computed;
    }
    return this.computeMatches(metadata ?? [], serverName);
  }
  private computeMatches(metadata: ToolMetadata[], serverName?: string): ToolMetadata[] {
    const { options, serverOverride, toolName } = this.request;
    if (options.resourceUri !== undefined) {
      return metadata.filter((tool) => tool.resourceUri === options.resourceUri);
    }
    if (options.exactOriginalName === true) {
      return metadata.filter(
        (tool) => tool.originalName === toolName && (tool.resourceUri ?? "").length === 0,
      );
    }
    const direct = this.matchDirectNames(metadata, serverOverride, toolName);
    if (direct.length > 0 || serverName === undefined) {
      return direct;
    }
    return this.matchBackwardCompatibleNames(metadata, serverName, toolName);
  }
  private matchDirectNames(
    metadata: ToolMetadata[],
    serverOverride: string | undefined,
    toolName: string,
  ): ToolMetadata[] {
    if ((serverOverride ?? "").length > 0) {
      const originals = selectScopedOriginalMatches(metadata, toolName, (tool) => tool);
      if (originals.length > 0) {
        return originals;
      }
    }
    const exact = metadata.filter((tool) => tool.name === toolName);
    if (exact.length > 0) {
      return exact;
    }
    const normalized = toolName.replace(/-/g, "_");
    return metadata.filter((tool) => tool.name.replace(/-/g, "_") === normalized);
  }
  private matchBackwardCompatibleNames(
    metadata: ToolMetadata[],
    serverName: string,
    toolName: string,
  ): ToolMetadata[] {
    const prefix = resolveToolPrefix(
      getConfiguredServer(this.state, serverName),
      this.state.config.settings?.toolPrefix,
    );
    return metadata.filter((tool) =>
      matchesBackwardCompatibleToolName(tool, serverName, toolName, prefix),
    );
  }

  private ambiguousCandidates(serverName?: string): Array<{ server: string; tool: string }> {
    const servers =
      serverName !== undefined && serverName.length > 0
        ? [serverName]
        : [...this.state.toolMetadata.keys()].filter((server) =>
            isConfiguredAndEnabled(this.state, server),
          );
    return servers.flatMap((server) =>
      this.matches(this.state.toolMetadata.get(server), server).map((tool) => ({
        server,
        tool: tool.name,
      })),
    );
  }

  ambiguous(serverName?: string): ProxyToolResult {
    const { toolName } = this.request;
    const candidates = this.ambiguousCandidates(serverName);
    const candidateList =
      candidates.length > 0
        ? ` Matching candidates: ${candidates.map(({ server, tool }) => `${server}/${tool}`).join(", ")}.`
        : "";
    return {
      content: [
        {
          type: "text",
          text: `Tool "${toolName}" is ambiguous.${candidateList} Specify its exact server and tool name; no call was dispatched.`,
        },
      ],
      details: {
        mode: "call",
        error: "ambiguous_tool",
        requestedTool: toolName,
        ...((serverName ?? "").length > 0 ? { server: serverName } : {}),
        ...(candidates.length > 0 ? { candidates } : {}),
      },
    };
  }

  inferServer(): string | ProxyToolResult | undefined {
    const { state } = this;
    const candidates = [...state.toolMetadata].flatMap(([server, metadata]) =>
      isConfiguredAndEnabled(state, server)
        ? this.matches(metadata, server).map((tool) => ({ server, tool }))
        : [],
    );
    if (candidates.length > 1) {
      return this.ambiguous();
    }
    const serverName = candidates[0]?.server;
    if (serverName === undefined || serverName.length === 0) {
      const disabled = [...state.toolMetadata].find(
        ([server, metadata]) =>
          isServerDisabled(getConfiguredServer(state, server)) &&
          this.matches(metadata, server).length > 0,
      );
      if (disabled) {
        return disabledResult("call", disabled[0]);
      }
      return this.inferPrefix();
    }
    return serverName;
  }

  private inferPrefix(): string | ProxyToolResult | undefined {
    const { state } = this;
    const { toolName } = this.request;
    const globalPrefix = state.config.settings?.toolPrefix;
    const enabled = Object.entries(state.config.mcpServers).filter(
      ([, definition]) => !isServerDisabled(definition),
    );
    const configured = enabled.map(([server, definition]) => ({
      server,
      prefix: getServerToolPrefix(server, resolveToolPrefix(definition, globalPrefix)),
    }));
    return this.pickPrefixMatch(configured, toolName);
  }

  private pickPrefixMatch(
    entries: Array<{ server: string; prefix: string }>,
    toolName: string,
  ): string | ProxyToolResult | undefined {
    const matches = entries
      .filter(({ prefix }) => prefix.length > 0 && toolName.startsWith(prefix))
      .sort((a, b) => b.prefix.length - a.prefix.length);
    if (matches.length > 1 && matches[0]?.prefix === matches[1]?.prefix) {
      return this.ambiguous();
    }
    return matches[0]?.server;
  }
  private suggestedOwner() {
    const { state } = this;
    const { toolName, serverOverride } = this.request;
    const normalizedName = toolName.replace(/-/g, "_");
    const localOriginal =
      serverOverride !== undefined &&
      serverOverride.length > 0 &&
      state.toolMetadata
        .get(serverOverride)
        ?.some((tool) => tool.originalName.replace(/-/g, "_") === normalizedName);
    const owners =
      (serverOverride ?? "").length > 0 && localOriginal !== true
        ? [...state.toolMetadata].filter(
            ([server, metadata]) =>
              server !== serverOverride &&
              isConfiguredAndEnabled(state, server) &&
              this.matches(metadata, server).length === 1,
          )
        : [];
    const suggestedOwner = owners.length === 1 ? owners[0] : undefined;

    return suggestedOwner;
  }
  private missingHint(serverName: string | undefined, suggestions: string[]): string {
    const { state } = this;
    const { toolName } = this.request;
    let hint: string;
    if (suggestions.length > 0) {
      hint = ` Did you mean: ${suggestions.join(", ")}. Inspect with mcp({ action: "describe", tool: ${JSON.stringify(suggestions[0])} }).`;
    } else if (serverName !== undefined && serverName.length > 0) {
      hint = ` Search with mcp({ action: "search", query: ${JSON.stringify(toolName)}, server: ${JSON.stringify(serverName)} }).`;
    } else {
      hint = ' Use mcp({ action: "search", query: "..." }) to search.';
    }
    if (
      serverName !== undefined &&
      serverName.length > 0 &&
      state.toolMetadata.has(serverName) &&
      state.manager.getConnection(serverName)?.status !== "connected"
    ) {
      hint += ` Refresh a stale catalog with mcp({ action: "connect", server: ${JSON.stringify(serverName)} }).`;
    }
    hint += undiscoveredServersHint(state, serverName);

    return hint;
  }
  missing(serverName?: string): ProxyToolResult {
    const { state } = this;
    const { toolName, serverOverride, getPiTools } = this.request;
    const nativeTool =
      (serverOverride ?? "").length === 0 &&
      getPiTools?.().find((tool) => tool.name === toolName && tool.name !== "mcp");
    if (nativeTool !== false && nativeTool !== undefined) {
      return nativeToolCallResult(toolName);
    }
    const suggestedOwner = this.suggestedOwner();
    if (suggestedOwner) {
      return suggestedServerCallResult({
        toolName,
        serverOverride,
        hintServer: serverName,
        suggestedServer: suggestedOwner[0],
        suggestions: this.matches(suggestedOwner[1], suggestedOwner[0]).map((tool) => tool.name),
      });
    }
    const suggestions = rankSuggestions(state, toolName, 5, serverName);
    const { unknownServers } = catalogCoverage(state, serverName);
    const hint = this.missingHint(serverName, suggestions);
    return {
      content: [{ type: "text", text: `Tool "${toolName}" not found.${hint}` }],
      details: {
        mode: "call",
        error: "tool_not_found",
        requestedTool: toolName,
        hintServer: serverName,
        suggestions,
        ...(unknownServers.length > 0 ? { undiscoveredServers: unknownServers } : {}),
      },
    };
  }
}
function isConfiguredAndEnabled(state: McpExtensionState, serverName: string): boolean {
  const definition = getConfiguredServer(state, serverName);
  return definition !== undefined && !isServerDisabled(definition);
}
function singleMatchedTarget(targets: ToolMetadata[]): ToolMetadata | undefined {
  return targets.length === 1 ? targets[0] : undefined;
}
function resolveTarget(
  state: McpExtensionState,
  request: CallRequest,
  lookup: CallLookup,
  serverName: string,
): ToolMetadata | ProxyToolResult {
  const definition = getConfiguredServer(state, serverName);
  if (definition === undefined) {
    return serverNotFoundResult(serverName, request.toolName);
  }
  if (isServerDisabled(definition)) {
    return disabledResult("call", serverName);
  }
  if (request.options.resourceUri !== undefined && definition.exposeResources === false) {
    return resourcesDisabledResult(serverName, request.options.resourceUri);
  }
  const targets = lookup.matches(state.toolMetadata.get(serverName), serverName);
  if (targets.length > 1) {
    return lookup.ambiguous(serverName);
  }
  if (targets[0]) {
    return targets[0];
  }
  if (request.options.resourceUri !== undefined) {
    return dynamicResourceTarget(
      serverName,
      request.options.resourceUri,
      definition,
      state.config.settings?.toolPrefix,
    );
  }
  return lookup.missing(serverName);
}
async function recheckCatalog(
  state: McpExtensionState,
  name: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (state.manager.getConnection(name)?.status === "connected") {
    await state.manager.refreshCatalogs(name, { force: true, signal });
    return true;
  }
  return state.toolCatalogs?.has(name) === true && (await lazyConnect(state, name, signal));
}

async function recheckMiss(
  state: McpExtensionState,
  request: CallRequest,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const inferred = request.serverOverride ?? new CallLookup(state, request).inferServer();
  if (typeof inferred === "string") {
    return isConfiguredAndEnabled(state, inferred) && recheckCatalog(state, inferred, signal);
  }
  const names = [...(state.toolCatalogs?.keys() ?? [])].filter((name) =>
    isConfiguredAndEnabled(state, name),
  );
  if (names.length === 1 && names[0] !== undefined) {
    return recheckCatalog(state, names[0], signal);
  }
  // A bare miss must not wake every lazy server or guess a target.
  const connected = names.filter(
    (name) => state.manager.getConnection(name)?.status === "connected",
  );
  await Promise.all(connected.map((name) => recheckCatalog(state, name, signal)));
  return connected.length > 0;
}

function preflightCall(state: McpExtensionState, request: CallRequest) {
  const lookup = new CallLookup(state, request);
  const serverName = lookup.resolve();
  if (typeof serverName !== "string") {
    return serverName;
  }
  const cachedTarget =
    request.options.resourceUri === undefined
      ? singleMatchedTarget(lookup.matches(state.toolMetadata.get(serverName), serverName))
      : undefined;
  const validation = cachedTarget
    ? validateCallTargetArguments(serverName, cachedTarget, request.args)
    : undefined;
  if (validation && !validation.ok) {
    return validation.error;
  }
  return { lookup, serverName, cachedTarget, args: validation ? validation.args : request.args };
}

type CheckedCall = Exclude<ReturnType<typeof preflightCall>, ProxyToolResult>;

function checkLiveTarget(state: McpExtensionState, request: CallRequest, checked: CheckedCall) {
  const { lookup, serverName, cachedTarget } = checked;
  const target = resolveTarget(state, request, lookup, serverName);
  if ("content" in target) {
    return target;
  }
  if (
    request.options.resourceUri !== undefined ||
    (cachedTarget !== undefined && target.inputSchema === cachedTarget.inputSchema)
  ) {
    return { target, args: checked.args };
  }
  const validation = validateCallTargetArguments(serverName, target, request.args);
  return validation.ok ? { target, args: validation.args } : validation.error;
}

function needsRecheck(checked: ReturnType<typeof preflightCall | typeof checkLiveTarget>): boolean {
  return (
    "content" in checked &&
    (checked.details.error === "tool_not_found" || checked.details.error === "invalid_arguments")
  );
}

async function executeResolvedCall(
  state: McpExtensionState,
  request: CallRequest,
  ownedSignal: AbortSignal | undefined,
): Promise<ProxyToolResult> {
  let checked = preflightCall(state, request);
  const rechecked = needsRecheck(checked) && (await recheckMiss(state, request, ownedSignal));
  if (rechecked) {
    checked = preflightCall(state, request);
  }
  if ("content" in checked) {
    return checked;
  }
  const { serverName, cachedTarget } = checked;
  const previous = state.manager.getConnection(serverName);
  const { prepareMcpConnection } = await import("./proxy-connection.ts");
  throwIfAborted(ownedSignal);
  const [prepared, runtime] = await Promise.all([
    prepareMcpConnection(state, serverName, ownedSignal, request.onUpdate),
    import("./proxy-call-runtime.ts"),
  ]);
  if (prepared.error) {
    return callPreparationError(
      prepared.error,
      cachedTarget,
      request.toolName,
      request.options.resourceUri,
    );
  }
  let live = checkLiveTarget(state, request, checked);
  if (!rechecked && previous === prepared.connection && needsRecheck(live)) {
    await state.manager.refreshCatalogs(serverName, { force: true, signal: ownedSignal });
    live = checkLiveTarget(state, request, checked);
  }
  if ("content" in live) {
    return live;
  }
  return dispatchApprovedCall(
    state,
    { ...request, args: live.args },
    { serverName, toolMeta: live.target, ownedSignal, prepared, dispatch: runtime.runToolCall },
  );
}
async function dispatchApprovedCall(
  state: McpExtensionState,
  request: CallRequest,
  {
    serverName,
    toolMeta,
    ownedSignal,
    prepared,
    dispatch,
  }: {
    serverName: string;
    toolMeta: ToolMetadata;
    ownedSignal: AbortSignal | undefined;
    prepared: Extract<PreparedMcpConnection, { connection: unknown }>;
    dispatch: typeof runToolCall;
  },
): Promise<ProxyToolResult> {
  const { args, identity, beforeDispatch, signal, onUpdate } = request;
  const approval = await state.manager.withInFlight(serverName, prepared.connection, () =>
    ensureToolCallApproved(state, {
      serverName,
      toolMeta,
      args,
      signal: ownedSignal,
    }),
  );
  if (!approval.ok) {
    return approvalFailure(approval.reason, serverName, toolMeta);
  }
  return dispatch({
    state,
    serverName,
    target: toolMeta,
    args,
    options: {
      ...identity,
      ...(beforeDispatch ? { beforeDispatch } : {}),
      detailsBase: {
        mode: "call",
        server: serverName,
        ...((toolMeta.resourceUri ?? "").length > 0
          ? { resourceUri: toolMeta.resourceUri }
          : { tool: toolMeta.originalName }),
      },
      ownedSignal,
      signal,
      onUpdate,
      recoverAuthConnection: prepared.recoverAuthConnection,
      authRequiredMessage: () => getAuthRequiredMessage(state, serverName),
      autoAuthAttempted: prepared.autoAuthAttempted,
    },
  });
}
