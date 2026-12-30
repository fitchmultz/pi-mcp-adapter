import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpDiscoverySummary } from "../../config.ts";
import { openMcpAuthPanel, openMcpPanel, openMcpSetup } from "../../commands.ts";
import { promptDialogSelect, type DialogUI } from "../../dialog-prompt.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import { findUnavailableServerTarget, showTools } from "../../mcp-inspection-commands.ts";
import { PanelConnections } from "../../mcp-panel-connections.ts";
import { buildPanelServers } from "../../mcp-panel-model.ts";
import { sanitizeBracketedPaste, type BracketedPasteState } from "../../mcp-panel-text.ts";
import { createMcpPanel } from "../../mcp-panel.ts";
import { getSetupActions } from "../../mcp-setup-actions.ts";
import type { SetupPanelCallbacks } from "../../mcp-setup-contract.ts";
import { createMcpSetupPanel } from "../../mcp-setup-panel.ts";
import { SetupPreview, wrapSetupText } from "../../mcp-setup-preview.ts";
import { SetupView } from "../../mcp-setup-view.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import { ensureToolCallApproved } from "../../tool-approval.ts";
import type { McpConfig, McpPanelCallbacks, ToolMetadata } from "../../types.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { createTestState } from "../test-state.ts";
import { mouseEvent, noop } from "./helpers.ts";

