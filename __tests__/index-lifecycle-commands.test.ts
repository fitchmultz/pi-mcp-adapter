import {
  createPi,
  createState,
  mocks,
  useIndexLifecycleFixture,
} from "./index-lifecycle-harness.ts";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { McpConfig } from "../types.ts";
import { describe, expect, it, vi } from "vitest";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

describe("mcpAdapter slash commands", () => {
  useIndexLifecycleFixture();

  async function startCommands(servers: McpConfig["mcpServers"] = {}) {
    const state = createState();
    state.config.mcpServers = servers;
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: adapter } = await import("../index.ts");
    const host = await createPi();
    adapter(host.api);
    await host.handlers.get("session_start")({}, { hasUI: false, cwd: "/tmp/project" });
    await nextTurn();
    return { ...host, state };
  }

  it("fuzzy-matches `/mcp` subcommands and eligible server arguments", async () => {
    const state = createState();
    state.config.mcpServers = {
      github: { url: "https://github.example.test/mcp", auth: false },
      gitlab: { url: "https://gitlab.example.test/mcp" },
      notion: { command: "notion-mcp" },
      legacy: { command: "legacy-mcp", disabled: true },
    };
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const commandDef = registeredCommand("mcp");
    await handlers.get("session_start")({}, { hasUI: false });
    await nextTurn();

    expect(
      requireValue(await commandDef.getArgumentCompletions("")).map(({ value }) => value),
    ).toEqual([
      "reconnect",
      "tools",
      "prompts",
      "setup",
      "logout",
      "disable",
      "enable",
      "status",
      "reload",
      "doctor",
    ]);
    expect(await commandDef.getArgumentCompletions("STTS")).toEqual([
      { value: "status", label: "status", description: "Show server status" },
    ]);
    expect(await commandDef.getArgumentCompletions("reconnect ")).toEqual([
      { value: "reconnect github", label: "github" },
      { value: "reconnect gitlab", label: "gitlab" },
      { value: "reconnect notion", label: "notion" },
    ]);
    expect(await commandDef.getArgumentCompletions("  logout ")).toEqual([
      { value: "logout github", label: "github" },
      { value: "logout gitlab", label: "gitlab" },
    ]);
    expect(await commandDef.getArgumentCompletions("  disable   GHB")).toEqual([
      { value: "disable github", label: "github" },
    ]);
    expect(await commandDef.getArgumentCompletions("enable lgcy")).toEqual([
      { value: "enable legacy", label: "legacy" },
    ]);
    expect(await commandDef.getArgumentCompletions("enable GHB")).toEqual([
      { value: "enable github", label: "github" },
    ]);
    expect(await commandDef.getArgumentCompletions("disable lgcy")).toEqual([
      { value: "disable legacy", label: "legacy" },
    ]);
    expect(await commandDef.getArgumentCompletions("missing")).toBeNull();
    expect(await commandDef.getArgumentCompletions("reconnect missing")).toBeNull();
    expect(await commandDef.getArgumentCompletions("tools ")).toEqual([
      { value: "tools github", label: "github" },
      { value: "tools gitlab", label: "gitlab" },
      { value: "tools notion", label: "notion" },
    ]);
    expect(await commandDef.getArgumentCompletions("tools missing")).toBeNull();
  });

  it("completes `/mcp-auth` with enabled OAuth-capable servers and resolved hosts", async () => {
    vi.stubEnv("CORP_HOST", "corp.example.test");
    const state = createState();
    state.config.mcpServers = {
      linear: { url: "https://mcp.linear.app/sse", auth: "oauth" },
      notion: { url: "https://mcp.notion.com/mcp" },
      sentry: { url: "https://user:secret@mcp.sentry.dev/mcp?token=hidden", auth: "oauth" },
      corp: { url: "https://${CORP_HOST}/mcp", auth: "oauth" },
      disabledOauth: { url: "https://disabled.example.test/mcp", auth: "oauth", disabled: true },
      localStdio: { command: "local-mcp" },
      bearerApi: { url: "https://bearer.example.test/mcp", auth: "bearer" },
      headerApi: { url: "https://header.example.test/mcp", headers: { "x-api-key": "k" } },
      noAuth: { url: "https://noauth.example.test/mcp", auth: false },
      oauthOff: { url: "https://oauthoff.example.test/mcp", oauth: false },
    };
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const authCommand = registeredCommand("mcp-auth");
    expect(await authCommand.getArgumentCompletions("")).toBeNull();

    await handlers.get("session_start")({}, { hasUI: false });
    await nextTurn();

    expect(await authCommand.getArgumentCompletions("")).toEqual([
      { value: "linear", label: "linear", description: "mcp.linear.app" },
      { value: "notion", label: "notion", description: "mcp.notion.com" },
      { value: "sentry", label: "sentry", description: "mcp.sentry.dev" },
      { value: "corp", label: "corp", description: "corp.example.test" },
    ]);
    vi.stubEnv("CORP_HOST", globalThis.undefined);
    expect(await authCommand.getArgumentCompletions("  co")).toEqual([
      { value: "corp", label: "corp" },
    ]);
    expect(await authCommand.getArgumentCompletions("  SNTR")).toEqual([
      { value: "sentry", label: "sentry", description: "mcp.sentry.dev" },
    ]);
    expect(await authCommand.getArgumentCompletions("linear ")).toEqual([
      { value: "linear", label: "linear", description: "mcp.linear.app" },
    ]);
    expect(await authCommand.getArgumentCompletions("missing")).toBeNull();
  });

  it("returns no auth completions if the session has no eligible servers", async () => {
    const { command } = await startCommands({
      localStdio: { command: "local-mcp" },
      disabledOauth: { url: "https://disabled.example.test/mcp", auth: "oauth", disabled: true },
    });
    expect(await command("mcp-auth").getArgumentCompletions("")).toBeNull();
  });

  it("registers prompt commands after live prompt metadata refresh", async () => {
    const { runner, state } = await startCommands({ demo: { command: "demo" } });
    const name = "mcp__demo__brief";
    expect(runner.getCommand(name)).toBeUndefined();

    state.promptMetadata.set("demo", [
      {
        serverName: "demo",
        originalName: "brief",
        commandName: name,
        description: "Brief",
        arguments: [],
      },
    ]);
    await requireValue(state.onToolMetadataUpdated)("demo", "prompts-list-changed");

    expect(runner.getCommand(name)?.description).toContain("Brief");
  });

  it.each([false, true])("reloads only when setup changed config (%s)", async (configChanged) => {
    const { command } = await startCommands();
    mocks.openMcpSetup.mockResolvedValue({ configChanged });
    const reload = vi.fn<() => Promise<void>>().mockResolvedValue();
    await command("mcp").handler("setup", { hasUI: true, reload });

    expect(mocks.openMcpSetup).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledTimes(configChanged ? 1 : 0);
  });

  it("requires a server before logging out", async () => {
    const { command, state } = await startCommands({
      "oauth-server": { url: "https://example.test/mcp", auth: "oauth" },
    });
    const notify = vi.fn<(message: string, level?: string) => void>();
    const ctx = { hasUI: true, ui: { notify } };
    await command("mcp").handler("logout", ctx);
    expect(notify).toHaveBeenCalledWith("Usage: /mcp logout <server>", "error");
    expect(mocks.logoutServer).not.toHaveBeenCalled();

    await command("mcp").handler("logout oauth-server", ctx);
    expect(mocks.logoutServer).toHaveBeenCalledWith("oauth-server", state, expect.any(Object));
  });

  it("writes project-local overrides only for known servers in trusted projects", async () => {
    const { command } = await startCommands({ global: { url: "https://example.test/mcp" } });
    const notify = vi.fn<(message: string, level?: string) => void>();
    const ctx = { hasUI: true, cwd: "/tmp/project", ui: { notify } };
    const mcp = command("mcp");
    await mcp.handler("disable missing", ctx);
    expect(notify).toHaveBeenCalledWith('Server "missing" not found in effective config', "error");
    await mcp.handler("bogus", ctx);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Unknown /mcp subcommand "bogus"'),
      "warning",
    );
    await mcp.handler("disable global", { ...ctx, isProjectTrusted: () => false });
    expect(mocks.writeProjectServerDisabledOverride).not.toHaveBeenCalled();

    await mcp.handler("disable global", ctx);
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledWith(
      undefined,
      "/tmp/project",
      "global",
      true,
    );
  });

  it.each([true, false])(
    "opens the auth picker only in an interactive session (%s)",
    async (hasUI) => {
      const { command, state } = await startCommands();
      await command("mcp-auth").handler("", { hasUI });

      expect(mocks.openMcpAuthPanel).toHaveBeenCalledTimes(hasUI ? 1 : 0);
      expect(mocks.openMcpAuthPanel.mock.calls[0]?.[0]).toBe(hasUI ? state : undefined);
      expect(mocks.authenticateServer).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "reconnects after explicit authentication only on success (%s)",
    async (ok) => {
      const { command, state } = await startCommands({
        github: { url: "https://github.example.test/mcp", auth: "oauth" },
      });
      mocks.authenticateServer.mockResolvedValue({ ok });
      await command("mcp-auth").handler("github", { hasUI: true });

      expect(mocks.authenticateServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName: "github",
          config: state.config,
        }),
      );
      expect(
        mocks.reconnectServer.mock.calls.map(([, , server, force]) => [server, force]),
      ).toEqual(ok ? [["github", true]] : []);
      expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
    },
  );

  it("handles project overrides without UI-only setup or notifications in headless mode", async () => {
    const { command } = await startCommands({ global: { url: "https://example.test/mcp" } });
    const notify = vi.fn<(message: string, level?: string) => void>();
    const ctx = { hasUI: false, cwd: "/tmp/project", ui: { notify } };
    await command("mcp").handler("setup", ctx);
    await command("mcp").handler("disable missing", ctx);
    await command("mcp").handler("disable global", ctx);

    expect(mocks.openMcpSetup).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledOnce();
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledWith(
      undefined,
      "/tmp/project",
      "global",
      true,
    );
  });
});
