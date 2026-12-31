import { execFile as execFileCallback } from "node:child_process";
import { resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type * as Init from "../init-catalog.ts";
import type { McpConfig } from "../types.ts";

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

describe("MCP cold startup on Pi", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("../host-gateway.ts");
    vi.doUnmock("../init-catalog.ts");
  });

  function holdInitialization(initializeMcp: typeof Init.initializeMcp, gate?: Promise<undefined>) {
    vi.doMock("../init-catalog.ts", async (importOriginal) => {
      if (gate !== undefined) {
        await gate;
      }
      return {
        ...(await importOriginal<typeof Init>()),
        initializeMcp,
      };
    });
  }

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
      mod.default(mockPi);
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

  it("returns from idle session startup without waiting for runtime imports", async () => {
    const gate = Promise.withResolvers<undefined>();
    const gatewayImport = vi.fn<() => void>();
    vi.doMock("../host-gateway.ts", async (original) => {
      gatewayImport();
      await gate.promise;
      return original();
    });
    const { createMcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    createMcpAdapter({ config: { mcpServers: {} } })(host.api);
    try {
      const started = vi.fn<(importing: boolean) => void>();
      const start = host.handlers
        .get("session_start")()
        .then(() => started(gatewayImport.mock.calls.length > 0));
      await expect.poll(() => started.mock.calls).toEqual([[false]]);
      gate.resolve(undefined);
      await start;

      const result = await host.tool("mcp").execute("status", { action: "status" });
      expect(result.details).toMatchObject({ mode: "status" });
      expect(gatewayImport).toHaveBeenCalled();
    } finally {
      gate.resolve(undefined);
      await host.dispose();
    }
  });

  it("holds the first turn and slash command until session startup has loaded", async () => {
    const gate = Promise.withResolvers<undefined>();
    const config: McpConfig = {
      mcpServers: { docs: { url: "https://docs.example.test/mcp", lifecycle: "eager" } },
    };
    const state = createTestState({ config });
    state.owner.addCleanup(() => state.lifecycle.gracefulShutdown());
    const initialize = vi.fn<typeof Init.initializeMcp>().mockResolvedValue(state);
    holdInitialization(initialize, gate.promise);

    const { createMcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    const cwd = "/workspace";
    const notify = vi.fn<(message: string, level?: string) => void>();
    const turnFinished = vi.fn<() => void>();
    try {
      createMcpAdapter({ config })(host.api);
      const start = host.handlers.get("session_start")({}, { cwd });
      await nextTurn();
      const turn = host.handlers.emitBeforeAgentStart({ cwd });
      const finished = turn.then(turnFinished);
      const command = host.command("mcp").handler("status", { cwd, hasUI: true, ui: { notify } });
      await nextTurn();
      expect(turnFinished).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();

      gate.resolve(undefined);
      await Promise.all([start, finished, command]);
      expect((await turn).systemPromptOptions.sections["mcp_servers"]).toContain("docs");
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("MCP Server Status:"), "info");
      expect(initialize).toHaveBeenCalledOnce();
    } finally {
      gate.resolve(undefined);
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

  it("waits for replacement startup before describing servers to the agent", async () => {
    const stopGate = Promise.withResolvers<undefined>();
    const first: McpConfig = {
      mcpServers: { one: { url: "https://one.example.test/mcp", lifecycle: "eager" } },
    };
    const second: McpConfig = {
      mcpServers: { two: { url: "https://two.example.test/mcp", lifecycle: "eager" } },
    };
    const firstState = createTestState({ config: first });
    firstState.owner.addCleanup(async () => {
      await stopGate.promise;
      await firstState.lifecycle.gracefulShutdown();
    });
    const secondState = createTestState({ config: second });
    secondState.owner.addCleanup(() => secondState.lifecycle.gracefulShutdown());
    holdInitialization(
      vi
        .fn<typeof Init.initializeMcp>()
        .mockResolvedValueOnce(firstState)
        .mockResolvedValueOnce(secondState),
    );

    const { createMcpAdapter } = await import("../index.ts");
    const host = await createLifecycleHost();
    const finishTurn = vi.fn<() => void>();
    try {
      createMcpAdapter({
        config: first,
        transformConfig: (_config, ctx) => (ctx.cwd === "/workspace/two" ? second : first),
      })(host.api);
      await host.handlers.get("session_start")({}, { cwd: "/workspace/one" });
      await host.handlers.emitBeforeAgentStart({ cwd: "/workspace/one" });
      const replacement = host.handlers.get("session_start")({}, { cwd: "/workspace/two" });
      await nextTurn();
      const turn = host.handlers.emitBeforeAgentStart({ cwd: "/workspace/two" });
      const finished = turn.then(finishTurn);
      await nextTurn();
      expect(finishTurn).not.toHaveBeenCalled();

      stopGate.resolve(undefined);
      await Promise.all([replacement, finished]);
      const section = (await turn).systemPromptOptions.sections["mcp_servers"];
      expect(section).toContain("two");
      expect(section).not.toContain("one");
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
    let fail = true;
    try {
      const adapter = createMcpAdapter({
        config: { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } },
        transformConfig: (config) => {
          if (fail) {
            throw new Error("transform boom");
          }
          return config;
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
      fail = false;
      await host.handlers.get("session_start")({ reason: "reload" }, { cwd: "/workspace" });
      const result = await host.handlers.emitBeforeAgentStart({ cwd: "/workspace" });
      expect(result.systemPromptOptions.sections["mcp_servers"]).toContain("docs");
      expect(host.errors).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await host.dispose();
    }
  });
});
