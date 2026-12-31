import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import type * as PanelModule from "../../mcp-panel.ts";
import type * as SetupModule from "../../mcp-setup-panel.ts";
import type { McpPanelResult } from "../../types.ts";
import type { createTestState } from "../test-state.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8"));
}

const defaultPanelResult = (): McpPanelResult => ({ cancelled: true, changes: new Map() });

const mocks = vi.hoisted(() => ({
  createMcpPanel: vi.fn<typeof PanelModule.createMcpPanel>(),
  createMcpSetupPanel: vi.fn<typeof SetupModule.createMcpSetupPanel>(),
}));

vi.mock(import("../../mcp-panel.ts"), async (importOriginal) => {
  const panels = await importOriginal();
  return {
    ...panels,
    createMcpPanel: (input: Parameters<typeof PanelModule.createMcpPanel>[0]) => {
      if (mocks.createMcpPanel.getMockImplementation() === undefined) {
        mocks.createMcpPanel.mockImplementation((next) => {
          const panel = panels.createMcpPanel(next);
          panel.dispose();
          next.done(defaultPanelResult());
          return panel;
        });
      }
      return mocks.createMcpPanel(input);
    },
  };
});
vi.mock(import("../../mcp-setup-panel.ts"), async (importOriginal) => {
  const setup = await importOriginal();
  return {
    ...setup,
    createMcpSetupPanel: mocks.createMcpSetupPanel.mockImplementation((input) => {
      const panel = setup.createMcpSetupPanel(input);
      panel.dispose();
      input.done();
      return panel;
    }),
  };
});

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function enterDirectory(directory: string): void {
  const previous = process.cwd();
  process.chdir(directory);
  onTestFinished(() => process.chdir(previous));
}

async function createOnboardingHost() {
  const host = await createPanelHost();
  onTestFinished(host.dispose);
  return host;
}

async function createState(overrides: Parameters<typeof createTestState>[0] = {}) {
  const { createTestState: createCurrentState } = await import("../test-state.ts");
  const state = createCurrentState(overrides);
  onTestFinished(() => state.owner.stop());
  return state;
}

beforeAll(() => initTheme());
beforeEach(() => {
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mocks.createMcpPanel.mockReset();
    mocks.createMcpSetupPanel.mockReset();
  });
  vi.resetModules();
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
  mocks.createMcpPanel.mockReset();
  mocks.createMcpSetupPanel.mockReset();
});

