import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mouseEvent, noop } from "./helpers.ts";
import { createMcpPanel } from "../../mcp-panel.ts";
import { getSetupActions } from "../../mcp-setup-actions.ts";
import {
  createMcpSetupPanel,
  type SetupPanelCallbacks,
  type SetupPanelOptions,
} from "../../mcp-setup-panel.ts";
import { SetupPreview } from "../../mcp-setup-preview.ts";
import type { McpDiscoverySummary } from "../../config.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import type { PanelThemeInput } from "../../mcp-panel-text.ts";
import type { McpConfig, McpPanelCallbacks } from "../../types.ts";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function strip(input: string): string {
  return stripVTControlCharacters(input)
    .replaceAll("\x1b_pi:fc\x07", "")
    .replaceAll("\x1b_pi:/fc\x07", "");
}

function taggedTheme(): PanelThemeInput {
  return {
    fg: vi.fn<PanelThemeInput["fg"]>((token, text) => {
      const tag = token[0] ?? "x";
      return `<${tag}>${text}</${tag}>`;
    }),
    bold: vi.fn<PanelThemeInput["bold"]>((text) => `<b>${text}</b>`),
    italic: vi.fn<PanelThemeInput["italic"]>((text) => `<i>${text}</i>`),
    inverse: vi.fn<PanelThemeInput["inverse"]>((text) => `<v>${text}</v>`),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readSavedServers(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) {
    return {};
  }
  const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (isRecord(raw) && isRecord(raw["mcpServers"])) {
    return raw["mcpServers"];
  }
  return {};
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

function projectDiscovery(projectConfig: string): McpDiscoverySummary {
  const exists = existsSync(projectConfig);
  const serverCount = Object.keys(readSavedServers(projectConfig)).length;
  return createDiscovery({
    sources: [
      {
        id: "shared-project",
        label: "project standard MCP",
        path: projectConfig,
        exists,
        scope: "project",
        kind: "shared",
        serverCount,
      },
    ],
    hasAnyConfig: exists,
    hasAnyDetectedPaths: exists,
    totalServerCount: serverCount,
  });
}

function setupCallbacks(overrides: Partial<SetupPanelCallbacks> = {}): SetupPanelCallbacks {
  const preview = {
    path: "/tmp/x/.mcp.json",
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
    adoptImports: async () => ({ added: [], path: "/tmp/x" }),
    scaffoldProjectConfig: async () => ({ path: "/tmp/x/.mcp.json" }),
    addRepoPrompt: async () => ({ path: "/tmp/x", serverName: "repoprompt" }),
    addKnownServer: async (preset) => ({ path: "/tmp/x", serverName: preset.name }),
    openPath: () => Promise.resolve(),
    markSetupCompleted: noop,
    ...overrides,
  };
}

function panelCallbacks(overrides: Partial<McpPanelCallbacks> = {}): McpPanelCallbacks {
  return {
    reconnect: async () => true,
    canAuthenticate: () => false,
    authenticate: async () => ({ ok: false }),
    getConnectionStatus: () => "idle",
    refreshCacheAfterReconnect: () => null,
    ...overrides,
  };
}

function cacheEntry(config: McpConfig, serverName: string, tools: string[]) {
  const definition = config.mcpServers[serverName];
  if (!definition) {
    throw new Error(`Missing server ${serverName}`);
  }
  return {
    configHash: computeServerHash(definition),
    cachedAt: Date.now(),
    tools: tools.map((name) => ({
      name,
      description: `Project ${name}`,
      inputSchema: { type: "object" as const },
    })),
    resources: [],
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function longWritePreview() {
  return {
    path: "/tmp/x/.mcp.json",
    existed: false,
    changed: true,
    beforeText: "",
    afterText: "",
    diffText: [
      "- old",
      "+ new",
      ...Array.from({ length: 20 }, (_, index) => ` context ${index}`),
    ].join("\n"),
  };
}

function setupPanel(input: {
  rows: number;
  columns: number;
  discovery?: McpDiscoverySummary;
  callbacks?: Partial<SetupPanelCallbacks>;
  options?: Partial<SetupPanelOptions>;
  done?: () => void;
}) {
  return createMcpSetupPanel({
    discovery: input.discovery ?? createDiscovery(),
    callbacks: setupCallbacks(input.callbacks),
    options: {
      onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      ...input.options,
    },
    tui: { requestRender: noop, terminal: { rows: input.rows, columns: input.columns } },
    done: input.done ?? noop,
  });
}

describe("short terminal panel and setup rendering", () => {
  it("keeps the selected row, active filters, and primary actions visible at 30x6", () => {
    const config: McpConfig = { mcpServers: { docs: { command: "docs-mcp" } } };
    const panel = createMcpPanel({
      config,
      cache: { version: 2, servers: { docs: cacheEntry(config, "docs", ["search"]) } },
      provenance: new Map(),
      callbacks: panelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 6, columns: 30 } },
      done: noop,
    });
    const initial = strip(panel.render(30).join("\n"));
    expect(panel.render(30).length).toBeLessThanOrEqual(6);
    expect(initial).toContain("docs");
    expect(initial).toContain("enter expand/auth");

    for (const ch of "b") {
      panel.handleInput(ch);
    }
    panel.handleInput("?");
    panel.handleInput("x");
    const filteredLines = panel.render(30);
    const filtered = strip(filteredLines.join("\n"));
    expect(filteredLines.length).toBeLessThanOrEqual(6);
    expect(filtered).toMatch(/◎\s+b/);
    expect(filtered).toMatch(/desc:\s*x/);
    expect(filtered).toContain("No matching MCP servers.");
    expect(filtered).toContain("enter exit description");
    for (const width of [4, 8, 12, 14]) {
      expect(() => panel.render(width)).not.toThrow();
    }
    panel.dispose();
  });

  it("puts the selected discard choice and concise actions ahead of stats at 30x6", () => {
    const config: McpConfig = { mcpServers: { docs: { command: "docs-mcp" } } };
    const panel = createMcpPanel({
      config,
      cache: { version: 2, servers: { docs: cacheEntry(config, "docs", ["search"]) } },
      provenance: new Map(),
      callbacks: panelCallbacks(),
      tui: { requestRender: noop, terminal: { rows: 6, columns: 30 } },
      done: noop,
    });
    panel.focused = true;
    panel.handleInput(" ");
    panel.handleInput("\x1b");
    const lines = panel.render(30);
    const text = strip(lines.join("\n"));
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(text).toContain("Discard unsaved changes?");
    expect(text.indexOf("Keep & Close")).toBeGreaterThan(text.indexOf("Discard unsaved changes?"));
    expect(text).not.toContain("pin/unpin");
    expect(lines.join("\n")).not.toContain("\x1b_pi:c\x07");
    panel.dispose();
  });

  it("keeps filtered OAuth sign-in and failure notices visible at 30x6", async () => {
    const terminal = { rows: 6, columns: 30 };
    let resolveAuth: ((value: { ok: boolean; message?: string }) => void) | undefined;
    const authenticate = vi.fn<McpPanelCallbacks["authenticate"]>(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        }),
    );
    const panel = createMcpPanel({
      config: {
        mcpServers: { github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" } },
      },
      cache: null,
      provenance: new Map(),
      callbacks: panelCallbacks({
        canAuthenticate: () => true,
        getConnectionStatus: () => "needs-auth",
        authenticate,
      }),
      tui: { requestRender: noop, terminal },
      done: noop,
    });
    for (const ch of "git") {
      panel.handleInput(ch);
    }
    const filtered = strip(panel.render(30).join("\n"));
    expect(filtered).toMatch(/◎\s+git/);
    expect(filtered).toContain("github");
    expect(filtered).toContain("enter expand/auth");
    panel.handleInput("\r");
    expect(authenticate).toHaveBeenCalledWith("github");
    expect(strip(panel.render(30).join("\n"))).toContain("Authenticating github...");
    panel.handleInput("z");
    panel.handleInput("z");
    const noMatches = strip(panel.render(30).join("\n"));
    expect(noMatches).toContain("No matching MCP servers.");
    expect(noMatches).toContain("Authenticating github...");
    resolveAuth?.({ ok: false, message: "sign-in failed" });
    await flush();
    expect(strip(panel.render(30).join("\n"))).toContain("sign-in failed");
    expect(panel.render(30).length).toBeLessThanOrEqual(6);
    terminal.rows = 1;
    expect(panel.render(30)).toHaveLength(1);
    panel.dispose();
  });

  it("keeps setup selection, feedback, actions, and a one-line preview with separate scroll controls", () => {
    const terminal = { rows: 6, columns: 30 };
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: setupCallbacks(),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        configErrors: [
          {
            severity: "error",
            kind: "invalid_server",
            filePath: "/x",
            message: "URL invalid",
          },
        ],
      },
      tui: { requestRender: noop, terminal },
      done: noop,
    });
    const lines = panel.render(30);
    const text = strip(lines.join("\n"));
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(text).toContain("View example");
    expect(text).toContain("Config error");
    expect(text).toContain("invalid");
    expect(text).toContain("enter select");
    const controlLine = lines.find((line) => strip(line).includes("ctrl+u/ctrl+d scroll"));
    expect(controlLine).toBeDefined();
    expect(
      strip(controlLine ?? "")
        .replaceAll("│", "")
        .trim(),
    ).toBe("ctrl+u/ctrl+d scroll");
    expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
    panel.handleInput("\x04");
    const scrolled = strip(panel.render(30).join("\n"));
    expect(scrolled).not.toBe(text);
    expect(scrolled).toContain("View example");
    panel.handleInput("\x15");
    expect(strip(panel.render(30).join("\n"))).toBe(text);
    terminal.rows = 1;
    const tiny = panel.render(30);
    expect(tiny).toHaveLength(1);
    expect(strip(tiny.join("\n"))).toContain("View example");
    panel.dispose();
  });

  it.each(["actions", "paths"])(
    "keeps all config errors reachable in a short %s preview",
    (screen) => {
      const discovery = createDiscovery({
        imports: [{ kind: "cursor", path: "/tmp/cursor.json", serverCount: 1 }],
      });
      const panel = createMcpSetupPanel({
        discovery,
        callbacks: setupCallbacks(),
        options: {
          onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
          configErrors: Array.from({ length: 8 }, (_, index) => ({
            severity: "error",
            kind: "invalid_server",
            filePath: "/x",
            message: `issue-${index}`,
          })),
        },
        tui: { requestRender: noop, terminal: { rows: 6, columns: 64 } },
        done: noop,
      });
      if (screen === "paths") {
        const pathsIndex = getSetupActions(discovery).findIndex(
          (action) => action.id === "open-paths",
        );
        for (let i = 0; i < pathsIndex; i++) {
          panel.handleInput("\x1b[B");
        }
        panel.handleInput("\r");
      }
      const seen = new Set<string>();
      let output = strip(panel.render(64).join("\n"));
      while (!seen.has(output) && !output.includes("issue-7")) {
        seen.add(output);
        panel.handleInput("\x04");
        output = strip(panel.render(64).join("\n"));
      }
      expect(output).toContain("issue-7");
      panel.dispose();
    },
  );
});

