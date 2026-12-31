import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDirectToolExecutor } from "../../direct-tools.ts";
import { McpHostCommands } from "../../host-commands.ts";
import { resolveRawHostConfig } from "../../host-config-resolve.ts";
import type { McpAdapterHost } from "../../host-contract.ts";
import { HostPromptRegistry, stageHostReconcile } from "../../host-registered-servers.ts";
import { McpHostTools } from "../../host-tools.ts";
import {
  isLiteralBearerToken,
  isLiteralRecordKey,
  setLiteralSecretFields,
} from "../../literal-secrets.ts";
import { shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import type { McpRuntimeOwner } from "../../runtime-owner.ts";
import type { McpExtensionState } from "../../state.ts";
import type { McpConfig, PromptMetadata, ServerEntry } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import { createConnectedEntry } from "./host-runtime-hardening-harness.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("host tools, prompts, commands, and config transform hardening", () => {
  it("re-checks state identity, propagates cancellation, and clones context lazily in direct tool executor", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    const toolMeta = {
      serverName: "demo",
      originalName: "ping",
      prefixedName: "demo_ping",
      description: "ping",
    };

    const cancellingExec = createDirectToolExecutor(
      () => null,
      () => Promise.reject(new Error("session_restart")),
      toolMeta,
    );
    await expect(
      cancellingExec(
        "c1",
        {},
        undefined,
        undefined,
        host.runner.createToolContext("c1", undefined),
      ),
    ).rejects.toThrow("session_restart");

    const stateA = createTestState();
    const stateB = createTestState();
    const def: ServerEntry = { url: "https://demo.example.test/mcp" };
    const liveState = createTestState({ config: { mcpServers: { demo: def } } });
    onTestFinished(async () => {
      await Promise.all([
        stateA.owner.stop(),
        stateB.owner.stop(),
        liveState.owner.stop(),
        shutdownOAuth(stateA.oauthRuntime),
        shutdownOAuth(stateB.oauthRuntime),
        shutdownOAuth(liveState.oauthRuntime),
      ]);
    });

    let currentState: McpExtensionState | null = null;
    const replacedExec = createDirectToolExecutor(
      () => currentState,
      async () => {
        currentState = stateB;
        return stateA;
      },
      toolMeta,
    );
    await expect(
      replacedExec("c2", {}, undefined, undefined, host.runner.createToolContext("c2", undefined)),
    ).rejects.toThrow("MCP session replaced");

    const conn = createConnectedEntry(def);
    conn.tools = [{ name: "ping", inputSchema: { type: "object", properties: {} } }];
    liveState.manager.getAllConnections().set("demo", conn);
    vi.spyOn(liveState.manager, "getConnection").mockReturnValue(conn);

    const guardedRead = vi.fn<() => never>(() => {
      throw new Error("must not read guarded property");
    });
    const rawCtx = host.runner.createToolContext("c3", undefined);
    Object.defineProperty(rawCtx, "modelRegistry", {
      get: guardedRead,
      enumerable: true,
      configurable: true,
    });
    let receivedSignal: AbortSignal | undefined;
    let receivedDescriptor: PropertyDescriptor | undefined;
    const directExec = createDirectToolExecutor(
      () => liveState,
      () => null,
      toolMeta,
      {
        beforeExecute: async (_id, ctx) => {
          receivedSignal = ctx.signal;
          receivedDescriptor = Object.getOwnPropertyDescriptor(ctx, "modelRegistry");
        },
      },
    );
    const result = await directExec("c3", {}, undefined, undefined, rawCtx);
    expect(result.isError).toBeUndefined();
    expect(guardedRead).not.toHaveBeenCalled();
    expect(receivedDescriptor).toMatchObject({ get: guardedRead });
    expect(receivedSignal).toBeDefined();
  });

  it("fences inactive_duplicate and calls hydratePrint in McpHostTools proxy execution", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    let active = false;
    const hydratePrint = vi.fn<(ctx: ExtensionContext, signal?: AbortSignal) => Promise<void>>(
      async () => undefined,
    );
    const fakeHost: McpAdapterHost = {
      state: null,
      owner: null,
      initPromise: null,
      config: { mcpServers: {} },
      configPath: undefined,
      programmaticConfig: true,
      directToolsFrozen: false,
      syncToolSurface: () => undefined,
      isActiveHost: () => active,
      applyDirectToolConfigChanges: () => undefined,
      setServerDisabled: async () => ({ applied: false }),
      syncWorkingDirectory: async (ctx) => ctx,
      ensureCommandState: async () => null,
      getToolState: async () => ({
        content: [{ type: "text", text: "MCP not initialized" }],
        details: { error: "not_initialized" },
        isError: true,
      }),
    };

    const registered = new Map<string, ToolDefinition>();
    const registerSpy = vi.spyOn(host.api, "registerTool").mockImplementation((def) => {
      registered.set(def.name, def);
    });

    const hostTools = new McpHostTools(host.api, fakeHost, {}, hydratePrint);
    hostTools.syncGateways({ mcpServers: {} }, null, new Map());
    expect(registerSpy).toHaveBeenCalled();

    const mcpTool = requireValue(registered.get("mcp"));
    const toolCtx = host.runner.createToolContext("t1", undefined);
    const inactiveResult = await mcpTool.execute("t1", {}, undefined, undefined, toolCtx);
    expect(inactiveResult.isError).toBe(true);
    expect(inactiveResult.details).toEqual({ error: "inactive_duplicate" });
    expect(hydratePrint).not.toHaveBeenCalled();

    active = true;
    const activeResult = await mcpTool.execute(
      "t2",
      { action: "status" },
      undefined,
      undefined,
      toolCtx,
    );
    expect(hydratePrint).toHaveBeenCalledOnce();
    expect(activeResult.isError).toBe(true);
  });

  it("preserves prototype and guarded getters when stageHostReconcile overrides cwd", async () => {
    const dir = await makeTempDir("pi-mcp-stage-proto-");
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const config: McpConfig = {
      mcpServers: { docs: { url: "https://docs.example.test/mcp", toolPrefix: "none" } },
    };

    const getterSpy = vi.fn<() => never>(() => {
      throw new Error("guarded getter invoked");
    });
    const protoMarker = { protoMethod: () => "preserved" };
    const protoCtx: ExtensionContext = { ...host.context, cwd: join(dir, "other") };
    Reflect.setPrototypeOf(protoCtx, protoMarker);
    Object.defineProperty(protoCtx, "guarded", {
      get: getterSpy,
      enumerable: true,
      configurable: true,
    });
    let seenCtx: ExtensionContext | undefined;
    stageHostReconcile({
      agentDir: join(dir, "custom-agent"),
      pi: host.api,
      ctx: protoCtx,
      options: {
        config,
        transformConfig: (cfg, ctx) => {
          seenCtx = ctx;
          return cfg;
        },
      },
      sessionConfig: config,
      runtimeCwd: join(dir, "runtime"),
      cwdChanged: false,
      directToolsFrozen: false,
      previous: { config, configPath: undefined, cacheEnabled: true },
    });

    expect(getterSpy).not.toHaveBeenCalled();
    expect(Reflect.getPrototypeOf(requireValue(seenCtx))).toBe(protoMarker);
    expect(seenCtx?.cwd).toBe(join(dir, "runtime"));
  });

  it("fences stopped hydration and clears argument completions in HostPromptRegistry", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const def: ServerEntry = { url: "https://docs.example.test/mcp", toolPrefix: "none" };
    const config: McpConfig = { mcpServers: { docs: def } };
    const hydratedState = createTestState({ config });
    onTestFinished(() => shutdownOAuth(hydratedState.oauthRuntime));

    const registeredCommands = new Map<
      string,
      {
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      }
    >();
    vi.spyOn(host.api, "registerCommand").mockImplementation((name, cmd) => {
      registeredCommands.set(name, cmd);
    });

    let liveState: McpExtensionState | null = null;
    const registry = new HostPromptRegistry(
      host.api,
      () => liveState,
      async (ctx) => {
        liveState = hydratedState;
        await hydratedState.owner.stop("stopped right after hydration");
        return ctx;
      },
    );
    const promptMeta: PromptMetadata = {
      serverName: "docs",
      originalName: "summarize",
      commandName: "mcp__docs__summarize",
      description: "Summarize",
      arguments: [],
    };
    hydratedState.promptMetadata.set("docs", [promptMeta]);
    registry.syncFromState(
      config,
      {
        version: 2,
        servers: {
          docs: {
            configHash: computeServerHash(def),
            cachedAt: Date.now(),
            tools: [],
            resources: [],
            prompts: [{ name: "summarize", description: "Summarize" }],
          },
        },
      },
      false,
    );
    const registered = requireValue(registeredCommands.get("mcp__docs__summarize"));

    await expect(registered.handler("", host.commandContext)).rejects.toThrow(
      "stopped right after hydration",
    );
    registry.clear();
    expect(await registered.getArgumentCompletions?.("a")).toBeNull();
  });

  it("preserves literal-secret provenance in resolveRawHostConfig only for unchanged values", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());

    const originalEntry: ServerEntry = setLiteralSecretFields(
      {
        url: "https://api.example.test/mcp",
        bearerToken: "secret-token",
        headers: { "X-Keep": "keep-val", "X-Swap": "orig-val" },
        env: { KEEP_ENV: "env-keep", SWAP_ENV: "env-orig" },
      },
      { bearerToken: true, headers: ["X-Keep", "X-Swap"], env: ["KEEP_ENV", "SWAP_ENV"] },
    );
    const resolved = resolveRawHostConfig({
      pi: host.api,
      ctx: host.context,
      sessionConfig: { mcpServers: { api: originalEntry } },
      options: {
        transformConfig: (cfg) => {
          const entry = requireValue(cfg.mcpServers["api"]);
          entry.bearerToken = "${REPLACED_TOKEN}";
          if (entry.headers) {
            entry.headers["X-Swap"] = "${REPLACED_HEADER}";
          }
          if (entry.env) {
            entry.env["SWAP_ENV"] = "${REPLACED_ENV}";
          }
          return cfg;
        },
      },
    });
    const out = requireValue(resolved.config.mcpServers["api"]);
    expect(isLiteralBearerToken(out)).toBe(false);
    expect(isLiteralRecordKey(out.headers, "X-Keep")).toBe(true);
    expect(isLiteralRecordKey(out.headers, "X-Swap")).toBe(false);
    expect(isLiteralRecordKey(out.env, "KEEP_ENV")).toBe(true);
    expect(isLiteralRecordKey(out.env, "SWAP_ENV")).toBe(false);
  });

  it("uses Object.hasOwn for /mcp disable and aborts /mcp reconnect before reload if owner stops", async () => {
    const host = await createTestExtensionContext("builtin");
    onTestFinished(() => host.dispose());
    const hydratedState = createTestState({ config: { mcpServers: {} } });
    const reconnectState = createTestState({ config: { mcpServers: {} } });
    onTestFinished(async () => {
      await Promise.all([
        hydratedState.owner.stop(),
        reconnectState.owner.stop(),
        shutdownOAuth(hydratedState.oauthRuntime),
        shutdownOAuth(reconnectState.oauthRuntime),
      ]);
    });

    const registeredCommands = new Map<
      string,
      { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
    >();
    vi.spyOn(host.api, "registerCommand").mockImplementation((name, cmd) => {
      registeredCommands.set(name, cmd);
    });

    let currentOwner: McpRuntimeOwner | null = null;
    let currentState: McpExtensionState | null = null;
    const notifications: Array<{ message: string; level: string }> = [];
    const makeCommandHost = (
      ensureState: () => Promise<McpExtensionState>,
      consumePendingSkillReload?: () => boolean,
    ): McpAdapterHost => ({
      get state() {
        return currentState;
      },
      get owner() {
        return currentOwner;
      },
      initPromise: null,
      config: { mcpServers: {} },
      configPath: undefined,
      programmaticConfig: false,
      directToolsFrozen: false,
      syncToolSurface: () => undefined,
      applyDirectToolConfigChanges: () => undefined,
      setServerDisabled: async () => ({ applied: false }),
      syncWorkingDirectory: async (ctx) => ctx,
      ensureCommandState: ensureState,
      getToolState: async () => hydratedState,
      ...(consumePendingSkillReload ? { consumePendingSkillReload } : {}),
    });

    const cmdCtx: ExtensionCommandContext = {
      ...host.commandContext,
      hasUI: true,
      ui: {
        ...host.commandContext.ui,
        notify: (message, level = "info") => {
          notifications.push({ message, level });
        },
      },
    };

    new McpHostCommands(
      host.api,
      makeCommandHost(async () => {
        currentOwner = hydratedState.owner;
        currentState = hydratedState;
        return hydratedState;
      }),
    ).register();
    await requireValue(registeredCommands.get("mcp")).handler("disable toString", cmdCtx);
    expect(notifications).toContainEqual({
      message: 'Server "toString" not found in effective config',
      level: "error",
    });

    currentOwner = null;
    currentState = null;
    let stopPromise: Promise<void> | undefined;
    registeredCommands.clear();
    new McpHostCommands(
      host.api,
      makeCommandHost(
        async () => {
          currentOwner = reconnectState.owner;
          currentState = reconnectState;
          return reconnectState;
        },
        () => {
          stopPromise = reconnectState.owner.stop("stopped before reload");
          return true;
        },
      ),
    ).register();

    const reloadSpy = vi.fn<() => Promise<void>>(async () => undefined);
    await expect(
      requireValue(registeredCommands.get("mcp")).handler("reconnect", {
        ...cmdCtx,
        reload: reloadSpy,
      }),
    ).rejects.toThrow("stopped before reload");
    await stopPromise;
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});