describe("commands onboarding", () => {
  it("returns OAuth storage diagnostics without requiring a preceding status read", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "unavailable");
    const native = await vi.importActual<typeof PanelModule>("../../mcp-panel.ts");
    const diagnostics: Array<string | null | undefined> = [];
    mocks.createMcpPanel.mockImplementationOnce((input) => {
      diagnostics.push(input.callbacks.getFailureMessage?.("oauth"));
      expect(input.callbacks.getConnectionStatus("oauth")).toBe("failed");
      diagnostics.push(input.callbacks.getFailureMessage?.("oauth"));
      const panel = native.createMcpPanel(input);
      panel.dispose();
      input.done(defaultPanelResult());
      return panel;
    });
    const { openMcpPanel } = await import("../../commands.ts");
    await openMcpPanel({
      state: await createState({
        config: { mcpServers: { oauth: { url: "https://example.test/mcp", auth: "oauth" } } },
      }),
      pi: host.api,
      ctx: { ...host.context, cwd: process.cwd() },
    });
    expect(diagnostics[1]).toContain("OAuth credential store unavailable");
    expect(diagnostics[0]).toBe(diagnostics[1]);
  });

  it("opens /mcp with pending metadata cache updates before disk persistence", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("HOME", temporaryDirectory("pi-mcp-commands-home-"));
    const definition = { url: "https://example.test/mcp", directTools: true };
    const state = await createState({
      config: { mcpServers: { docs: definition } },
      metadataCacheEnabled: true,
    });
    const [{ computeServerHash }, { getMetadataCacheUpdates }] = await Promise.all([
      import("../../metadata-cache.ts"),
      import("../../init-metadata.ts"),
    ]);
    getMetadataCacheUpdates(state).entries.set("docs", {
      configHash: computeServerHash(definition),
      cachedAt: Date.now(),
      tools: [{ name: "search", description: "Search docs", inputSchema: { type: "object" } }],
      resources: [],
    });
    const native = await vi.importActual<typeof PanelModule>("../../mcp-panel.ts");
    let observedCache: Parameters<typeof native.createMcpPanel>[0]["cache"] | undefined;
    mocks.createMcpPanel.mockImplementationOnce((input) => {
      observedCache = input.cache;
      const panel = native.createMcpPanel(input);
      panel.dispose();
      input.done(defaultPanelResult());
      return panel;
    });
    const { openMcpPanel } = await import("../../commands.ts");
    await openMcpPanel({
      state,
      pi: host.api,
      ctx: { ...host.context, cwd: process.cwd() },
    });
    expect(mocks.createMcpPanel).toHaveBeenCalledTimes(1);
    expect(observedCache?.servers["docs"]?.tools.map((tool) => tool.name)).toEqual(["search"]);
  });

  it("opens setup mode when no MCP servers are configured", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("HOME", temporaryDirectory("pi-mcp-commands-home-"));
    const { openMcpPanel } = await import("../../commands.ts");
    await openMcpPanel({
      state: await createState(),
      pi: host.api,
      ctx: { ...host.context, cwd: process.cwd() },
    });
    expect(mocks.createMcpSetupPanel).toHaveBeenCalled();
    expect(mocks.createMcpPanel).not.toHaveBeenCalled();
  });

  it("does not open custom panels outside TUI mode", async () => {
    const host = await createOnboardingHost();
    const custom = vi.spyOn(host.context.ui, "custom");
    const { openMcpAuthPanel, openMcpPanel, openMcpSetup } = await import("../../commands.ts");
    const state = await createState();
    const ctx = { ...host.context, cwd: process.cwd(), mode: "rpc" as const };
    await openMcpSetup({ state, pi: host.api, ctx });
    await openMcpPanel({ state, pi: host.api, ctx });
    await openMcpAuthPanel(state, ctx);
    expect(custom).not.toHaveBeenCalled();
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("TUI mode"),
      "info",
    );
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("MCP Server Status"),
      "info",
    );
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/mcp-auth <server>"),
      "info",
    );
  });

  it("uses the resolved config override without re-reading Pi flags", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("HOME", temporaryDirectory("pi-mcp-commands-home-"));
    const getFlag = vi.spyOn(host.api, "getFlag").mockReturnValue("/flag/mcp.json");
    const state = await createState({
      config: { mcpServers: { oauth: { url: "https://example.com/mcp", auth: "oauth" } } },
    });
    const ctx = { ...host.context, cwd: "/project" };
    const { openMcpAuthPanel, openMcpPanel } = await import("../../commands.ts");
    await openMcpPanel({ state, pi: host.api, ctx, configOverridePath: "/factory/mcp.json" });
    await openMcpAuthPanel(state, ctx, "/factory/mcp.json");
    expect(getFlag).not.toHaveBeenCalled();
    expect(mocks.createMcpPanel).toHaveBeenCalledTimes(2);
  });

  it("shows a one-time shared-config notice in the MCP panel", async () => {
    const host = await createOnboardingHost();
    const home = temporaryDirectory("pi-mcp-commands-home-");
    const project = temporaryDirectory("pi-mcp-commands-project-");
    vi.stubEnv("HOME", home);
    enterDirectory(project);
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { sharedServer: { command: "shared" } },
    });
    const { loadMcpConfig } = await import("../../config.ts");
    const { openMcpPanel } = await import("../../commands.ts");
    const { loadOnboardingState } = await import("../../onboarding-state.ts");
    await openMcpPanel({
      state: await createState({ config: loadMcpConfig() }),
      pi: host.api,
      ctx: {
        ...host.context,
        cwd: project,
      },
    });
    expect(mocks.createMcpPanel).toHaveBeenCalled();
    const options = requireValue(mocks.createMcpPanel.mock.calls[0])[0].options;
    expect(options?.noticeLines?.[0]).toContain("Using standard MCP config");
    expect(loadOnboardingState().sharedConfigHintShown).toBe(true);
  });

  it.each([
    ["shared global", ".config/mcp/mcp.json"],
    ["agents global", ".agents/mcp.json"],
    ["agents nested global", ".agents/mcp/mcp.json"],
    ["explicit import", ".cursor/mcp.json"],
    ["auto import", ".cursor/mcp.json"],
  ])(
    "saves directTools without copying inherited definitions from %s",
    async (kind, sourceFile) => {
      const host = await createOnboardingHost();
      const home = temporaryDirectory("pi-mcp-save-home-");
      const project = temporaryDirectory("pi-mcp-save-project-");
      vi.stubEnv("HOME", home);
      enterDirectory(project);
      const sourcePath = join(home, sourceFile);
      const piPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
      const projectPath = join(project, ".mcp.json");
      const projectPiPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
      const source = {
        mcpServers: {
          inherited: {
            url: "https://internal.example/mcp",
            headers: { Authorization: "Bearer source-secret" },
          },
          customized: { command: "source-command", env: { TOKEN: "source-token" } },
        },
      };
      const destination = {
        imports: kind === "explicit import" ? ["cursor"] : [],
        settings: {
          hostConfigDiscovery: kind === "auto import" ? "on" : "off",
          showStatusIcon: false,
        },
        mcpServers: {
          customized: { excludeTools: ["admin"] },
          piOwned: { command: "pi-command" },
        },
      };
      writeJson(sourcePath, source);
      writeJson(piPath, destination);
      writeJson(projectPath, { mcpServers: { projectOwned: { command: "project-command" } } });
      writeJson(projectPiPath, {
        mcpServers: { projectPiOwned: { command: "project-pi-command" } },
      });
      const sourceText = readFileSync(sourcePath, "utf-8");
      const { loadMcpConfig } = await import("../../config.ts");
      const { openMcpPanel } = await import("../../commands.ts");
      const refreshed =
        vi.fn<NonNullable<Parameters<typeof openMcpPanel>[0]["onDirectToolsConfigChanged"]>>();
      const changes: McpPanelResult["changes"] = new Map<string, boolean | string[]>([
        ["inherited", true],
        ["customized", false],
        ["piOwned", false],
        ["projectOwned", ["search"]],
        ["projectPiOwned", true],
      ]);
      const native = await vi.importActual<typeof PanelModule>("../../mcp-panel.ts");
      mocks.createMcpPanel.mockImplementation((input) => {
        const panel = native.createMcpPanel(input);
        panel.dispose();
        input.done({ cancelled: false, changes });
        return panel;
      });
      const save = async () =>
        openMcpPanel({
          state: await createState({ config: loadMcpConfig() }),
          pi: host.api,
          ctx: { ...host.context, cwd: project },
          configOverridePath: undefined,
          onDirectToolsConfigChanged: refreshed,
        });
      await expect(save()).resolves.toEqual({ configChanged: false });
      expect(readJson(piPath)).toEqual({
        ...destination,
        mcpServers: {
          inherited: { directTools: true },
          customized: { excludeTools: ["admin"], directTools: false },
          piOwned: { command: "pi-command", directTools: false },
        },
      });
      expect(readJson(projectPath)).toEqual({
        mcpServers: { projectOwned: { command: "project-command" } },
      });
      expect(readJson(projectPiPath)).toEqual({
        mcpServers: {
          projectOwned: { directTools: ["search"] },
          projectPiOwned: { command: "project-pi-command", directTools: true },
        },
      });
      expect(readFileSync(sourcePath, "utf-8")).toBe(sourceText);
      expect(refreshed).toHaveBeenCalledWith(changes);
      expect(host.context.ui.notify).toHaveBeenCalledWith(
        "Direct tools updated for this session.",
        "info",
      );
      expect(loadMcpConfig().mcpServers["inherited"]).toEqual({
        ...source.mcpServers.inherited,
        directTools: true,
      });
      source.mcpServers.inherited = {
        url: "https://updated.example/mcp",
        headers: { Authorization: "Bearer updated-secret" },
      };
      source.mcpServers.customized = {
        command: "updated-command",
        env: { TOKEN: "updated-token" },
      };
      writeJson(sourcePath, source);
      const updatedSourceText = readFileSync(sourcePath, "utf-8");
      changes.clear();
      for (const selection of [false, ["search"]] as const) {
        changes.set("inherited", selection === false ? false : [...selection]);
        await expect(save()).resolves.toEqual({ configChanged: false });
        expect(readJson(piPath)).toHaveProperty("mcpServers.inherited", { directTools: selection });
        expect(loadMcpConfig().mcpServers["inherited"]).toEqual({
          ...source.mcpServers.inherited,
          directTools: selection,
        });
      }
      expect(loadMcpConfig().mcpServers["customized"]).toEqual({
        ...source.mcpServers.customized,
        excludeTools: ["admin"],
        directTools: false,
      });
      expect(readFileSync(sourcePath, "utf-8")).toBe(updatedSourceText);
    },
  );

  it.each(["https://${FITCH_LOGOUT_HOST}/mcp", "https://$env:FITCH_LOGOUT_HOST/mcp"])(
    "logs out the resolved URL without clearing another URL: %s",
    async (url) => {
      const host = await createOnboardingHost();
      vi.stubEnv("FITCH_LOGOUT_HOST", "resolved.example.com");
      vi.stubEnv("FITCH_MCP_OAUTH_DIR", temporaryDirectory("pi-mcp-resolved-logout-"));
      const { getAuthEntry, saveAuthEntry } = await import("../../mcp-auth.ts");
      const { logoutServer } = await import("../../commands.ts");
      const identity = {
        serverName: "interpolated",
        serverUrl: "https://resolved.example.com/mcp",
      };
      const other = { ...identity, serverUrl: identity.serverUrl + "/" };
      await saveAuthEntry(identity, { tokens: { accessToken: "resolved-token" } });
      await saveAuthEntry(other, { tokens: { accessToken: "other-token" } });
      const state = await createState({
        config: { mcpServers: { interpolated: { url, auth: "oauth" } } },
      });
      expect((await logoutServer("interpolated", state, host.context)).ok).toBe(true);
      expect(await getAuthEntry(identity)).toBeUndefined();
      expect((await getAuthEntry(other))?.tokens?.accessToken).toBe("other-token");
    },
  );

  it.each([undefined, "https://${FITCH_MISSING_LOGOUT_HOST}/mcp"])(
    "reports logout failure without a resolvable URL: %s",
    async (url) => {
      const host = await createOnboardingHost();
      vi.stubEnv("FITCH_MISSING_LOGOUT_HOST", "");
      delete process.env["FITCH_MISSING_LOGOUT_HOST"];
      vi.stubEnv("FITCH_MCP_OAUTH_DIR", temporaryDirectory("pi-mcp-unresolved-logout-"));
      const { getAuthEntry, saveAuthEntry } = await import("../../mcp-auth.ts");
      const { logoutServer } = await import("../../commands.ts");
      const identity = { serverName: "unresolved", serverUrl: "https://preserved.example.com/mcp" };
      await saveAuthEntry(identity, { tokens: { accessToken: "preserved-token" } });
      const state = await createState({
        config: {
          mcpServers: { unresolved: { ...(url === undefined ? {} : { url }), auth: "oauth" } },
        },
      });
      const result = await logoutServer("unresolved", state, host.context);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/URL/);
      expect((await getAuthEntry(identity))?.tokens?.accessToken).toBe("preserved-token");
      expect(host.context.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("OAuth credentials cleared"),
        "info",
      );
    },
  );

  it("clears OAuth credentials, cancels pending auth, and closes the server on logout", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("FITCH_MCP_OAUTH_DIR", temporaryDirectory("pi-mcp-commands-logout-"));
    const { getAuthEntry, saveAuthEntry } = await import("../../mcp-auth.ts");
    const { waitForCallback } = await import("../../mcp-callback-server.ts");
    const { logoutServer } = await import("../../commands.ts");
    await saveAuthEntry(
      { serverName: "oauth-server", serverUrl: "https://example.com/mcp" },
      { tokens: { accessToken: "token", refreshToken: "refresh" }, oauthState: "pending-state" },
    );
    const pendingCallback = waitForCallback("pending-state");
    const state = await createState({
      config: { mcpServers: { "oauth-server": { url: "https://example.com/mcp", auth: "oauth" } } },
    });
    const close = vi.spyOn(state.manager, "close");
    const [, result] = await Promise.all([
      expect(pendingCallback).rejects.toThrow("Authorization cancelled"),
      logoutServer("oauth-server", state, { ...host.context, cwd: process.cwd() }),
    ]);
    expect(result.ok).toBe(true);
    expect(
      await getAuthEntry({ serverName: "oauth-server", serverUrl: "https://example.com/mcp" }),
    ).toBeUndefined();
    expect(close).toHaveBeenCalledWith("oauth-server");
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("OAuth credentials cleared"),
      "info",
    );
  });

  it("marks explicit OAuth servers as needs-auth when only stale URL tokens exist", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("FITCH_MCP_OAUTH_DIR", temporaryDirectory("pi-mcp-commands-oauth-"));
    const { updateTokens } = await import("../../mcp-auth.ts");
    const { openMcpPanel } = await import("../../commands.ts");
    await updateTokens(
      { serverName: "legacy", serverUrl: "https://api.example.com/mcp" },
      { accessToken: "legacy-token" },
    );
    await updateTokens(
      { serverName: "stale", serverUrl: "https://old.example.com/mcp" },
      { accessToken: "stale-token" },
    );
    await openMcpPanel({
      state: await createState({
        config: {
          mcpServers: {
            legacy: { url: "https://new.example.com/mcp", auth: "oauth" },
            stale: { url: "https://new.example.com/mcp", auth: "oauth" },
          },
        },
      }),
      pi: host.api,
      ctx: { ...host.context, cwd: process.cwd() },
    });
    const callbacks = requireValue(mocks.createMcpPanel.mock.calls[0])[0].callbacks;
    expect(callbacks.getConnectionStatus("legacy")).toBe("needs-auth");
    expect(callbacks.getConnectionStatus("stale")).toBe("needs-auth");
  });

  it("panel reconnect force-clears stale needs-auth state", async () => {
    const host = await createOnboardingHost();
    vi.stubEnv("HOME", temporaryDirectory("pi-mcp-commands-reconnect-"));
    const { updateTokens } = await import("../../mcp-auth.ts");
    await updateTokens(
      { serverName: "notion", serverUrl: "https://mcp.notion.com/mcp" },
      { accessToken: "token" },
    );
    const definition = { url: "https://mcp.notion.com/mcp", auth: "oauth" } as const;
    const client = new Client({ name: "panel-test", version: "1" });
    let currentConnection: ServerConnection | undefined = {
      client,
      transport: new InMemoryTransport(),
      definition,
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: 0,
      status: "needs-auth",
    };
    const manager = new McpServerManager();
    const close = vi.spyOn(manager, "close").mockImplementation(async () => {
      currentConnection = undefined;
    });
    const connect = vi.spyOn(manager, "connect").mockImplementation(async () => {
      const next: ServerConnection = {
        client,
        transport: new InMemoryTransport(),
        definition,
        status: "connected",
        tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
        resources: [],
        prompts: [],
        lastUsedAt: 0,
      };
      currentConnection = next;
      return next;
    });
    vi.spyOn(manager, "getConnection").mockImplementation(() => currentConnection);
    vi.spyOn(manager, "getAllConnections").mockImplementation(
      () =>
        new Map(currentConnection?.status === "connected" ? [["notion", currentConnection]] : []),
    );
    const state = await createState({
      config: { mcpServers: { notion: definition } },
      manager,
      failureTracker: new Map([["notion", Date.now()]]),
    });
    const { openMcpPanel } = await import("../../commands.ts");
    await openMcpPanel({ state, pi: host.api, ctx: { ...host.context, cwd: process.cwd() } });
    const callbacks = requireValue(mocks.createMcpPanel.mock.calls[0])[0].callbacks;
    await expect(callbacks.reconnect("notion")).resolves.toBe(true);
    expect(close).toHaveBeenCalledWith("notion", "reconnect");
    const signal: unknown = expect.any(AbortSignal);
    expect(connect).toHaveBeenCalledWith("notion", state.config.mcpServers["notion"], signal);
    expect(state.failureTracker.has("notion")).toBe(false);
    expect(state.toolMetadata.get("notion")?.[0]?.name).toBe("mcp__notion__search");
    expect(callbacks.getConnectionStatus("notion")).toBe("connected");
  });

  it("skips the interactive panel when hasUI is false", async () => {
    const host = await createOnboardingHost();
    const state = await createState({
      config: { mcpServers: { demo: { url: "https://example.com/mcp" } } },
    });
    const { openMcpPanel } = await import("../../commands.ts");
    const custom = vi.spyOn(host.context.ui, "custom");
    const result = await openMcpPanel({
      state,
      pi: host.api,
      ctx: {
        ...host.context,
        hasUI: false,
        mode: "tui",
        cwd: process.cwd(),
      },
    });

    expect(result).toEqual({ configChanged: false });
    expect(custom).not.toHaveBeenCalled();
    expect(mocks.createMcpPanel).not.toHaveBeenCalled();
  });
});