describe("setup preview controls and references", () => {
  const renderText = (panel: ReturnType<typeof createMcpSetupPanel>, width: number): string =>
    strip(panel.render(width).join("\n"));
  const pressDown = (panel: ReturnType<typeof createMcpSetupPanel>, count = 1): void => {
    for (let index = 0; index < count; index++) {
      panel.handleInput("\x1b[B");
    }
  };
  const scrollHint = (panel: ReturnType<typeof createMcpSetupPanel>, width: number): string =>
    renderText(panel, width)
      .split("\n")
      .find((line) => line.includes("scroll")) ?? "";

  it("gives configured selection keys priority and preserves free preview bindings", async () => {
    const preview = longWritePreview();
    const nav = setupPanel({
      rows: 8,
      columns: 60,
      callbacks: { previewStarterProject: () => preview },
      options: {
        keybindings: new KeybindingsManager(TUI_KEYBINDINGS, {
          "tui.select.up": ["up", "ctrl+u"],
        }),
      },
    });
    try {
      const initial = renderText(nav, 60);
      expect(scrollHint(nav, 60)).toContain("ctrl+b/ctrl+d scroll");
      nav.handleInput("\x04");
      expect(renderText(nav, 60)).not.toBe(initial);
      nav.handleInput("\x02");
      expect(renderText(nav, 60)).toBe(initial);
      pressDown(nav);
      expect(renderText(nav, 60)).toContain("› Scaffold project");
      nav.handleInput("\x15");
      expect(renderText(nav, 60)).toContain("› View example");
    } finally {
      nav.dispose();
    }

    const scaffoldProjectConfig = vi.fn<SetupPanelCallbacks["scaffoldProjectConfig"]>(async () => ({
      path: "/tmp/x/.mcp.json",
    }));
    const confirm = setupPanel({
      rows: 8,
      columns: 60,
      callbacks: { previewStarterProject: () => preview, scaffoldProjectConfig },
      options: {
        keybindings: new KeybindingsManager(TUI_KEYBINDINGS, {
          "tui.select.confirm": ["enter", "ctrl+d"],
        }),
      },
    });
    try {
      pressDown(confirm);
      expect(scrollHint(confirm, 60)).toContain("ctrl+u/ctrl+f scroll");
      const before = renderText(confirm, 60);
      confirm.handleInput("\x06");
      expect(renderText(confirm, 60)).not.toBe(before);
      confirm.handleInput("\x15");
      expect(renderText(confirm, 60)).toBe(before);
      confirm.handleInput("\x04");
      await flush();
      expect(scaffoldProjectConfig).toHaveBeenCalledTimes(1);
    } finally {
      confirm.dispose();
    }
  });

  it("labels hidden-heading preset writes explicitly and keeps the heading at 100x40", () => {
    const compact = setupPanel({
      rows: 6,
      columns: 40,
      callbacks: { previewKnownServer: () => longWritePreview() },
    });
    try {
      pressDown(compact, 3);
      expect(renderText(compact, 40)).not.toContain("Add a known server");
      expect(renderText(compact, 40)).toContain("› Add DeepWiki");
      expect(renderText(compact, 40)).toContain("enter select");
    } finally {
      compact.dispose();
    }

    const wide = setupPanel({ rows: 40, columns: 100 });
    try {
      pressDown(wide, 3);
      const initial = wide.render(100).map(strip);
      expect(initial.findIndex((line) => line.includes("Add a known server"))).toBeGreaterThan(
        initial.findIndex((line) => line.includes("View example")),
      );
      for (const label of ["DeepWiki", "Context7", "Notion", "GitHub", "Chrome DevTools"]) {
        const lines = wide.render(100).map(strip);
        expect(lines.filter((line) => line.includes("Add a known server"))).toHaveLength(1);
        expect(lines.findIndex((line) => line.includes("Add a known server"))).toBeLessThan(
          lines.findIndex((line) => line.includes(`› ${label}`)),
        );
        pressDown(wide);
      }
    } finally {
      wide.dispose();
    }
  });

  it("keeps validation errors discoverable alongside the changed write line", () => {
    const panel = setupPanel({
      rows: 6,
      columns: 64,
      callbacks: { previewKnownServer: () => longWritePreview() },
      options: {
        configErrors: Array.from({ length: 4 }, (_, index) => ({
          severity: "error",
          kind: "invalid_server",
          filePath: "/x",
          message: `issue-${index}`,
        })),
      },
    });
    try {
      pressDown(panel, 3);
      const lines = panel.render(64);
      const initial = strip(lines.join("\n"));
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(initial).toContain("4 config errors");
      expect(initial).toContain("issue-0");
      expect(initial).not.toContain("- old");
      let diffVisible = false;
      for (let attempt = 0; attempt < 20 && !diffVisible; attempt++) {
        panel.handleInput("\x04");
        diffVisible = renderText(panel, 64).includes("- old");
      }
      expect(diffVisible).toBe(true);
    } finally {
      panel.dispose();
    }
  });

  it("labels compact warning-only diagnostics as warnings with warning styling", () => {
    const panel = setupPanel({
      rows: 6,
      columns: 100,
      callbacks: { previewKnownServer: () => longWritePreview() },
      options: {
        theme: taggedTheme(),
        configErrors: Array.from({ length: 4 }, (_, index) => ({
          severity: "warning" as const,
          kind: "invalid_server" as const,
          filePath: "/x",
          message: `warn-${index}`,
        })),
      },
    });
    try {
      pressDown(panel, 3);
      const lines = panel.render(100);
      const initial = lines.join("\n");
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(initial).toContain("4 config warnings");
      expect(initial).not.toContain("4 config errors");
      expect(initial).toContain("<w>4 config warnings</w>");
      let warningLine: string | undefined;
      for (let attempt = 0; attempt < 20 && warningLine === undefined; attempt++) {
        panel.handleInput("\x15");
        warningLine = panel.render(100).find((line) => line.includes("Config warning:"));
      }
      expect(warningLine).toContain("warn-");
      expect(warningLine).toContain("<w>Config warning:");
    } finally {
      panel.dispose();
    }
  });

  it("counts compact errors and warnings separately and styles error summaries", () => {
    const panel = setupPanel({
      rows: 6,
      columns: 100,
      callbacks: { previewKnownServer: () => longWritePreview() },
      options: {
        theme: taggedTheme(),
        configErrors: [
          ...Array.from({ length: 2 }, (_, index) => ({
            severity: "error" as const,
            kind: "invalid_server" as const,
            filePath: "/x",
            message: `error-${index}`,
          })),
          ...Array.from({ length: 2 }, (_, index) => ({
            severity: "warning" as const,
            kind: "invalid_server" as const,
            filePath: "/x",
            message: `warning-${index}`,
          })),
        ],
      },
    });
    try {
      pressDown(panel, 3);
      const initial = panel.render(100).join("\n");
      expect(initial).toContain("2 config errors, 2 config warnings");
      expect(initial).not.toContain("4 config errors");
      expect(initial).toContain("<e>2 config errors, 2 config warnings</e>");
    } finally {
      panel.dispose();
    }
  });

  it("advances clipped reference previews on Enter and wraps at the last page", () => {
    const panel = setupPanel({ rows: 8, columns: 60 });
    try {
      const initial = renderText(panel, 60);
      panel.handleInput("\r");
      const next = renderText(panel, 60);
      expect(next).not.toBe(initial);
      expect(next).toContain("› View example");
      let current = next;
      for (let attempt = 0; attempt < 20 && current !== initial; attempt++) {
        panel.handleInput("\r");
        current = renderText(panel, 60);
      }
      expect(current).toBe(initial);
      pressDown(panel, 2);
      const precedence = renderText(panel, 60);
      panel.handleInput("\r");
      expect(renderText(panel, 60)).not.toBe(precedence);
    } finally {
      panel.dispose();
    }
  });
});

