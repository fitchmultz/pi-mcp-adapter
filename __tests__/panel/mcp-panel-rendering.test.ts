import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mouseEvent, noop } from "./helpers.ts";
import { createMcpPanel } from "../../mcp-panel.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  loadMetadataCache,
  type MetadataCache,
} from "../../metadata-cache.ts";
import type { McpConfig, McpPanelCallbacks, McpPanelResult } from "../../types.ts";

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

function stripCursorMarkers(input: string): string {
  return input
    .replaceAll(CURSOR_MARKER, "")
    .replaceAll("\x1b_pi:fc\x07", "")
    .replaceAll("\x1b_pi:/fc\x07", "");
}

function discardChoices(lines: readonly string[]): {
  labels: string[];
  selected: string | undefined;
} {
  const choices = lines
    .map((line) => ({ line, label: stripAnsi(line).replace(/^│|│$/g, "").trim() }))
    .filter(({ label }) => /^(Discard|Keep & Close)$/.test(label));
  return {
    labels: choices.map(({ label }) => label),
    selected: choices.find(({ line }) => line.includes("\x1b[7m"))?.label,
  };
}

function createCallbacks(): McpPanelCallbacks {
  return {
    reconnect: async () => true,
    canAuthenticate: () => false,
    authenticate: async () => ({ ok: false }),
    getConnectionStatus: () => "idle",
    refreshCacheAfterReconnect: () => null,
  };
}

function createConfig(): McpConfig {
  return {
    mcpServers: {
      atlassian: { command: "npx", args: ["-y", "atlassian-mcp"] },
    },
  };
}

function createFailedPanel(
  connectionStatus: "failed" | "idle",
  failureMessage: string | null,
  width: number,
): string {
  const config = createConfig();
  const callbacks: McpPanelCallbacks = {
    ...createCallbacks(),
    getConnectionStatus: () => connectionStatus,
    getFailureMessage: () => failureMessage,
  };
  const panel = createMcpPanel({
    config,
    cache: createCache(config),
    provenance: new Map(),
    callbacks,
    tui: { requestRender: noop },
    done: noop,
  });
  const output = stripAnsi(panel.render(width).join("\n"));
  panel.dispose();
  return output;
}

function createCache(config: McpConfig): MetadataCache {
  const atlassian = config.mcpServers["atlassian"];
  if (atlassian === undefined) {
    throw new Error("Expected atlassian server in panel test config");
  }
  return {
    version: 2,
    servers: {
      atlassian: {
        configHash: computeServerHash(atlassian),
        cachedAt: Date.now(),
        tools: [
          {
            name: "search\u0007issues",
            description:
              "Search\r\n\x1b[31m\x9d8;;https://example.invalid/issues\x1b\\issues\x9d8;;\x1b\\\x1b[0m\tby query\u0000now",
            inputSchema: { type: "object" },
          },
          { name: "list_projects", description: "List projects", inputSchema: { type: "object" } },
        ],
        resources: [],
      },
    },
  };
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
        docs: {
          configHash: computeServerHash(docs),
          cachedAt: Date.now(),
          tools: [
            { name: "search", description: "Search docs", inputSchema: { type: "object" } },
            { name: "details", description: "Read docs", inputSchema: { type: "object" } },
          ],
          resources: [],
        },
      },
    },
    provenance: new Map(),
    callbacks: createCallbacks(),
    tui: { requestRender: noop, ...(terminal ? { terminal } : {}) },
    done,
    ...(noticeLines ? { options: { noticeLines } } : {}),
  });
}

