import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { mouseEvent, noop } from "./helpers.ts";
import { createMcpPanel } from "../../mcp-panel.ts";
import { createMcpSetupPanel, type SetupPanelCallbacks } from "../../mcp-setup-panel.ts";
import { createPanelKeys } from "../../panel-keys.ts";
import type { McpDiscoverySummary } from "../../config.ts";
import type { McpConfig, McpPanelCallbacks } from "../../types.ts";

const CTRL_P = "\x10";
const CTRL_N = "\x0e";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const ENTER = "\r";
const ESCAPE = "\x1b";
const CTRL_B = "\x02";
const CTRL_C = "\x03";

function createEmacsKeybindings(): KeybindingsManager {
  return new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.up": ["up", "ctrl+p"],
    "tui.select.down": ["down", "ctrl+n"],
  });
}

function createTwoServerConfig(): McpConfig {
  return {
    mcpServers: {
      alpha: { url: "https://alpha.example.com/mcp", auth: "oauth" },
      beta: { url: "https://beta.example.com/mcp", auth: "oauth" },
    },
  };
}

function createAuthCallbacks(): McpPanelCallbacks {
  return {
    reconnect: async () => true,
    canAuthenticate: () => true,
    authenticate: vi.fn<McpPanelCallbacks["authenticate"]>(async () => ({ ok: true })),
    getConnectionStatus: () => "needs-auth",
    refreshCacheAfterReconnect: () => null,
  };
}

function createEmptyDiscovery(): McpDiscoverySummary {
  return {
    sources: [],
    imports: [],
    hasAnyConfig: false,
    hasAnyDetectedPaths: false,
    hasSharedServers: false,
    hasPiOwnedServers: false,
    totalServerCount: 0,
    hostConfigs: [],
    hostConfigDiscovery: "off",
    conflicts: [],
    repoPrompt: { configured: false },
  };
}

function createSetupCallbacks(): SetupPanelCallbacks {
  const preview = {
    path: "/tmp/x",
    existed: false,
    changed: true,
    beforeText: "",
    afterText: "",
    diffText: "",
  };
  return {
    previewImports: () => preview,
    previewStarterProject: () => preview,
    previewRepoPrompt: () => null,
    previewKnownServer: () => preview,
    adoptImports: async () => ({ added: [], path: "/tmp/x" }),
    scaffoldProjectConfig: vi.fn<SetupPanelCallbacks["scaffoldProjectConfig"]>(async () => ({
      path: "/tmp/x",
    })),
    addRepoPrompt: async () => ({ path: "/tmp/x", serverName: "repoprompt" }),
    addKnownServer: async (preset) => ({ path: "/tmp/x", serverName: preset.name }),
    openPath: () => Promise.resolve(),
    markSetupCompleted: noop,
  };
}

describe("panel-keys", () => {
  it("honors user keybindings when a manager is provided", () => {
    const keys = createPanelKeys(createEmacsKeybindings());
    expect(keys.selectUp(CTRL_P)).toBe(true);
    expect(keys.selectUp(UP)).toBe(true);
    expect(keys.selectDown(CTRL_N)).toBe(true);
    expect(keys.selectDown(DOWN)).toBe(true);
    expect(keys.selectConfirm(ENTER)).toBe(true);
  });

  it("uses Pi's shared TUI defaults without a custom manager", () => {
    const keys = createPanelKeys();
    expect(keys.selectUp(UP)).toBe(true);
    expect(keys.selectUp(CTRL_P)).toBe(false);
    expect(keys.selectDown(DOWN)).toBe(true);
    expect(keys.selectDown(CTRL_N)).toBe(false);
    expect(keys.selectConfirm(ENTER)).toBe(true);
    expect(keys.selectPage(PAGE_DOWN, 0, 25, 12)).toBe(12);
    expect(keys.selectPage(PAGE_UP, 15, 25, 12)).toBe(3);
    expect(keys.selectPage(PAGE_DOWN, 0, 0, 12)).toBeUndefined();
  });

  it("preserves slash and alt+/ bindings in formatted shortcut labels", () => {
    const manager = new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.confirm": "/",
      "tui.select.up": "alt+/",
      "tui.select.down": "down",
    });
    const labels = createPanelKeys(manager).labels();
    expect(labels.confirm).toBe("/");
    expect(labels.navigate).toBe(process.platform === "darwin" ? "option+//down" : "alt+//down");
  });

  it("respects rebinding that removes a default key", () => {
    const manager = new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.up": "ctrl+p",
    });
    const keys = createPanelKeys(manager);
    expect(keys.selectUp(CTRL_P)).toBe(true);
    expect(keys.selectUp(UP)).toBe(false);
  });
});

