import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { McpDiscoverySummary } from "../../config.ts";
import type { SetupPanelCallbacks } from "../../mcp-setup-contract.ts";
import { computeServerHash, type ServerCacheEntry } from "../../metadata-cache.ts";
import type { McpOnboardingState } from "../../onboarding-state.ts";
import type { McpPanelCallbacks, ServerEntry } from "../../types.ts";

export function noop(): void {
  // Rendering and completion callbacks have no side effects in these tests.
}

export function stripSgr(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

export function stripCursorMarkers(input: string): string {
  return input
    .replaceAll(CURSOR_MARKER, "")
    .replaceAll("\x1b_pi:fc\x07", "")
    .replaceAll("\x1b_pi:/fc\x07", "");
}

export function stripPlain(input: string): string {
  return stripCursorMarkers(stripVTControlCharacters(input));
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

export function defaultOnboardingState(): McpOnboardingState {
  return { version: 1, sharedConfigHintShown: false, setupCompleted: false };
}

export function createPanelCallbacks(
  overrides: Partial<McpPanelCallbacks> = {},
): McpPanelCallbacks {
  return {
    reconnect: async () => true,
    canAuthenticate: () => false,
    authenticate: async () => ({ ok: false }),
    getConnectionStatus: () => "idle",
    refreshCacheAfterReconnect: () => null,
    ...overrides,
  };
}

export function createDiscovery(overrides: Partial<McpDiscoverySummary> = {}): McpDiscoverySummary {
  return {
    sources: [],
    imports: [],
    hasAnyConfig: false,
    hasAnyDetectedPaths: false,
    hasSharedServers: false,
    hasPiOwnedServers: false,
    totalServerCount: 0,
    hostConfigs: [],
    hostConfigDiscovery: "off",
    conflicts: [],
    repoPrompt: { configured: false },
    ...overrides,
  };
}

export function createSetupCallbacks(
  overrides: Partial<SetupPanelCallbacks> = {},
): SetupPanelCallbacks {
  const preview = {
    path: "/tmp/project/.mcp.json",
    existed: false,
    changed: true,
    beforeText: "",
    afterText: "",
    diffText: "(no changes)",
  };
  return {
    previewImports: () => preview,
    previewStarterProject: () => preview,
    previewRepoPrompt: () => null,
    previewKnownServer: () => preview,
    adoptImports: async () => ({ added: [], path: "/tmp/project/.mcp.json" }),
    scaffoldProjectConfig: async () => ({ path: "/tmp/project/.mcp.json" }),
    addRepoPrompt: async () => ({ path: "/tmp/project/.mcp.json", serverName: "repoprompt" }),
    addKnownServer: async (preset) => ({
      path: "/tmp/project/.mcp.json",
      serverName: preset.name,
    }),
    openPath: async () => undefined,
    markSetupCompleted: noop,
    ...overrides,
  };
}

export function createServerCacheEntry(
  definition: ServerEntry,
  tools: readonly (string | ServerCacheEntry["tools"][number])[] = [],
  resources: ServerCacheEntry["resources"] = [],
): ServerCacheEntry {
  return {
    configHash: computeServerHash(definition),
    cachedAt: Date.now(),
    tools: tools.map((tool) =>
      typeof tool === "string"
        ? { name: tool, description: `Project ${tool}`, inputSchema: { type: "object" as const } }
        : tool,
    ),
    resources,
  };
}

export function withTempDirSync<T>(prefix: string, run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function withTempDir<T>(
  prefix: string,
  run: (dir: string) => T | Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function mouseEvent(
  input: Pick<TuiMouseEvent, "type"> & Partial<TuiMouseEvent>,
): TuiMouseEvent {
  return {
    button: "none",
    x: 5,
    y: 0,
    screenX: 5,
    screenY: input.y ?? 0,
    width: 82,
    height: 30,
    shift: false,
    alt: false,
    ctrl: false,
    ...input,
  };
}
