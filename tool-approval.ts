import { abortable } from "./abort.ts";
import { combineAbortSignals, type McpRuntimeOwner } from "./runtime-owner.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dialogPages } from "./dialog-pages.ts";
import {
  getToolNameCandidates,
  matchesToolPattern,
  resolveToolPrefix,
  type McpConfig,
  type ToolMetadata,
} from "./types.ts";
import { sanitizeTerminalText } from "./utils.ts";

interface ToolApprovalState {
  owner: McpRuntimeOwner;
  config: McpConfig;
  approvedToolCalls: Map<string, true>;
  ui?: Pick<ExtensionContext["ui"], "select">;
}

const pendingApprovalChains = new WeakMap<Map<string, true>, Map<string, Promise<void>>>();

function getApprovalChains(state: ToolApprovalState): Map<string, Promise<void>> {
  let chains = pendingApprovalChains.get(state.approvedToolCalls);
  if (!chains) {
    chains = new Map();
    pendingApprovalChains.set(state.approvedToolCalls, chains);
  }
  return chains;
}

async function runSerializedApproval(
  state: ToolApprovalState,
  cacheKey: string,
  ownedSignal: AbortSignal | undefined,
  task: () => Promise<ToolCallApprovalResult>,
): Promise<ToolCallApprovalResult> {
  const chains = getApprovalChains(state);
  const previous = chains.get(cacheKey);
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextChain = (previous ?? Promise.resolve()).then(
    () => gate,
    () => gate,
  );
  chains.set(cacheKey, nextChain);
  const releaseChain = () => {
    if (chains.get(cacheKey) === nextChain) {
      chains.delete(cacheKey);
    }
  };
  void nextChain.then(releaseChain, releaseChain);
  try {
    if (previous) {
      await abortable(previous, ownedSignal);
    }
    return await task();
  } finally {
    release?.();
  }
}

export type ToolCallApprovalResult =
  | { ok: true }
  | { ok: false; reason: "denied" | "dismissed" | "approval_required_headless" };

export function isToolCallApprovalRequired(
  config: McpConfig,
  serverName: string,
  toolMeta: Pick<ToolMetadata, "originalName">,
): boolean {
  const definition = config.mcpServers[serverName];
  const approval =
    definition?.approveTools !== undefined
      ? definition.approveTools
      : config.settings?.approveTools;

  if (approval === true) {
    return true;
  }
  if (!Array.isArray(approval) || approval.length === 0) {
    return false;
  }

  const prefix = resolveToolPrefix(definition, config.settings?.toolPrefix);
  return matchesToolPattern(
    getToolNameCandidates(toolMeta.originalName, serverName, prefix),
    approval,
  );
}

function approvalPreviewArgs(
  toolMeta: Pick<ToolMetadata, "resourceUri">,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (
    toolMeta.resourceUri !== undefined &&
    toolMeta.resourceUri !== "" &&
    Object.keys(args ?? {}).length === 0
  ) {
    return { uri: toolMeta.resourceUri };
  }
  return args ?? {};
}

async function inspectApprovalArgs(
  ui: NonNullable<ToolApprovalState["ui"]>,
  title: string,
  pages: readonly string[],
  ownedSignal: AbortSignal | undefined,
): Promise<void> {
  let pageIndex = 0;
  while (true) {
    const actions: string[] = [];
    if (pageIndex > 0) {
      actions.push("Previous page");
    }
    if (pageIndex < pages.length - 1) {
      actions.push("Next page");
    }
    actions.push("Back");
    const pageLabel = pages.length > 1 ? ` (page ${pageIndex + 1}/${pages.length})` : "";
    const decision = await abortable(
      ui.select(
        `${title}\n\nAll arguments${pageLabel}:\n${pages[pageIndex] ?? ""}`,
        actions,
        ownedSignal ? { signal: ownedSignal } : {},
      ),
      ownedSignal,
    );
    if (decision === "Next page") {
      pageIndex = Math.min(pages.length - 1, pageIndex + 1);
      continue;
    }
    if (decision === "Previous page") {
      pageIndex = Math.max(0, pageIndex - 1);
      continue;
    }
    return;
  }
}

export async function ensureToolCallApproved(
  state: ToolApprovalState,
  {
    serverName,
    toolMeta,
    args,
    signal,
  }: {
    serverName: string;
    toolMeta: ToolMetadata;
    args: Record<string, unknown> | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<ToolCallApprovalResult> {
  if (!isToolCallApprovalRequired(state.config, serverName, toolMeta)) {
    return { ok: true };
  }

  const cacheKey =
    toolMeta.resourceUri !== undefined && toolMeta.resourceUri !== ""
      ? `${serverName}\u0000${toolMeta.originalName}\u0000${toolMeta.resourceUri}`
      : `${serverName}\u0000${toolMeta.originalName}`;
  if (state.approvedToolCalls.has(cacheKey)) {
    return { ok: true };
  }

  if (!state.ui) {
    return { ok: false, reason: "approval_required_headless" };
  }

  const ownedSignal = combineAbortSignals(state.owner.signal, signal);
  return await runSerializedApproval(state, cacheKey, ownedSignal, async () => {
    if (state.approvedToolCalls.has(cacheKey)) {
      return { ok: true };
    }
    return await promptToolApproval({ state, serverName, toolMeta, args, cacheKey, ownedSignal });
  });
}

async function promptToolApproval(input: {
  state: ToolApprovalState;
  serverName: string;
  toolMeta: ToolMetadata;
  args: Record<string, unknown> | undefined;
  cacheKey: string;
  ownedSignal: AbortSignal | undefined;
}): Promise<ToolCallApprovalResult> {
  const { state, serverName, toolMeta, args, cacheKey, ownedSignal } = input;
  if (!state.ui) {
    return { ok: false, reason: "approval_required_headless" };
  }
  const {
    pages,
    rows: fullRows,
    pageRows,
  } = await dialogPages(JSON.stringify(approvalPreviewArgs(toolMeta, args), null, 2));
  ownedSignal?.throwIfAborted();
  const clipped = pages.length > 1;
  const preview = clipped
    ? [...fullRows.slice(0, pageRows - 1), "…"].join("\n")
    : fullRows.join("\n");
  const title = `MCP: ${sanitizeTerminalText(serverName)} wants to run ${sanitizeTerminalText(toolMeta.originalName)}`;
  const actions = clipped
    ? ["Allow once", "Allow for session", "Show full arguments", "Deny"]
    : ["Allow once", "Allow for session", "Deny"];
  while (true) {
    const decision = await abortable(
      state.ui.select(
        `${title}\n\nArguments:\n${preview}`,
        actions,
        ownedSignal ? { signal: ownedSignal } : {},
      ),
      ownedSignal,
    );
    if (decision === "Show full arguments") {
      await inspectApprovalArgs(state.ui, title, pages, ownedSignal);
      continue;
    }
    if (decision === "Allow once") {
      return { ok: true };
    }
    if (decision === "Allow for session") {
      state.approvedToolCalls.set(cacheKey, true);
      return { ok: true };
    }
    if (decision === "Deny") {
      return { ok: false, reason: "denied" };
    }
    return { ok: false, reason: "dismissed" };
  }
}