describe("setup action refresh and import selection", () => {
  it.each(["close", "dispose"])(
    "ignores stale keyboard, click, and wheel input after %s",
    (ending) => {
      const scaffold = vi.fn<SetupPanelCallbacks["scaffoldProjectConfig"]>(async () => ({
        path: "/tmp/x/.mcp.json",
      }));
      const requestRender = vi.fn<() => void>();
      const done = vi.fn<() => void>();
      const panel = createMcpSetupPanel({
        discovery: createDiscovery(),
        callbacks: setupCallbacks({
          scaffoldProjectConfig: scaffold,
          previewStarterProject: longWritePreview,
        }),
        options: {
          onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        },
        tui: { requestRender, terminal: { rows: 10, columns: 64 } },
        done,
      });
      try {
        panel.handleInput("\x1b[B");
        const rows = panel.render(64);
        const previewRow = rows.findIndex((line) => strip(line).includes("- old"));
        const actionRow = rows.findIndex((line) => strip(line).includes("Scaffold project"));
        expect(previewRow).toBeGreaterThanOrEqual(0);
        expect(actionRow).toBeGreaterThanOrEqual(0);
        if (ending === "close") {
          panel.handleInput("\x03");
        } else {
          panel.dispose();
        }
        requestRender.mockClear();
        panel.handleInput("\r");
        expect(
          panel.handleMouse(mouseEvent({ type: "click", y: actionRow, button: "left" })),
        ).toBeUndefined();
        expect(
          panel.handleMouse(mouseEvent({ type: "wheel", y: actionRow, wheelDelta: 1 })),
        ).toBeUndefined();
        expect(
          panel.handleMouse(mouseEvent({ type: "wheel", y: previewRow, wheelDelta: 1 })),
        ).toBeUndefined();
        expect(scaffold).not.toHaveBeenCalled();
        expect(requestRender).not.toHaveBeenCalled();
        expect(panel.render(64)).toEqual(rows);
        expect(done).toHaveBeenCalledTimes(ending === "close" ? 1 : 0);
      } finally {
        panel.dispose();
      }
    },
  );

  it("keeps the first path selectable when the detected list empties and refills", () => {
    const entry = { kind: "cursor" as const, path: "/tmp/cursor.json", serverCount: 1 };
    const discovery = createDiscovery({ imports: [entry] });
    const openPath = vi.fn<SetupPanelCallbacks["openPath"]>(async () => {});
    const panel = setupPanel({ rows: 24, columns: 80, discovery, callbacks: { openPath } });
    try {
      const pathsIndex = getSetupActions(discovery).findIndex(
        (action) => action.id === "open-paths",
      );
      for (let index = 0; index < pathsIndex; index++) {
        panel.handleInput("\x1b[B");
      }
      panel.handleInput("\r");
      expect(strip(panel.render(80).join("\n"))).toContain(entry.path);
      discovery.imports.length = 0;
      panel.handleInput("\x1b[B");
      expect(strip(panel.render(80).join("\n"))).not.toContain(entry.path);
      discovery.imports.push(entry);
      panel.handleInput("\r");
      expect(openPath).toHaveBeenCalledExactlyOnceWith(entry.path);
    } finally {
      panel.dispose();
    }
  });

  it("renders detected paths without executing terminal controls and preserves styling", () => {
    const discovery = createDiscovery({
      imports: [
        {
          kind: "cursor",
          path: "/tmp/\x1b]0;forged title\x07\x1b[2J\x1bPpayload\x1b\\\x1b[31mconfig\x1b[0m\npath.json",
          serverCount: 1,
        },
      ],
    });
    const panel = setupPanel({ rows: 24, columns: 80, discovery });
    try {
      const pathsIndex = getSetupActions(discovery).findIndex(
        (action) => action.id === "open-paths",
      );
      for (let index = 0; index < pathsIndex; index++) {
        panel.handleInput("\x1b[B");
      }
      panel.handleInput("\r");
      const lines = panel.render(80);
      expect(lines.join("\n")).not.toContain("\x1b[31m");
      expect(lines.join("\n")).toContain("\x1b[36m›\x1b[0m /tmp/config path.json");
      expect(lines.join("\n")).not.toMatch(/forged title|payload|\x1b\[2J/);
      expect(strip(lines.join("\n"))).toContain("/tmp/config path.json");
      expect(lines.every((line) => visibleWidth(line) <= 80)).toBe(true);
    } finally {
      panel.dispose();
    }
  });

  it("wraps a decorated diff like plain JSON without losing indentation", () => {
    const preview = new SetupPreview({
      discovery: createDiscovery(),
      callbacks: setupCallbacks(),
      selectedImports: new Set(),
    });
    const clean = '+     "name":  "long value across lines"';
    const decorated =
      '+  \t\x1b]0;hidden title\x07"name":  "\x1b[2Jlong value\x1b[31m across lines\x1b[0m"';
    const format = (diffText: string) =>
      preview.formatWritePreview("Write preview", { ...longWritePreview(), diffText }, [], 22);
    const lines = format(decorated);
    expect(lines).toEqual(format(clean));
    expect(lines).toContain('+     "name":  "long');
    expect(lines.every((line) => visibleWidth(line) <= 22)).toBe(true);
  });

  it("refreshes scaffold and preset actions after writes without overwriting existing servers", async () => {
    const directory = tempDir("pi-mcp-setup-");
    const configPath = join(directory, ".mcp.json");
    const writeServer = (preset: { id: string; entry: unknown }): void => {
      writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: { ...readSavedServers(configPath), [preset.id]: preset.entry },
        }),
      );
    };
    const callbacks = setupCallbacks({
      refreshDiscovery: () => projectDiscovery(configPath),
      scaffoldProjectConfig: async () => {
        writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
        return { path: configPath };
      },
      addKnownServer: async (preset) => {
        writeServer({ id: preset.id, entry: preset.entry });
        return { path: configPath, serverName: preset.name };
      },
    });
    const scaffoldPanel = createMcpSetupPanel({
      discovery: projectDiscovery(configPath),
      callbacks,
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done: noop,
    });
    scaffoldPanel.handleInput("\x1b[B");
    scaffoldPanel.handleInput("\r");
    await flush();
    const scaffoldOutput = strip(scaffoldPanel.render(100).join("\n"));
    expect(scaffoldOutput).not.toContain("Scaffold project");
    expect(
      getSetupActions(projectDiscovery(configPath)).some((a) => a.id === "scaffold-project"),
    ).toBe(false);
    scaffoldPanel.dispose();

    const presetDiscovery = projectDiscovery(configPath);
    const terminal = { rows: 6, columns: 100 };
    const presetPanel = createMcpSetupPanel({
      discovery: presetDiscovery,
      callbacks,
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop, terminal },
      done: noop,
    });
    const deepWikiIndex = getSetupActions(presetDiscovery).findIndex(
      (action) => action.id === "add-known-server" && action.preset?.id === "deepwiki",
    );
    for (let i = 0; i < deepWikiIndex; i++) {
      presetPanel.handleInput("\x1b[B");
    }
    expect(strip(presetPanel.render(100).join("\n"))).toContain("Ask questions");
    presetPanel.handleInput("\x04");
    expect(strip(presetPanel.render(100).join("\n"))).not.toContain("Ask questions");
    presetPanel.handleInput("\r");
    await flush();
    const refreshed = projectDiscovery(configPath);
    expect(
      getSetupActions(refreshed).some(
        (action) => action.id === "add-known-server" && action.preset?.id === "deepwiki",
      ),
    ).toBe(false);
    const afterWrite = strip(presetPanel.render(100).join("\n"));
    expect(afterWrite).toContain("› Add Context7");
    expect(afterWrite).toContain("Look up current library");
    terminal.rows = 40;
    const presetOutput = strip(presetPanel.render(100).join("\n"));
    expect(presetOutput.match(/DeepWiki/g)?.length).toBe(1);
    expect(Object.keys(readSavedServers(configPath))).toEqual(["deepwiki"]);
    presetPanel.dispose();
  });

  it.each(["quit", "back", "dispose"])(
    "does not restart the timeout when a write settles after %s",
    async (close) => {
      vi.useFakeTimers();
      const done = vi.fn<() => void>();
      const write = Promise.withResolvers<{ path: string }>();
      const panel = createMcpSetupPanel({
        discovery: createDiscovery(),
        callbacks: setupCallbacks({ scaffoldProjectConfig: () => write.promise }),
        options: {
          onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
        },
        tui: { requestRender: noop },
        done,
      });
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      if (close === "dispose") {
        panel.dispose();
      } else {
        panel.handleInput(close === "back" ? "\x1b" : "\x03");
      }
      write.resolve({ path: "/tmp/x/.mcp.json" });
      await flush();
      expect(vi.getTimerCount()).toBe(0);
      expect(done).toHaveBeenCalledTimes(close === "dispose" ? 0 : 1);
      panel.dispose();
    },
  );

  it("compares imports against the committed selection and resumes timeout after save", async () => {
    vi.useFakeTimers();
    const done = vi.fn<() => void>();
    const adoptImports = vi.fn<SetupPanelCallbacks["adoptImports"]>(async (imports) => ({
      added: imports,
      path: "/tmp/x",
    }));
    const initialDiscovery = createDiscovery({
      imports: [
        { kind: "codex", path: "/tmp/codex.toml", serverCount: 1 },
        { kind: "cursor", path: "/tmp/cursor.json", serverCount: 1 },
      ],
      hostConfigs: [
        { kind: "codex", path: "/tmp/codex.toml", serverCount: 1, active: false },
        { kind: "cursor", path: "/tmp/cursor.json", serverCount: 1, active: false },
      ],
    });
    const activeDiscovery = createDiscovery({
      imports: initialDiscovery.imports,
      hostConfigs: initialDiscovery.imports.map((entry) => ({ ...entry, active: true })),
    });
    const panel = createMcpSetupPanel({
      discovery: initialDiscovery,
      callbacks: setupCallbacks({
        adoptImports,
        refreshDiscovery: () => activeDiscovery,
      }),
      options: {
        onboardingState: { version: 1, sharedConfigHintShown: false, setupCompleted: false },
      },
      tui: { requestRender: noop },
      done,
    });
    panel.handleInput("\r");
    panel.handleInput("\x1b[B");
    panel.handleInput(" ");
    panel.handleInput("\x1b");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(done).not.toHaveBeenCalled();
    panel.handleInput("\r");
    expect(strip(panel.render(100).join("\n"))).toContain("[x] codex");
    panel.handleInput("\r");
    await flush();
    expect(adoptImports).toHaveBeenCalledWith(["codex"]);
    expect(strip(panel.render(100).join("\n"))).toContain("Adopt detected compatibility imports");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toHaveBeenCalledTimes(1);
    panel.dispose();
  });
});

