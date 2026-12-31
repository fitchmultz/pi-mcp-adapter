import {
  createPi,
  createState,
  mocks,
  useIndexLifecycleFixture,
} from "./index-lifecycle-harness.ts";
import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { McpAdapterOptions } from "../host-types.ts";
import type { McpConfig } from "../types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

describe("MCP configuration at session boundaries", () => {
  useIndexLifecycleFixture();

  it("declares the gateway from the transformed config before startup completes", async () => {
    const config: McpConfig = {
      mcpServers: { demo: { command: "unused", lifecycle: "lazy" } },
    };
    const state = createState();
    state.config = config;
    const initialization = Promise.withResolvers<typeof state>();
    mocks.initializeMcp.mockReturnValue(initialization.promise);
    const beforeExecute = vi
      .fn<NonNullable<McpAdapterOptions["beforeExecute"]>>()
      .mockResolvedValue();
    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers, tool: registeredTool } = await createPi();
    createMcpAdapter({ transformConfig: () => config, beforeExecute })(api);
    await handlers.get("session_start")({}, {});
    try {
      expect(api.getActiveTools()).toEqual(["bash", "mcp"]);
      expect(registeredTool("mcp").executionMode).toBe("sequential");
      expect(beforeExecute).not.toHaveBeenCalled();
    } finally {
      initialization.resolve(state);
      await Promise.resolve();
      await handlers.get("session_shutdown")();
    }
  });

  it.each([false, true])(
    "reapplies transformConfig per session without mutating either SDK config (snapshot=%s)",
    async (snapshot) => {
      const source: McpConfig = {
        mcpServers: { docs: { command: "docs-server", env: { ORIGINAL: "yes" } } },
        settings: { samplingAutoApprove: true },
      };
      const settings = { samplingAutoApprove: false };
      const transformConfig = vi.fn<NonNullable<McpAdapterOptions["transformConfig"]>>(
        (config, ctx) => {
          const env = requireValue(config.mcpServers["docs"]?.env);
          expect(env["ORIGINAL"]).toBe("yes");
          env["ORIGINAL"] = "transformed";
          return {
            ...config,
            settings,
            mcpServers: {
              ...config.mcpServers,
              ephemeral: {
                command: "session-server",
                env: { SESSION: ctx.sessionManager.getSessionId() },
              },
            },
          };
        },
      );
      mocks.loadMcpConfig.mockReturnValue(source);
      mocks.initializeMcp.mockImplementation(async (_pi, _ctx, _owner, options) => ({
        ...createState(),
        config: requireValue(options.config ?? options.resolvedConfig),
      }));

      const { createMcpAdapter } = await import("../index.ts");
      const { api, handlers } = await createPi();
      createMcpAdapter({ ...(snapshot ? { config: source } : {}), transformConfig })(api);
      expect(transformConfig).not.toHaveBeenCalled();

      for (const reason of ["startup", "reload", "new"] as const) {
        const sessionManager = SessionManager.inMemory(process.cwd());
        await handlers.get("session_start")({ reason }, { sessionManager });
        const options = requireValue(mocks.initializeMcp.mock.calls.at(-1)?.[3]);
        const runtimeConfig = requireValue(snapshot ? options.config : options.resolvedConfig);
        const result = requireValue(transformConfig.mock.results.at(-1));
        assert.equal(result.type, "return");
        expect(runtimeConfig).toMatchObject({
          mcpServers: {
            docs: { env: { ORIGINAL: "transformed" } },
            ephemeral: { env: { SESSION: sessionManager.getSessionId() } },
          },
          settings: { samplingAutoApprove: false },
        });

        requireValue(runtimeConfig.settings).samplingAutoApprove = true;
        requireValue(runtimeConfig.mcpServers["ephemeral"]?.env)["SESSION"] = "runtime-edit";
        expect(result.value.mcpServers["ephemeral"]?.env?.["SESSION"]).toBe(
          sessionManager.getSessionId(),
        );
      }
      expect(transformConfig).toHaveBeenCalledTimes(3);
      expect(source.mcpServers["docs"]?.env?.["ORIGINAL"]).toBe("yes");
      expect(settings).toEqual({ samplingAutoApprove: false });
      expect(mocks.loadMcpConfig).toHaveBeenCalledTimes(snapshot ? 0 : 3);
    },
  );

  it("keeps ambient trust resolution and configuration panels when transforming config", async () => {
    const globalConfig: McpConfig = { mcpServers: { global: { command: "global-server" } } };
    const trustedConfig: McpConfig = {
      mcpServers: { ...globalConfig.mcpServers, project: { command: "project-server" } },
    };
    mocks.loadMcpConfig.mockImplementation((_path, _cwd, options) =>
      options?.includeProject === true ? trustedConfig : globalConfig,
    );
    mocks.writeProjectServerDisabledOverride.mockReturnValue({
      path: "/project/.pi/fitch-mcp-adapter/mcp.json",
      changed: true,
    });
    mocks.initializeMcp.mockImplementation(async (_pi, _ctx, _owner, options) => ({
      ...createState(),
      config: requireValue(options.resolvedConfig),
    }));
    const transformConfig = vi.fn<NonNullable<McpAdapterOptions["transformConfig"]>>(
      (config) => config,
    );
    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    createMcpAdapter({ configPath: "/host/mcp.json", transformConfig })(api);
    const command = registeredCommand("mcp");
    const auth = registeredCommand("mcp-auth");
    const ctx = {
      cwd: "/project",
      hasUI: true,
      ui: { notify: vi.fn<() => void>() },
      isProjectTrusted: () => false,
    };
    await handlers.get("session_start")({ reason: "startup" }, ctx);
    await command.handler("disable global", ctx);
    expect(mocks.writeProjectServerDisabledOverride).not.toHaveBeenCalled();
    expect(requireValue(transformConfig.mock.calls[0])[0]).toEqual(globalConfig);
    expect(mocks.loadMcpConfig).toHaveBeenLastCalledWith("/host/mcp.json", "/project", {
      includeProject: false,
    });

    ctx.isProjectTrusted = () => true;
    await handlers.get("session_start")({ reason: "reload" }, ctx);
    expect(requireValue(transformConfig.mock.calls[1])[0]).toEqual(trustedConfig);
    expect(mocks.loadMcpConfig).toHaveBeenLastCalledWith("/host/mcp.json", "/project", {
      includeProject: true,
    });
    await command.handler("", ctx);
    await command.handler("setup", ctx);
    await command.handler("disable project", ctx);
    await auth.handler("", ctx);
    expect(mocks.openMcpPanel.mock.calls[0]?.[0].configOverridePath).toBe("/host/mcp.json");
    expect(mocks.openMcpSetup.mock.calls[0]?.[0].configOverridePath).toBe("/host/mcp.json");
    expect(mocks.openMcpAuthPanel).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      "/host/mcp.json",
    );
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledWith(
      "/host/mcp.json",
      "/project",
      "project",
      true,
    );
    await handlers.get("session_shutdown")();
  });

  it("snapshots caller config and isolates separate factories", async () => {
    const firstConfig = { mcpServers: { first: { url: "https://first.example.com/mcp" } } };
    const secondConfig = { mcpServers: { second: { url: "https://second.example.com/mcp" } } };
    const firstAdapter = (await import("../index.ts")).createMcpAdapter({ config: firstConfig });
    const secondAdapter = (await import("../index.ts")).createMcpAdapter({ config: secondConfig });
    firstConfig.mcpServers.first.url = "https://mutated.example.com/mcp";

    const firstPi = await createPi();
    const secondPi = await createPi();
    firstAdapter(firstPi.api);
    secondAdapter(secondPi.api);

    mocks.initializeMcp.mockImplementation(async (_pi, _ctx, _owner, options) => ({
      ...createState(),
      config: requireValue(options.config),
    }));
    await firstPi.handlers.get("session_start")({}, {});
    await secondPi.handlers.get("session_start")({}, {});
    expect(mocks.initializeMcp.mock.calls.at(-2)?.[3]?.config).toEqual({
      mcpServers: { first: { url: "https://first.example.com/mcp" } },
    });
    expect(mocks.initializeMcp.mock.calls.at(-1)?.[3]?.config).toEqual(secondConfig);
  });

  it.each([
    { source: "factory", configPath: "/factory.json", trusted: true },
    { source: "SDK flag", configPath: "/sdk/mcp.json", trusted: false },
  ])(
    "loads the $source config path only at session startup, in the session cwd",
    async ({ source, configPath, trusted }) => {
      mocks.initializeMcp.mockResolvedValue(createState());
      const { createMcpAdapter, default: defaultAdapter } = await import("../index.ts");
      const { api, spies, handlers } = await createPi();
      if (source === "factory") {
        createMcpAdapter({ configPath })(api);
      } else {
        spies.getFlag.mockReturnValue(configPath);
        defaultAdapter(api);
      }

      expect(mocks.loadMcpConfig).not.toHaveBeenCalled();
      await handlers.get("session_start")(
        {},
        { cwd: "/actual/project", isProjectTrusted: () => trusted },
      );
      expect(mocks.loadMcpConfig).toHaveBeenCalledWith(configPath, "/actual/project", {
        includeProject: trusted,
      });
    },
  );

  it("uses status notifications instead of ambient panels in memory-config mode", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    createMcpAdapter({
      config: { mcpServers: { memory: { url: "https://memory.example.com/mcp" } } },
    })(api);
    const ui = { notify: vi.fn<() => void>() };
    await handlers.get("session_start")({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp");
    await commandDef.handler("setup", { hasUI: true, ui });
    await commandDef.handler("disable memory", { hasUI: true, ui });
    await commandDef.handler("status", { hasUI: true, ui });
    const authDef = registeredCommand("mcp-auth");
    await authDef.handler("", { hasUI: true, ui });

    expect(mocks.openMcpSetup).not.toHaveBeenCalled();
    expect(mocks.openMcpPanel).not.toHaveBeenCalled();
    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
    expect(mocks.writeProjectServerDisabledOverride).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("in-memory"), "info");
  });
});
