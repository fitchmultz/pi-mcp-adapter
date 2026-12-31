import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionError,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { McpHostRuntime } from "../host-runtime.ts";
import { lazyConnect } from "../init-status.ts";
import { computeServerHash, saveMetadataCache } from "../metadata-cache.ts";
import { disambiguateToolName, formatToolName } from "../tool-names.ts";
import type { McpConfig, ServerEntry } from "../config-types.ts";
import {
  fixtureProvider,
  fixtureStream,
  type FixtureModel,
} from "../scripts/native-compat/model.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  FIXTURE_SEARCH_CATALOG_SERVER,
  FIXTURE_TOOLS_SERVER,
  SAVED_TOOL_OWNER_TYPE,
  saveCachedCatalog,
  useHostParityWorkspace,
  writeJson,
  type HostParityWorkspace,
} from "./host-parity-harness.ts";

const SERVER = "saved-tools";
const COLLISION = "saved_tools";
const CALLED = "mcp__saved_tools__probe";
const UNCALLED = "mcp__saved_tools__advance";
const LONG_SERVER = `saved-${"long".repeat(14)}`;
const TRUNCATED = formatToolName("probe", LONG_SERVER, "mcp");

function recordDirectResult(manager: SessionManager, owner = SERVER): void {
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", name: CALLED, id: "direct-call", arguments: {} }],
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    stopReason: "toolUse",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 1,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "direct-call",
    toolName: CALLED,
    isError: false,
    content: [{ type: "text", text: "probe 0" }],
    details: { server: owner, tool: "probe", mcpResult: { content: [] } },
    timestamp: 2,
  });
}

function recordSavedOwner(manager: SessionManager): void {
  manager.appendCustomEntry(SAVED_TOOL_OWNER_TYPE, [{ name: UNCALLED, server: SERVER }]);
}

function withoutNativePendingTools<T extends object>(overrides: T): T {
  // The fixture overlays these fields on the host context, which may already have the method.
  return Object.defineProperty(overrides, "getPendingTools", {
    value: undefined,
    enumerable: true,
  });
}

interface WorkingSessionHandle {
  readonly api: ExtensionAPI;
  readonly session: AgentSession;
  readonly runtime: McpHostRuntime;
  readonly otherModel: FixtureModel;
  readonly connect: (target: string) => Promise<boolean>;
  readonly pending: { names: readonly string[]; native: boolean }[];
  readonly errors: ExtensionError[];
  readonly dispose: () => Promise<void>;
}

async function createWorkingSessionOpener(
  workspace: HostParityWorkspace,
  definition: ServerEntry,
  navigate: boolean,
): Promise<(workingSession?: string) => Promise<WorkingSessionHandle>> {
  const { agentDir, project } = workspace;
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const provider = fixtureProvider("http://127.0.0.1:1");
  const baseSpec = requireValue(provider.models?.[0]);
  modelRuntime.registerProvider("fixture", {
    ...provider,
    models: [baseSpec, { ...baseSpec, id: "fixture-other", name: "fixture-other" }],
  });
  const model = requireValue(modelRuntime.getModel("fixture", "fixture"));
  const otherModel = requireValue(modelRuntime.getModel("fixture", "fixture-other"));

  return async (workingSession?: string): Promise<WorkingSessionHandle> => {
    let api: ExtensionAPI | undefined;
    let runtime: McpHostRuntime | undefined;
    const pending: { names: readonly string[]; native: boolean }[] = [];
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        (pi) => {
          api = pi;
          pi.on(
            "before_agent_start",
            (
              _event,
              ctx: ExtensionContext & {
                getPendingTools?: () => readonly string[];
                getPendingMcpTools?: () => readonly string[];
              },
            ) => {
              pending.push({
                names: [...(ctx.getPendingTools?.() ?? ctx.getPendingMcpTools?.() ?? [])],
                native: ctx.getPendingTools !== undefined,
              });
            },
          );
          runtime = new McpHostRuntime(pi, {
            config: {
              mcpServers: navigate
                ? { [SERVER]: definition, [COLLISION]: definition }
                : { [SERVER]: { ...definition, toolPrefix: "server" } },
            },
          });
          runtime.install();
        },
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model,
      noTools: "builtin",
      ...(workingSession === undefined
        ? { sessionManager: SessionManager.inMemory(project) }
        : { workingSession }),
    });
    const errors: ExtensionError[] = [];
    await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
    session.agent.streamFunction = (currentModel) => fixtureStream(currentModel, undefined, "stop");
    return {
      api: requireValue(api),
      session,
      runtime: requireValue(runtime),
      otherModel,
      connect: async (target: string) => {
        const current = requireValue(runtime);
        await current.getToolState();
        return lazyConnect(requireValue(current.state), target);
      },
      pending,
      errors,
      dispose: async () => {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        await Promise.try(() => session.dispose());
      },
    };
  };
}