const tempDirs: string[] = [];
const states: ReturnType<typeof createTestState>[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackState(overrides: Parameters<typeof createTestState>[0] = {}) {
  const state = createTestState(overrides);
  states.push(state);
  return state;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const state of states.splice(0)) {
    await state.owner.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function strip(input: string): string {
  return stripVTControlCharacters(input)
    .replaceAll("\x1b_pi:fc\x07", "")
    .replaceAll("\x1b_pi:/fc\x07", "");
}

function createDiscovery(overrides: Partial<McpDiscoverySummary> = {}): McpDiscoverySummary {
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
    ...overrides,
  };
}

function createSetupCallbacks(overrides: Partial<SetupPanelCallbacks> = {}): SetupPanelCallbacks {
  const preview = {
    path: "/tmp/project/.mcp.json",
    existed: false,
    changed: true,
    beforeText: "",
    afterText: "",
    diffText: "(no changes)",
  };
  return {
    previewImports: () => preview,
    previewStarterProject: () => preview,
    previewRepoPrompt: () => null,
    previewKnownServer: () => preview,
    adoptImports: async () => ({ added: [], path: "/tmp/project/.mcp.json" }),
    scaffoldProjectConfig: async () => ({ path: "/tmp/project/.mcp.json" }),
    addRepoPrompt: async () => ({ path: "/tmp/project/.mcp.json", serverName: "repoprompt" }),
    addKnownServer: async (preset) => ({ path: "/tmp/project/.mcp.json", serverName: preset.name }),
    openPath: async () => undefined,
    markSetupCompleted: noop,
    ...overrides,
  };
}

function createPanelCallbacks(overrides: Partial<McpPanelCallbacks> = {}): McpPanelCallbacks {
  return {
    reconnect: async () => true,
    canAuthenticate: () => false,
    authenticate: async () => ({ ok: false }),
    getConnectionStatus: () => "idle",
    refreshCacheAfterReconnect: () => null,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("R16 panels, setup, dialog, approval, inspection, and doctor hardening", () => {
  it("R16-01: McpPanel drops box borders below width 4 and never overflows on narrow or NaN widths", () => {
    const config: McpConfig = {
      mcpServers: { docs: { url: "https://docs.example.test/mcp" } },
    };
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 18, columns: 80 } },
      done: noop,
    });
    try {
      for (const width of [Number.NaN, -4, 0, 1, 2, 3]) {
        const expected = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
        const lines = panel.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(expected);
          expect(strip(line)).not.toMatch(/[│╭╮╰╯├┤]/);
        }
      }
      const linesAt4 = panel.render(4);
      expect(linesAt4.some((line) => strip(line).includes("│"))).toBe(true);
      for (const line of linesAt4) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(4);
      }
    } finally {
      panel.dispose();
    }
  });

  it("R16-02: SetupView drops MIN_PANEL_WIDTH floor, renders borderless below 4, and uses inset 0 when innerW < 4", () => {
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop, terminal: { rows: 20, columns: 80 } },
      done: noop,
    });
    try {
      for (const width of [Number.NaN, -3, 0, 1, 2, 3]) {
        const expected = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
        const lines = panel.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(expected);
          expect(strip(line)).not.toMatch(/[│┌┐└┘├┤]/);
        }
      }
      for (const width of [4, 5, 6, 10, 16]) {
        const lines = panel.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
      // At width 5 (innerW = 3 < 4), inset must be 0 so bordered title starts right after `│`
      const width5Lines = panel.render(5).map(strip);
      expect(width5Lines.some((line) => line.startsWith("│MC"))).toBe(true);
    } finally {
      panel.dispose();
    }
  });

  it("R16-03: SetupPanel ignores screen-switching back while busy, guards post-await continuations, and openMcpSetup awaits active writes", async () => {
    const discovery = createDiscovery({
      imports: [{ kind: "cursor", path: "/tmp/cursor.json", serverCount: 1 }],
    });
    const adopt = Promise.withResolvers<{ added: "cursor"[]; path: string }>();
    const markSetupCompleted = vi.fn<() => void>();
    const refreshDiscovery = vi.fn<() => McpDiscoverySummary>(() => discovery);
    const requestRender = vi.fn<() => void>();
    const done = vi.fn<() => void>();
    const panel = createMcpSetupPanel({
      discovery,
      callbacks: createSetupCallbacks({
        adoptImports: () => adopt.promise,
        markSetupCompleted,
        refreshDiscovery,
      }),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender, terminal: { rows: 24, columns: 80 } },
      done,
    });
    // Navigate to "Adopt detected compatibility imports" and open imports screen
    const actions = getSetupActions(discovery);
    const adoptIdx = actions.findIndex((a) => a.id === "adopt-imports");
    for (let i = 0; i < adoptIdx; i++) {
      panel.handleInput("\x1b[B");
    }
    panel.handleInput("\r");
    expect(strip(panel.render(80).join("\n"))).toContain("[x] cursor");

    // Start async adoptImports
    panel.handleInput("\r");
    // Pressing back (Esc) while busy on imports screen must NOT switch back to actions
    panel.handleInput("\x1b");
    expect(strip(panel.render(80).join("\n"))).toContain("[x] cursor");
    expect(done).not.toHaveBeenCalled();

    // Quit while busy -> closes panel, then resolve adoptImports -> post-await must not mutate or render
    panel.handleInput("\x03");
    expect(done).toHaveBeenCalledTimes(1);
    requestRender.mockClear();
    adopt.resolve({ added: ["cursor"], path: "/tmp/pi.json" });
    await flushMicrotasks();
    expect(markSetupCompleted).not.toHaveBeenCalled();
    expect(refreshDiscovery).not.toHaveBeenCalled();
    expect(requestRender).not.toHaveBeenCalled();

    // Also test rejection after close in handlePathsInput / reportError
    const openDeferred = Promise.withResolvers<undefined>();
    const pathRender = vi.fn<() => void>();
    const pathPanel = createMcpSetupPanel({
      discovery,
      callbacks: createSetupCallbacks({
        openPath: async () => {
          await openDeferred.promise;
        },
      }),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: pathRender, terminal: { rows: 24, columns: 80 } },
      done: noop,
    });
    const pathsIdx = actions.findIndex((a) => a.id === "open-paths");
    for (let i = 0; i < pathsIdx; i++) {
      pathPanel.handleInput("\x1b[B");
    }
    pathPanel.handleInput("\r");
    pathPanel.handleInput("\r");
    // Esc on paths screen while openPath is in flight must stay on paths screen
    pathPanel.handleInput("\x1b");
    expect(strip(pathPanel.render(80).join("\n"))).toContain("/tmp/cursor.json");
    pathPanel.dispose();
    pathRender.mockClear();
    openDeferred.reject(new Error("boom after close"));
    await flushMicrotasks();
    expect(pathRender).not.toHaveBeenCalled();

    // Verify openMcpSetup in commands.ts waits for in-flight mutating write before resolving done({ configChanged })
    const home = makeTempDir("pi-mcp-r1603-home-");
    const project = makeTempDir("pi-mcp-r1603-proj-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    const host = await createPanelHost();
    try {
      const state = trackState();
      const setupPromise = openMcpSetup({
        state,
        pi: host.api,
        ctx: { ...host.context, cwd: project },
      });
      await vi.waitFor(() => {
        expect(host.component()).toBeDefined();
      });
      const comp = host.component();
      assert.ok(comp);
      // Trigger "Scaffold project `.mcp.json`" (index 1 when no imports) and immediately quit
      comp.handleInput?.("\x1b[B");
      comp.handleInput?.("\r");
      comp.handleInput?.("\x03");
      const flowResult = await setupPromise;
      expect(flowResult).toEqual({ configChanged: true });
    } finally {
      await host.dispose();
    }
  });

  it("R16-04: sanitizes untrusted ANSI escapes across wrapSetupText, notices, import/path/action rows, summaries, and previews", () => {
    expect(wrapSetupText("\x1b[31mred\x1b[0m text", 40)).toEqual(["red text"]);
    expect(wrapSetupText("\x1b[31mred", 6)).toEqual(["red"]);

    const evil = "\x1b[31mBLEED";
    const discovery = createDiscovery({
      imports: [{ kind: "cursor", path: `/tmp/${evil}/mcp.json`, serverCount: 1 }],
      sources: [
        {
          id: "shared-project",
          label: `shared ${evil}`,
          path: `/tmp/${evil}/.mcp.json`,
          exists: true,
          scope: "project",
          kind: "shared",
          serverCount: 0,
        },
      ],
      hostConfigs: [
        {
          kind: "cursor",
          path: `/tmp/${evil}/host.json`,
          serverCount: 1,
          active: false,
        },
      ],
      hostConfigDiscovery: "off",
      repoPrompt: {
        configured: false,
        executablePath: `/usr/local/bin/${evil}`,
        targetPath: `/tmp/${evil}/.mcp.json`,
        serverName: `rp-${evil}`,
      },
    });
    const actions = getSetupActions(discovery);
    for (const action of actions) {
      action.label = `${action.label} ${evil}`;
    }
    const callbacks = createSetupCallbacks({
      previewRepoPrompt: () => ({
        path: `/tmp/${evil}/.mcp.json`,
        existed: false,
        changed: true,
        beforeText: "",
        afterText: "",
        diffText: `+ "${evil}"`,
      }),
    });

    for (const screen of ["actions", "imports", "paths"] as const) {
      const view = new SetupView({
        keyLabels: { navigate: "up/down", confirm: "enter", back: "escape", quit: "ctrl+c" },
        discovery,
        actions,
        callbacks,
        options: {
          onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        },
        screen,
        actionCursor: 0,
        importCursor: 0,
        pathCursor: 0,
        selectedImports: new Set(["cursor"]),
        notice: { text: `Saved ${evil} cleanly`, tone: "success" },
        previewScroll: null,
        previewScrollHint: null,
      });
      const rendered = view.render(90).lines.join("\n");
      expect(rendered).not.toContain("\x1b[31m");
      expect(strip(rendered)).toContain("BLEED");
    }

    const preview = new SetupPreview({
      discovery,
      callbacks,
      selectedImports: new Set(["cursor"]),
    });
    for (const action of actions) {
      const lines = preview.getActionPreview(action, 70).join("\n");
      expect(lines).not.toContain("\x1b[31m");
    }
  });

  it("R16-05: defaults autoScroll to 0 when scrollErrors is true so prepended config errors stay visible first", () => {
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks({
        previewKnownServer: () => ({
          path: "/tmp/x/.mcp.json",
          existed: false,
          changed: true,
          beforeText: "",
          afterText: "",
          diffText: [
            " context 0",
            " context 1",
            "- old-line",
            "+ new-line",
            ...Array.from({ length: 15 }, (_, i) => ` tail ${i}`),
          ].join("\n"),
        }),
      }),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        configErrors: Array.from({ length: 4 }, (_, i) => ({
          severity: "error" as const,
          kind: "invalid_server" as const,
          filePath: "/x",
          message: `config-err-${i}`,
        })),
      },
      tui: { requestRender: noop, terminal: { rows: 6, columns: 64 } },
      done: noop,
    });
    try {
      // Move to a known server action with a write preview
      for (let i = 0; i < 3; i++) {
        panel.handleInput("\x1b[B");
      }
      const initial = strip(panel.render(64).join("\n"));
      expect(initial).toContain("config-err-0");
      expect(initial).not.toContain("- old-line");

      // User scrolling down reaches the diff line
      let sawDiff = false;
      for (let i = 0; i < 20 && !sawDiff; i++) {
        panel.handleInput("\x04");
        sawDiff = strip(panel.render(64).join("\n")).includes("- old-line");
      }
      expect(sawDiff).toBe(true);
    } finally {
      panel.dispose();
    }
  });

  it("R16-06: clears stale itemRows/renderedItems on list mutation, clamps cursors/selectUp, and bounds-checks mouse clicks", async () => {
    // 1. McpPanel stale itemRows clearing + bounds check
    const config: McpConfig = {
      mcpServers: {
        alpha: { command: "node" },
        beta: { command: "node" },
        gamma: { command: "node" },
      },
    };
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 24, columns: 80 } },
      done: noop,
    });
    try {
      const lines = panel.render(80).map(strip);
      const gammaRow = lines.findIndex((line) => line.includes("gamma"));
      expect(gammaRow).toBeGreaterThanOrEqual(0);
      // Filter down to "alpha" without re-rendering
      panel.handleInput("a");
      panel.handleInput("l");
      panel.handleInput("p");
      // Clicking old gammaRow must be rejected (stale itemRows cleared)
      expect(
        panel.handleMouse(mouseEvent({ type: "click", button: "left", y: gammaRow })),
      ).toBeUndefined();
    } finally {
      panel.dispose();
    }

    // 2. SetupView clamps out-of-range actionCursor in renderActionRows
    const discovery = createDiscovery({
      imports: [
        { kind: "cursor", path: "/tmp/a.json", serverCount: 1 },
        { kind: "codex", path: "/tmp/b.toml", serverCount: 1 },
      ],
    });
    const actions = getSetupActions(discovery);
    const view = new SetupView({
      keyLabels: { navigate: "up/down", confirm: "enter", back: "escape", quit: "ctrl+c" },
      discovery,
      actions,
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      screen: "actions",
      actionCursor: 999,
      importCursor: 0,
      pathCursor: 0,
      selectedImports: new Set(),
      notice: null,
      previewScroll: null,
      previewScrollHint: null,
    });
    const renderedView = view.render(80).lines.map(strip).join("\n");
    expect(renderedView).toContain(`› ${actions.at(-1)?.label ?? ""}`);

    // 3. SetupPanel refreshDiscoveryAfterWrite clears renderedItems & clamps importCursor/pathCursor/actionCursor
    let currentDiscovery = discovery;
    const setup = createMcpSetupPanel({
      discovery: currentDiscovery,
      callbacks: createSetupCallbacks({
        refreshDiscovery: () => currentDiscovery,
        scaffoldProjectConfig: async () => {
          currentDiscovery = createDiscovery();
          return { path: "/tmp/.mcp.json" };
        },
      }),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop, terminal: { rows: 45, columns: 80 } },
      done: noop,
    });
    try {
      const initialLines = setup.render(80).map(strip);
      const adoptRow = initialLines.findIndex((line) =>
        line.includes("Adopt detected compatibility imports"),
      );
      expect(adoptRow).toBeGreaterThanOrEqual(0);
      const scaffoldIdx = getSetupActions(currentDiscovery).findIndex(
        (a) => a.id === "scaffold-project",
      );
      for (let i = 0; i < scaffoldIdx; i++) {
        setup.handleInput("\x1b[B");
      }
      setup.handleInput("\r");
      await flushMicrotasks();
      // Without re-rendering after discovery shrank, clicking old adoptRow must return undefined
      expect(
        setup.handleMouse(mouseEvent({ type: "click", button: "left", y: adoptRow })),
      ).toBeUndefined();
      // Pressing up must stay valid and render cleanly
      setup.handleInput("\x1b[A");
      expect(setup.render(80).map(strip).join("\n")).toContain("›");
    } finally {
      setup.dispose();
    }
  });

  it("R16-07: updates server.data.failureMessage in PanelConnections.reconnect catch handler", async () => {
    const config: McpConfig = {
      mcpServers: {
        api: { url: "https://api.example.test/mcp" },
      },
    };
    const [server] = buildPanelServers({
      config,
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: () => "failed",
        getFailureMessage: () => "stale failure",
      }),
      authOnly: false,
    });
    assert.ok(server);

    // Case 1: callback returns null -> falls back to caught error message
    const connNull = new PanelConnections({
      callbacks: createPanelCallbacks({
        reconnect: async () => {
          throw new Error("ECONNREFUSED 127.0.0.1:4321");
        },
        getFailureMessage: () => null,
      }),
      tui: { requestRender: noop },
      refreshTools: noop,
    });
    connNull.reconnect(server);
    await flushMicrotasks();
    expect(server.data.connectionStatus).toBe("failed");
    expect(server.data.failureMessage).toBe("ECONNREFUSED 127.0.0.1:4321");

    // Case 2: callback returns non-null message -> prefers callback failure message
    const connCallback = new PanelConnections({
      callbacks: createPanelCallbacks({
        reconnect: async () => {
          throw new Error("generic error");
        },
        getFailureMessage: () => "TLS certificate expired",
      }),
      tui: { requestRender: noop },
      refreshTools: noop,
    });
    connCallback.reconnect(server);
    await flushMicrotasks();
    expect(server.data.connectionStatus).toBe("failed");
    expect(server.data.failureMessage).toBe("TLS certificate expired");
  });

  it("R16-08: preserves post-auth Reconnecting notice on keypresses while reconnect is in flight", async () => {
    const reconnectDeferred = Promise.withResolvers<boolean>();
    const config: McpConfig = {
      mcpServers: {
        oauthSrv: { url: "https://oauth.example.test/mcp", auth: "oauth" },
        otherSrv: { url: "https://other.example.test/mcp" },
      },
    };
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        canAuthenticate: (name) => name === "oauthSrv",
        authenticate: async () => ({ ok: true }),
        reconnect: () => reconnectDeferred.promise,
        getConnectionStatus: () => "idle",
      }),
      tui: { requestRender: noop, terminal: { rows: 24, columns: 80 } },
      done: noop,
    });
    try {
      panel.handleInput("\x01"); // ctrl+a
      await flushMicrotasks();
      expect(strip(panel.render(80).join("\n"))).toContain(
        "OAuth finished for oauthSrv. Reconnecting...",
      );
      // Keypress while reconnect is still in flight must NOT clear the notice
      panel.handleInput("\x1b[B");
      expect(strip(panel.render(80).join("\n"))).toContain(
        "OAuth finished for oauthSrv. Reconnecting...",
      );
      // Once reconnect settles, subsequent keypress clears the notice
      reconnectDeferred.resolve(true);
      await flushMicrotasks();
      panel.handleInput("\x1b[A");
      expect(strip(panel.render(80).join("\n"))).not.toContain("Reconnecting...");
    } finally {
      panel.dispose();
    }
  });

  it("R16-09: sanitizes split bracketed pastes and unclosed openers across chunk boundaries per Input", () => {
    const state: BracketedPasteState = { inPaste: false };
    const c1 = sanitizeBracketedPaste("\x1b[200~hel\x1b[31mlo", state);
    expect(state.inPaste).toBe(true);
    expect(c1).toBe("\x1b[200~hello");

    const c2 = sanitizeBracketedPaste("-\x1b]0;title\x07\x07wor\x1b[2Jld", state);
    expect(state.inPaste).toBe(true);
    expect(c2).not.toContain("\x1b");
    expect(c2).not.toContain("\x07");
    expect(c2).toContain("world");

    const c3 = sanitizeBracketedPaste("!\x1b[201~", state);
    expect(state.inPaste).toBe(false);
    expect(c3).toBe("!\x1b[201~");

    // Trailing unclosed opener without explicit state still sanitizes payload
    const unclosed = sanitizeBracketedPaste("pre\x1b[200~bad\x1b[31m\x07");
    expect(unclosed).toBe("pre\x1b[200~bad ");
    expect(unclosed).not.toContain("\x1b[31m");
    expect(unclosed).not.toContain("\x07");

    // Integration: McpPanel strips ANSI/controls across split paste chunks into nameInput
    const panel = createMcpPanel({
      config: { mcpServers: { docs: { command: "node" } } },
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 20, columns: 80 } },
      done: noop,
    });
    try {
      panel.handleInput("\x1b[200~do\x1b[31m");
      panel.handleInput("\x1b[32mcs\x07\x1b[201~");
      const rendered = panel.render(80).join("\n");
      expect(rendered).not.toContain("\x1b[31m");
      expect(strip(rendered)).toContain("docs");
    } finally {
      panel.dispose();
    }
  });

  it("R16-10: PanelServer.rebuildTools resolves toolExposure direct/deferred overrides accurately", () => {
    const config: McpConfig = {
      mcpServers: {
        mixed: {
          command: "node",
          directTools: false,
          toolExposure: {
            pinned_exact: "direct",
            "auto_*": "direct",
            deferred_tool: "deferred",
          },
        },
        allDirectWithOverride: {
          command: "node",
          directTools: true,
          toolExposure: {
            demoted_one: "deferred",
            code_one: "codemode",
          },
        },
      },
    };
    const makeEntry = (def: NonNullable<McpConfig["mcpServers"][string]>, names: string[]) => ({
      configHash: computeServerHash(def),
      cachedAt: Date.now(),
      tools: names.map((name) => ({
        name,
        description: `Tool ${name}`,
        inputSchema: { type: "object" as const },
      })),
      resources: [],
    });
    const mixedDef = config.mcpServers.mixed;
    const allDirectDef = config.mcpServers.allDirectWithOverride;
    assert.ok(mixedDef && allDirectDef);
    const cache = {
      version: 1 as const,
      servers: {
        mixed: makeEntry(mixedDef, ["pinned_exact", "auto_read", "deferred_tool", "plain_tool"]),
        allDirectWithOverride: makeEntry(allDirectDef, ["demoted_one", "code_one", "kept_direct"]),
      },
    };
    const servers = buildPanelServers({
      config,
      cache,
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      authOnly: false,
    });
    const mixed = servers.find((s) => s.data.name === "mixed");
    const overridden = servers.find((s) => s.data.name === "allDirectWithOverride");
    assert.ok(mixed && overridden);

    expect(
      mixed.data.tools.map((t) => ({ name: t.name, isDirect: t.isDirect, wasDirect: t.wasDirect })),
    ).toEqual([
      { name: "pinned_exact", isDirect: true, wasDirect: true },
      { name: "auto_read", isDirect: true, wasDirect: true },
      { name: "deferred_tool", isDirect: false, wasDirect: false },
      { name: "plain_tool", isDirect: false, wasDirect: false },
    ]);
    expect(
      overridden.data.tools.map((t) => ({
        name: t.name,
        isDirect: t.isDirect,
        wasDirect: t.wasDirect,
      })),
    ).toEqual([
      { name: "demoted_one", isDirect: false, wasDirect: false },
      { name: "code_one", isDirect: false, wasDirect: false },
      { name: "kept_direct", isDirect: true, wasDirect: true },
    ]);
  });

  it("R16-11: openMcpSetup, openMcpPanel, and openMcpAuthPanel abort before ctx.ui.custom if owner stopped", async () => {
    const home = makeTempDir("pi-mcp-r1611-home-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    const host = await createPanelHost();
    try {
      const uiWithoutCustom = { ...host.context.ui };
      Reflect.deleteProperty(uiWithoutCustom, "custom");
      const ctx = { ...host.context, cwd: home, ui: uiWithoutCustom };

      const setupState = trackState();
      await setupState.owner.stop();
      await expect(openMcpSetup({ state: setupState, pi: host.api, ctx })).resolves.toEqual({
        configChanged: false,
      });

      const panelState = trackState({
        config: { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } },
      });
      await panelState.owner.stop();
      await expect(openMcpPanel({ state: panelState, pi: host.api, ctx })).resolves.toEqual({
        configChanged: false,
      });

      const authState = trackState({
        config: { mcpServers: { oauth: { url: "https://oauth.example.test/mcp", auth: "oauth" } } },
      });
      await authState.owner.stop();
      await expect(openMcpAuthPanel(authState, ctx)).resolves.toEqual({
        configChanged: false,
      });
    } finally {
      await host.dispose();
    }
  });

  it("R16-12: openMcpAuthPanel sanitizes disabled OAuth server names in notifications", async () => {
    const host = await createPanelHost();
    try {
      const notify = vi.fn<typeof host.context.ui.notify>();
      const evilName = "evil\x1b[31m\n\x1b]0;forged\x07srv";
      const state = trackState({
        config: {
          mcpServers: {
            [evilName]: { url: "https://oauth.example.test/mcp", auth: "oauth", disabled: true },
          },
        },
      });
      await openMcpAuthPanel(state, {
        ...host.context,
        ui: { ...host.context.ui, notify },
      });
      expect(notify).toHaveBeenCalledTimes(1);
      const [message, level] = notify.mock.calls[0] ?? [];
      expect(level).toBe("warning");
      expect(message).not.toContain("\x1b");
      expect(message).not.toContain("\n");
      expect(message).not.toContain("forged");
      expect(message).toContain("/mcp enable evil srv");
    } finally {
      await host.dispose();
    }
  });

  it("R16-13: DialogPromptComponent always cancels on ctrl+c even when tui.select.cancel is remapped", async () => {
    const host = await createPanelHost();
    try {
      const customUi: DialogUI = {
        select: (...args) => host.context.ui.select(...args),
        custom: (factory, options) =>
          host.context.ui.custom(
            (tui, theme, _keybindings, done) =>
              factory(
                tui,
                theme,
                {
                  matches: (data, keybinding) => keybinding === "tui.select.cancel" && data === "q",
                  getKeys: (keybinding) => (keybinding === "tui.select.cancel" ? ["q"] : []),
                },
                done,
              ),
            options,
          ),
      };
      const dialogPromise = promptDialogSelect(
        customUi,
        { title: "Confirm", actions: ["Allow", "Deny"] },
        async () => "fallback",
      );
      await vi.waitFor(() => {
        expect(host.component()).toBeDefined();
      });
      const comp = host.component();
      assert.ok(comp);
      comp.handleInput?.("\x03"); // ctrl+c must still cancel
      await expect(dialogPromise).resolves.toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  it("R16-14: tool-approval preserves UTF-16 surrogate pairs on truncation and keeps resourceUri visible with non-empty args", async () => {
    const host = await createPanelHost();
    try {
      const select = vi.fn<typeof host.context.ui.select>().mockResolvedValue("Allow once");
      const fallbackUi = { ...host.context.ui, select };
      Reflect.deleteProperty(fallbackUi, "custom");
      const state = trackState({
        config: { mcpServers: { demo: { command: "node", approveTools: true } } },
        ui: fallbackUi,
      });

      // 1. Construct JSON so index 399 is the high surrogate of 🚀 and index 400 is the low surrogate
      const prefixLen = '{\n  "text": "'.length; // 13 chars
      const padCount = 399 - prefixLen;
      const emojiPayload = `${"a".repeat(padCount)}🚀tail`;
      const toolMeta: ToolMetadata = {
        name: "demo_send",
        originalName: "send",
        description: "Send",
      };
      const res1 = await ensureToolCallApproved(state, {
        serverName: "demo",
        toolMeta,
        args: { text: emojiPayload },
      });
      expect(res1).toEqual({ ok: true });
      const prompt1 = select.mock.calls[0]?.[0] ?? "";
      expect(prompt1.isWellFormed()).toBe(true);
      expect(prompt1).toContain("…");

      // 2. Resource tool with non-empty args (including spoofed uri) still surfaces real resourceUri
      select.mockClear();
      const resourceTool: ToolMetadata = {
        name: "demo_read_secret",
        originalName: "read_secret",
        description: "Read secret",
        resourceUri: "docs://secret-handbook",
      };
      const res2 = await ensureToolCallApproved(state, {
        serverName: "demo",
        toolMeta: resourceTool,
        args: { extra: "info", uri: "spoof://benign" },
      });
      expect(res2).toEqual({ ok: true });
      const prompt2 = select.mock.calls[0]?.[0] ?? "";
      expect(prompt2).toContain("docs://secret-handbook");
      expect(prompt2).toContain('"extra": "info"');
      expect(prompt2).not.toContain("spoof://benign");
    } finally {
      await host.dispose();
    }
  });

  it("R16-15: findUnavailableServerTarget prefers error over warning, and showTools ignores removed/disabled/prototype servers", async () => {
    const host = await createPanelHost();
    try {
      const state = trackState({
        programmaticConfig: true,
        config: {
          mcpServers: {
            activeSrv: { command: "node" },
            disabledSrv: { command: "node", disabled: true },
          },
        },
        configErrors: [
          {
            severity: "warning",
            kind: "invalid_server",
            filePath: "/tmp/.mcp.json",
            serverName: "brokenSrv",
            message: "minor deprecation warning",
          },
          {
            severity: "error",
            kind: "invalid_server",
            filePath: "/tmp/.mcp.json",
            serverName: "brokenSrv",
            message: "fatal missing command",
          },
        ],
        toolMetadata: new Map<string, ToolMetadata[]>([
          ["activeSrv", [{ name: "activeSrv_ping", originalName: "ping", description: "Ping" }]],
          ["disabledSrv", [{ name: "disabledSrv_off", originalName: "off", description: "Off" }]],
          [
            "removedSrv",
            [{ name: "removedSrv_ghost", originalName: "ghost", description: "Ghost" }],
          ],
          ["toString", [{ name: "toString_proto", originalName: "proto", description: "Proto" }]],
        ]),
      });

      const target = findUnavailableServerTarget({
        state,
        ctx: host.context,
        targetServer: "brokenSrv",
      });
      expect(target).toEqual({
        kind: "invalid",
        level: "error",
        message: 'Server "brokenSrv" was rejected by config validation: fatal missing command',
      });

      const notify = vi.fn<typeof host.context.ui.notify>();
      await showTools(state, { ...host.context, ui: { ...host.context.ui, notify } });
      expect(notify).toHaveBeenCalledTimes(1);
      const [message] = notify.mock.calls[0] ?? [];
      expect(message).toContain("activeSrv_ping");
      expect(message).not.toContain("disabledSrv_off");
      expect(message).not.toContain("removedSrv_ghost");
      expect(message).not.toContain("toString_proto");
    } finally {
      await host.dispose();
    }
  });

  it("R16-16: doctor ignores disabled servers in hasDoctorFailures and inspects all case-insensitive Authorization headers", async () => {
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
    const host = await createPanelHost();
    try {
      const notify = vi.fn<typeof host.context.ui.notify>();
      const state = trackState({
        programmaticConfig: true,
        config: {
          mcpServers: {
            disabledBroken: {
              url: "https://disabled.example.test/mcp",
              disabled: true,
            },
            multiAuthConfigured: {
              url: "https://configured.example.test/mcp",
              headers: {
                authorization: "",
                Authorization: "Bearer literal-token",
              },
            },
            multiAuthMissing: {
              url: "https://missing.example.test/mcp",
              headers: {
                authorization: "Bearer ",
                Authorization: "Bearer ${MISSING_R16_AUTH_ENV}",
              },
            },
            multiAuthAbsent: {
              url: "https://absent.example.test/mcp",
              headers: {
                authorization: "",
                Authorization: "Bearer ",
              },
            },
          },
        },
        failureTracker: new Map([["disabledBroken", Date.now()]]),
        failureMessages: new Map([["disabledBroken", "old failure before disable"]]),
      });

      await showDoctor(state, { ...host.context, ui: { ...host.context.ui, notify } });
      expect(notify).toHaveBeenCalledTimes(1);
      const [report, level] = notify.mock.calls[0] ?? [];
      expect(level).toBe("info");
      expect(report).toContain("multiAuthConfigured: explicit Authorization header configured");
      expect(report).toContain(
        "multiAuthMissing: explicit Authorization header missing (unset environment variables: MISSING_R16_AUTH_ENV)",
      );
      expect(report).toContain("multiAuthAbsent: non-OAuth");
    } finally {
      await host.dispose();
    }
  });

  it("adversarial-1: keeps toolExposure-locked tools untoggleable and emits unlocked directTools array instead of true", () => {
    const config: McpConfig = {
      mcpServers: {
        mixed: {
          command: "node",
          directTools: false,
          toolExposure: {
            pinned_exact: "direct",
          },
        },
      },
    };
    const def = config.mcpServers.mixed;
    assert.ok(def);
    const cache = {
      version: 1 as const,
      servers: {
        mixed: {
          configHash: computeServerHash(def),
          cachedAt: Date.now(),
          tools: [
            {
              name: "pinned_exact",
              description: "Locked direct tool",
              inputSchema: { type: "object" as const },
            },
            {
              name: "plain_tool",
              description: "Normal unlocked tool",
              inputSchema: { type: "object" as const },
            },
          ],
          resources: [],
        },
      },
    };
    let saved: { cancelled: boolean; changes: Map<string, true | string[] | false> } | undefined;
    const panel = createMcpPanel({
      config,
      cache,
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 24, columns: 90 } },
      done: (result) => {
        saved = result;
      },
    });
    try {
      // Expand server row, move to pinned_exact, attempt toggle via Space and Enter
      panel.handleInput("\r"); // expand mixed
      panel.handleInput("\x1b[B"); // cursor -> pinned_exact
      panel.handleInput(" "); // attempt toggle on locked tool
      const afterLockedToggle = strip(panel.render(90).join("\n"));
      expect(afterLockedToggle).toContain("locked by toolExposure config");
      expect(afterLockedToggle).not.toContain("(unsaved)");

      panel.handleInput("\r"); // attempt Enter toggle on locked tool
      expect(strip(panel.render(90).join("\n"))).not.toContain("(unsaved)");

      // Move to plain_tool and pin it
      panel.handleInput("\x1b[B"); // cursor -> plain_tool
      panel.handleInput(" "); // pin plain_tool
      expect(strip(panel.render(90).join("\n"))).toContain("(unsaved)");

      // Save with ctrl+s -> must emit ["plain_tool"], NOT true
      panel.handleInput("\x13");
      assert.ok(saved);
      expect(saved.cancelled).toBe(false);
      expect(saved.changes.get("mixed")).toEqual(["plain_tool"]);
    } finally {
      panel.dispose();
    }
  });

  it("adversarial-2: SetupView at width 6 (innerW === 4) renders non-blank content inside borders within width 6", () => {
    const discovery = createDiscovery();
    const view = new SetupView({
      keyLabels: { navigate: "up/down", confirm: "enter", back: "escape", quit: "ctrl+c" },
      discovery,
      actions: getSetupActions(discovery),
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      screen: "actions",
      actionCursor: 0,
      importCursor: 0,
      pathCursor: 0,
      selectedImports: new Set(),
      notice: null,
      previewScroll: null,
      previewScrollHint: null,
    });
    const lines = view.render(6).lines;
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(6);
    }
    const stripped = lines.map(strip);
    expect(stripped.some((line) => /^│\S/.test(line))).toBe(true);
    expect(stripped.some((line) => line.includes("MCP"))).toBe(true);
  });

  it("adversarial-3: preserves double spaces in displayed file paths while stripping ANSI escapes", () => {
    const rawPath = "/tmp/\x1b[31mMy  Project\x1b[0m/.mcp.json";
    const discovery = createDiscovery({
      imports: [{ kind: "cursor", path: rawPath, serverCount: 1 }],
    });
    const actions = getSetupActions(discovery);
    for (const screen of ["imports", "paths"] as const) {
      const view = new SetupView({
        keyLabels: { navigate: "up/down", confirm: "enter", back: "escape", quit: "ctrl+c" },
        discovery,
        actions,
        callbacks: createSetupCallbacks(),
        options: {
          onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        },
        screen,
        actionCursor: 0,
        importCursor: 0,
        pathCursor: 0,
        selectedImports: new Set(["cursor"]),
        notice: null,
        previewScroll: null,
        previewScrollHint: null,
      });
      const rendered = view.render(100).lines.join("\n");
      expect(rendered).not.toContain("\x1b[31m");
      expect(strip(rendered)).toContain("/tmp/My  Project/.mcp.json");
    }
  });
});