describe("mcp-panel rendering", () => {
  it("leaves a null server entry from the disk cache undiscovered", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-mcp-panel-null-cache-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", directory);
    try {
      const path = getMetadataCachePath();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ version: 2, servers: { atlassian: null } }));
      const panel = createMcpPanel({
        config: createConfig(),
        cache: loadMetadataCache(),
        provenance: new Map(),
        callbacks: createCallbacks(),
        tui: { requestRender: noop },
        done: noop,
      });
      try {
        expect(stripAnsi(panel.render(100).join("\n"))).toContain("atlassian  (undiscovered)");
      } finally {
        panel.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("renders MCP metadata as single-line display text", () => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: createCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\r");

    const lines = panel.render(120);
    const output = stripAnsi(lines.join("\n"));

    expect(output).toContain("search issues");
    expect(output).toContain("Search issues by query now");
    expect(
      lines.some((line) =>
        /[\r\n\u0000-\u001f\u007f-\u009f]/.test(stripCursorMarkers(stripAnsi(line))),
      ),
    ).toBe(false);
    expect(output).not.toContain("[31m");
    expect(output).not.toContain("\x1b]");
    expect(output).not.toContain("\x9d");
    expect(output).not.toContain("https://example.invalid/issues");
    panel.dispose();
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
      callbacks: createCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });

    for (const key of keys) {
      panel.handleInput(key);
    }
    const output = stripAnsi(panel.render(82).join("\n"));
    expect(output).toContain("Only tool selections save to Pi config.");
    panel.dispose();
  });

  it("sanitizes OSC sequences in notice lines before styling", () => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: createCallbacks(),
      tui: { requestRender: noop },
      done: noop,
      options: {
        noticeLines: ["Open \x1b]8;;https://example.invalid/notice\x07docs\x1b]8;;\x07 now"],
      },
    });

    const output = stripAnsi(panel.render(120).join("\n"));

    expect(output).toContain("Open docs now");
    expect(output).not.toContain("\x1b]");
    expect(output).not.toContain("https://example.invalid/notice");
    panel.dispose();
  });

  it("strips an unterminated OSC payload from notices", () => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: createCallbacks(),
      tui: { requestRender: noop },
      done: noop,
      options: { noticeLines: ["Open \x1b]8;;https://secret.invalid/truncated"] },
    });

    const output = stripAnsi(panel.render(120).join("\n"));

    expect(output).toContain("Open");
    expect(output).not.toContain("https://secret.invalid/truncated");
    panel.dispose();
  });

  it("renders the selected failure reason wrapped without truncating useful context", () => {
    const reason =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is it running?";
    const output = createFailedPanel("failed", reason, 60);

    expect(output).toContain("failed");
    for (const word of reason.split(/\s+/)) {
      expect(output).toContain(word);
    }
    expect(output.split("\n").filter((line) => /docker/i.test(line)).length).toBeGreaterThan(1);
    expect(output).not.toContain("…");
  });

  it("does not render a failure reason when the server is not failed", () => {
    expect(createFailedPanel("idle", "should not appear", 60)).not.toContain("should not appear");
  });

  it("focuses a tool below wrapped details, then consumes wheel during discard confirmation", () => {
    const config = createConfig();
    const done = vi.fn<(result: McpPanelResult) => void>();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: {
        ...createCallbacks(),
        getConnectionStatus: () => "failed",
        getFailureMessage: () =>
          "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is it running?",
      },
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
      expect(stripAnsi(panel.render(width).join("\n"))).toContain("▸ ○ search issues");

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

  it("centers the title between the panel border dashes", () => {
    const panel = createPinnedPanel();
    const line = panel.render(82)[0] ?? "";
    const match = /^╭(─+) MCP Servers (─+)╮$/.exec(stripAnsi(line));
    expect(visibleWidth(line)).toBe(82);
    expect(match).not.toBeNull();
    expect(Math.abs((match?.[1]?.length ?? 0) - (match?.[2]?.length ?? 0))).toBeLessThanOrEqual(1);
    panel.dispose();
  });

  it("keeps the selected discard choice and navigation hint visible at 30x6 on first use", () => {
    const panel = createPinnedPanel({
      terminal: { rows: 6, columns: 30 },
      noticeLines: [
        "Using standard MCP config from /project/.mcp.json.",
        "Pi only writes compatibility imports and adapter-specific overrides into Pi-owned files when needed.",
      ],
    });
    panel.handleInput("\r");
    panel.handleInput("\x1b[B");
    const firstUse = stripAnsi(panel.render(30).join("\n"));
    expect(firstUse).toContain("▸ ● search");
    expect(firstUse).toContain("enter toggle pin");

    panel.handleInput(" ");
    expect(stripAnsi(panel.render(30).join("\n"))).toContain("▸ ○ search");
    panel.handleInput("\x1b");

    const lines = panel.render(30);
    const text = stripAnsi(lines.join("\n"));
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
    expect(text).toContain("Discard unsaved changes?");
    expect(text).toContain("←/→ switch  enter choose");
    const before = discardChoices(lines);
    expect(before.labels.sort()).toEqual(["Discard", "Keep & Close"]);
    expect(before.selected).toBe("Keep & Close");

    panel.handleInput("\x1b[D");
    const selectedLines = panel.render(30);
    expect(selectedLines.length).toBeLessThanOrEqual(6);
    expect(stripAnsi(selectedLines.join("\n"))).toContain("←/→ switch  enter choose");
    const after = discardChoices(selectedLines);
    expect(after.labels.sort()).toEqual(["Discard", "Keep & Close"]);
    expect(after.selected).toBe("Discard");
    panel.dispose();
  });

  it("keeps both discard choices visible at 30x6 when a failed server reserves body rows", () => {
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: {
        ...createCallbacks(),
        getConnectionStatus: () => "failed",
        getFailureMessage: () => "Cannot connect to the Docker daemon.",
      },
      tui: { requestRender: noop, terminal: { rows: 6, columns: 30 } },
      done: noop,
    });
    try {
      panel.handleInput(" ");
      panel.handleInput("\x1b");
      const lines = panel.render(30);
      const text = stripAnsi(lines.join("\n"));
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
      expect(text).toContain("Discard unsaved changes?");
      expect(text).toContain("←/→ switch  enter choose");
      const choices = discardChoices(lines);
      expect(choices.labels.sort()).toEqual(["Discard", "Keep & Close"]);
      expect(choices.selected).toBe("Keep & Close");
    } finally {
      panel.dispose();
    }
  });

  it("shows ctrl+s save during description search without hiding the selected row", () => {
    const done = vi.fn<(result: McpPanelResult) => void>();
    const panel = createPinnedPanel({ terminal: { rows: 6, columns: 30 }, done });
    panel.handleInput("\r");
    panel.handleInput("\x1b[B");
    panel.handleInput("?");
    const lines = panel.render(30);
    const text = stripAnsi(lines.join("\n"));
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
    expect(text).toContain("desc:");
    expect(text).toContain("▸ ● search");
    expect(text).toContain("enter exit description");
    expect(text).toContain("space pin/unpin");
    expect(text).toContain("ctrl+s save");

    panel.handleInput(" ");
    const pending = stripAnsi(panel.render(30).join("\n"));
    expect(pending).toContain("▸ ○ search");
    expect(pending).toContain("ctrl+s save");
    panel.handleInput("\x13");
    expect(done).toHaveBeenCalledWith({ cancelled: false, changes: new Map([["docs", false]]) });
    panel.dispose();
  });

  it("keeps ctrl+s save visible during description search at 30x6 when a failed server reserves body rows", () => {
    const done = vi.fn<(result: McpPanelResult) => void>();
    const config = createConfig();
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks: {
        ...createCallbacks(),
        getConnectionStatus: () => "failed",
        getFailureMessage: () => "Cannot connect to the Docker daemon.",
      },
      tui: { requestRender: noop, terminal: { rows: 6, columns: 30 } },
      done,
    });
    try {
      panel.handleInput("?");
      const lines = panel.render(30);
      const text = stripAnsi(lines.join("\n"));
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
      expect(text).toContain("desc:");
      expect(text).toContain("enter exit description");
      expect(text).toContain("ctrl+s save");
      panel.handleInput("\x13");
      expect(done).toHaveBeenCalledWith({ cancelled: false, changes: new Map() });
    } finally {
      panel.dispose();
    }
  });
});
