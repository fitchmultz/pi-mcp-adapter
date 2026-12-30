import { abortable } from "./abort.ts";
import { combineAbortSignals, type McpRuntimeOwner } from "./runtime-owner.ts";
import { promptDialogSelect, type DialogUI } from "./dialog-prompt.ts";
import {
  getToolNameCandidates,
  matchesToolPattern,
  resolveToolPrefix,
  type McpConfig,
  type ToolMetadata,
} from "./types.ts";
import { sanitizeTerminalDisplayText, sanitizeTerminalText } from "./utils.ts";

interface ToolApprovalState {
  owner: McpRuntimeOwner;
  config: McpConfig;
  approvedToolCalls: Map<string, true>;
  ui?: DialogUI;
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
  if (toolMeta.resourceUri !== undefined && toolMeta.resourceUri !== "") {
    if (args === undefined || Object.keys(args).length === 0) {
      return { uri: toolMeta.resourceUri };
    }
    const rest = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "uri"));
    return { uri: toolMeta.resourceUri, ...rest };
  }
  return args ?? {};
}

function truncateUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text;
  }
  let end = maxUnits;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function conciseApprovalArgs(json: string): string {
  const lines = json.split("\n");
  if (json.length <= 400 && lines.length <= 8) {
    return json;
  }
  let preview = lines.slice(0, 6).join("\n");
  if (preview.length > 400) {
    preview = truncateUtf16Safe(preview, 400);
  }
  return `${preview}…`;
}

function selectFallback(
  ui: NonNullable<ToolApprovalState["ui"]>,
  title: string,
  actions: string[],
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const selected =
    signal === undefined ? ui.select(title, actions) : ui.select(title, actions, { signal });
  return abortable(selected, signal);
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
  const ui = state.ui;
  const title = `MCP: ${sanitizeTerminalText(serverName)} wants to run ${sanitizeTerminalText(toolMeta.originalName)}`;
  const json = sanitizeTerminalDisplayText(
    JSON.stringify(approvalPreviewArgs(toolMeta, args), null, 2),
  );
  const baseActions = ["Allow once", "Allow for session", "Deny"];
  const fallback = async (): Promise<string | undefined> => {
    const long = json.length > 400 || json.split("\n").length > 8;
    const previewTitle = `${title}\n\nArguments:\n${conciseApprovalArgs(json)}`;
    const previewActions = long
      ? ["Allow once", "Allow for session", "Inspect full arguments", "Deny"]
      : baseActions;
    const aborted = (): boolean => ownedSignal?.aborted === true;
    while (true) {
      if (aborted()) {
        return undefined;
      }
      const choice = await selectFallback(ui, previewTitle, previewActions, ownedSignal);
      if (aborted()) {
        return undefined;
      }
      if (choice !== "Inspect full arguments") {
        return choice;
      }
      const inspected = await selectFallback(
        ui,
        `${title}\n\nArguments:\n${json}`,
        ["Back to approval", ...baseActions],
        ownedSignal,
      );
      if (aborted()) {
        return undefined;
      }
      if (inspected === "Back to approval" || inspected === undefined) {
        continue;
      }
      return inspected;
    }
  };
  const decision = await abortable(
    promptDialogSelect(
      ui,
      {
        title,
        body: `Arguments:\n${json}`,
        actions: baseActions,
        signal: ownedSignal,
        blocked: { kind: "permission", message: title },
      },
      fallback,
    ),
    ownedSignal,
  );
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
