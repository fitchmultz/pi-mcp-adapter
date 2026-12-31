import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CURSOR_MARKER, isFocusable, renderFakeCursor, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpPanel } from "../../mcp-panel.ts";
import {
  sanitizeBracketedPaste,
  type BracketedPasteState,
  type PanelThemeInput,
} from "../../mcp-panel-text.ts";
import type { MetadataCache } from "../../metadata-cache.ts";
import type { McpConfig, McpPanelCallbacks, McpPanelResult } from "../../types.ts";
import {
  createPanelCallbacks,
  createServerCacheEntry,
  flushMicrotasks,
  noop,
  stripCursorMarkers,
  stripPlain,
  stripSgr,
  withTempDir,
} from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function createSampleCache(config: McpConfig): MetadataCache {
  const servers: MetadataCache["servers"] = {};
  const docs = config.mcpServers["docs"];
  if (docs) {
    servers["docs"] = createServerCacheEntry(docs, [
      {
        name: "search_docs",
        description: "Search project documentation cleanly",
        inputSchema: { type: "object" },
      },
      { name: "get_page", description: "Fetch page body", inputSchema: { type: "object" } },
    ]);
  }
  const locked = config.mcpServers["locked"];
  if (locked) {
    servers["locked"] = createServerCacheEntry(locked, [
      {
        name: "hidden_tool",
        description: "Should not toggle when disabled",
        inputSchema: { type: "object" },
      },
    ]);
  }
  return { version: 2, servers };
}

