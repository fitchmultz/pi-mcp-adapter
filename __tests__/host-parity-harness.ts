import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, vi } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionError,
} from "@earendil-works/pi-coding-agent";
import { computeServerHash, saveMetadataCache, serializeTools } from "../metadata-cache.ts";
import type { ServerEntry } from "../config-types.ts";
import type { McpTool, ServerCacheEntry } from "../types.ts";
import type { UiServerHandle } from "../ui-server-contracts.ts";

export const FIXTURE_TOOLS_SERVER: string = resolve("__tests__/fixtures/tools-only-server.mjs");
export const FIXTURE_PROMPTS_SERVER: string = resolve("__tests__/fixtures/prompts-server.mjs");
export const FIXTURE_SEARCH_CATALOG_SERVER: string = resolve(
  "__tests__/fixtures/search-catalog-server.mjs",
);
export const SAVED_TOOL_OWNER_TYPE = "mcp-adapter:saved-tool-owners/v1";

export interface HostParityWorkspace {
  readonly root: string;
  readonly home: string;
  readonly agentDir: string;
  readonly project: string;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

export function readStartCount(logPath: string): number {
  if (!existsSync(logPath)) {
    return 0;
  }
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length;
}

export async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for host parity condition");
    }
    await delay(20);
  }
}

export function useHostParityWorkspace(): () => HostParityWorkspace {
  const originalCwd = process.cwd();
  const tempRoots: string[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  return () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-host-parity-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const project = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
    return { root, home, agentDir, project };
  };
}

type LoaderOptions = NonNullable<ConstructorParameters<typeof DefaultResourceLoader>[0]>;

export interface RealPiSessionOptions {
  readonly workspace: HostParityWorkspace;
  readonly extensionFactories?: LoaderOptions["extensionFactories"];
  readonly additionalExtensionPaths?: readonly string[];
  readonly noExtensions?: boolean;
  readonly noTools?: "builtin" | "all";
  readonly mode?: "tui" | "headless";
  readonly persistentSession?: boolean;
}

export interface RealPiSession {
  readonly session: AgentSession;
  readonly runnerErrors: ExtensionError[];
  readonly dispose: () => Promise<void>;
}

export async function createRealPiSession(options: RealPiSessionOptions): Promise<RealPiSession> {
  const { root, agentDir, project } = options.workspace;
  const mode = options.mode ?? "tui";
  if (mode === "tui") {
    initTheme();
  }
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: project,
    agentDir,
    settingsManager,
    ...(options.noExtensions === true ? { noExtensions: true } : {}),
    ...(options.extensionFactories !== undefined
      ? { extensionFactories: options.extensionFactories }
      : {}),
    ...(options.additionalExtensionPaths !== undefined
      ? { additionalExtensionPaths: [...options.additionalExtensionPaths] }
      : {}),
  });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
  });
  const { session } = await createAgentSession({
    cwd: project,
    agentDir,
    resourceLoader: loader,
    sessionManager:
      options.persistentSession === false
        ? SessionManager.inMemory(project)
        : SessionManager.create(project, join(root, "sessions")),
    settingsManager,
    modelRuntime,
    ...(options.noTools !== undefined ? { noTools: options.noTools } : {}),
  });
  const runnerErrors: ExtensionError[] = [];
  session.extensionRunner.onError((error) => {
    runnerErrors.push(error);
  });
  try {
    await session.bindExtensions(
      mode === "tui" ? { mode: "tui", uiContext: session.extensionRunner.getUIContext() } : {},
    );
  } catch (error) {
    await Promise.try(() => session.dispose());
    throw error;
  }
  return {
    session,
    runnerErrors,
    dispose: async () => {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        await Promise.try(() => session.dispose());
      }
    },
  };
}

export function createStubUiServer(
  serverName: string,
  close: UiServerHandle["close"] = vi.fn<UiServerHandle["close"]>(),
): UiServerHandle {
  const noop = () => {
    /* stub UI server method */
  };
  return {
    serverName,
    toolName: "noop",
    sessionToken: "tok",
    port: 0,
    url: "http://127.0.0.1:0/",
    close,
    sendToolInput: noop,
    sendToolResult: noop,
    sendResultPatch: noop,
    sendToolCancelled: noop,
    sendHostContext: noop,
    getSessionMessages: () => ({
      prompts: [],
      intents: [],
      notifications: [],
      contexts: [],
    }),
    takeModelContext: () => {
      return;
    },
    getStreamSummary: () => {
      return;
    },
  };
}

export type CachedToolSpec = string | { readonly name: string; readonly description?: string };

export interface CachedServerSpec {
  readonly definition: ServerEntry;
  readonly tools: readonly CachedToolSpec[];
  readonly cwd?: string;
  readonly cachedAt?: number;
  readonly authContextHash?: string;
  readonly includePrompts?: boolean;
}

function toMcpTool(spec: CachedToolSpec): McpTool {
  if (typeof spec === "string") {
    return { name: spec, inputSchema: { type: "object", properties: {} } };
  }
  return {
    name: spec.name,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    inputSchema: { type: "object", properties: {} },
  };
}

export function saveCachedCatalog(servers: Record<string, CachedServerSpec>): void {
  const entries = Object.entries(servers).map(([name, spec]): [string, ServerCacheEntry] => [
    name,
    {
      configHash: computeServerHash(spec.definition, spec.cwd),
      ...(spec.authContextHash !== undefined ? { authContextHash: spec.authContextHash } : {}),
      cachedAt: spec.cachedAt ?? Date.now(),
      tools: serializeTools(spec.tools.map(toMcpTool)),
      resources: [],
      ...(spec.includePrompts === false ? {} : { prompts: [] }),
    },
  ]);
  assert.equal(
    saveMetadataCache({
      version: 2,
      servers: Object.fromEntries(entries),
    }),
    "saved",
  );
}
