import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onTestFinished, vi } from "vitest";
import { reconcileSessionState } from "../../host-reconcile.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { computeServerHash, getMetadataCachePath } from "../../metadata-cache.ts";
import type { McpExtensionState } from "../../state.ts";
import type { McpConfig, ServerCacheEntry, ServerDefinition } from "../../types.ts";
import { MAX_CONCURRENT_SERVER_CONNECTS } from "../../utils.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";

export type ActivationFixture = Awaited<ReturnType<typeof createActivationFixture>>;
type TestExtensionHost = Awaited<ReturnType<typeof createTestExtensionContext>>;

export type DiscoverySession = TestExtensionHost & {
  readonly runtime: McpHostRuntime;
  readonly start: () => Promise<void>;
  readonly turn: () => ReturnType<TestExtensionHost["runner"]["emitBeforeAgentStart"]>;
  readonly discover: (toolName?: string) => ReturnType<TestExtensionHost["runner"]["emitToolCall"]>;
};

export interface CacheReplacementTracker {
  readonly count: () => number;
  readonly syncCount: () => number;
  readonly stop: () => void;
}

export function entry(
  definition: ServerDefinition,
  name: string,
  cachedAt: number,
): ServerCacheEntry {
  return {
    configHash: computeServerHash(definition),
    cachedAt,
    resources: [],
    instructions: `Instructions for ${name}.`,
    tools: ["pinned", "lookup", name].map((tool) => ({
      name: tool,
      description: `${tool} for ${name}`,
      inputSchema: { type: "object" },
    })),
  };
}

export async function openActivation(): Promise<ActivationFixture> {
  const host = await createActivationFixture();
  onTestFinished(() => host.dispose());
  return host;
}

export async function openSession(config: McpConfig): Promise<DiscoverySession> {
  const host = await createTestExtensionContext("builtin");
  vi.stubEnv("PI_CODING_AGENT_DIR", host.context.cwd);
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  onTestFinished(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await host.dispose();
  });
  return {
    ...host,
    runtime,
    start: async () => {
      await host.runner.emit({ type: "session_start", reason: "startup" });
    },
    turn: () =>
      host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "test" },
        { cwd: host.context.cwd },
      ),
    discover: (toolName = "tool_search") =>
      host.runner.emitToolCall({
        type: "tool_call",
        toolCallId: toolName === "tool_search" ? "discover" : toolName,
        toolName,
        input: {},
      }),
  };
}

export function installRuntime(
  host: ActivationFixture,
  config: McpConfig,
  beforeShutdown?: () => void,
): McpHostRuntime {
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  onTestFinished(async () => {
    beforeShutdown?.();
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  return runtime;
}

export function reconcileConfig(input: {
  readonly state: McpExtensionState;
  readonly ctx: ExtensionContext;
  readonly nextConfig: McpConfig;
  readonly cacheEnabled?: boolean;
}): ReturnType<typeof reconcileSessionState> {
  return reconcileSessionState({
    state: input.state,
    ctx: input.ctx,
    previousConfig: input.state.config,
    nextConfig: input.nextConfig,
    cwdChanged: false,
    cwd: input.ctx.cwd,
    cacheEnabled: input.cacheEnabled ?? false,
    envRaw: undefined,
    envDirectToolOverride: undefined,
    owner: input.state.owner,
    onSurfaceChanged: vi.fn<() => void>(),
  });
}

export function fillSlowServers(
  definition: ServerDefinition,
  overrides: Partial<ServerDefinition>,
  count = MAX_CONCURRENT_SERVER_CONNECTS,
  prefix = "slow",
): McpConfig["mcpServers"] {
  const servers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < count; index++) {
    servers[`${prefix}${index}`] = { ...definition, ...overrides };
  }
  return servers;
}

export function trackCacheReplacements(): CacheReplacementTracker {
  const cachePath = getMetadataCachePath();
  const originalRename = fsPromises.rename;
  const syncRename = vi.spyOn(fs, "renameSync");
  let stopped = false;
  let replacements = 0;
  fsPromises.rename = (from, to) => {
    if (!stopped && String(to) === cachePath) {
      replacements++;
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    fsPromises.rename = originalRename;
    syncRename.mockRestore();
    syncBuiltinESMExports();
  };
  onTestFinished(stop);
  return {
    count: () => replacements,
    syncCount: () => syncRename.mock.calls.filter(([, to]) => String(to) === cachePath).length,
    stop,
  };
}