describe("MCP-214 panel polish, input editing, search, and single-pass open", () => {
  it("emits no hardcoded ANSI escapes when a Pi theme is provided", () => {
    const theme: PanelThemeInput = {
      fg: (_token, text) => text,
      bold: (text) => text,
      italic: (text) => text,
      inverse: (text) => text,
    };
    const config: McpConfig = {
      mcpServers: {
        docs: { url: "https://docs.example.test/mcp" },
        brokenSrv: { url: "https://broken.example.test/mcp" },
      },
    };
    const panel = createMcpPanel({
      config,
      cache: createSampleCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: (name) => (name === "brokenSrv" ? "failed" : "connected"),
      }),
      tui: { requestRender: noop },
      done: noop,
      options: { theme },
    });
    try {
      const rendered = panel.render(220).join("\n");
      expect(rendered).toContain("failed");
      expect(rendered).not.toMatch(/\x1b\[[0-9;]*m/);
    } finally {
      panel.dispose();
    }
  });

  it("blocks Space and Enter on disabled servers", () => {
    const config: McpConfig = {
      mcpServers: { locked: { command: "node", disabled: true } },
    };
    const done = vi.fn<(result: McpPanelResult) => void>();
    const reconnect = vi.fn<McpPanelCallbacks["reconnect"]>(() => Promise.resolve(true));
    const panel = createMcpPanel({
      config,
      cache: createSampleCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        reconnect,
        getConnectionStatus: () => "disabled",
      }),
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput(" ");
      panel.handleInput("\r");

      const output = stripSgr(panel.render(100).join("\n"));
      expect(output).toContain("disabled");
      expect(output).not.toContain("(unsaved)");

      panel.handleInput("\x13");
      expect(done).toHaveBeenCalledWith({ cancelled: false, changes: new Map() });
      expect(reconnect).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  });

  it("maps real callback statuses for disabled, needs-auth, failed, and idle servers", async () => {
    await withTempDir("pi-mcp-panel-cb-home-", async (home) => {
      vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
      vi.stubEnv("HOME", home);
      vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));

      const { buildMcpPanelCallbacks } = await import("../../mcp-panel-callbacks.ts");
      const { createTestExtensionContext } = await import("../test-extension-context.ts");
      const { createTestState } = await import("../test-state.ts");

      const host = await createTestExtensionContext();
      const state = createTestState({
        config: {
          mcpServers: {
            locked: { command: "node", disabled: true },
            oauthSrv: { url: "https://oauth.example.test/mcp", auth: "oauth" },
            brokenSrv: { url: "https://broken.example.test/mcp" },
            idleSrv: { url: "https://idle.example.test/mcp" },
          },
        },
        failureTracker: new Map([["brokenSrv", Date.now()]]),
        failureMessages: new Map([["brokenSrv", "Dial timeout"]]),
      });
      try {
        const callbacks = await buildMcpPanelCallbacks(state, state.config, host.context);
        expect(callbacks.getConnectionStatus("locked")).toBe("disabled");
        expect(callbacks.getConnectionStatus("oauthSrv")).toBe("needs-auth");
        expect(callbacks.getConnectionStatus("brokenSrv")).toBe("failed");
        expect(callbacks.getConnectionStatus("idleSrv")).toBe("idle");
        expect(callbacks.getFailureMessage?.("brokenSrv")).toBe("Dial timeout");
      } finally {
        await state.owner.stop();
        await host.dispose();
      }
    });
  });

  it("pauses 60s inactivity auto-cancel while busy or dirty and resumes when idle and clean", async () => {
    vi.useFakeTimers();
    const config: McpConfig = {
      mcpServers: { docs: { url: "https://docs.example.test/mcp" } },
    };
    const reconnect = Promise.withResolvers<boolean>();
    const done = vi.fn<(result: McpPanelResult) => void>();
    const panel = createMcpPanel({
      config,
      cache: createSampleCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks({ reconnect: () => reconnect.promise }),
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput("\x12");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(done).not.toHaveBeenCalled();

      reconnect.resolve(true);
      await flushMicrotasks();

      panel.handleInput(" ");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(done).not.toHaveBeenCalled();

      panel.handleInput(" ");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toHaveBeenCalledWith({ cancelled: true, changes: new Map() });
    } finally {
      panel.dispose();
    }
  });

  it("keeps matching undiscovered and failed servers in search and renders token estimates", () => {
    const config: McpConfig = {
      mcpServers: {
        docs: { url: "https://docs.example.test/mcp", directTools: ["search_docs"] },
        cold_remote: { url: "https://cold.example.test/mcp", description: "Billing API server" },
        broken_remote: { url: "https://broken.example.test/mcp" },
      },
    };
    const panel = createMcpPanel({
      config,
      cache: createSampleCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: (name) => (name === "broken_remote" ? "failed" : "idle"),
        getFailureMessage: (name) => (name === "broken_remote" ? "Timeout waiting" : null),
      }),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\r");
      const fullView = stripSgr(panel.render(100).join("\n"));
      expect(fullView).toMatch(/search_docs ~\d+t/);
      expect(fullView).toMatch(/2 tools, 1 pinned \(~\d+\/\d+ tok\)/);
      expect(fullView).toMatch(/1 pinned \(~\d+ tok\) \/ 2 total \(~\d+ tok\)/);

      // Shift+R in Kitty CSI-u, combining grapheme cluster backspace, unbound Ctrl+P, encoded Space.
      panel.handleInput("\x1b[114:82;2u");
      for (const ch of "emotex") {
        panel.handleInput(ch);
      }
      panel.handleInput("\x1b[127;2u");
      panel.handleInput("e");
      panel.handleInput("\u0301");
      panel.handleInput("\x7f");
      panel.handleInput("\x10");
      panel.handleInput("\x1b[32u");
      const nameSearch = stripSgr(panel.render(100).join("\n"));
      expect(nameSearch).toContain(`◎  Remote${renderFakeCursor(" ")}`);
      expect(nameSearch).toContain("cold_remote");
      expect(nameSearch).toContain("broken_remote");
      expect(nameSearch).not.toContain("search_docs");

      panel.handleInput("\x1b");
      panel.handleInput("\x1b[47:63;2u");
      panel.handleInput("\x1b[27;2;66~");
      for (const ch of "illingxy") {
        panel.handleInput(ch);
      }
      panel.handleInput("\x1b[127;2u");
      panel.handleInput("\x1b[127u");
      panel.handleInput("e");
      panel.handleInput("\u0301");
      panel.handleInput("\x1b[127;2u");
      const descSearch = stripSgr(panel.render(100).join("\n"));
      expect(descSearch).toContain(`desc: Billing${renderFakeCursor(" ")}`);
      expect(descSearch).toContain("cold_remote");
    } finally {
      panel.dispose();
    }
  });

  it("supports Input editing, multi-codepoint emoji backspace, paste, and horizontal alignment", () => {
    const config: McpConfig = {
      mcpServers: {
        docs: { url: "https://docs.example.test/mcp" },
        cold_remote: { url: "https://cold.example.test/mcp", description: "Billing API server" },
      },
    };
    const panel = createMcpPanel({
      config,
      cache: createSampleCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      for (const ch of "clod") {
        panel.handleInput(ch);
      }
      panel.handleInput("\x1b[D");
      panel.handleInput("\x1b[D");
      panel.handleInput("\x7f");
      panel.handleInput("\x1b[C");
      panel.handleInput("l");
      const edited = stripCursorMarkers(stripSgr(panel.render(100).join("\n")));
      expect(edited).toContain("◎  cold");
      expect(edited).toContain("cold_remote");
      expect(edited).not.toContain("docs");

      panel.handleInput("\x1b[F");
      panel.handleInput("👨\u200d👩\u200d👧\u200d👦");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain(
        "◎  cold👨\u200d👩\u200d👧\u200d👦",
      );
      panel.handleInput("\x7f");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain("cold_remote");

      panel.handleInput("\x17");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain("docs");
      panel.handleInput("\x1f");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain("cold_remote");

      panel.handleInput("\x1b");
      panel.handleInput("\x1b[200~cold_remote\x1b[201~");
      const pastedName = stripCursorMarkers(stripSgr(panel.render(100).join("\n")));
      expect(pastedName).toContain("◎  cold_remote");
      expect(pastedName).not.toContain("desc:");

      // Pasting OSC/CSI/APC/control sequences strips them cleanly and supports multi-step undo.
      panel.handleInput("\x1b");
      panel.handleInput("abc");
      panel.handleInput(
        "\x1b[200~\x1b]52;c;ZXZpbA==\x07\x1b[?2004l\x1b_untrusted\x07cold\x07_remote\x1b[201~",
      );
      const withoutAllowed = stripCursorMarkers(stripSgr(panel.render(100).join("\n")));
      expect(withoutAllowed).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
      expect(withoutAllowed).toContain("◎  abccold _remote");

      panel.handleInput("\x1f");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain("◎  abc ");
      panel.handleInput("\x1f");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain("◎  search...");

      panel.handleInput("abcdef");
      panel.handleInput("\x1b[H");
      panel.handleInput("\x1b[200~\x1b[31mXY\x1b[0m\x1b[201~");
      panel.handleInput("Z");
      expect(stripCursorMarkers(stripSgr(panel.render(100).join("\n")))).toContain("◎  XYZabcdef");

      panel.handleInput("\x1b");
      panel.handleInput("?");
      panel.handleInput("👨\u200d👩\u200d👧\u200d👦");
      panel.handleInput("\x7f");
      panel.handleInput("\x1b[200~API server\x1b[201~");
      panel.handleInput("\x01");
      panel.handleInput("Billing ");
      const descLines = panel.render(100);
      for (const line of descLines) {
        expect(visibleWidth(line)).toBe(100);
      }
      const descText = stripCursorMarkers(stripSgr(descLines.join("\n")));
      expect(descText).toContain("desc: Billing API server");
      expect(descText).toContain("cold_remote");

      panel.handleInput("x".repeat(120));
      for (const line of panel.render(82)) {
        expect(visibleWidth(line)).toBe(82);
      }

      panel.handleInput("\x1b");
      const backToBrowse = stripCursorMarkers(stripSgr(panel.render(100).join("\n")));
      expect(backToBrowse).not.toContain("desc:");
      expect(backToBrowse).toContain("docs");
    } finally {
      panel.dispose();
    }
  });

  it("sanitizes split bracketed pastes and unclosed openers across chunk boundaries", () => {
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

    const unclosed = sanitizeBracketedPaste("pre\x1b[200~bad\x1b[31m\x07");
    expect(unclosed).toBe("pre\x1b[200~bad ");
    expect(unclosed).not.toContain("\x1b[31m");
    expect(unclosed).not.toContain("\x07");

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
      expect(stripPlain(rendered)).toContain("docs");
    } finally {
      panel.dispose();
    }
  });

  it("implements Focusable and propagates focused only to the active Input", () => {
    const config: McpConfig = {
      mcpServers: { docs: { url: "https://docs.example.test/mcp" } },
    };
    const panel = createMcpPanel({
      config,
      cache: createSampleCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      expect(isFocusable(panel)).toBe(true);
      expect(panel.focused).toBe(false);
      expect(panel.render(100).join("\n")).not.toContain(CURSOR_MARKER);

      panel.focused = true;
      const browseFocused = panel.render(100);
      expect(stripSgr(browseFocused[2] ?? "")).toContain(
        `${CURSOR_MARKER}${renderFakeCursor("s")}`,
      );
      expect(browseFocused.join("\n").split(CURSOR_MARKER)).toHaveLength(2);

      panel.handleInput("?");
      const descFocused = panel.render(100);
      expect(stripSgr(descFocused[2] ?? "")).toContain(
        `desc: ${CURSOR_MARKER}${renderFakeCursor(" ")}`,
      );
      expect(descFocused.join("\n").split(CURSOR_MARKER)).toHaveLength(2);

      panel.handleInput("\x1b");
      expect(stripSgr(panel.render(100)[2] ?? "")).toContain(
        `${CURSOR_MARKER}${renderFakeCursor("s")}`,
      );

      panel.handleInput(" ");
      panel.handleInput("\x1b");
      const confirmLines = panel.render(100).join("\n");
      expect(confirmLines).toContain("Discard unsaved changes?");
      expect(confirmLines).not.toContain(CURSOR_MARKER);

      panel.handleInput("\x1b");
      expect(stripSgr(panel.render(100)[2] ?? "")).toContain(
        `${CURSOR_MARKER}${renderFakeCursor("s")}`,
      );

      panel.focused = false;
      expect(panel.render(100).join("\n")).not.toContain(CURSOR_MARKER);
    } finally {
      panel.dispose();
    }
  });

  it("searches conjunctively, keeps zero-tool cached servers, and ignores stale caches", () => {
    const docs = { command: "docs-mcp" };
    const coldBilling = { url: "https://billing.example.test/mcp" };
    const panel = createMcpPanel({
      config: { mcpServers: { docs, cold_billing: coldBilling } },
      cache: {
        version: 2,
        servers: {
          docs: createServerCacheEntry(docs, [
            {
              name: "search_docs",
              description: "Search project documentation",
              inputSchema: { type: "object" },
            },
            {
              name: "get_page",
              description: "Fetch project page",
              inputSchema: { type: "object" },
            },
          ]),
          cold_billing: createServerCacheEntry(coldBilling, []),
        },
      },
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      expect(stripPlain(panel.render(120).join("\n"))).toMatch(/cold_billing.*0 tools, 0 pinned/);
      for (const ch of "search") {
        panel.handleInput(ch);
      }
      panel.handleInput("?");
      for (const ch of "project") {
        panel.handleInput(ch);
      }
      const text = stripPlain(panel.render(120).join("\n"));
      expect(text).toContain("search_docs");
      expect(text).not.toContain("get_page");
      expect(text).toContain("desc: project");
    } finally {
      panel.dispose();
    }

    const stalePanel = createMcpPanel({
      config: { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } },
      cache: {
        version: 2,
        servers: {
          docs: createServerCacheEntry({ url: "https://old.example.test/mcp" }, ["stale_tool"]),
        },
      },
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      const staleText = stripPlain(stalePanel.render(100).join("\n"));
      expect(staleText).toContain("undiscovered");
      expect(staleText).not.toContain("stale_tool");
    } finally {
      stalePanel.dispose();
    }
  });

  it("restores selection identity after reconnect and skips reconnect during OAuth", async () => {
    const docs = { url: "https://docs.example.test/mcp" };
    const entry = createServerCacheEntry(docs, ["search", "get_page"]);
    const refreshed = {
      ...entry,
      tools: [
        { name: "extra", description: "Extra", inputSchema: { type: "object" as const } },
        ...entry.tools,
      ],
    };
    let connected = false;
    const panel = createMcpPanel({
      config: { mcpServers: { docs } },
      cache: { version: 2, servers: { docs: entry } },
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: () => (connected ? "connected" : "idle"),
        reconnect: async () => {
          connected = true;
          return true;
        },
        refreshCacheAfterReconnect: () => refreshed,
      }),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\r");
      panel.handleInput("\x1b[B");
      panel.handleInput("\x1b[B");
      expect(stripPlain(panel.render(100).join("\n"))).toMatch(/▸\s+○\s+get_page/);
      panel.handleInput("\x12");
      await flushMicrotasks();
      const output = stripPlain(panel.render(100).join("\n"));
      expect(output).toContain("extra");
      expect(output).toMatch(/▸\s+○\s+get_page/);
    } finally {
      panel.dispose();
    }

    const auth = Promise.withResolvers<{ ok: boolean }>();
    const reconnect = vi.fn<McpPanelCallbacks["reconnect"]>(async () => true);
    const authPanel = createMcpPanel({
      config: {
        mcpServers: { github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" } },
      },
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        canAuthenticate: () => true,
        getConnectionStatus: () => "needs-auth",
        authenticate: () => auth.promise,
        reconnect,
      }),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      authPanel.handleInput("\r");
      authPanel.handleInput("\x12");
      expect(reconnect).not.toHaveBeenCalled();
      auth.resolve({ ok: true });
      await flushMicrotasks();
      expect(reconnect).toHaveBeenCalledWith("github", true);
    } finally {
      authPanel.dispose();
    }
  });

  it("reads each config file only once when opening /mcp", async () => {
    await withTempDir("pi-mcp-open-home-", async (home) => {
      await withTempDir("pi-mcp-open-proj-", async (project) => {
        vi.stubEnv("HOME", home);
        vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));

        const sharedPath = join(project, ".mcp.json");
        const piPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
        mkdirSync(join(project, ".pi", "fitch-mcp-adapter"), { recursive: true });
        writeFileSync(
          sharedPath,
          JSON.stringify({ mcpServers: { docs: { url: "https://docs.example.test/mcp" } } }),
        );
        writeFileSync(piPath, JSON.stringify({ mcpServers: { docs: { directTools: true } } }));

        vi.resetModules();
        const freshConfigImports = await import("../../config-imports.ts");
        const { openMcpPanel: openFreshPanel } = await import("../../commands.ts");
        const { createPanelHost: createFreshPanelHost } = await import("../fixtures/panel-host.ts");
        const { createTestState: createFreshState } = await import("../test-state.ts");

        const panelHost = await createFreshPanelHost();
        const state = createFreshState({
          config: {
            mcpServers: { docs: { url: "https://docs.example.test/mcp", directTools: true } },
          },
        });
        const spy = vi.spyOn(freshConfigImports, "readValidatedConfigWithDiagnostics");
        vi.spyOn(panelHost.context.ui, "custom").mockResolvedValue({
          cancelled: true,
          changes: new Map(),
        });
        try {
          await openFreshPanel({
            state,
            pi: panelHost.api,
            ctx: { ...panelHost.context, cwd: project },
          });
        } finally {
          await state.owner.stop();
          await panelHost.dispose();
        }

        const reads = new Map<string, number>();
        for (const [path] of spy.mock.calls) {
          reads.set(path, (reads.get(path) ?? 0) + 1);
        }
        expect(reads.get(sharedPath)).toBe(1);
        expect(reads.get(piPath)).toBe(1);
      });
    });
  });
});