async function captureWorkingSession(
  host: AgentSession,
  snapshotPath: string,
  preJournal: boolean,
): Promise<void> {
  const native: Pick<AgentSession, "sessionManager"> & {
    acquireWorkingSession?: () => Promise<{
      state: { entries: SessionEntry[]; leafId: string | null };
      release: () => Promise<void>;
    }>;
  } = host;
  const hold = requireValue(await native.acquireWorkingSession?.());
  try {
    if (preJournal) {
      // Remove the final owner snapshot to recreate the journal produced by the old adapter.
      const entries = hold.state.entries.slice(0, -1);
      const snapshot = requireValue(hold.state.entries.at(-1));
      assert(
        snapshot.id === hold.state.leafId &&
          snapshot.type === "custom" &&
          snapshot.customType === SAVED_TOOL_OWNER_TYPE,
      );
      writeJson(snapshotPath, { ...hold.state, entries, leafId: snapshot.parentId });
    } else {
      writeJson(snapshotPath, hold.state);
    }
  } finally {
    await hold.release();
  }
}

interface LookalikeCase {
  readonly scenario: string;
  readonly mode: "journal" | "declared";
  readonly disabled?: boolean;
  readonly navigate?: boolean;
  readonly ambiguous?: boolean;
}

function resolveLookalikeCase(
  test: LookalikeCase,
  project: string,
): {
  readonly disabled: boolean;
  readonly navigate: boolean;
  readonly competingServer: string;
  readonly competingDefinition: ServerEntry;
  readonly name: string;
  readonly cachedToolName: string;
  readonly otherName: string;
  readonly skipConnect: boolean;
  readonly config: McpConfig;
} {
  const disabled = test.disabled === true;
  const navigate = test.navigate === true;
  const ambiguous = test.ambiguous === true;
  const definition: ServerEntry = {
    command: process.execPath,
    args: [FIXTURE_TOOLS_SERVER],
    cwd: project,
  };
  const isDeclaredServerPrefix = test.mode === "declared" && !ambiguous;
  const competingServer = isDeclaredServerPrefix ? "other" : COLLISION;
  const competingDefinition: ServerEntry = isDeclaredServerPrefix
    ? { ...definition, toolPrefix: "none" }
    : definition;
  const name = formatToolName("noop", SERVER, isDeclaredServerPrefix ? "server" : "mcp");
  const cachedToolName = isDeclaredServerPrefix ? name : "noop";
  const otherName = disambiguateToolName(name, `${competingServer}\0${cachedToolName}`);
  const skipConnect = test.mode === "journal" ? disabled : ambiguous;
  const declaredPrefix = ambiguous ? "mcp" : "server";
  return {
    disabled,
    navigate,
    competingServer,
    competingDefinition,
    name,
    cachedToolName,
    otherName,
    skipConnect,
    config: {
      settings: {
        ...(navigate ? { freezeDirectTools: true } : {}),
        ...(test.mode === "declared" ? { toolPrefix: declaredPrefix } : {}),
      },
      mcpServers: {
        [SERVER]: disabled ? { ...definition, disabled: true } : definition,
        [competingServer]: competingDefinition,
      },
    },
  };
}

