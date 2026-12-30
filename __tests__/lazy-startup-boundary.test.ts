import { execFile as execFileCallback } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type * as Config from "../config.ts";
import type * as HostLiveToggle from "../host-live-toggle.ts";
import type * as Init from "../init-catalog.ts";
import type * as HostCatalog from "../host-catalog.ts";

import { createTestState } from "./test-state.ts";
import { createLifecycleHost } from "./fixtures/extension-lifecycle.ts";

const probeSchema = z.object({
  loaded: z.array(z.string()),
  flags: z.array(z.string()),
  commands: z.array(z.string()),
  tools: z.array(z.string()),
  requiredParams: z.array(z.string()),
  prepared: z.unknown(),
  hasFallbackRenderCall: z.boolean(),
  hasFallbackRenderResult: z.boolean(),
  events: z.array(z.string()),
});

const execFile = promisify(execFileCallback);

const FORBIDDEN_PACKAGES = [
  "@modelcontextprotocol/client",
  "minisearch",
  "zod",
  "open",
  "@napi-rs/keyring",
  "smol-toml",
  "strip-json-comments",
];

const FORBIDDEN_LOCAL_FILES = [
  "dist/runtime-owner.js",
  "dist/mcp-oauth-runtime.js",
  "dist/host-tools.js",
  "dist/tool-loader.js",
  "dist/host-registered-servers.js",
  "dist/host-live-toggle.js",
  "dist/host-state-cleanup.js",
  "dist/init.js",
  "dist/metadata-cache.js",
  "dist/commands.js",
  "dist/host-gateway.js",
  "dist/config.js",
];

