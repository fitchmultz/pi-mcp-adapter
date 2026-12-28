import type { SystemMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";

export type SavedToolContext = ExtensionContext & {
  readonly getPendingTools?: () => readonly string[];
  readonly getPendingMcpTools?: () => readonly string[];
};

export function pendingToolNames(ctx: SavedToolContext): readonly string[] {
  return ctx.getPendingTools?.() ?? ctx.getPendingMcpTools?.() ?? [];
}

export const SAVED_TOOL_OWNERS = "mcp-adapter:saved-tool-owners/v1";

export function branchToolChanges(entry: SessionEntry): SystemMessage | undefined {
  return entry.type === "message" && entry.message.role === "system" ? entry.message : undefined;
}

type DeferredBranchManager = {
  getBranch: (fromId?: string, options?: { images: "defer" }) => SessionEntry[];
};

type DeferredEntryManager = {
  getEntry: (id: string, options?: { images: "defer" }) => SessionEntry | undefined;
};

export function getDeferredBranch(manager: DeferredBranchManager): SessionEntry[] {
  return manager.getBranch(undefined, { images: "defer" });
}

export function getDeferredEntry(
  manager: DeferredEntryManager,
  id: string,
): SessionEntry | undefined {
  return manager.getEntry(id, { images: "defer" });
}

/** Replays the branch's recorded tool loadout (Pi docs/session-format.md) for one tool. */
export function removedOnBranch(
  manager: ExtensionContext["sessionManager"],
  name: string,
): boolean {
  let removed = false;
  for (const entry of getDeferredBranch(manager)) {
    const changes = branchToolChanges(entry);
    if (changes?.toolsRemoved?.some((tool) => tool.name === name) === true) {
      removed = true;
    }
    if (changes?.toolsAdded?.some((tool) => tool.name === name) === true) {
      removed = false;
    }
  }
  return removed;
}

/** Fitch Pi also reports deselections that haven't reached the branch history yet. */
export function isDeactivated(tool: ToolInfo): boolean {
  return Reflect.get(tool, "deactivated") === true;
}

/** A deliberate deselection settles the decision; a missing discovery tool can register later. */
export function activateDiscoveryTool(
  pi: ExtensionAPI,
  manager: ExtensionContext["sessionManager"] | undefined,
  name: "tool_search" | "codemode",
): boolean {
  const tool = pi.getAllTools().find((candidate) => candidate.name === name);
  if (tool?.reachesTools === undefined) {
    return false;
  }
  const active = pi.getActiveTools();
  if (
    !active.includes(name) &&
    !isDeactivated(tool) &&
    (manager === undefined || !removedOnBranch(manager, name))
  ) {
    pi.setActiveTools([...active, name]);
  }
  return true;
}