describe("mcp-panel custom keybindings", () => {
  it("shows and uses the configured back key without treating quit as back", () => {
    const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.cancel": ["ctrl+b", "ctrl+c"],
      "tui.select.confirm": "ctrl+n",
    });
    const done = vi.fn<() => void>();
    const panel = createMcpPanel({
      config: createTwoServerConfig(),
      cache: null,
      provenance: new Map(),
      callbacks: createAuthCallbacks(),
      tui: { requestRender: noop },
      done,
      options: { keybindings },
    });
    try {
      panel.handleInput("z");
      const rendered = stripVTControlCharacters(panel.render(120).join("\n"));
      expect(rendered).toContain("ctrl+b clear/close");
      expect(rendered).toContain("ctrl+n expand/auth");
      panel.handleInput(ESCAPE);
      expect(panel.render(120).join("\n")).not.toContain("alpha");
      panel.handleInput(CTRL_B);
      expect(panel.render(120).join("\n")).toContain("alpha");
      expect(done).not.toHaveBeenCalled();
      panel.handleInput("z");
      panel.handleInput(CTRL_C);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      panel.dispose();
    }
  });

  it("navigates with ctrl+n/ctrl+p when bound to tui.select.down/up", async () => {
    const callbacks = createAuthCallbacks();
    const panel = createMcpPanel({
      config: createTwoServerConfig(),
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: { authOnly: true, keybindings: createEmacsKeybindings() },
    });

    panel.handleInput(CTRL_N);
    panel.handleInput(ENTER);
    await Promise.resolve();
    expect(callbacks.authenticate).toHaveBeenLastCalledWith("beta");

    panel.handleInput(CTRL_P);
    panel.handleInput(ENTER);
    await Promise.resolve();
    expect(callbacks.authenticate).toHaveBeenLastCalledWith("alpha");
    panel.dispose();
  });

  it("keeps arrow keys working alongside custom bindings", async () => {
    const callbacks = createAuthCallbacks();
    const panel = createMcpPanel({
      config: createTwoServerConfig(),
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: { authOnly: true, keybindings: createEmacsKeybindings() },
    });

    panel.handleInput(DOWN);
    panel.handleInput(ENTER);
    await Promise.resolve();
    expect(callbacks.authenticate).toHaveBeenLastCalledWith("beta");
    panel.dispose();
  });

  it("treats ctrl+p/ctrl+n as unbound without a keybindings manager", async () => {
    const callbacks = createAuthCallbacks();
    const panel = createMcpPanel({
      config: createTwoServerConfig(),
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: { authOnly: true },
    });

    panel.handleInput(CTRL_N);
    panel.handleInput(ENTER);
    await Promise.resolve();
    // Cursor did not move: still authenticates the first server.
    expect(callbacks.authenticate).toHaveBeenLastCalledWith("alpha");
    panel.dispose();
  });

  it("pages through large server lists using tui.select page bindings", async () => {
    const callbacks = createAuthCallbacks();
    const servers: McpConfig["mcpServers"] = {};
    for (let index = 0; index < 20; index++) {
      servers[`server-${String(index).padStart(2, "0")}`] = {
        url: `https://s${index}.example.com/mcp`,
        auth: "oauth",
      };
    }
    const panel = createMcpPanel({
      config: { mcpServers: servers },
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: { authOnly: true },
    });

    panel.handleInput(PAGE_DOWN);
    panel.handleInput(ENTER);
    await Promise.resolve();
    expect(callbacks.authenticate).toHaveBeenLastCalledWith("server-12");

    panel.handleInput(PAGE_UP);
    panel.handleInput(ENTER);
    await Promise.resolve();
    expect(callbacks.authenticate).toHaveBeenLastCalledWith("server-00");
    panel.dispose();
  });
});