function extractNodePackageName(url: string): string | undefined {
  const marker = "/node_modules/";
  const idx = url.lastIndexOf(marker);
  if (idx === -1) {
    return undefined;
  }
  const rest = url.slice(idx + marker.length);
  const parts = rest.split("/");
  if (parts[0]?.startsWith("@") === true && parts[1] !== undefined) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

describe("lazy startup boundary (M4)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("../host-catalog.ts", async (original) => {
      const catalog = await original<typeof HostCatalog>();
      return {
        ...catalog,
        startupMode: (...args: Parameters<typeof HostCatalog.startupMode>) => ({
          ...catalog.startupMode(...args),
          deferred: false,
        }),
      };
    });
  });

  afterEach(() => {
    vi.doUnmock("../host-catalog.ts");
    vi.doUnmock("../host-gateway.ts");
    vi.doUnmock("../host-live-toggle.ts");
    vi.doUnmock("../init-catalog.ts");
    vi.doUnmock("../config.ts");
    vi.restoreAllMocks();
  });

  it("defers heavy runtime modules across dist/index.js import and install() while registering synchronous Pi surfaces", async () => {
    const distEntry = resolve("dist/index.js");
    const probeScript = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        load(url, context, next) {
          const result = next(url, context);
          loaded.push(url);
          return result;
        },
      });
      const flags = [];
      const commands = [];
      const tools = [];
      const renderers = [];
      const events = [];
      const mockPi = {
        registerFlag: (name, opts) => flags.push({ name, opts }),
        registerCommand: (name, def) => commands.push({ name, def }),
        registerTool: (def) => tools.push(def),
        registerToolRenderer: (fn) => renderers.push(fn),
        on: (name, handler) => events.push({ name, handler }),
        events: { on: () => {}, emit: () => {} },
      };
      const mod = await import(${JSON.stringify(distEntry)});
      mod.createMcpAdapter()(mockPi);
      const mcpTool = tools.find((tool) => tool.name === "mcp");
      const prepared = mcpTool?.prepareArguments?.({ action: "call", tool: "demo_ping", args: '{"ok":true}' });
      const resolvedFallback = renderers[0]?.("mcp__demo__ping", () => undefined);
      console.log(JSON.stringify({
        loaded,
        flags: flags.map((entry) => entry.name),
        commands: commands.map((entry) => entry.name),
        tools: tools.map((entry) => entry.name),
        requiredParams: mcpTool?.parameters?.required ?? [],
        prepared,
        hasFallbackRenderCall: typeof resolvedFallback?.renderCall === "function",
        hasFallbackRenderResult: typeof resolvedFallback?.renderResult === "function",
        events: events.map((entry) => entry.name),
      }));
    `;

    const { stdout } = await execFile(
      process.execPath,
      ["--input-type=module", "-e", probeScript],
      {
        cwd: process.cwd(),
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    const result = probeSchema.parse(JSON.parse(stdout));

    const loadedPackages = new Set(
      result.loaded
        .map((url) => extractNodePackageName(url))
        .filter((name): name is string => name !== undefined),
    );
    for (const pkg of FORBIDDEN_PACKAGES) {
      expect(loadedPackages.has(pkg), `unexpected eager npm package ${pkg}`).toBe(false);
    }
    const loadedSet = new Set(result.loaded);
    for (const relPath of FORBIDDEN_LOCAL_FILES) {
      const targetUrl = pathToFileURL(resolve(relPath)).href;
      expect(loadedSet.has(targetUrl), `unexpected eager load of ${relPath}`).toBe(false);
    }

    expect(result.flags).toEqual(["mcp-config"]);
    expect(result.commands).toEqual(["mcp", "mcp-auth"]);
    expect(result.tools).toEqual(["mcp"]);
    expect(result.requiredParams).toContain("action");
    expect(result.prepared).toEqual({
      action: "call",
      tool: "demo_ping",
      args: { ok: true },
    });
    expect(result.hasFallbackRenderCall).toBe(true);
    expect(result.hasFallbackRenderResult).toBe(true);
    expect(result.events).toEqual(
      expect.arrayContaining([
        "session_start",
        "resources_discover",
        "session_tree",
        "model_select",
        "before_agent_start",
        "mcp_servers_change",
        "working_session_save",
        "tool_result",
        "session_shutdown",
      ]),
    );
  }, 15_000);

  it("defers revision pinning until after startup settles", async () => {
    vi.doUnmock("../host-catalog.ts");
    const gatewayGate = Promise.withResolvers<undefined>();
    const loaded = vi.fn<(name: string) => void>();
    const modules = [
      "../host-gateway.ts",
      "../commands.ts",
      "../host-reconcile.ts",
      "../prompt-tools.ts",
      "../prompts.ts",
      "../mcp-skills-reload.ts",
      "../init-catalog.ts",
      "../mcp-skills-store.ts",
      "../host-state-cleanup.ts",
      "../mcp-oauth-runtime.ts",
    ];
    for (const path of modules) {
      vi.doMock(path, async (original) => {
        loaded(path);
        if (path === "../host-gateway.ts") {
          await gatewayGate.promise;
        }
        return original();
      });
    }
    const { createMcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      createMcpAdapter({ config: { mcpServers: {} } })(host.api);
      await host.handlers.get("session_start")({}, { cwd: "/workspace" });
      expect(loaded).not.toHaveBeenCalled();
      await expect
        .poll(() => loaded.mock.calls.flat(), { timeout: 4000 })
        .toEqual(expect.arrayContaining(modules));
    } finally {
      gatewayGate.resolve(undefined);
      await import("../host-gateway.ts");
      await host.dispose();
      for (const path of modules) {
        vi.doUnmock(path);
      }
    }
  });

  it("blocks before_agent_start on an in-flight session_start dynamic-import initialization without duplicate startup", async () => {
    const importGate = Promise.withResolvers<undefined>();
    const state = createTestState();
    state.config = { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } };
    state.owner.addCleanup(() => state.lifecycle.gracefulShutdown());

    const initializeMcp = vi.fn<typeof Init.initializeMcp>().mockResolvedValue(state);
    const updateStatusBar = vi.fn<typeof Init.updateStatusBar>();
    const flushMetadataCache = vi.fn<typeof Init.flushMetadataCache>();

    vi.doMock("../init-catalog.ts", async (importOriginal) => {
      await importGate.promise;
      const actual = await importOriginal<typeof Init>();
      return {
        ...actual,
        initializeMcp,
        updateStatusBar,
        flushMetadataCache,
        notifyToolMetadataUpdated: vi.fn<typeof Init.notifyToolMetadataUpdated>(),
      };
    });
    vi.doMock("../config.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof Config>();
      return {
        ...actual,
        loadMcpConfig: () => ({ mcpServers: { docs: { url: "https://docs.example.test/mcp" } } }),
      };
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      mcpAdapter(host.api);

      let startSettled = false;
      const startPromise = (async () => {
        await host.handlers.get("session_start")({}, { cwd: "/workspace/initial" });
        startSettled = true;
      })();

      await nextTurn();
      expect(startSettled).toBe(false);
      expect(initializeMcp).not.toHaveBeenCalled();

      let beforeSettled = false;
      const beforePromise = (async () => {
        const result = await host.handlers.emitBeforeAgentStart({ cwd: "/workspace/initial" });
        beforeSettled = true;
        return result;
      })();

      await nextTurn();
      expect(beforeSettled).toBe(false);
      expect(initializeMcp).not.toHaveBeenCalled();

      importGate.resolve(undefined);
      await startPromise;
      const beforeResult = await beforePromise;

      expect(startSettled).toBe(true);
      expect(beforeSettled).toBe(true);
      expect(initializeMcp).toHaveBeenCalledTimes(1);
      expect(beforeResult.systemPromptOptions.sections["mcp_servers"]).toContain("docs");
    } finally {
      importGate.resolve(undefined);
      await host.dispose();
    }
  });

  it("handles pre-session_start /mcp, /mcp-auth, and mcp tool calls safely", async () => {
    const { default: mcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      mcpAdapter(host.api);

      const notify = vi.fn<(message: string, level?: string) => void>();
      const commandContext: Partial<ExtensionCommandContext> = {
        hasUI: true,
        ui: { ...host.runner.getUIContext(), notify },
      };

      const mcpCommand = host.command("mcp");
      expect(await mcpCommand.getArgumentCompletions("STTS")).toEqual([
        { value: "status", label: "status", description: "Show server status" },
      ]);
      expect(await mcpCommand.getArgumentCompletions("reconnect ")).toBeNull();
      expect(await host.command("mcp-auth").getArgumentCompletions("")).toBeNull();

      await mcpCommand.handler("status", commandContext);
      expect(notify).toHaveBeenCalledWith("MCP not initialized", "error");

      notify.mockClear();
      await host.command("mcp-auth").handler("github", commandContext);
      expect(notify).toHaveBeenCalledWith("MCP not initialized", "error");

      const toolResult = await host.tool("mcp").execute("call-before-start", { action: "status" });
      expect(toolResult.details).toMatchObject({ error: "not_initialized" });
      expect(toolResult.isError).toBe(true);
    } finally {
      await host.dispose();
    }
  });

  it("awaits in-flight session_start bootstrap before handling /mcp command", async () => {
    const importGate = Promise.withResolvers<undefined>();
    const state = createTestState();
    state.config = { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } };
    state.owner.addCleanup(() => state.lifecycle.gracefulShutdown());

    vi.doMock("../init-catalog.ts", async (importOriginal) => {
      await importGate.promise;
      const actual = await importOriginal<typeof Init>();
      return {
        ...actual,
        initializeMcp: vi.fn<typeof Init.initializeMcp>().mockResolvedValue(state),
        updateStatusBar: vi.fn<typeof Init.updateStatusBar>(),
        flushMetadataCache: vi.fn<typeof Init.flushMetadataCache>(),
        notifyToolMetadataUpdated: vi.fn<typeof Init.notifyToolMetadataUpdated>(),
      };
    });
    vi.doMock("../config.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof Config>();
      return {
        ...actual,
        loadMcpConfig: () => ({ mcpServers: { docs: { url: "https://docs.example.test/mcp" } } }),
      };
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      mcpAdapter(host.api);
      const notify = vi.fn<(message: string, level?: string) => void>();
      const startPromise = host.handlers.get("session_start")({}, { cwd: "/workspace/cmd" });

      await nextTurn();
      const commandPromise = host.command("mcp").handler("status", {
        cwd: "/workspace/cmd",
        hasUI: true,
        ui: { notify },
      });

      await nextTurn();
      importGate.resolve(undefined);
      await Promise.all([startPromise, commandPromise]);

      expect(notify).not.toHaveBeenCalledWith("MCP not initialized", "error");
      expect(notify.mock.calls.some(([msg]) => msg.includes("MCP Server Status:"))).toBe(true);
    } finally {
      importGate.resolve(undefined);
      await host.dispose();
    }
  });

  it("coalesces concurrent ensureModulesAndServices callers without creating duplicate services", async () => {
    const loadGate = Promise.withResolvers<undefined>();
    const state = createTestState();
    state.config = { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } };
    state.owner.addCleanup(() => state.lifecycle.gracefulShutdown());

    let createServicesCount = 0;
    let firstHostSession: unknown;
    let sameSession = true;

    vi.doMock("../host-live-toggle.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof HostLiveToggle>();
      const wrappedCreateHostServices: typeof HostLiveToggle.createHostServices = (input) => {
        createServicesCount += 1;
        const services = actual.createHostServices(input);
        if (firstHostSession === undefined) {
          firstHostSession = services.session;
        } else if (firstHostSession !== services.session) {
          sameSession = false;
        }
        return services;
      };
      return {
        ...actual,
        createHostServices: wrappedCreateHostServices,
        loadHostModules: async () => {
          await loadGate.promise;
          const modules = await actual.loadHostModules();
          return {
            ...modules,
            liveToggle: {
              ...modules.liveToggle,
              createHostServices: wrappedCreateHostServices,
            },
          };
        },
      };
    });
    vi.doMock("../init-catalog.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof Init>();
      return {
        ...actual,
        initializeMcp: vi.fn<typeof Init.initializeMcp>().mockResolvedValue(state),
        updateStatusBar: vi.fn<typeof Init.updateStatusBar>(),
        flushMetadataCache: vi.fn<typeof Init.flushMetadataCache>(),
        notifyToolMetadataUpdated: vi.fn<typeof Init.notifyToolMetadataUpdated>(),
      };
    });
    vi.doMock("../config.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof Config>();
      return {
        ...actual,
        loadMcpConfig: () => ({ mcpServers: { docs: { url: "https://docs.example.test/mcp" } } }),
      };
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      mcpAdapter(host.api);

      const startPromise = host.handlers.get("session_start")({}, { cwd: "/workspace/race" });
      const discoverPromise = host.runner.emitResourcesDiscover("/workspace/race", "startup");

      await nextTurn();
      expect(createServicesCount).toBe(0);

      loadGate.resolve(undefined);
      await Promise.all([startPromise, discoverPromise]);

      expect(createServicesCount).toBe(1);
      expect(sameSession).toBe(true);
    } finally {
      loadGate.resolve(undefined);
      await host.dispose();
    }
  });

  it("blocks before_agent_start when session_start is suspended inside stopPreviousSessionForStart", async () => {
    const stopGate = Promise.withResolvers<undefined>();
    const firstState = createTestState();
    firstState.config = { mcpServers: { one: { url: "https://one.example.test/mcp" } } };
    firstState.owner.addCleanup(async () => {
      await stopGate.promise;
      await firstState.lifecycle.gracefulShutdown();
    });

    const secondState = createTestState();
    secondState.config = { mcpServers: { two: { url: "https://two.example.test/mcp" } } };
    secondState.owner.addCleanup(() => secondState.lifecycle.gracefulShutdown());

    const initializeMcp = vi
      .fn<typeof Init.initializeMcp>()
      .mockResolvedValueOnce(firstState)
      .mockResolvedValueOnce(secondState);

    vi.doMock("../init-catalog.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof Init>();
      return {
        ...actual,
        initializeMcp,
        updateStatusBar: vi.fn<typeof Init.updateStatusBar>(),
        flushMetadataCache: vi.fn<typeof Init.flushMetadataCache>(),
        notifyToolMetadataUpdated: vi.fn<typeof Init.notifyToolMetadataUpdated>(),
      };
    });
    vi.doMock("../config.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof Config>();
      return {
        ...actual,
        loadMcpConfig: (_override: unknown, cwd?: string) => ({
          mcpServers:
            cwd === "/workspace/two"
              ? { two: { url: "https://two.example.test/mcp" } }
              : { one: { url: "https://one.example.test/mcp" } },
        }),
      };
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      mcpAdapter(host.api);

      await host.handlers.get("session_start")({}, { cwd: "/workspace/one" });
      await expect.poll(() => initializeMcp.mock.calls.length).toBe(1);

      let secondStartSettled = false;
      const secondStartPromise = (async () => {
        await host.handlers.get("session_start")({}, { cwd: "/workspace/two" });
        secondStartSettled = true;
      })();

      await nextTurn();
      expect(secondStartSettled).toBe(false);
      expect(initializeMcp).toHaveBeenCalledTimes(1);

      let beforeSettled = false;
      const beforePromise = (async () => {
        const result = await host.handlers.emitBeforeAgentStart({ cwd: "/workspace/two" });
        beforeSettled = true;
        return result;
      })();

      await nextTurn();
      expect(beforeSettled).toBe(false);
      expect(initializeMcp).toHaveBeenCalledTimes(1);

      stopGate.resolve(undefined);
      await secondStartPromise;
      const beforeResult = await beforePromise;

      expect(secondStartSettled).toBe(true);
      expect(beforeSettled).toBe(true);
      expect(initializeMcp).toHaveBeenCalledTimes(2);
      expect(beforeResult.systemPromptOptions.sections["mcp_servers"]).toContain("two");
      expect(beforeResult.systemPromptOptions.sections["mcp_servers"]).not.toContain("one");
    } finally {
      stopGate.resolve(undefined);
      await host.dispose();
    }
  });

  it("handles transformConfig rejections during session_start without unhandledRejection or poisoning later turns", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const { createMcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    try {
      const adapter = createMcpAdapter({
        config: { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } },
        transformConfig: () => {
          throw new Error("transform boom");
        },
      });
      adapter(host.api);

      await host.handlers.get("session_start")({}, { cwd: "/workspace" });
      await nextTurn();
      await nextTurn();
      expect(unhandled).toEqual([]);
      expect(host.errors).toHaveLength(1);
      expect(host.errors[0]?.error).toContain("transform boom");

      await host.handlers.emitBeforeAgentStart({ cwd: "/workspace" });
      expect(host.errors).toHaveLength(1);

      const notifications: Array<{ message: string; level: string }> = [];
      await host.command("mcp").handler("", {
        cwd: "/workspace",
        hasUI: true,
        isProjectTrusted: () => true,
        ui: {
          notify: (message, level = "info") => {
            notifications.push({ message, level });
          },
        },
      });
      expect(notifications).toContainEqual({
        message: "MCP initialization failed: transform boom",
        level: "error",
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await host.dispose();
    }
  });
});
