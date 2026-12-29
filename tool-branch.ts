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

/** Replays the branch's recorded tool loadout (Pi docs/session-format.md) in a single pass. */
export function removedToolsOnBranch(manager: ExtensionContext["sessionManager"]): Set<string> {
  const removed = new Set<string>();
  for (const entry of getDeferredBranch(manager)) {
    const changes = branchToolChanges(entry);
    if (changes?.toolsRemoved !== undefined) {
      for (const tool of changes.toolsRemoved) {
        removed.add(tool.name);
      }
    }
    if (changes?.toolsAdded !== undefined) {
      for (const tool of changes.toolsAdded) {
        removed.delete(tool.name);
      }
    }
  }
  return removed;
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

function isToolRemovedOnBranch(
  manager: ExtensionContext["sessionManager"] | undefined,
  name: string,
  removed?: ReadonlySet<string> | (() => ReadonlySet<string>),
): boolean {
  if (typeof removed === "function") {
    return removed().has(name);
  }
  if (removed !== undefined) {
    return removed.has(name);
  }
  return manager !== undefined && removedOnBranch(manager, name);
}

/** A deliberate deselection settles the decision; a missing discovery tool can register later. */
export function activateDiscoveryTool(
  pi: ExtensionAPI,
  manager: ExtensionContext["sessionManager"] | undefined,
  name: "tool_search" | "codemode",
  removed?: ReadonlySet<string> | (() => ReadonlySet<string>),
): boolean {
  const tool = pi.getAllTools().find((candidate) => candidate.name === name);
  if (tool?.reachesTools === undefined) {
    return false;
  }
  const active = pi.getActiveTools();
  if (
    !active.includes(name) &&
    !isDeactivated(tool) &&
    !isToolRemovedOnBranch(manager, name, removed)
  ) {
    pi.setActiveTools([...active, name]);
  }
  return true;
}
