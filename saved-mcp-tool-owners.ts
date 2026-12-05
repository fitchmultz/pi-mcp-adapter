import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { asObjectRecord, isUnknownArray } from "./mcp-output-values.ts";
import type { CatalogBinding, Selection } from "./tool-loader-catalog.ts";

type DeferredBranchManager = {
  getBranch: (fromId?: string, options?: { images: "defer" }) => SessionEntry[];
};

export function getDeferredBranch(manager: DeferredBranchManager): SessionEntry[] {
  return manager.getBranch(undefined, { images: "defer" });
}

export const SAVED_TOOL_OWNERS_ENTRY = "mcp-adapter:saved-tool-owners/v1";
export type SavedToolOwner = Selection & { name: string; configHash: string };
export type OwnerEvidence =
  | ({ kind: "saved" } & SavedToolOwner)
  | ({ kind: "legacy" } & Selection)
  | { kind: "conflict" };
type BranchMessage = Extract<SessionEntry, { type: "message" }>["message"];
type LegacyResult = Extract<BranchMessage, { role: "toolResult" }>;
type OwnerScan = {
  readonly names: ReadonlySet<string>;
  readonly owners: Map<string, OwnerEvidence>;
  readonly calls: Map<string, string>;
};

function parseSavedToolOwner(value: unknown): SavedToolOwner | undefined {
  const record = asObjectRecord(value);
  if (!record) {
    return;
  }
  const { name, server, tool, configHash } = record;
  return typeof name === "string" &&
    typeof server === "string" &&
    typeof tool === "string" &&
    typeof configHash === "string"
    ? { name, server, tool, configHash }
    : undefined;
}

function recordSavedOwners(scan: OwnerScan, data: unknown): void {
  if (!isUnknownArray(data)) {
    return;
  }
  const saved = Array.from(data, parseSavedToolOwner);
  if (!saved.every((owner) => owner !== undefined)) {
    return;
  }
  for (const owner of saved) {
    if (scan.names.has(owner.name)) {
      scan.owners.set(owner.name, { kind: "saved", ...owner });
    }
  }
}

function resultToolSelection(details: unknown): Selection | undefined {
  const record = asObjectRecord(details);
  // Direct adapter results author `server`/`tool` themselves; remote data sits under mcpResult.
  return record &&
    typeof record.server === "string" &&
    typeof record.tool === "string" &&
    record.mode === undefined &&
    asObjectRecord(record.mcpResult)
    ? { server: record.server, tool: record.tool }
    : undefined;
}

function recordLegacyResult(scan: OwnerScan, message: LegacyResult): void {
  const name = scan.calls.get(message.toolCallId);
  scan.calls.delete(message.toolCallId);
  if (name === undefined || name !== message.toolName || message.isError) {
    return;
  }
  const selection = resultToolSelection(message.details);
  if (selection === undefined) {
    return;
  }
  const previous = scan.owners.get(name);
  if (!previous) {
    scan.owners.set(name, { kind: "legacy", ...selection });
  } else if (
    previous.kind !== "conflict" &&
    (previous.server !== selection.server || previous.tool !== selection.tool)
  ) {
    scan.owners.set(name, { kind: "conflict" });
  }
}

function replayOwnerEvidence(scan: OwnerScan, message: BranchMessage): void {
  if (message.role === "system") {
    // A prior binding cannot attest to a later selection of the same name.
    for (const tool of [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])]) {
      scan.owners.delete(tool.name);
    }
  } else if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "toolCall" && scan.names.has(block.name)) {
        scan.calls.set(block.id, block.name);
      }
    }
  } else if (message.role === "toolResult") {
    recordLegacyResult(scan, message);
  }
}

export function branchToolOwners(
  manager: ExtensionContext["sessionManager"],
  names: ReadonlySet<string>,
): ReadonlyMap<string, OwnerEvidence> {
  const scan: OwnerScan = { names, owners: new Map(), calls: new Map() };
  for (const entry of getDeferredBranch(manager)) {
    if (entry.type === "custom" && entry.customType === SAVED_TOOL_OWNERS_ENTRY) {
      recordSavedOwners(scan, entry.data);
    } else if (entry.type === "message") {
      replayOwnerEvidence(scan, entry.message);
    }
  }
  return scan.owners;
}

type RestoreVerifier = (
  manager: ExtensionContext["sessionManager"],
  selected: readonly string[],
) => { names: readonly string[]; matchesRegistration: (name: string) => boolean };

function supportsRestoreVerifier(
  pi: ExtensionAPI,
): pi is ExtensionAPI & { registerMcpToolRestoreVerifier: (verify: RestoreVerifier) => void } {
  return (
    "registerMcpToolRestoreVerifier" in pi &&
    typeof pi.registerMcpToolRestoreVerifier === "function"
  );
}

export function registerSavedMcpToolVerifier(
  pi: ExtensionAPI,
  recordOwners: (owners: ReadonlyMap<string, OwnerEvidence>) => void,
  registeredOwner: (name: string) => CatalogBinding | undefined,
): void {
  if (!supportsRestoreVerifier(pi)) {
    return;
  }
  const verify: RestoreVerifier = (manager, selected) => {
    const owners =
      selected.length > 0
        ? branchToolOwners(manager, new Set(selected))
        : new Map<string, OwnerEvidence>();
    recordOwners(owners);
    return {
      names: [...owners.keys()],
      matchesRegistration: (name) => matchesOwner(owners.get(name), registeredOwner(name)),
    };
  };
  pi.registerMcpToolRestoreVerifier(verify);
}

function matchesOwner(
  evidence: OwnerEvidence | undefined,
  registration: CatalogBinding | undefined,
): boolean {
  return (
    evidence !== undefined &&
    evidence.kind !== "conflict" &&
    registration?.server === evidence.server &&
    registration.tool === evidence.tool &&
    (evidence.kind === "legacy" || evidence.configHash === registration.configHash)
  );
}
