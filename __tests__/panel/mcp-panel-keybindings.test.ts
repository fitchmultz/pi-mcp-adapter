import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createMcpPanel } from "../../mcp-panel.ts";
import { createMcpSetupPanel, type SetupPanelCallbacks } from "../../mcp-setup-panel.ts";
import { createPanelKeys } from "../../panel-keys.ts";
import type { McpConfig, McpPanelCallbacks } from "../../types.ts";
import {
  createDiscovery,
  createPanelCallbacks,
  createSetupCallbacks,
  defaultOnboardingState,
  mouseEvent,
  noop,
  stripPlain,
} from "./helpers.ts";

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
  return createPanelCallbacks({
    canAuthenticate: () => true,
    authenticate: vi.fn<McpPanelCallbacks["authenticate"]>(async () => ({ ok: true })),
    getConnectionStatus: () => "needs-auth",
  });
}

describe("panel-keys", () => {
  it("preserves slash and alt+/ bindings in formatted shortcut labels and guards empty paging", () => {
    const manager = new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.confirm": "/",
      "tui.select.up": "alt+/",
      "tui.select.down": "down",
    });
    const keys = createPanelKeys(manager);
    const labels = keys.labels();
    expect(labels.confirm).toBe("/");
    expect(labels.navigate).toBe(process.platform === "darwin" ? "option+//down" : "alt+//down");
    expect(keys.selectPage(PAGE_DOWN, 0, 0, 12)).toBeUndefined();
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
      const rendered = stripPlain(panel.render(120).join("\n"));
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

  it.each([
    {
      label: "custom ctrl+n/ctrl+p with emacs bindings",
      useEmacs: true,
      steps: [
        { key: CTRL_N, expected: "beta" },
        { key: CTRL_P, expected: "alpha" },
      ],
    },
    {
      label: "arrow down alongside custom bindings",
      useEmacs: true,
      steps: [{ key: DOWN, expected: "beta" }],
    },
    {
      label: "unbound ctrl+n without a custom keybindings manager",
      useEmacs: false,
      steps: [{ key: CTRL_N, expected: "alpha" }],
    },
  ])("handles selection navigation for $label", async ({ useEmacs, steps }) => {
    const callbacks = createAuthCallbacks();
    const panel = createMcpPanel({
      config: createTwoServerConfig(),
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: {
        authOnly: true,
        ...(useEmacs ? { keybindings: createEmacsKeybindings() } : {}),
      },
    });
    try {
      for (const { key, expected } of steps) {
        panel.handleInput(key);
        panel.handleInput(ENTER);
        await Promise.resolve();
        expect(callbacks.authenticate).toHaveBeenLastCalledWith(expected);
      }
    } finally {
      panel.dispose();
    }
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
    try {
      panel.handleInput(PAGE_DOWN);
      panel.handleInput(ENTER);
      await Promise.resolve();
      expect(callbacks.authenticate).toHaveBeenLastCalledWith("server-12");

      panel.handleInput(PAGE_UP);
      panel.handleInput(ENTER);
      await Promise.resolve();
      expect(callbacks.authenticate).toHaveBeenLastCalledWith("server-00");
    } finally {
      panel.dispose();
    }
  });
});

describe("mcp-setup-panel custom keybindings", () => {
  it("backs out of an import preview with the displayed binding and quits directly with Ctrl+C", () => {
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery: createDiscovery({
        imports: [{ kind: "codex", path: "/tmp/codex/config.toml", serverCount: 1 }],
      }),
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: defaultOnboardingState(),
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
    const scaffoldProjectConfig = vi.fn<SetupPanelCallbacks["scaffoldProjectConfig"]>(async () => ({
      path: "/tmp/x",
    }));
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks({ scaffoldProjectConfig }),
      options: {
        onboardingState: defaultOnboardingState(),
        keybindings: createEmacsKeybindings(),
      },
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput(CTRL_N);
      panel.handleInput(ENTER);
      await Promise.resolve();
      await Promise.resolve();
      expect(scaffoldProjectConfig).toHaveBeenCalledTimes(1);
    } finally {
      panel.dispose();
    }
  });

  it("keeps setup previews usable at mobile width", () => {
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks(),
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput(DOWN);
      panel.handleInput(DOWN);
      panel.handleInput(DOWN);
      const lines = panel.render(37);
      const output = lines.join("\n");

      expect(Math.max(...lines.map((line) => visibleWidth(line)))).toBeLessThanOrEqual(37);
      expect(output).toContain("DeepWiki");
      expect(output).toContain("write preview");
      expect(output).toContain("enter select");
    } finally {
      panel.dispose();
    }
  });

  it("shows a config read error instead of crashing the setup preview", () => {
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks({
        previewKnownServer: () => {
          throw new Error("Cannot read MCP config at /tmp/project/.mcp.json");
        },
      }),
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      for (let i = 0; i < 3; i++) {
        panel.handleInput(DOWN);
      }
      expect(panel.render(90).join("\n")).toContain(
        "Cannot preview write: Cannot read MCP config at /tmp/project/.mcp.json",
      );
    } finally {
      panel.dispose();
    }
  });

  it("derives config precedence from resolved source order and paths", () => {
    const panel = createMcpSetupPanel({
      discovery: createDiscovery({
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
      }),
      callbacks: createSetupCallbacks(),
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender: noop },
      done: noop,
    });
    try {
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
    } finally {
      panel.dispose();
    }
  });

  it("pages setup actions with pageDown and pageUp", async () => {
    const scaffoldProjectConfig = vi.fn<SetupPanelCallbacks["scaffoldProjectConfig"]>(async () => ({
      path: "/tmp/x",
    }));
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks({ scaffoldProjectConfig }),
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput(PAGE_DOWN);
      panel.handleInput(PAGE_UP);
      panel.handleInput(DOWN);
      panel.handleInput(ENTER);
      await Promise.resolve();
      await Promise.resolve();
      expect(scaffoldProjectConfig).toHaveBeenCalledTimes(1);

      panel.handleInput(PAGE_DOWN);
      panel.handleInput(PAGE_DOWN);
      panel.handleInput(ENTER);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      panel.dispose();
    }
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
    const scaffoldProjectConfig = vi.fn<SetupPanelCallbacks["scaffoldProjectConfig"]>(async () => ({
      path: "/tmp/x",
    }));
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks({ scaffoldProjectConfig }),
      options: { onboardingState: defaultOnboardingState() },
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
      expect(scaffoldProjectConfig).toHaveBeenCalledTimes(1);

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
