import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpPanel } from "../../mcp-panel.ts";
import {
  getMetadataCachePath,
  loadMetadataCache,
  type MetadataCache,
} from "../../metadata-cache.ts";
import type { McpConfig, McpPanelCallbacks, McpPanelResult } from "../../types.ts";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import {
  createPanelCallbacks,
  createServerCacheEntry,
  flushMicrotasks,
  mouseEvent,
  noop,
  stripCursorMarkers,
  stripPlain,
  stripSgr,
} from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function discardChoices(lines: readonly string[]): {
  labels: string[];
  selected: string | undefined;
} {
  const choices = lines
    .map((line) => ({ line, label: stripSgr(line).replace(/^│|│$/g, "").trim() }))
    .filter(({ label }) => /^(Discard|Keep & Close)$/.test(label));
  return {
    labels: choices.map(({ label }) => label),
    selected: choices.find(({ line }) => line.includes("\x1b[7m"))?.label,
  };
}

function createConfig(): McpConfig {
  return {
    mcpServers: {
      atlassian: { command: "npx", args: ["-y", "atlassian-mcp"] },
    },
  };
}

function createCache(config: McpConfig): MetadataCache {
  const atlassian = config.mcpServers["atlassian"];
  if (atlassian === undefined) {
    throw new Error("Expected atlassian server in panel test config");
  }
  return {
    version: 2,
    servers: {
      atlassian: createServerCacheEntry(atlassian, [
        {
          name: "search\u0007issues",
          description:
            "Search\r\n\x1b[31m\x9d8;;https://example.invalid/issues\x1b\\issues\x9d8;;\x1b\\\x1b[0m\tby query\u0000now",
          inputSchema: { type: "object" },
        },
        { name: "list_projects", description: "List projects", inputSchema: { type: "object" } },
      ]),
    },
  };
}

function createFailedPanel(
  connectionStatus: "failed" | "idle",
  failureMessage: string | null,
  width: number,
): string {
  const config = createConfig();
  const panel = createMcpPanel({
    config,
    cache: createCache(config),
    provenance: new Map(),
    callbacks: createPanelCallbacks({
      getConnectionStatus: () => connectionStatus,
      getFailureMessage: () => failureMessage,
    }),
    tui: { requestRender: noop },
    done: noop,
  });
  try {
    return stripSgr(panel.render(width).join("\n"));
  } finally {
    panel.dispose();
  }
}

function createPinnedPanel({
  terminal,
  done = noop,
  noticeLines,
}: {
  terminal?: { rows: number; columns: number };
  done?: (result: McpPanelResult) => void;
  noticeLines?: string[];
} = {}): ReturnType<typeof createMcpPanel> {
  const docs = { command: "docs-mcp", directTools: ["search"] };
  return createMcpPanel({
    config: { mcpServers: { docs } },
    cache: {
      version: 2,
      servers: {
        docs: createServerCacheEntry(docs, [
          { name: "search", description: "Search docs", inputSchema: { type: "object" } },
          { name: "details", description: "Read docs", inputSchema: { type: "object" } },
        ]),
      },
    },
    provenance: new Map(),
    callbacks: createPanelCallbacks(),
    tui: { requestRender: noop, ...(terminal ? { terminal } : {}) },
    done,
    ...(noticeLines ? { options: { noticeLines } } : {}),
  });
}