describe("mcp-setup-panel custom keybindings", () => {
  it("backs out of an import preview with the displayed binding and quits directly with Ctrl+C", () => {
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery: {
        ...createEmptyDiscovery(),
        imports: [{ kind: "codex", path: "/tmp/codex/config.toml", serverCount: 1 }],
      },
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        keybindings: new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.cancel": "ctrl+b" }),
      },
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput(ENTER);
      expect(panel.render(100).join("\n")).toContain("ctrl+b back");
      expect(panel.render(100).join("\n")).toContain("[x]");
      panel.handleInput(ESCAPE);
      expect(panel.render(100).join("\n")).toContain("[x]");
      panel.handleInput(CTRL_B);
      expect(panel.render(100).join("\n")).toContain("Adopt detected compatibility imports");
      expect(done).not.toHaveBeenCalled();
      panel.handleInput(ENTER);
      panel.handleInput(CTRL_C);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      panel.dispose();
    }
  });

  it("navigates actions with ctrl+n and confirms with enter", async () => {
    const callbacks = createSetupCallbacks();
    const panel = createMcpSetupPanel({
      discovery: createEmptyDiscovery(),
      callbacks,
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        keybindings: createEmacsKeybindings(),
      },
      tui: { requestRender: noop },
      done: noop,
    });

    // Actions for this discovery: view-example, scaffold-project, show-precedence, close.
    panel.handleInput(CTRL_N);
    panel.handleInput(ENTER);
    await Promise.resolve();
    await Promise.resolve();
    expect(callbacks.scaffoldProjectConfig).toHaveBeenCalledTimes(1);
    panel.dispose();
  });

  it("keeps setup previews usable at mobile width", () => {
    const panel = createMcpSetupPanel({
      discovery: createEmptyDiscovery(),
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done: noop,
    });

    // Actions for this discovery: view-example, scaffold-project, show-precedence, known presets, close.
    panel.handleInput(DOWN);
    panel.handleInput(DOWN);
    panel.handleInput(DOWN);
    const lines = panel.render(37);
    const output = lines.join("\n");

    expect(Math.max(...lines.map((line) => visibleWidth(line)))).toBeLessThanOrEqual(37);
    expect(output).toContain("DeepWiki");
    expect(output).toContain("write preview");
    expect(output).toContain("enter select");
    panel.dispose();
  });

  it("shows a config read error instead of crashing the setup preview", () => {
    const callbacks = createSetupCallbacks();
    callbacks.previewKnownServer = () => {
      throw new Error("Cannot read MCP config at /tmp/project/.mcp.json");
    };
    const panel = createMcpSetupPanel({
      discovery: createEmptyDiscovery(),
      callbacks,
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done: noop,
    });

    for (let i = 0; i < 3; i++) {
      panel.handleInput(DOWN);
    }
    const output = panel.render(90).join("\n");
    expect(output).toContain(
      "Cannot preview write: Cannot read MCP config at /tmp/project/.mcp.json",
    );
    panel.dispose();
  });

  it("derives config precedence from resolved source order and paths", () => {
    const base = createEmptyDiscovery();
    const panel = createMcpSetupPanel({
      discovery: {
        ...base,
        sources: [
          {
            id: "shared-global",
            label: "user-global standard MCP",
            path: "/home/test/.config/mcp/mcp.json",
            exists: true,
            scope: "global",
            kind: "shared",
            serverCount: 1,
          },
          {
            id: "agents-global",
            label: "user-global .agents MCP",
            path: "/home/test/.agents/mcp.json",
            exists: false,
            scope: "global",
            kind: "shared",
            serverCount: 0,
          },
          {
            id: "native-pi-global",
            label: "user-global native Pi MCP",
            path: "/home/test/.pi/agent/mcp.json",
            exists: true,
            scope: "global",
            kind: "shared",
            serverCount: 2,
          },
          {
            id: "shared-project",
            label: "project standard MCP",
            path: "/project/.mcp.json",
            exists: true,
            scope: "project",
            kind: "shared",
            serverCount: 0,
          },
        ],
      },
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done: noop,
    });

    // An existing project file, even an empty one, cannot be scaffolded.
    panel.handleInput(DOWN);
    const output = panel.render(100).join("\n");

    expect(output).toContain("Read order (later entries win):");
    expect(output).toContain(
      "1. /home/test/.config/mcp/mcp.json (user-global standard MCP, 1 server)",
    );
    expect(output).toContain("2. /home/test/.agents/mcp.json (user-global .agents MCP, missing)");
    expect(output).toContain(
      "3. /home/test/.pi/agent/mcp.json (user-global native Pi MCP, read-only",
    );
    expect(output).toContain("native Pi config, 2 servers)");
    expect(output).toContain("4. /project/.mcp.json (project standard MCP)");
    panel.dispose();
  });

  it("pages setup actions with pageDown and pageUp", async () => {
    const callbacks = createSetupCallbacks();
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery: createEmptyDiscovery(),
      callbacks,
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done,
    });

    // 9 actions total with page size 7: 0 -> 7 -> 0 -> 1 (scaffold-project).
    panel.handleInput(PAGE_DOWN);
    panel.handleInput(PAGE_UP);
    panel.handleInput(DOWN);
    panel.handleInput(ENTER);
    await Promise.resolve();
    await Promise.resolve();
    expect(callbacks.scaffoldProjectConfig).toHaveBeenCalledTimes(1);

    // Page twice from 0 -> 7 -> 8 (close).
    panel.handleInput(PAGE_DOWN);
    panel.handleInput(PAGE_DOWN);
    panel.handleInput(ENTER);
    expect(done).toHaveBeenCalledTimes(1);
    panel.dispose();
  });
});

