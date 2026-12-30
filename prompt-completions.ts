import type { CompleteRequestParams } from "@modelcontextprotocol/client";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { McpExtensionState } from "./state.ts";
import { isServerDisabled, type PromptMetadata } from "./types.ts";
import { combineAbortSignals, isAbortError } from "./runtime-owner.ts";
import { logger } from "./logger.ts";
import { abortable } from "./abort.ts";
import { parsePromptTokens, type ScannedArgToken, splitActiveArgument } from "./prompt-args.ts";

function defineOwnProperty(target: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

interface CompletionTarget {
  name: string;
  value: string;
  replacementPrefix: string;
  isNamed: boolean;
  contextArgs: Record<string, string>;
}

/**
 * Create a slash-command argument completer backed by MCP `completion/complete`.
 * Cancels superseded in-flight requests and degrades cleanly to `null` when
 * disconnected, unsupported, timed out, or errored.
 */
export function createPromptArgumentCompleter(
  getState: () => McpExtensionState | null,
  metadata: PromptMetadata,
  resolveActive?: () => PromptMetadata | undefined,
): (argumentPrefix: string) => Promise<AutocompleteItem[] | null> {
  let activeController: AbortController | undefined;

  return async (argumentPrefix: string): Promise<AutocompleteItem[] | null> => {
    activeController?.abort();
    activeController = undefined;

    const state = getState();
    const live = resolveCompletablePrompt(state, metadata, resolveActive);
    const target = live ? resolveCompletionTarget(live, argumentPrefix) : null;
    if (!state || !live || !target) {
      return null;
    }

    const controller = new AbortController();
    activeController = controller;
    try {
      return await fetchCompletionItems(state, { live, target, controller });
    } finally {
      if (activeController === controller) {
        activeController = undefined;
      }
    }
  };
}

async function fetchCompletionItems(
  state: McpExtensionState,
  input: {
    live: PromptMetadata;
    target: CompletionTarget;
    controller: AbortController;
  },
): Promise<AutocompleteItem[] | null> {
  const { live, target, controller } = input;
  const signal = combineAbortSignals(state.owner.signal, controller.signal);
  const params: CompleteRequestParams = {
    ref: { type: "ref/prompt", name: live.originalName },
    argument: { name: target.name, value: target.value },
    ...(Object.keys(target.contextArgs).length > 0
      ? { context: { arguments: target.contextArgs } }
      : {}),
  };
  try {
    const { withSessionRecovery } = await import("./session-recovery.ts");
    const result = await withSessionRecovery(
      {
        state,
        manager: state.manager,
        config: state.config,
        ...(signal ? { signal } : {}),
      },
      live.serverName,
      async (connection) => {
        if (!connection.client.getServerCapabilities()?.completions) {
          return { completion: { values: [] } };
        }
        const call =
          state.manager.getConnection(live.serverName) === connection
            ? state.manager.complete(live.serverName, params, signal)
            : state.manager.withInFlight(live.serverName, connection, () =>
                connection.client.complete(
                  params,
                  state.manager.getRequestOptions(live.serverName, signal),
                ),
              );
        return abortable(call, signal);
      },
    );
    if (
      controller.signal.aborted ||
      signal?.aborted === true ||
      result.completion.values.length === 0
    ) {
      return null;
    }
    return result.completion.values.map((candidate) => ({
      value: `${target.replacementPrefix}${formatCompletedToken(candidate, target.isNamed)}`,
      label: candidate,
    }));
  } catch (error) {
    if (!controller.signal.aborted && !isAbortError(error, signal)) {
      const { isMethodNotFoundError } = await import("./connection-runtime.ts");
      if (isMethodNotFoundError(error)) {
        return null;
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(
        `MCP: completion/complete failed for ${live.serverName}/${live.originalName}: ${message}`,
      );
    }
    return null;
  }
}

function supportsLiveCompletions(state: McpExtensionState, serverName: string): boolean {
  const definition = Object.hasOwn(state.config.mcpServers, serverName)
    ? state.config.mcpServers[serverName]
    : undefined;
  if (!definition || isServerDisabled(definition)) {
    return false;
  }
  const connection = state.manager.getConnection(serverName);
  return (
    connection?.status === "connected" &&
    Boolean(connection.client.getServerCapabilities()?.completions)
  );
}

function resolveCompletablePrompt(
  state: McpExtensionState | null,
  metadata: PromptMetadata,
  resolveActive: (() => PromptMetadata | undefined) | undefined,
): PromptMetadata | undefined {
  if (!state) {
    return undefined;
  }
  const active = resolveActive ? resolveActive() : metadata;
  if (!active || !supportsLiveCompletions(state, active.serverName)) {
    return undefined;
  }
  const live = state.promptMetadata
    .get(active.serverName)
    ?.find((prompt) => prompt.originalName === active.originalName);
  if (state.promptMetadataLive.has(active.serverName) && !live) {
    return undefined;
  }
  return live ?? active;
}

export function resolveCompletionTarget(
  metadata: PromptMetadata,
  argumentPrefix: string,
): CompletionTarget | null {
  const split = splitActiveArgument(argumentPrefix);
  const contextArgs = resolvePriorContextArgs(metadata, split.priorTokens);
  if (split.activeEqualsIndex > 0 && split.activeRawEqualsOffset >= 0) {
    const name = split.activeValue.slice(0, split.activeEqualsIndex).trim();
    if (name === "") {
      return null;
    }
    return {
      name,
      value: split.activeValue.slice(split.activeEqualsIndex + 1),
      replacementPrefix: `${split.prefixBeforeActive}${split.activeToken.slice(0, split.activeRawEqualsOffset + 1)}`,
      isNamed: true,
      contextArgs,
    };
  }
  const nextDeclared = metadata.arguments.find((arg) => !Object.hasOwn(contextArgs, arg.name));
  if (!nextDeclared) {
    return null;
  }
  return {
    name: nextDeclared.name,
    value: split.activeValue,
    replacementPrefix: split.prefixBeforeActive,
    isNamed: false,
    contextArgs,
  };
}

function resolvePriorContextArgs(
  metadata: PromptMetadata,
  priorTokens: readonly ScannedArgToken[],
): Record<string, string> {
  const parsed = parsePromptTokens(priorTokens);
  const resolved: Record<string, string> = {};
  let positionalIndex = 0;
  for (const argDef of metadata.arguments) {
    const value = Object.hasOwn(parsed.named, argDef.name)
      ? parsed.named[argDef.name]
      : parsed.positional[positionalIndex++];
    if (value !== undefined && value !== "") {
      defineOwnProperty(resolved, argDef.name, value);
    }
  }
  for (const [key, value] of Object.entries(parsed.named)) {
    if (!Object.hasOwn(resolved, key) && value !== "") {
      defineOwnProperty(resolved, key, value);
    }
  }
  return resolved;
}

function formatCompletedToken(value: string, isNamed: boolean): string {
  const needsQuotes =
    value === "" ||
    /\s/.test(value) ||
    value.includes("\\") ||
    value.includes('"') ||
    value.includes("'") ||
    (!isNamed && value.includes("="));
  if (!needsQuotes) {
    return value;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