describe("panel search and reconnect behavior", () => {
  it("searches conjunctively, keeps zero-tool cached servers, and filters stale caches", () => {
    const config: McpConfig = {
      mcpServers: {
        docs: { command: "docs-mcp" },
        cold_billing: { url: "https://billing.example.test/mcp" },
      },
    };
    const searchEntry = cacheEntry(config, "docs", ["search_docs", "get_page"]);
    searchEntry.tools = [
      {
        name: "search_docs",
        description: "Search project documentation",
        inputSchema: { type: "object" },
      },
      { name: "get_page", description: "Fetch project page", inputSchema: { type: "object" } },
    ];
    const panel = createMcpPanel({
      config,
      cache: {
        version: 2,
        servers: { docs: searchEntry, cold_billing: cacheEntry(config, "cold_billing", []) },
      },
      provenance: new Map(),
      callbacks: panelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    expect(strip(panel.render(120).join("\n"))).toMatch(/cold_billing.*0 tools, 0 pinned/);
    for (const ch of "search") {
      panel.handleInput(ch);
    }
    panel.handleInput("?");
    for (const ch of "project") {
      panel.handleInput(ch);
    }
    const text = strip(panel.render(120).join("\n"));
    expect(text).toContain("search_docs");
    expect(text).not.toContain("get_page");
    expect(text).toContain("desc: project");
    panel.dispose();

    const staleConfig: McpConfig = {
      mcpServers: { docs: { url: "https://docs.example.test/mcp" } },
    };
    const staleCache = cacheEntry(
      { mcpServers: { docs: { url: "https://old.example.test/mcp" } } },
      "docs",
      ["stale_tool"],
    );
    const stalePanel = createMcpPanel({
      config: staleConfig,
      cache: { version: 2, servers: { docs: staleCache } },
      provenance: new Map(),
      callbacks: panelCallbacks(),
      tui: { requestRender: noop },
      done: noop,
    });
    const staleText = strip(stalePanel.render(100).join("\n"));
    expect(staleText).toContain("undiscovered");
    expect(staleText).not.toContain("stale_tool");
    stalePanel.dispose();
  });

  it("restores selection identity after reconnect and skips reconnect during OAuth", async () => {
    const config: McpConfig = { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } };
    const entry = cacheEntry(config, "docs", ["search", "get_page"]);
    const refreshed = {
      ...entry,
      tools: [
        { name: "extra", description: "Extra", inputSchema: { type: "object" as const } },
        ...entry.tools,
      ],
    };
    let connected = false;
    const panel = createMcpPanel({
      config,
      cache: { version: 2, servers: { docs: entry } },
      provenance: new Map(),
      callbacks: panelCallbacks({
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
    panel.handleInput("\r");
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    expect(strip(panel.render(100).join("\n"))).toMatch(/▸\s+○\s+get_page/);
    panel.handleInput("\x12");
    await flush();
    const output = strip(panel.render(100).join("\n"));
    expect(output).toContain("extra");
    expect(output).toMatch(/▸\s+○\s+get_page/);
    panel.dispose();

    let resolveAuth: ((value: { ok: boolean }) => void) | undefined;
    const reconnect = vi.fn<McpPanelCallbacks["reconnect"]>(async () => true);
    const authPanel = createMcpPanel({
      config: {
        mcpServers: { github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" } },
      },
      cache: null,
      provenance: new Map(),
      callbacks: panelCallbacks({
        canAuthenticate: () => true,
        getConnectionStatus: () => "needs-auth",
        authenticate: () =>
          new Promise((resolve) => {
            resolveAuth = resolve;
          }),
        reconnect,
      }),
      tui: { requestRender: noop },
      done: noop,
    });
    authPanel.handleInput("\r");
    authPanel.handleInput("\x12");
    expect(reconnect).not.toHaveBeenCalled();
    resolveAuth?.({ ok: true });
    await flush();
    expect(reconnect).toHaveBeenCalledWith("github", true);
    authPanel.dispose();
  });
});