describe("panel mouse input", () => {
  it("moves the MCP server selection one row per wheel event and consumes wheel at the bounds", async () => {
    const callbacks = createAuthCallbacks();
    const panel = createMcpPanel({
      config: createTwoServerConfig(),
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: { authOnly: true },
    });
    const up = mouseEvent({ type: "wheel", wheelDelta: -3 });
    const down = mouseEvent({ type: "wheel", wheelDelta: 3 });

    try {
      expect(panel.handleMouse(up)).toEqual({ handled: true, render: false });
      expect(panel.handleMouse(down)).toEqual({ handled: true, render: true });
      expect(panel.handleMouse(down)).toEqual({ handled: true, render: false });
      panel.handleInput(ENTER);
      await Promise.resolve();
      expect(callbacks.authenticate).toHaveBeenLastCalledWith("beta");

      expect(panel.handleMouse(up)).toEqual({ handled: true, render: true });
      panel.handleInput(ENTER);
      await Promise.resolve();
      expect(callbacks.authenticate).toHaveBeenLastCalledWith("alpha");

      panel.handleInput("z");
      expect(panel.handleMouse(down)).toEqual({ handled: true, render: false });
    } finally {
      panel.dispose();
    }
  });

  it("scrolls setup actions and focuses a visible compact-list row without running it", async () => {
    const callbacks = createSetupCallbacks();
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery: createEmptyDiscovery(),
      callbacks,
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done,
    });
    const up = mouseEvent({ type: "wheel", wheelDelta: -3 });
    const down = mouseEvent({ type: "wheel", wheelDelta: 3 });

    try {
      expect(panel.handleMouse(up)).toEqual({ handled: true, render: false });
      expect(panel.handleMouse(down)).toEqual({ handled: true, render: true });
      expect(panel.handleMouse(up)).toEqual({ handled: true, render: true });
      expect(panel.handleMouse(down)).toEqual({ handled: true, render: true });
      panel.handleInput(ENTER);
      await Promise.resolve();
      await Promise.resolve();
      expect(callbacks.scaffoldProjectConfig).toHaveBeenCalledTimes(1);

      panel.handleInput(PAGE_DOWN);
      expect(panel.handleMouse(down)).toEqual({ handled: true, render: false });
      panel.handleInput(UP);
      const width = 37;
      const lines = panel.render(width);
      const row = lines.findIndex((line) => line.includes("Close"));
      const event = { button: "left", y: row, width, height: lines.length } as const;
      expect(panel.handleMouse(mouseEvent({ ...event, type: "press" }))?.handled).toBe(true);
      expect(panel.handleMouse(mouseEvent({ ...event, type: "click" }))).toEqual({
        handled: true,
        focus: true,
        render: true,
      });
      expect(done).not.toHaveBeenCalled();
      panel.handleInput(ENTER);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      panel.dispose();
    }
  });
});
