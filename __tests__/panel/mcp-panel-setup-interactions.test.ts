import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpDiscoverySummary } from "../../config.ts";
import { getSetupActions } from "../../mcp-setup-actions.ts";
import {
  createMcpSetupPanel,
  type SetupPanelCallbacks,
  type SetupPanelOptions,
} from "../../mcp-setup-panel.ts";
import { SetupPreview, wrapSetupText } from "../../mcp-setup-preview.ts";
import {
  createDiscovery,
  createSetupCallbacks,
  defaultOnboardingState,
  flushMicrotasks,
  mouseEvent,
  noop,
  stripPlain,
  withTempDir,
} from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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
    callbacks: createSetupCallbacks(input.callbacks),
    options: {
      onboardingState: defaultOnboardingState(),
      ...input.options,
    },
    tui: { requestRender: noop, terminal: { rows: input.rows, columns: input.columns } },
    done: input.done ?? noop,
  });
}

function renderText(panel: ReturnType<typeof createMcpSetupPanel>, width: number): string {
  return stripPlain(panel.render(width).join("\n"));
}

function pressDown(panel: ReturnType<typeof createMcpSetupPanel>, count = 1): void {
  for (let index = 0; index < count; index++) {
    panel.handleInput("\x1b[B");
  }
}

describe("setup panel short-terminal and narrow-width rendering", () => {
  it("renders borderless below width 4 and never overflows on narrow or NaN widths", () => {
    const panel = setupPanel({ rows: 20, columns: 80 });
    try {
      for (const width of [Number.NaN, -3, 0, 1, 2, 3]) {
        const expected = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
        const lines = panel.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(expected);
          expect(stripPlain(line)).not.toMatch(/[│┌┐└┘├┤]/);
        }
      }
      for (const width of [4, 5, 6, 10, 16]) {
        const lines = panel.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
      const width6 = panel.render(6).map(stripPlain);
      expect(width6.some((line) => /^│\S/.test(line))).toBe(true);
      expect(width6.some((line) => line.includes("MCP"))).toBe(true);
    } finally {
      panel.dispose();
    }
  });

  it("keeps setup selection, feedback, actions, and a one-line preview with separate scroll controls", () => {
    const terminal = { rows: 6, columns: 30 };
    const panel = createMcpSetupPanel({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks(),
      options: {
        onboardingState: defaultOnboardingState(),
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
    try {
      const lines = panel.render(30);
      const text = stripPlain(lines.join("\n"));
      expect(lines.length).toBeLessThanOrEqual(6);
      expect(text).toContain("View example");
      expect(text).toContain("Config error");
      expect(text).toContain("invalid");
      expect(text).toContain("enter select");
      const controlLine = lines.find((line) => stripPlain(line).includes("ctrl+u/ctrl+d scroll"));
      expect(controlLine).toBeDefined();
      expect(
        stripPlain(controlLine ?? "")
          .replaceAll("│", "")
          .trim(),
      ).toBe("ctrl+u/ctrl+d scroll");
      expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
      panel.handleInput("\x04");
      const scrolled = stripPlain(panel.render(30).join("\n"));
      expect(scrolled).not.toBe(text);
      expect(scrolled).toContain("View example");
      panel.handleInput("\x15");
      expect(stripPlain(panel.render(30).join("\n"))).toBe(text);
      terminal.rows = 1;
      const tiny = panel.render(30);
      expect(tiny).toHaveLength(1);
      expect(stripPlain(tiny.join("\n"))).toContain("View example");
    } finally {
      panel.dispose();
    }
  });

  it.each(["actions", "paths"])(
    "keeps all config errors reachable in a short %s preview",
    (screen) => {
      const discovery = createDiscovery({
        imports: [{ kind: "cursor", path: "/tmp/cursor.json", serverCount: 1 }],
      });
      const panel = setupPanel({
        rows: 6,
        columns: 64,
        discovery,
        options: {
          configErrors: Array.from({ length: 8 }, (_, index) => ({
            severity: "error" as const,
            kind: "invalid_server" as const,
            filePath: "/x",
            message: `issue-${index}`,
          })),
        },
      });
      try {
        if (screen === "paths") {
          const pathsIndex = getSetupActions(discovery).findIndex(
            (action) => action.id === "open-paths",
          );
          pressDown(panel, pathsIndex);
          panel.handleInput("\r");
        }
        const seen = new Set<string>();
        let output = renderText(panel, 64);
        while (!seen.has(output) && !output.includes("issue-7")) {
          seen.add(output);
          panel.handleInput("\x04");
          output = renderText(panel, 64);
        }
        expect(output).toContain("issue-7");
      } finally {
        panel.dispose();
      }
    },
  );
});

describe("setup preview controls, diagnostics, and references", () => {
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
      await flushMicrotasks();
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
      const initial = wide.render(100).map(stripPlain);
      expect(initial.findIndex((line) => line.includes("Add a known server"))).toBeGreaterThan(
        initial.findIndex((line) => line.includes("View example")),
      );
      for (const label of ["DeepWiki", "Context7", "Notion", "GitHub", "Chrome DevTools"]) {
        const lines = wide.render(100).map(stripPlain);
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

  it("keeps prepended config errors visible first before scrolling to the changed write line", () => {
    const panel = setupPanel({
      rows: 6,
      columns: 64,
      callbacks: { previewKnownServer: () => longWritePreview() },
      options: {
        configErrors: Array.from({ length: 4 }, (_, index) => ({
          severity: "error" as const,
          kind: "invalid_server" as const,
          filePath: "/x",
          message: `issue-${index}`,
        })),
      },
    });
    try {
      pressDown(panel, 3);
      const lines = panel.render(64);
      const initial = stripPlain(lines.join("\n"));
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

  it.each([
    {
      label: "warning-only diagnostics",
      configErrors: Array.from({ length: 4 }, (_, index) => ({
        severity: "warning" as const,
        kind: "invalid_server" as const,
        filePath: "/x",
        message: `warn-${index}`,
      })),
      expectedSummary: "4 config warnings",
      detailPrefix: "Config warning:",
      expectedDetail: "warn-",
    },
    {
      label: "mixed errors and warnings",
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
      expectedSummary: "2 config errors, 2 config warnings",
      detailPrefix: "Config error:",
      expectedDetail: "error-",
    },
  ])(
    "summarizes compact $label accurately without conflating counts",
    ({ configErrors, expectedSummary, detailPrefix, expectedDetail }) => {
      const panel = setupPanel({
        rows: 6,
        columns: 100,
        callbacks: { previewKnownServer: () => longWritePreview() },
        options: { configErrors },
      });
      try {
        pressDown(panel, 3);
        const lines = panel.render(100);
        const initial = stripPlain(lines.join("\n"));
        expect(lines.length).toBeLessThanOrEqual(6);
        expect(initial).toContain(expectedSummary);
        expect(initial).not.toContain("4 config errors");
        let detailLine: string | undefined;
        for (let attempt = 0; attempt < 20 && detailLine === undefined; attempt++) {
          panel.handleInput("\x15");
          detailLine = panel
            .render(100)
            .map(stripPlain)
            .find((line) => line.includes(detailPrefix));
        }
        expect(detailLine).toContain(expectedDetail);
      } finally {
        panel.dispose();
      }
    },
  );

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

describe("setup sanitization, lifecycle, refresh, and import selection", () => {
  it("sanitizes untrusted ANSI, OSC, and DCS escapes across screens while preserving double spaces in paths", () => {
    expect(wrapSetupText("\x1b[31mred\x1b[0m text", 40)).toEqual(["red text"]);
    expect(wrapSetupText("\x1b[31mred", 6)).toEqual(["red"]);

    const evil = "\x1b]0;forged title\x07\x1b[2J\x1bPpayload\x1b\\\x1b[31mMy  Project\x1b[0m";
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
        { kind: "cursor", path: `/tmp/${evil}/host.json`, serverCount: 1, active: false },
      ],
      repoPrompt: {
        configured: false,
        executablePath: `/usr/local/bin/${evil}`,
        targetPath: `/tmp/${evil}/.mcp.json`,
        serverName: `rp-${evil}`,
        entry: { command: "repoprompt-mcp" },
      },
    });
    const actions = getSetupActions(discovery);
    const panel = setupPanel({
      rows: 24,
      columns: 100,
      discovery,
      callbacks: {
        previewRepoPrompt: () => ({
          path: `/tmp/${evil}/.mcp.json`,
          existed: false,
          changed: true,
          beforeText: "",
          afterText: "",
          diffText: `+ "${evil}"`,
        }),
      },
    });
    try {
      // Walk all actions (including adopt-imports, show-precedence, open-paths, add-repoprompt).
      for (let index = 0; index < actions.length; index++) {
        const lines = panel.render(100);
        const joined = lines.join("\n");
        expect(joined).not.toContain("\x1b[31m");
        expect(joined).not.toMatch(/forged title|payload|\x1b\[2J/);
        expect(lines.every((line) => visibleWidth(line) <= 100)).toBe(true);
        pressDown(panel);
      }

      // Open imports screen (action 0) and verify sanitization + double-space preservation.
      for (let index = 0; index < actions.length; index++) {
        panel.handleInput("\x1b[A");
      }
      panel.handleInput("\r");
      const importsRendered = panel.render(100).join("\n");
      expect(importsRendered).not.toContain("\x1b[31m");
      expect(importsRendered).not.toMatch(/forged title|payload|\x1b\[2J/);
      expect(stripPlain(importsRendered)).toContain("/tmp/My  Project/mcp.json");

      // Back to actions, open paths screen, and verify sanitization + double-space preservation.
      panel.handleInput("\x1b");
      const pathsIndex = actions.findIndex((action) => action.id === "open-paths");
      pressDown(panel, pathsIndex);
      panel.handleInput("\r");
      const pathsLines = panel.render(100);
      const pathsRendered = pathsLines.join("\n");
      expect(pathsRendered).not.toContain("\x1b[31m");
      expect(pathsRendered).not.toMatch(/forged title|payload|\x1b\[2J/);
      expect(stripPlain(pathsRendered)).toContain("/tmp/My  Project/mcp.json");
      expect(pathsLines.every((line) => visibleWidth(line) <= 100)).toBe(true);
    } finally {
      panel.dispose();
    }
  });

  it("wraps a decorated diff like plain JSON without losing indentation", () => {
    const preview = new SetupPreview({
      discovery: createDiscovery(),
      callbacks: createSetupCallbacks(),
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
        callbacks: createSetupCallbacks({
          scaffoldProjectConfig: scaffold,
          previewStarterProject: longWritePreview,
        }),
        options: { onboardingState: defaultOnboardingState() },
        tui: { requestRender, terminal: { rows: 10, columns: 64 } },
        done,
      });
      try {
        panel.handleInput("\x1b[B");
        const rows = panel.render(64);
        const previewRow = rows.findIndex((line) => stripPlain(line).includes("- old"));
        const actionRow = rows.findIndex((line) => stripPlain(line).includes("Scaffold project"));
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

  it("ignores back while busy and suppresses async continuations after close", async () => {
    const discovery = createDiscovery({
      imports: [{ kind: "cursor", path: "/tmp/cursor.json", serverCount: 1 }],
    });
    const actions = getSetupActions(discovery);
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
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender, terminal: { rows: 24, columns: 80 } },
      done,
    });
    try {
      pressDown(
        panel,
        actions.findIndex((action) => action.id === "adopt-imports"),
      );
      panel.handleInput("\r");
      expect(renderText(panel, 80)).toContain("[x] cursor");

      panel.handleInput("\r");
      panel.handleInput("\x1b");
      expect(renderText(panel, 80)).toContain("[x] cursor");
      expect(done).not.toHaveBeenCalled();

      panel.handleInput("\x03");
      expect(done).toHaveBeenCalledTimes(1);
      requestRender.mockClear();
      adopt.resolve({ added: ["cursor"], path: "/tmp/pi.json" });
      await flushMicrotasks();
      expect(markSetupCompleted).not.toHaveBeenCalled();
      expect(refreshDiscovery).not.toHaveBeenCalled();
      expect(requestRender).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }

    const openDeferred = Promise.withResolvers<undefined>();
    const pathRender = vi.fn<() => void>();
    const pathPanel = createMcpSetupPanel({
      discovery,
      callbacks: createSetupCallbacks({
        openPath: async () => {
          await openDeferred.promise;
        },
      }),
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender: pathRender, terminal: { rows: 24, columns: 80 } },
      done: noop,
    });
    try {
      pressDown(
        pathPanel,
        actions.findIndex((action) => action.id === "open-paths"),
      );
      pathPanel.handleInput("\r");
      pathPanel.handleInput("\r");
      pathPanel.handleInput("\x1b");
      expect(renderText(pathPanel, 80)).toContain("/tmp/cursor.json");
      pathPanel.dispose();
      pathRender.mockClear();
      openDeferred.reject(new Error("boom after close"));
      await flushMicrotasks();
      expect(pathRender).not.toHaveBeenCalled();
    } finally {
      pathPanel.dispose();
    }
  });

  it("clears stale mouse hit-targets when discovery shrinks after a write", async () => {
    let currentDiscovery = createDiscovery({
      imports: [
        { kind: "cursor", path: "/tmp/a.json", serverCount: 1 },
        { kind: "codex", path: "/tmp/b.toml", serverCount: 1 },
      ],
    });
    const setup = setupPanel({
      rows: 45,
      columns: 80,
      discovery: currentDiscovery,
      callbacks: {
        refreshDiscovery: () => currentDiscovery,
        scaffoldProjectConfig: async () => {
          currentDiscovery = createDiscovery();
          return { path: "/tmp/.mcp.json" };
        },
      },
    });
    try {
      const adoptRow = setup
        .render(80)
        .map(stripPlain)
        .findIndex((line) => line.includes("Adopt detected compatibility imports"));
      expect(adoptRow).toBeGreaterThanOrEqual(0);
      pressDown(
        setup,
        getSetupActions(currentDiscovery).findIndex((action) => action.id === "scaffold-project"),
      );
      setup.handleInput("\r");
      await flushMicrotasks();
      expect(
        setup.handleMouse(mouseEvent({ type: "click", button: "left", y: adoptRow })),
      ).toBeUndefined();
      setup.handleInput("\x1b[A");
      expect(renderText(setup, 80)).toContain("›");
    } finally {
      setup.dispose();
    }
  });

  it("keeps the first path selectable when the detected list empties and refills", () => {
    const entry = { kind: "cursor" as const, path: "/tmp/cursor.json", serverCount: 1 };
    const discovery = createDiscovery({ imports: [entry] });
    const openPath = vi.fn<SetupPanelCallbacks["openPath"]>(async () => {});
    const panel = setupPanel({ rows: 24, columns: 80, discovery, callbacks: { openPath } });
    try {
      pressDown(
        panel,
        getSetupActions(discovery).findIndex((action) => action.id === "open-paths"),
      );
      panel.handleInput("\r");
      expect(renderText(panel, 80)).toContain(entry.path);
      discovery.imports.length = 0;
      panel.handleInput("\x1b[B");
      expect(renderText(panel, 80)).not.toContain(entry.path);
      discovery.imports.push(entry);
      panel.handleInput("\r");
      expect(openPath).toHaveBeenCalledExactlyOnceWith(entry.path);
    } finally {
      panel.dispose();
    }
  });

  it("refreshes scaffold and preset actions after writes without overwriting existing servers", async () => {
    await withTempDir("pi-mcp-setup-", async (directory) => {
      const configPath = join(directory, ".mcp.json");
      const callbacks = createSetupCallbacks({
        refreshDiscovery: () => projectDiscovery(configPath),
        scaffoldProjectConfig: async () => {
          writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
          return { path: configPath };
        },
        addKnownServer: async (preset) => {
          writeFileSync(
            configPath,
            JSON.stringify({
              mcpServers: { ...readSavedServers(configPath), [preset.id]: preset.entry },
            }),
          );
          return { path: configPath, serverName: preset.name };
        },
      });
      const scaffoldPanel = createMcpSetupPanel({
        discovery: projectDiscovery(configPath),
        callbacks,
        options: { onboardingState: defaultOnboardingState() },
        tui: { requestRender: noop },
        done: noop,
      });
      try {
        scaffoldPanel.handleInput("\x1b[B");
        scaffoldPanel.handleInput("\r");
        await flushMicrotasks();
        expect(renderText(scaffoldPanel, 100)).not.toContain("Scaffold project");
        expect(
          getSetupActions(projectDiscovery(configPath)).some((a) => a.id === "scaffold-project"),
        ).toBe(false);
      } finally {
        scaffoldPanel.dispose();
      }

      const presetDiscovery = projectDiscovery(configPath);
      const terminal = { rows: 6, columns: 100 };
      const presetPanel = createMcpSetupPanel({
        discovery: presetDiscovery,
        callbacks,
        options: { onboardingState: defaultOnboardingState() },
        tui: { requestRender: noop, terminal },
        done: noop,
      });
      try {
        pressDown(
          presetPanel,
          getSetupActions(presetDiscovery).findIndex(
            (action) => action.id === "add-known-server" && action.preset?.id === "deepwiki",
          ),
        );
        expect(renderText(presetPanel, 100)).toContain("Ask questions");
        presetPanel.handleInput("\x04");
        expect(renderText(presetPanel, 100)).not.toContain("Ask questions");
        presetPanel.handleInput("\r");
        await flushMicrotasks();
        const refreshed = projectDiscovery(configPath);
        expect(
          getSetupActions(refreshed).some(
            (action) => action.id === "add-known-server" && action.preset?.id === "deepwiki",
          ),
        ).toBe(false);
        const afterWrite = renderText(presetPanel, 100);
        expect(afterWrite).toContain("› Add Context7");
        expect(afterWrite).toContain("Look up current library");
        terminal.rows = 40;
        expect(renderText(presetPanel, 100).match(/DeepWiki/g)?.length).toBe(1);
        expect(Object.keys(readSavedServers(configPath))).toEqual(["deepwiki"]);
      } finally {
        presetPanel.dispose();
      }
    });
  });

  it.each(["quit", "back", "dispose"])(
    "does not restart the timeout when a write settles after %s",
    async (close) => {
      vi.useFakeTimers();
      const done = vi.fn<() => void>();
      const write = Promise.withResolvers<{ path: string }>();
      const panel = createMcpSetupPanel({
        discovery: createDiscovery(),
        callbacks: createSetupCallbacks({ scaffoldProjectConfig: () => write.promise }),
        options: { onboardingState: defaultOnboardingState() },
        tui: { requestRender: noop },
        done,
      });
      try {
        panel.handleInput("\x1b[B");
        panel.handleInput("\r");
        if (close === "dispose") {
          panel.dispose();
        } else {
          panel.handleInput(close === "back" ? "\x1b" : "\x03");
        }
        write.resolve({ path: "/tmp/x/.mcp.json" });
        await flushMicrotasks();
        expect(vi.getTimerCount()).toBe(0);
        expect(done).toHaveBeenCalledTimes(close === "dispose" ? 0 : 1);
      } finally {
        panel.dispose();
      }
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
      callbacks: createSetupCallbacks({
        adoptImports,
        refreshDiscovery: () => activeDiscovery,
      }),
      options: { onboardingState: defaultOnboardingState() },
      tui: { requestRender: noop },
      done,
    });
    try {
      panel.handleInput("\r");
      panel.handleInput("\x1b[B");
      panel.handleInput(" ");
      panel.handleInput("\x1b");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(done).not.toHaveBeenCalled();
      panel.handleInput("\r");
      expect(renderText(panel, 100)).toContain("[x] codex");
      panel.handleInput("\r");
      await flushMicrotasks();
      expect(adoptImports).toHaveBeenCalledWith(["codex"]);
      expect(renderText(panel, 100)).toContain("Adopt detected compatibility imports");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      panel.dispose();
    }
  });
});