describe("saved MCP tool recovery", () => {
  const createWorkspace = useHostParityWorkspace();

  it.each<{
    scenario: string;
    pending: string[];
    target?: string;
    other?: "enabled" | "disabled";
    disabledOwner?: boolean;
    branch?: (manager: SessionManager) => void;
    oldCache?: boolean;
    legacyContext?: boolean;
    skipConnect?: boolean;
    repeatPrompt?: boolean;
  }>([
    {
      scenario: "cold legacy tools, called and uncalled",
      pending: [CALLED, UNCALLED],
      legacyContext: true,
      branch: recordDirectResult,
    },
    { scenario: "a disabled colliding server", pending: [UNCALLED], other: "disabled" },
    {
      scenario: "a disabled saved owner with an enabled colliding server",
      pending: [UNCALLED],
      other: "enabled",
      disabledOwner: true,
      branch: recordSavedOwner,
      skipConnect: true,
    },
    {
      scenario: "a saved owner with a colliding prefix and changed args",
      pending: [UNCALLED],
      other: "enabled",
      branch: recordSavedOwner,
      oldCache: true,
    },
    {
      scenario: "an ambiguous prefix with no owner",
      pending: [UNCALLED],
      other: "enabled",
      skipConnect: true,
    },
    {
      scenario: "a later tool declaration invalidating the old owner",
      pending: [UNCALLED],
      other: "enabled",
      skipConnect: true,
      branch: (manager) => {
        recordSavedOwner(manager);
        manager.appendMessage({
          role: "system",
          content: "",
          timestamp: 3,
          toolsAdded: [{ name: UNCALLED, description: "Advance", parameters: { type: "object" } }],
        });
      },
    },
    {
      scenario: "a saved tool omitted from the host's pending loadout",
      pending: [],
      branch: recordSavedOwner,
      skipConnect: true,
    },
    {
      scenario: "a third-party tool that stays pending across prompts",
      pending: ["third_party_tool"],
      skipConnect: true,
      repeatPrompt: true,
    },
    { scenario: "a provider-truncated name", pending: [TRUNCATED], target: LONG_SERVER },
    {
      scenario: "explicitly deselected tools",
      pending: [],
      skipConnect: true,
      branch: (manager) => {
        recordSavedOwner(manager);
        manager.appendMessage({
          role: "system",
          content: "",
          timestamp: 3,
          toolsRemoved: [{ name: UNCALLED }],
        });
      },
    },
  ])("handles $scenario before the prompt", async (test) => {
    const { root, project } = createWorkspace();
    const host = await createLifecycleHost();
    const definition: ServerEntry = {
      command: process.execPath,
      args: [FIXTURE_SEARCH_CATALOG_SERVER, join(root, "phase"), join(root, "calls")],
    };
    const target = test.target ?? SERVER;
    const runtime = new McpHostRuntime(host.api, {
      config: {
        mcpServers: {
          [target]: test.disabledOwner === true ? { ...definition, disabled: true } : definition,
          unrelated: definition,
          ...(test.other !== undefined
            ? { [COLLISION]: { ...definition, disabled: test.other === "disabled" } }
            : {}),
        },
      },
    });
    runtime.install();

    const manager = SessionManager.inMemory(project);
    test.branch?.(manager);
    if (test.oldCache === true) {
      assert.equal(
        saveMetadataCache(
          {
            version: 1,
            servers: {
              [SERVER]: {
                configHash: computeServerHash({ ...definition, args: ["old-args"] }),
                cachedAt: Date.now(),
                tools: [{ name: "advance", inputSchema: { type: "object" } }],
                resources: [],
              },
            },
          },
          true,
        ),
        "saved",
      );
    }

    try {
      // Official Pi runs the same event; supply the Fitch Pi context method here.
      const branchContext = { cwd: project, sessionManager: manager };
      const context =
        test.legacyContext === true
          ? withoutNativePendingTools({
              ...branchContext,
              getPendingMcpTools: () => test.pending,
            })
          : { ...branchContext, getPendingTools: () => test.pending };
      await host.handlers.get("session_start")({}, context);
      expect(runtime.state).toBeNull();
      expect(runtime.initPromise).toBeNull();
      const select = () =>
        host.api
          .getAllTools()
          .map(({ name }) => name)
          .filter((name) => test.pending.includes(name));
      expect(select()).toEqual([]);
      const branch = vi.spyOn(manager, "getBranch");

      await host.handlers.emitBeforeAgentStart(context);
      expect(host.errors).toEqual([]);
      expect(runtime.state === null).toBe(test.skipConnect === true);
      expect([...(runtime.state?.manager.getAllConnections().keys() ?? [])]).toEqual(
        test.skipConnect === true ? [] : [target],
      );
      expect(select().sort()).toEqual(test.skipConnect === true ? [] : [...test.pending].sort());
      if (test.pending.length === 0 || test.repeatPrompt === true) {
        await host.handlers.emitBeforeAgentStart(context);
      }
      expect(branch).toHaveBeenCalledTimes(1);
    } finally {
      await host.dispose();
    }
  });

  it.each<LookalikeCase>([
    { scenario: "a cold owner at startup", mode: "journal", disabled: false, navigate: false },
    { scenario: "a disabled owner at startup", mode: "journal", disabled: true, navigate: false },
    {
      scenario: "a cold owner after tree navigation with frozen direct tools",
      mode: "journal",
      disabled: false,
      navigate: true,
    },
    {
      scenario: "a disabled owner after tree navigation with frozen direct tools",
      mode: "journal",
      disabled: true,
      navigate: true,
    },
    {
      scenario: "a declared-only pre-journal server-prefixed tool",
      mode: "declared",
      ambiguous: false,
    },
    {
      scenario: "a declared-only pre-journal ambiguous tool",
      mode: "declared",
      ambiguous: true,
    },
  ])("keeps a cached lookalike off the saved name for $scenario", async (test) => {
    const { project } = createWorkspace();
    const host = await createLifecycleHost();
    const resolved = resolveLookalikeCase(test, project);
    const { name, otherName, navigate, disabled, skipConnect, competingServer } = resolved;
    const runtime = new McpHostRuntime(host.api, { config: resolved.config });
    runtime.install();

    const manager = SessionManager.inMemory(project);
    let forkPoint = "";
    let savedLeaf = "";
    if (test.mode === "journal") {
      forkPoint = manager.appendCustomEntry("fork-point");
      savedLeaf = manager.appendCustomEntry(SAVED_TOOL_OWNER_TYPE, [{ name, server: SERVER }]);
      if (navigate) {
        manager.branch(forkPoint);
      }
    } else {
      manager.appendMessage({
        role: "system",
        content: "",
        timestamp: 1,
        toolsAdded: [{ name, description: "Saved tool", parameters: { type: "object" } }],
      });
    }
    saveCachedCatalog({
      [competingServer]: {
        definition: resolved.competingDefinition,
        tools: [resolved.cachedToolName],
      },
    });

    const context =
      test.mode === "declared"
        ? withoutNativePendingTools({ cwd: project, sessionManager: manager })
        : {
            cwd: project,
            sessionManager: manager,
            getPendingTools: () => (navigate || disabled ? [] : [name]),
          };
    const visibleNames = () =>
      host.api
        .getAllTools()
        .filter(({ exposure }) => exposure !== "hidden")
        .map((tool) => tool.name);
    try {
      await host.handlers.get("session_start")({}, context);
      expect(visibleNames().filter((tool) => tool === name || tool === otherName)).toEqual([
        navigate ? name : otherName,
      ]);
      if (navigate) {
        host.api.setActiveTools([...host.api.getActiveTools(), name]);
        manager.branch(savedLeaf);
        await host.runner.emit({
          type: "session_tree",
          oldLeafId: forkPoint,
          newLeafId: savedLeaf,
        });
      }
      await host.handlers.emitBeforeAgentStart(context);
      expect(host.errors).toEqual([]);
      expect(runtime.state === null).toBe(skipConnect);
      expect([...(runtime.state?.manager.getAllConnections().keys() ?? [])]).toEqual(
        skipConnect ? [] : [SERVER],
      );
      expect(visibleNames().includes(name)).toBe(!skipConnect);
      expect(visibleNames()).toContain(otherName);
      const calls: Array<readonly [string, string]> = [];
      if (test.mode === "journal") {
        calls.push([otherName, competingServer]);
      }
      if (!skipConnect) {
        calls.push([name, SERVER]);
      }
      for (const [tool, owner] of calls) {
        expect((await host.tool(tool).execute("owner-check", {})).details).toMatchObject({
          server: owner,
        });
      }
    } finally {
      await host.dispose();
    }
  });

  it("rescans branch reservations when a tool is declared after an unrelated pending prompt", async () => {
    const { project } = createWorkspace();
    const host = await createLifecycleHost();
    const definition: ServerEntry = {
      command: process.execPath,
      args: [FIXTURE_TOOLS_SERVER],
      cwd: project,
    };
    const competingServer = `${SERVER}_competing`;
    const name = formatToolName("noop", SERVER, "server");
    const competingName = disambiguateToolName(name, `${competingServer}\0${name}`);
    const competingDefinition: ServerEntry = { ...definition, toolPrefix: "none" };
    const runtime = new McpHostRuntime(host.api, {
      config: {
        settings: { toolPrefix: "server" },
        mcpServers: { [SERVER]: definition, [competingServer]: competingDefinition },
      },
    });
    runtime.install();
    const manager = SessionManager.inMemory(project);
    saveCachedCatalog({ [SERVER]: { definition, tools: ["noop"] } });
    const context = {
      cwd: project,
      sessionManager: manager,
      getPendingTools: () => ["third_party_tool"],
    };
    try {
      await host.handlers.get("session_start")({}, context);
      const branch = vi.spyOn(manager, "getBranch");
      await host.handlers.emitBeforeAgentStart(context);
      expect(branch).toHaveBeenCalledTimes(1);

      // Ordinary turns do not force a full branch rescan for an unrelated pending tool.
      manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
      await host.handlers.emitBeforeAgentStart(context);
      expect(branch).toHaveBeenCalledTimes(1);

      // A later tool declaration invalidates the cached branch so colliding catalogs keep its owner.
      manager.appendMessage({
        role: "system",
        content: "",
        timestamp: 2,
        toolsAdded: [{ name, description: "Declared later", parameters: { type: "object" } }],
      });
      await host.handlers.emitBeforeAgentStart(context);
      expect(branch).toHaveBeenCalledTimes(2);

      saveCachedCatalog({
        [SERVER]: { definition, tools: ["noop"] },
        [competingServer]: { definition: competingDefinition, tools: [name] },
      });
      runtime.syncToolSurface();
      const exposures = new Map(host.api.getAllTools().map((tool) => [tool.name, tool.exposure]));
      expect(exposures.get(name)).toBe("deferred");
      expect(exposures.get(competingName)).toBe("deferred");
    } finally {
      await host.dispose();
    }
  });

  it.runIf("acquireWorkingSession" in AgentSession.prototype).each<{
    scenario: string;
    navigate: boolean;
    preJournal?: boolean;
    lookalike?: "active" | "hidden";
  }>([
    { scenario: "restores a server-prefixed tool without its cache", navigate: false },
    {
      scenario: "restores a pre-journal server-prefixed tool without its cache",
      navigate: false,
      preJournal: true,
    },
    { scenario: "restores a collision-resolved name on tree navigation", navigate: true },
    {
      scenario: "restores a branch tool while its cached lookalike is active",
      navigate: true,
      lookalike: "active",
    },
    {
      scenario: "restores a branch tool after a model change hides its cached lookalike",
      navigate: true,
      lookalike: "hidden",
    },
  ])("$scenario", async ({ navigate, preJournal, lookalike }) => {
    const workspace = createWorkspace();
    const { root, agentDir, project } = workspace;
    const definition: ServerEntry = {
      command: process.execPath,
      args: [FIXTURE_TOOLS_SERVER],
      cwd: project,
    };
    const cachePath = join(agentDir, "fitch-mcp-adapter", "mcp-cache.json");
    const snapshotPath = join(root, "working-session.json");
    const open = await createWorkingSessionOpener(workspace, definition, navigate);
    const base = formatToolName("noop", SERVER, navigate ? "mcp" : "server");
    const name = navigate ? disambiguateToolName(base, `${SERVER}\0noop`) : base;

    const initial = await open();
    let savedLeaf: string;
    let baseLeaf: string | undefined;
    try {
      const forkPoint = initial.session.sessionManager.appendCustomEntry("fork-point");
      expect(await initial.connect(SERVER)).toBe(true);
      if (navigate) {
        initial.session.setActiveToolsByName([base]);
        await initial.session.prompt("Record the natural name before the collision.");
        await captureWorkingSession(initial.session, snapshotPath, preJournal === true);
        baseLeaf = requireValue(initial.session.sessionManager.getLeafId());
        await initial.session.navigateTree(forkPoint);
        await initial.connect(COLLISION);
      }
      initial.session.setActiveToolsByName([name]);
      if (!navigate && preJournal !== true) {
        await captureWorkingSession(initial.session, snapshotPath, false);
      }
      await initial.session.prompt("Record the selected tool.");
      expect(initial.session.getActiveToolNames()).toContain(name);
      await captureWorkingSession(initial.session, snapshotPath, preJournal === true);
      savedLeaf = requireValue(initial.session.sessionManager.getLeafId());
      if (navigate) {
        await initial.session.navigateTree(forkPoint);
        initial.session.setActiveToolsByName([]);
        await captureWorkingSession(initial.session, snapshotPath, preJournal === true);
      }
      expect(initial.errors).toEqual([]);
    } finally {
      await initial.dispose();
    }

    rmSync(cachePath, { force: true });
    if (lookalike !== undefined) {
      saveCachedCatalog({ [COLLISION]: { definition, tools: ["noop"] } });
    }

    const restored = await open(snapshotPath);
    try {
      expect(restored.runtime.state).toBeNull();
      if (lookalike !== undefined) {
        await assertLookalikeRecovery(
          restored,
          base,
          requireValue(baseLeaf),
          lookalike === "hidden",
        );
      } else {
        await assertPendingRecovery({
          restored,
          base,
          name,
          savedLeaf,
          baseLeaf,
          navigate,
          preJournal: preJournal === true,
        });
      }
    } finally {
      await restored.dispose();
    }
  });
});

