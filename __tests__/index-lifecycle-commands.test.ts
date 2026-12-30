import {
  createPi,
  createState,
  mocks,
  useIndexLifecycleFixture,
} from "./index-lifecycle-harness.ts";
import { describe, expect, it, vi } from "vitest";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

describe("mcpAdapter slash commands", () => {
  useIndexLifecycleFixture();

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
    const { api, spies, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const commandDef = registeredCommand("mcp");
    expect(await commandDef.getArgumentCompletions("reconnect ")).toBeNull();

    await handlers.get("session_start")({}, { hasUI: false });
    await Promise.resolve();
    await Promise.resolve();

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
    expect(spies.registerCommand.mock.calls.some((call) => call[0] === "mcp-reconnect")).toBe(
      false,
    );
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
    await Promise.resolve();
    await Promise.resolve();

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

  it("returns null for `/mcp-auth` completions when no OAuth-capable servers are configured", async () => {
    const state = createState();
    state.config.mcpServers = {
      localStdio: { command: "local-mcp" },
      disabledOauth: { url: "https://disabled.example.test/mcp", auth: "oauth", disabled: true },
    };
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    await handlers.get("session_start")({}, { hasUI: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(await registeredCommand("mcp-auth").getArgumentCompletions("")).toBeNull();
  });

  it("hot-registers prompt commands after live prompt metadata refresh", async () => {
    const state = createState();
    state.promptMetadata = new Map();
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, spies, handlers } = await createPi();
    mcpAdapter(api);

    await handlers.get("session_start")({}, { hasUI: false });
    await Promise.resolve();
    await Promise.resolve();

    spies.registerCommand.mockClear();
    state.promptMetadata.set("demo", [
      {
        serverName: "demo",
        originalName: "brief",
        commandName: "mcp__demo__brief",
        description: "Brief",
        arguments: [],
      },
    ]);
    await requireValue(state.onToolMetadataUpdated)("demo", "prompts-list-changed");

    const registered = requireValue(
      spies.registerCommand.mock.calls.find(([name]) => name === "mcp__demo__brief"),
    );
    expect(registered[0]).toBe("mcp__demo__brief");
    expect(registered[1].description).toContain("Brief");
    expect(registered[1].handler).toBeTypeOf("function");
  });

  it("routes `/mcp setup` to the onboarding flow", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui: { notify: vi.fn<() => void>() } });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp");
    expect(commandDef).toBeDefined();

    await commandDef.handler("setup", { hasUI: true, ui: { notify: vi.fn<() => void>() } });

    const object: unknown = expect.any(Object);
    expect(mocks.openMcpSetup).toHaveBeenCalledWith({
      state,
      pi: api,
      ctx: object,
      configOverridePath: undefined,
    });
  });

  it("routes `/mcp logout <server>` to credential logout", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const ui = { notify: vi.fn<() => void>() };
    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp");
    await commandDef.handler("logout oauth-server", { hasUI: true, ui });

    expect(mocks.logoutServer).toHaveBeenCalledWith("oauth-server", state, expect.any(Object));
  });

  it("writes project-local disabled overrides and rejects unknown servers", async () => {
    const state = createState();
    state.config.mcpServers = { global: { url: "https://example.test/mcp" } };
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);
    await handlers.get("session_start")(
      {},
      { hasUI: true, cwd: "/tmp/project", ui: { notify: vi.fn<() => void>() } },
    );
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp");
    const ui = { notify: vi.fn<() => void>() };
    await commandDef.handler("disable global", { hasUI: true, cwd: "/tmp/project", ui });
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledWith(
      undefined,
      "/tmp/project",
      "global",
      true,
    );
    await commandDef.handler("disable missing", { hasUI: true, cwd: "/tmp/project", ui });
    expect(ui.notify).toHaveBeenCalledWith(
      'Server "missing" not found in effective config',
      "error",
    );
  });

  it("shows usage for `/mcp logout` without a server", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const ui = { notify: vi.fn<() => void>() };
    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp");
    await commandDef.handler("logout", { hasUI: true, ui });

    expect(mocks.logoutServer).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith("Usage: /mcp logout <server>", "error");
  });

  it("triggers core reload after setup changes config", async () => {
    const initialState = createState();
    mocks.initializeMcp.mockResolvedValue(initialState);
    mocks.openMcpSetup.mockResolvedValue({ configChanged: true });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const ui = { notify: vi.fn<() => void>() };
    const reload = vi.fn<() => Promise<void>>().mockResolvedValue();
    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp");
    await commandDef.handler("setup", { hasUI: true, ui, reload });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(mocks.flushMetadataCache).not.toHaveBeenCalledWith(initialState);
  });

  it("opens the auth picker for `/mcp-auth` without args in UI sessions", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const ui = { notify: vi.fn<() => void>() };
    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp-auth");
    await commandDef.handler("", { hasUI: true, ui });

    expect(mocks.openMcpAuthPanel).toHaveBeenCalledWith(state, expect.any(Object), undefined);
    expect(mocks.authenticateServer).not.toHaveBeenCalled();
  });

  it("reconnects after explicit `/mcp-auth <server>` succeeds", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.authenticateServer.mockResolvedValue({ ok: true });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const ui = { notify: vi.fn<() => void>() };
    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp-auth");
    await commandDef.handler("github", { hasUI: true, ui });

    const authentication = requireValue(mocks.authenticateServer.mock.calls.at(-1));
    expect(authentication).toHaveLength(1);
    expect(authentication[0].serverName).toBe("github");
    expect(authentication[0].config).toBe(state.config);
    expect(authentication[0].ctx).toBeTypeOf("object");
    expect(authentication[0].signal).toBeInstanceOf(AbortSignal);
    expect(authentication[0].runtime.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.reconnectServer).toHaveBeenCalledWith(state, expect.any(Object), "github", true);
    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
  });

  it("does not reconnect after explicit `/mcp-auth <server>` fails", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.authenticateServer.mockResolvedValue({ ok: false });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const ui = { notify: vi.fn<() => void>() };
    const sessionStart = handlers.get("session_start");
    await sessionStart({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = registeredCommand("mcp-auth");
    await commandDef.handler("github", { hasUI: true, ui });

    const authentication = requireValue(mocks.authenticateServer.mock.calls.at(-1));
    expect(authentication).toHaveLength(1);
    expect(authentication[0].serverName).toBe("github");
    expect(authentication[0].config).toBe(state.config);
    expect(authentication[0].ctx).toBeTypeOf("object");
    expect(authentication[0].signal).toBeInstanceOf(AbortSignal);
    expect(authentication[0].runtime.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.reconnectServer).not.toHaveBeenCalled();
    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
  });

  it("documents that no-arg `/mcp-auth` has no non-UI picker or command feedback path", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    const commandDef = registeredCommand("mcp-auth");
    await commandDef.handler("", { hasUI: false });

    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
    expect(mocks.authenticateServer).not.toHaveBeenCalled();
  });

  it("skips UI calls in headless /mcp commands", async () => {
    const state = createState();
    state.config.mcpServers = { global: { url: "https://example.test/mcp" } };
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, command: registeredCommand } = await createPi();
    mcpAdapter(api);

    await handlers.get("session_start")({}, { hasUI: false, cwd: "/tmp/project" });
    await Promise.resolve();
    await Promise.resolve();

    const mcp = registeredCommand("mcp");
    await mcp.handler("setup", { hasUI: false, cwd: "/tmp/project" });
    await mcp.handler("disable missing", { hasUI: false, cwd: "/tmp/project" });
    await mcp.handler("disable global", {
      hasUI: false,
      cwd: "/tmp/project",
      isProjectTrusted: () => false,
    });
    await mcp.handler("disable global", { hasUI: false, cwd: "/tmp/project" });

    expect(mocks.openMcpSetup).not.toHaveBeenCalled();
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledWith(
      undefined,
      "/tmp/project",
      "global",
      true,
    );
  });
});