describe("mcp-panel rendering", () => {
  it("leaves a null server entry from the disk cache undiscovered", async () => {
    const directory = await makeTempDir("pi-mcp-panel-null-cache-");
    vi.stubEnv("PI_CODING_AGENT_DIR", directory);
    const path = getMetadataCachePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 2, servers: { atlassian: null } }));
    const panel = createMcpPanel({
      config: createConfig(),
      cache: loadMetadataCache(),
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      expect(stripSgr(panel.render(100).join("\n"))).toContain("atlassian  (undiscovered)");
    } finally {
      panel.dispose();
    }
  });

  it("renders MCP metadata as single-line display text", () => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\r");

      const lines = panel.render(120);
      const output = stripSgr(lines.join("\n"));

      expect(output).toContain("search issues");
      expect(output).toContain("Search issues by query now");
      expect(
        lines.some((line) =>
          /[\r\n\u0000-\u001f\u007f-\u009f]/.test(stripCursorMarkers(stripSgr(line))),
        ),
      ).toBe(false);
      expect(output).not.toContain("[31m");
      expect(output).not.toContain("\x1b]");
      expect(output).not.toContain("\x9d");
      expect(output).not.toContain("https://example.invalid/issues");
    } finally {
      panel.dispose();
    }
  });

  it.each([
    ["server space", [" "]],
    ["tool enter", ["\r", "\x1b[B", "\r"]],
    ["tool space", ["\r", "\x1b[B", " "]],
  ])("explains imported tool selections after %s", (_label, keys) => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map([
        ["atlassian", { path: "/pi/mcp.json", kind: "import", importKind: "cursor" }],
      ]),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      for (const key of keys) {
        panel.handleInput(key);
      }
      expect(stripSgr(panel.render(82).join("\n"))).toContain(
        "Only tool selections save to Pi config.",
      );
    } finally {
      panel.dispose();
    }
  });

  it.each([
    {
      label: "terminated OSC",
      notice: "Open \x1b]8;;https://example.invalid/notice\x07docs\x1b]8;;\x07 now",
      expected: "Open docs now",
      forbidden: "https://example.invalid/notice",
    },
    {
      label: "unterminated OSC",
      notice: "Open \x1b]8;;https://secret.invalid/truncated",
      expected: "Open",
      forbidden: "https://secret.invalid/truncated",
    },
  ])("sanitizes $label sequences in notice lines", ({ notice, expected, forbidden }) => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
      options: { noticeLines: [notice] },
    });
    try {
      const output = stripSgr(panel.render(120).join("\n"));
      expect(output).toContain(expected);
      expect(output).not.toContain("\x1b]");
      expect(output).not.toContain(forbidden);
    } finally {
      panel.dispose();
    }
  });

  it("renders the selected failure reason wrapped without truncating and hides it when idle", () => {
    const reason =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is it running?";
    const output = createFailedPanel("failed", reason, 60);

    expect(output).toContain("failed");
    for (const word of reason.split(/\s+/)) {
      expect(output).toContain(word);
    }
    expect(output.split("\n").filter((line) => /docker/i.test(line)).length).toBeGreaterThan(1);
    expect(output).not.toContain("…");
    expect(createFailedPanel("idle", "should not appear", 60)).not.toContain("should not appear");
  });

  it("focuses a tool below wrapped details, then consumes wheel during discard confirmation", () => {
    const config = createConfig();
    const done = vi.fn<(result: McpPanelResult) => void>();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        getConnectionStatus: () => "failed",
        getFailureMessage: () =>
          "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is it running?",
      }),
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput("\r");
      const width = 60;
      const lines = panel.render(width);
      const row = lines.findIndex((line) => line.includes("search issues"));
      const detail = lines.findIndex((line) => line.includes("Cannot connect"));
      const event = { button: "left", width, height: lines.length } as const;
      expect(panel.handleMouse(mouseEvent({ ...event, type: "press", y: detail }))).toBeUndefined();
      expect(panel.handleMouse(mouseEvent({ ...event, type: "press", y: row }))?.handled).toBe(
        true,
      );
      expect(panel.handleMouse(mouseEvent({ ...event, type: "click", y: row }))).toEqual({
        handled: true,
        focus: true,
        render: true,
      });
      expect(stripSgr(panel.render(width).join("\n"))).toContain("▸ ○ search issues");

      panel.handleInput("\r");
      panel.handleInput("\x1b");
      const prompt = panel.render(120).join("\n");
      expect(prompt).toContain("Keep & Close");
      expect(panel.handleMouse(mouseEvent({ type: "wheel", wheelDelta: -3 }))).toEqual({
        handled: true,
        render: false,
      });
      expect(panel.render(120).join("\n")).toBe(prompt);
      expect(done).not.toHaveBeenCalled();

      panel.handleInput("\r");
      expect(done).toHaveBeenCalledTimes(1);
      const result = done.mock.calls.at(0)?.[0];
      expect(result?.cancelled).toBe(false);
      expect(result?.changes.get("atlassian")).toEqual(["search\u0007issues"]);
    } finally {
      panel.dispose();
    }
  });

  it("clears stale mouse hit-targets when filtering shrinks the list", () => {
    const panel = createMcpPanel({
      config: {
        mcpServers: {
          alpha: { command: "node" },
          beta: { command: "node" },
          gamma: { command: "node" },
        },
      },
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 24, columns: 80 } },
      done: noop,
    });
    try {
      const gammaRow = panel
        .render(80)
        .map(stripPlain)
        .findIndex((line) => line.includes("gamma"));
      expect(gammaRow).toBeGreaterThanOrEqual(0);
      for (const ch of "alp") {
        panel.handleInput(ch);
      }
      expect(
        panel.handleMouse(mouseEvent({ type: "click", button: "left", y: gammaRow })),
      ).toBeUndefined();
    } finally {
      panel.dispose();
    }
  });

  it("drops box borders below width 4 and never overflows on narrow or NaN widths", () => {
    const panel = createMcpPanel({
      config: { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } },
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
          expect(stripPlain(line)).not.toMatch(/[│╭╮╰╯├┤]/);
        }
      }
      const linesAt4 = panel.render(4);
      expect(linesAt4.some((line) => stripPlain(line).includes("│"))).toBe(true);
      for (const line of linesAt4) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(4);
      }
    } finally {
      panel.dispose();
    }
  });

  it("keeps the selected row, active filters, and primary actions visible at 30x6", () => {
    const panel = createPinnedPanel({ terminal: { rows: 6, columns: 30 } });
    try {
      const initialLines = panel.render(30);
      const initial = stripPlain(initialLines.join("\n"));
      expect(initialLines.length).toBeLessThanOrEqual(6);
      expect(initial).toContain("docs");
      expect(initial).toContain("enter expand/auth");

      panel.handleInput("b");
      panel.handleInput("?");
      panel.handleInput("x");
      const filteredLines = panel.render(30);
      const filtered = stripPlain(filteredLines.join("\n"));
      expect(filteredLines.length).toBeLessThanOrEqual(6);
      expect(filtered).toMatch(/◎\s+b/);
      expect(filtered).toMatch(/desc:\s*x/);
      expect(filtered).toContain("No matching MCP servers.");
      expect(filtered).toContain("enter exit description");
    } finally {
      panel.dispose();
    }
  });

  it("keeps filtered OAuth sign-in and failure notices visible at 30x6 and 1-row terminals", async () => {
    const terminal = { rows: 6, columns: 30 };
    const auth = Promise.withResolvers<{ ok: boolean; message?: string }>();
    const authenticate = vi.fn<McpPanelCallbacks["authenticate"]>(() => auth.promise);
    const panel = createMcpPanel({
      config: {
        mcpServers: { github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" } },
      },
      cache: null,
      provenance: new Map(),
      callbacks: createPanelCallbacks({
        canAuthenticate: () => true,
        getConnectionStatus: () => "needs-auth",
        authenticate,
      }),
      tui: { requestRender: noop, terminal },
      done: noop,
    });
    try {
      for (const ch of "git") {
        panel.handleInput(ch);
      }
      const filtered = stripPlain(panel.render(30).join("\n"));
      expect(filtered).toMatch(/◎\s+git/);
      expect(filtered).toContain("github");
      expect(filtered).toContain("enter expand/auth");
      panel.handleInput("\r");
      expect(authenticate).toHaveBeenCalledWith("github");
      expect(stripPlain(panel.render(30).join("\n"))).toContain("Authenticating github...");
      panel.handleInput("z");
      panel.handleInput("z");
      const noMatches = stripPlain(panel.render(30).join("\n"));
      expect(noMatches).toContain("No matching MCP servers.");
      expect(noMatches).toContain("Authenticating github...");
      auth.resolve({ ok: false, message: "sign-in failed" });
      await flushMicrotasks();
      expect(stripPlain(panel.render(30).join("\n"))).toContain("sign-in failed");
      expect(panel.render(30).length).toBeLessThanOrEqual(6);
      terminal.rows = 1;
      expect(panel.render(30)).toHaveLength(1);
    } finally {
      panel.dispose();
    }
  });

  it.each([
    {
      label: "first-use with long notice lines",
      failed: false,
      expectedBeforeToggle: ["▸ ● search", "enter toggle pin"],
    },
    {
      label: "failed server reserving body rows",
      failed: true,
      expectedBeforeToggle: ["atlassian", "enter expand/auth"],
    },
  ])(
    "keeps both discard choices and navigation hint visible at 30x6 ($label)",
    ({ failed, expectedBeforeToggle }) => {
      const config = createConfig();
      const panel = failed
        ? createMcpPanel({
            config,
            cache: createCache(config),
            provenance: new Map(),
            callbacks: createPanelCallbacks({
              getConnectionStatus: () => "failed",
              getFailureMessage: () => "Cannot connect to the Docker daemon.",
            }),
            tui: { requestRender: noop, terminal: { rows: 6, columns: 30 } },
            done: noop,
          })
        : createPinnedPanel({
            terminal: { rows: 6, columns: 30 },
            noticeLines: [
              "Using standard MCP config from /project/.mcp.json.",
              "Pi only writes compatibility imports and adapter-specific overrides into Pi-owned files when needed.",
            ],
          });
      try {
        if (!failed) {
          panel.handleInput("\r");
          panel.handleInput("\x1b[B");
        }
        const beforeToggle = stripSgr(panel.render(30).join("\n"));
        for (const expectedText of expectedBeforeToggle) {
          expect(beforeToggle).toContain(expectedText);
        }
        panel.handleInput(" ");
        panel.handleInput("\x1b");

        const lines = panel.render(30);
        const text = stripSgr(lines.join("\n"));
        expect(lines.length).toBeLessThanOrEqual(6);
        expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
        expect(text).toContain("Discard unsaved changes?");
        expect(text).toContain("←/→ switch  enter choose");
        expect(text).not.toContain("pin/unpin");
        const before = discardChoices(lines);
        expect(before.labels.sort()).toEqual(["Discard", "Keep & Close"]);
        expect(before.selected).toBe("Keep & Close");

        panel.handleInput("\x1b[D");
        const selectedLines = panel.render(30);
        expect(selectedLines.length).toBeLessThanOrEqual(6);
        const after = discardChoices(selectedLines);
        expect(after.labels.sort()).toEqual(["Discard", "Keep & Close"]);
        expect(after.selected).toBe("Discard");
      } finally {
        panel.dispose();
      }
    },
  );

  it.each([
    { label: "pinned server", failed: false },
    { label: "failed server reserving body rows", failed: true },
  ])("keeps ctrl+s save visible during description search at 30x6 ($label)", ({ failed }) => {
    const done = vi.fn<(result: McpPanelResult) => void>();
    const config = createConfig();
    const panel = failed
      ? createMcpPanel({
          config,
          cache: createCache(config),
          provenance: new Map(),
          callbacks: createPanelCallbacks({
            getConnectionStatus: () => "failed",
            getFailureMessage: () => "Cannot connect to the Docker daemon.",
          }),
          tui: { requestRender: noop, terminal: { rows: 6, columns: 30 } },
          done,
        })
      : createPinnedPanel({ terminal: { rows: 6, columns: 30 }, done });
    try {
      if (!failed) {
        panel.handleInput("\r");
        panel.handleInput("\x1b[B");
      }
      panel.handleInput("?");
      const lines = panel.render(30);
      const text = stripSgr(lines.join("\n"));
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
      expect(text).toContain("desc:");
      expect(text).toContain("enter exit description");
      expect(text).toContain("ctrl+s save");

      if (!failed) {
        panel.handleInput(" ");
      }
      panel.handleInput("\x13");
      expect(done).toHaveBeenCalledWith({
        cancelled: false,
        changes: failed ? new Map() : new Map([["docs", false]]),
      });
    } finally {
      panel.dispose();
    }
  });
});