async function assertLookalikeRecovery(
  restored: WorkingSessionHandle,
  base: string,
  baseLeaf: string,
  changeModel: boolean,
): Promise<void> {
  const exposure = () =>
    restored.session.getAllTools().find((tool) => tool.name === base)?.exposure;
  expect(exposure()).toBe("deferred");
  await restored.session.navigateTree(baseLeaf);
  expect(restored.session.getActiveToolNames()).toContain(base);
  expect(restored.runtime.state).toBeNull();
  if (changeModel) {
    await restored.session.setModel(restored.otherModel);
  }
  expect(exposure()).toBe(changeModel ? "hidden" : "deferred");
  expect(restored.session.getActiveToolNames().includes(base)).toBe(!changeModel);
  await restored.session.prompt("Restore the selected tool.");
  expect(restored.pending.map(({ names }) => names)).toEqual([[]]);
  expect(restored.errors).toEqual([]);
  const live = requireValue(restored.runtime.state);
  expect(live.manager.getConnection(SERVER)?.status).toBe("connected");
  expect(live.manager.getConnection(COLLISION)).toBeUndefined();
  expect(restored.session.getActiveToolNames()).toContain(base);
}

async function assertPendingRecovery(input: {
  readonly restored: WorkingSessionHandle;
  readonly base: string;
  readonly name: string;
  readonly savedLeaf: string;
  readonly baseLeaf: string | undefined;
  readonly navigate: boolean;
  readonly preJournal: boolean;
}): Promise<void> {
  const { restored, base, name, savedLeaf, baseLeaf, navigate, preJournal } = input;
  const setActiveTools = vi.spyOn(restored.api, "setActiveTools");
  if (navigate) {
    await restored.connect(SERVER);
    await restored.session.navigateTree(savedLeaf);
  }
  const branch = restored.session.sessionManager.getBranch();
  expect(
    branch.some((entry) => entry.type === "custom" && entry.customType === SAVED_TOOL_OWNER_TYPE),
  ).toBe(!preJournal);
  expect(
    branch.some(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "system" &&
        entry.message.toolsAdded?.some((tool) => tool.name === name) === true,
    ),
  ).toBe(true);
  const registered = restored.session.getAllTools().map((tool) => tool.name);
  expect(registered.includes(base)).toBe(navigate);
  expect(registered).not.toContain(name);
  await restored.session.prompt("Restore the selected tool.");
  const native = requireValue(restored.pending[0]).native;
  const initialPending = native || navigate ? [name] : [];
  expect(restored.pending.map(({ names }) => names)).toEqual([initialPending]);
  expect(restored.errors).toEqual([]);
  const live = requireValue(restored.runtime.state);
  expect(live.manager.getConnection(SERVER)?.status).toBe("connected");
  expect(live.manager.getConnection(COLLISION)).toBeUndefined();
  expect(restored.session.getActiveToolNames()).toContain(name);
  expect(restored.session.getAllTools().find((tool) => tool.name === base)?.exposure).toBe(
    navigate ? "hidden" : "deferred",
  );
  let earlierBranchTool: { exposure: string | undefined; active: boolean } | undefined;
  if (baseLeaf !== undefined) {
    await restored.session.navigateTree(baseLeaf);
    earlierBranchTool = {
      exposure: restored.session.getAllTools().find((tool) => tool.name === base)?.exposure,
      active: restored.session.getActiveToolNames().includes(base),
    };
    await restored.session.prompt("Restore the natural name on the earlier branch.");
  }
  expect(earlierBranchTool).toEqual(navigate ? { exposure: "hidden", active: false } : undefined);
  const secondPending = native ? [base] : [];
  expect(restored.pending.map(({ names }) => names)).toEqual(
    navigate ? [initialPending, secondPending] : [initialPending],
  );
  const manuallySelected = setActiveTools.mock.calls.flatMap(([tools]) => tools);
  expect(manuallySelected).not.toContain(name);
  expect(manuallySelected.includes(base)).toBe(navigate && !native);
  expect(
    restored.session.getActiveToolNames().filter((tool) => tool === base || tool === name),
  ).toEqual([base]);
  expect(restored.errors).toEqual([]);
}
