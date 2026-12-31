import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import assert from "node:assert/strict";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

describe("JSONC configuration writes", () => {
  useIsolatedConfigEnvironment();

  it("preserves JSONC and previews changes to ordered tool exposure rules", async () => {
    const { project } = createConfigWorkspace();
    const { previewSharedServerEntry, writeSharedServerEntry } = await import("../config.ts");
    const file = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(file), { recursive: true });
    const original = `{\n  // keep this comment\n  "mcpServers": {\n    "srv": { "command": "node" }\n  }\n}\n`;
    writeFileSync(file, original);
    chmodSync(file, 0o600);
    const noop = previewSharedServerEntry(file, "srv", { command: "node" });
    expect(noop.changed).toBe(false);
    expect(noop.beforeText).toBe(original);
    expect(noop.afterText).toBe(original);
    expect(noop.diffText).toBe("(no changes)");
    writeSharedServerEntry(file, "srv", { command: "node" });
    expect(readFileSync(file, "utf8")).toBe(original);

    const edit = previewSharedServerEntry(file, "srv", { command: "python" });
    expect(edit.diffText).toContain('"command": "python"');
    writeSharedServerEntry(file, "srv", { command: "python" });
    expect(readFileSync(file, "utf8")).toBe(edit.afterText);
    expect(edit.afterText).toContain("// keep this comment");

    const ordered = join(project, "ordered.jsonc");
    writeFileSync(
      ordered,
      `{\n  // ordered rules\n  "mcpServers": {\n    "srv": {\n      "command": "node",\n      "toolExposure": { "*": "hidden", "search": "direct" }\n    }\n  }\n}\n`,
    );
    const reordered = previewSharedServerEntry(ordered, "srv", {
      command: "node",
      toolExposure: { search: "direct", "*": "hidden" },
    });
    expect(reordered.changed).toBe(true);
    expect(reordered.afterText).toContain("// ordered rules");
    expect(reordered.afterText.indexOf('"search"')).toBeLessThan(
      reordered.afterText.indexOf('"*"'),
    );
  });

  it("writes existing and dangling symlink targets without replacing the link", async () => {
    const { project } = createConfigWorkspace();
    const { writeSharedServerEntry } = await import("../config.ts");
    const target = join(project, "target.json");
    writeJson(target, { mcpServers: {} });
    const alias = join(project, "alias.json");
    symlinkSync(target, alias);
    writeSharedServerEntry(alias, "linked", { command: "node" });
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    const linked: unknown = JSON.parse(readFileSync(target, "utf8"));
    expect(linked).toMatchObject({ mcpServers: { linked: { command: "node" } } });

    const dangling = join(project, "dangling.json");
    symlinkSync(join("missing", "created.json"), dangling);
    writeSharedServerEntry(dangling, "linked", { command: "node" });
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(project, "missing", "created.json"), "utf8"))).toEqual({
      mcpServers: { linked: { command: "node" } },
    });
  });

  it("removes the sole trailing-comma override when re-enabling an inherited server", async () => {
    const { project } = createConfigWorkspace();
    const { loadMcpConfig, writeProjectServerDisabledOverride } = await import("../config.ts");
    writeJson(join(project, ".mcp.json"), { mcpServers: { srv: { command: "node" } } });
    const path = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `{
      "mcpServers": {
        // Project overrides
        "srv": { "disabled": true, } /* keep, too */,
      },
    }\n`,
    );
    expect(loadMcpConfig(undefined, project).mcpServers["srv"]?.disabled).toBe(true);
    expect(writeProjectServerDisabledOverride(undefined, project, "srv", false)).toEqual({
      path,
      changed: true,
    });
    const text = readFileSync(path, "utf8");
    const errors: ParseError[] = [];
    const persisted: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
    expect(errors).toEqual([]);
    expect(persisted).toEqual({ mcpServers: {} });
    expect(text).toContain("// Project overrides");
    expect(text).toContain("/* keep, too */");
    expect(loadMcpConfig(undefined, project).mcpServers["srv"]).toEqual({ command: "node" });
  });

  it("preserves sibling comments when re-enabling server overrides", async () => {
    const { project } = createConfigWorkspace();
    const { writeProjectServerDisabledOverride } = await import("../config.ts");
    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        calendar: { command: "calendar-server" },
        mail: { command: "mail-server" },
      },
    });
    const path = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `{
  "mcpServers": {
    "calendar": {
      // Keep the calendar field comment
      "command": "calendar-local",
      "disabled": true
    },
    // Keep the mail comment
    "mail": { "disabled": true }
  }
}\n`,
    );
    expect(writeProjectServerDisabledOverride(undefined, project, "calendar", false)).toEqual({
      path,
      changed: true,
    });
    expect(writeProjectServerDisabledOverride(undefined, project, "mail", false)).toEqual({
      path,
      changed: true,
    });
    const text = readFileSync(path, "utf8");
    expect(parseJsonc(text, [], { allowTrailingComma: true })).toEqual({
      mcpServers: { calendar: { command: "calendar-local" } },
    });
    expect(text).toContain("// Keep the calendar field comment");
    expect(text).toContain("// Keep the mail comment");
  });

  it("does not block server re-enable on unrecognized import entries", async () => {
    const { project } = createConfigWorkspace();
    const { writeProjectServerDisabledOverride } = await import("../config.ts");
    writeJson(join(project, ".mcp.json"), {
      mcpServers: { srv: { command: "node", disabled: true } },
    });
    const adapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(adapterPath, {
      imports: ["cursor", "not-a-host"],
      mcpServers: { srv: { disabled: true } },
    });
    expect(writeProjectServerDisabledOverride(undefined, project, "srv", false)).toEqual({
      path: adapterPath,
      changed: true,
    });
    const persisted: unknown = JSON.parse(readFileSync(adapterPath, "utf8"));
    expect(persisted).toMatchObject({ mcpServers: { srv: { disabled: false } } });
  });

  it("shares JSONC-preserving compatibility previews with actual writes", async () => {
    const { project } = createConfigWorkspace();
    const { ensureCompatibilityImports, previewCompatibilityImports } =
      await import("../config.ts");
    const sharedPath = join(project, ".mcp.json");
    const adapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(adapterPath), { recursive: true });
    const original = `{\n  // imports comment\n  "imports": ["cursor"],\n  "mcpServers": {}\n}\n`;
    writeFileSync(adapterPath, original);
    writeJson(sharedPath, { mcpServers: {} });
    const preview = previewCompatibilityImports(["cursor"], sharedPath, project);
    expect(preview.path).toBe(adapterPath);
    expect(preview.changed).toBe(false);
    expect(preview.beforeText).toBe(original);
    expect(preview.afterText).toBe(original);
    expect(ensureCompatibilityImports(["cursor"], sharedPath, project)).toEqual({
      path: adapterPath,
      added: [],
    });
    expect(readFileSync(adapterPath, "utf8")).toBe(original);

    writeFileSync(
      adapterPath,
      `{\n  "imports": [\n    "cursor" // existing import\n  ],\n  "mcpServers": {}\n}\n`,
    );
    const appendPreview = previewCompatibilityImports(["cursor", "codex"], sharedPath, project);
    expect(appendPreview.changed).toBe(true);
    expect(appendPreview.afterText).toContain("// existing import");
    expect(ensureCompatibilityImports(["cursor", "codex"], sharedPath, project)).toEqual({
      path: adapterPath,
      added: ["codex"],
    });
    expect(readFileSync(adapterPath, "utf8")).toBe(appendPreview.afterText);

    writeFileSync(adapterPath, `{"imports": ["cursor"], "mcpServers": "not-an-object"}\n`);
    const noop = previewCompatibilityImports(["cursor"], sharedPath, project);
    expect(noop.changed).toBe(false);
    expect(ensureCompatibilityImports(["cursor"], sharedPath, project)).toEqual({
      path: adapterPath,
      added: [],
    });

    writeFileSync(adapterPath, `{"imports": [42, "cursor", {"kind": "kept"}], "mcpServers": {}}\n`);
    expect(ensureCompatibilityImports(["cursor", "codex"], sharedPath, project)).toEqual({
      path: adapterPath,
      added: ["codex"],
    });
    expect(JSON.parse(readFileSync(adapterPath, "utf8"))).toEqual({
      imports: [42, "cursor", { kind: "kept" }, "codex"],
      mcpServers: {},
    });
  });

  it("reports an unreadable config directory when previewing an edit", async () => {
    const { project } = createConfigWorkspace();
    const { previewSharedServerEntry } = await import("../config.ts");
    const path = join(project, ".mcp.json");
    mkdirSync(path);
    let caught: unknown;
    try {
      previewSharedServerEntry(path, "server", { command: "node" });
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof Error);
    expect(caught.message).toContain(`Cannot read MCP config at ${path}:`);
    expect(caught.cause).toMatchObject({ code: "EISDIR" });
  });

  it.skipIf(process.platform === "win32")(
    "creates private configs under a restrictive umask and preserves existing permissions",
    async () => {
      const { project } = createConfigWorkspace();
      const { writeStarterProjectConfig, writeSharedServerEntry } = await import("../config.ts");
      const originalUmask = process.umask(0o277);
      try {
        const starterPath = writeStarterProjectConfig(project);
        const sharedPath = join(project, "shared.json");
        writeSharedServerEntry(sharedPath, "server", { command: "node" });
        expect(statSync(starterPath).mode & 0o777).toBe(0o600);
        expect(statSync(sharedPath).mode & 0o777).toBe(0o600);
        chmodSync(sharedPath, 0o644);
        writeSharedServerEntry(sharedPath, "server", { command: "python" });
        expect(statSync(sharedPath).mode & 0o777).toBe(0o644);
      } finally {
        process.umask(originalUmask);
      }
    },
  );
});
