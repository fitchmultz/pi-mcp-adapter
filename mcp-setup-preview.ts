import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ConfigWritePreview, McpDiscoverySummary } from "./config.ts";
import type { ImportKind } from "./types.ts";
import type { Action, SetupPanelCallbacks } from "./mcp-setup-contract.ts";
import { getDetectedPaths } from "./mcp-setup-actions.ts";
import { sanitizeDisplayText, sanitizeRowContent } from "./mcp-panel-text.ts";
import { stripTerminalEscapeSequences } from "./utils.ts";

function wrapAtWidth(text: string, width: number): string[] {
  if (width <= 1) {
    return [text];
  }
  return wrapTextWithAnsi(text, width);
}

export function wrapSetupText(text: string, width: number): string[] {
  const sanitized = sanitizeDisplayText(text);
  if (width <= 8) {
    return [sanitized];
  }
  const normalized = sanitized.trim().replace(/\s+/g, " ");
  return normalized.length > 0 ? wrapTextWithAnsi(normalized, width) : [""];
}

/** Strip terminal controls before measuring without collapsing JSON indentation or spacing. */
function wrapDiffLine(line: string, width: number): string[] {
  const display = sanitizeRowContent(stripTerminalEscapeSequences(line).replaceAll("\t", "   "));
  return wrapAtWidth(display, Math.max(1, width));
}

export function firstChangedPreviewLine(lines: readonly string[]): number {
  return lines.findIndex((line) => /^[+-] /.test(line));
}

interface PreviewState {
  discovery: McpDiscoverySummary;
  callbacks: SetupPanelCallbacks;
  selectedImports: ReadonlySet<ImportKind>;
}

export class SetupPreview {
  private readonly state: PreviewState;
  constructor(state: PreviewState) {
    this.state = state;
  }
  getActionPreview(action: Action | undefined, previewW: number): string[] {
    switch (action?.id) {
      case "adopt-imports":
        return this.getImportPreview(previewW);
      case "view-example":
      case "show-precedence":
        return this.referencePreview(action.id, previewW);
      case "open-paths":
        return this.formatPreview(
          getDetectedPaths(this.state.discovery).length > 0
            ? ["Detected paths:", ...getDetectedPaths(this.state.discovery)]
            : ["No config paths were detected."],
          previewW,
        );
      case "add-repoprompt": {
        const repoPrompt = this.state.discovery.repoPrompt;
        const preview = this.state.callbacks.previewRepoPrompt();
        if (!preview) {
          return this.formatPreview(
            ["RepoPrompt is not available to add from this setup screen."],
            previewW,
          );
        }
        return this.formatWritePreview(
          "RepoPrompt write preview",
          preview,
          [
            `Executable: ${repoPrompt.executablePath ?? "not found"}`,
            `Target: ${repoPrompt.targetPath ?? "n/a"}`,
            `Server name: ${repoPrompt.serverName ?? "repoprompt"}`,
          ],
          previewW,
        );
      }
      case "add-known-server": {
        const preset = action.preset;
        if (!preset) {
          return this.formatPreview(["Known server preset is unavailable."], previewW);
        }
        return this.formatWritePreview(
          `${preset.name} write preview`,
          this.state.callbacks.previewKnownServer(preset),
          [preset.summary],
          previewW,
        );
      }
      case "scaffold-project":
        return this.formatWritePreview(
          "Starter project `.mcp.json` write preview",
          this.state.callbacks.previewStarterProject(),
          [
            "This writes a minimal `.mcp.json` in the current project using the shared MCP layout.",
            "It intentionally avoids adding a fake placeholder server that would fail on first reload.",
          ],
          previewW,
        );
      case "close":
      case undefined:
        return this.formatPreview(["Close the setup flow."], previewW);
    }
  }

  getImportPreview(previewW: number): string[] {
    const selected = this.state.discovery.imports
      .filter((entry) => this.state.selectedImports.has(entry.kind))
      .map((entry) => entry.kind);
    if (selected.length === 0) {
      return this.formatPreview(
        [
          "No compatibility imports are selected.",
          "Use Space to select at least one import to preview the configuration write.",
        ],
        previewW,
      );
    }
    return this.formatWritePreview(
      "Compatibility import write preview",
      this.state.callbacks.previewImports(selected),
      [
        `Detected imports: ${this.state.discovery.imports.map((entry) => `${entry.kind} (${entry.serverCount} servers)`).join(", ")}`,
        "Selected imports are written into the Pi agent dir config as Pi-owned compatibility state.",
      ],
      previewW,
    );
  }

  private referencePreview(id: "view-example" | "show-precedence", previewW: number): string[] {
    if (id === "view-example") {
      const jsonLines = [
        "{",
        '  "mcpServers": {',
        '    "chrome-devtools": {',
        '      "command": "npx",',
        '      "args": ["-y", "chrome-devtools-mcp"]',
        "    }",
        "  }",
        "}",
      ];
      return [
        ...wrapSetupText("Example shared `.mcp.json`:", previewW),
        ...jsonLines.flatMap((line) => wrapDiffLine(line, previewW)),
        "",
        ...wrapSetupText(
          "Use Scaffold project `.mcp.json` when you want a safe empty shell instead of a live example server.",
          previewW,
        ),
      ];
    }
    const { discovery } = this.state;
    const sourceLines = discovery.sources.map((source, index) => {
      const details = [source.label];
      if (source.id === "native-pi-global" || source.id === "native-pi-project") {
        details.push("read-only native Pi config");
      }
      if (!source.exists) {
        details.push("missing");
      }
      if (source.serverCount > 0) {
        details.push(`${source.serverCount} server${source.serverCount === 1 ? "" : "s"}`);
      }
      return `${index + 1}. ${source.path} (${details.join(", ")})`;
    });
    return this.formatPreview(
      [
        "Read order (later entries win):",
        "Detected host configs are an opt-in lowest-precedence fallback.",
        ...(sourceLines.length > 0
          ? sourceLines
          : ["No config sources were resolved for this working directory."]),
        `Host discovery: ${discovery.hostConfigDiscovery}. Conflicts reported: ${discovery.conflicts.length}.`,
        ...discovery.conflicts
          .slice(0, 8)
          .map(
            (conflict) =>
              `${conflict.serverName}: ${conflict.sources.map((source) => source.path).join(" -> ")} (winner: ${conflict.winner.path})`,
          ),
        "Pi writes compatibility imports and adapter-only overrides to Pi-owned files.",
      ],
      previewW,
    );
  }

  formatPreview(lines: string[], width: number): string[] {
    const preview: string[] = [];
    for (const line of lines) {
      preview.push(...wrapSetupText(line, width));
    }
    return preview;
  }

  formatWritePreview(
    title: string,
    preview: ConfigWritePreview,
    intro: string[],
    width: number,
  ): string[] {
    const lines: string[] = [];
    for (const line of intro) {
      lines.push(...wrapSetupText(line, width));
    }
    if (intro.length > 0) {
      lines.push("");
    }
    lines.push(...wrapSetupText(`${title}: ${preview.path}`, width));
    lines.push(
      ...wrapSetupText(
        preview.existed
          ? "Existing file detected. Showing exact before/after diff."
          : "New file will be created. Showing exact content diff.",
        width,
      ),
    );
    lines.push("");
    for (const line of preview.diffText.split("\n")) {
      lines.push(...wrapDiffLine(line, width));
    }
    return lines;
  }
}
