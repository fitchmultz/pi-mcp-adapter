import { useIsolatedConfigEnvironment, writeJson } from "./config-test-harness.ts";
import assert from "node:assert/strict";
import { isConfigObject } from "../config-validation.ts";
import { describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

describe("config provenance and writes", () => {
  useIsolatedConfigEnvironment();

  it("updates project Pi overrides that were hand-edited as JSONC", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-write-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-write-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    mkdirSync(join(project, ".pi", "fitch-mcp-adapter"), { recursive: true });
    writeFileSync(
      join(project, ".pi", "fitch-mcp-adapter", "mcp.json"),
      `{
        // Keep this file easy to hand edit.
        "mcpServers": {
          "server": {
            "command": "original",
          },
        },
      }`,
      "utf-8",
    );

    const { writeProjectServerDisabledOverride } = await import("../config.ts");
    const { parseJsonConfig } = await import("../config-imports.ts");
    expect(writeProjectServerDisabledOverride(undefined, project, "server", true)).toEqual({
      path: join(project, ".pi", "fitch-mcp-adapter", "mcp.json"),
      changed: true,
    });
    const updatedText = readFileSync(
      join(project, ".pi", "fitch-mcp-adapter", "mcp.json"),
      "utf-8",
    );
    expect(updatedText).toContain("// Keep this file easy to hand edit.");
    expect(parseJsonConfig(updatedText)).toEqual({
      mcpServers: {
        server: {
          command: "original",
          disabled: true,
        },
      },
    });
  });

  it("preserves a private config's permissions when disabling a server", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-private-config-"));
    const filePath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(filePath, {
      mcpServers: { private: { url: "https://example.invalid/mcp", bearerToken: "dummy-token" } },
    });
    chmodSync(filePath, 0o600);

    const originalUmask = process.umask(0o022);
    try {
      const { writeProjectServerDisabledOverride } = await import("../config.ts");
      writeProjectServerDisabledOverride(undefined, project, "private", true);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
      expect(readJsonServers(filePath)["private"]).toMatchObject({
        bearerToken: "dummy-token",
        disabled: true,
      });
    } finally {
      process.umask(originalUmask);
    }
  });

  it("tracks provenance so project servers write locally and shared/imported servers write to Pi config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-provenance-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-provenance-project-"));
    process.env["HOME"] = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        genericServer: { command: "generic" },
      },
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["cursor"],
      mcpServers: {
        userServer: { command: "user" },
      },
    });

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedServer: { command: "cursor" },
      },
    });

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        projectServer: { command: "project" },
      },
    });

    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        projectPiServer: { command: "project-pi" },
      },
    });

    const { getServerProvenance, getPiGlobalConfigPath } = await import("../config.ts");
    const provenance = getServerProvenance();
    const piConfigPath = getPiGlobalConfigPath();

    expect(provenance.get("genericServer")).toEqual({
      path: piConfigPath,
      kind: "import",
      importKind: "global MCP config",
    });
    expect(provenance.get("importedServer")).toEqual({
      path: piConfigPath,
      kind: "import",
      importKind: "cursor",
    });
    expect(provenance.get("userServer")).toEqual({
      path: piConfigPath,
      kind: "user",
      importKind: undefined,
    });
    expect(provenance.get("projectServer")).toEqual({
      path: resolve(realProject, ".pi", "fitch-mcp-adapter", "mcp.json"),
      kind: "project",
      importKind: undefined,
    });
    expect(provenance.get("projectPiServer")).toEqual({
      path: resolve(realProject, ".pi", "fitch-mcp-adapter", "mcp.json"),
      kind: "project",
      importKind: undefined,
    });
  });

  it("writes imported/global changes to Pi config and project changes to the project file", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-write-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-write-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        genericServer: { command: "generic" },
      },
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {},
    });

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        projectServer: { command: "project" },
      },
    });

    const { getServerProvenance, writeDirectToolsConfig, getPiGlobalConfigPath } =
      await import("../config.ts");
    const provenance = getServerProvenance();

    writeDirectToolsConfig(
      new Map<string, true | string[] | false>([
        ["genericServer", true],
        ["projectServer", ["search"]],
      ]),
      provenance,
    );

    const userConfig = readJsonServers(getPiGlobalConfigPath());
    expect(userConfig["genericServer"]).toEqual({ directTools: true });

    const sharedProjectConfig = readJsonServers(join(project, ".mcp.json"));
    expect(sharedProjectConfig["projectServer"]).toEqual({
      command: "project",
    });
    const projectPiConfig = readJsonServers(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"));
    expect(projectPiConfig["projectServer"]).toEqual({
      directTools: ["search"],
    });
  });

  it("builds real diff previews for compatibility imports and shared server writes", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-preview-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-preview-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["cursor"],
      mcpServers: {
        existing: { command: "demo" },
      },
    });

    const { previewCompatibilityImports, previewSharedServerEntry } = await import("../config.ts");

    const importsPreview = previewCompatibilityImports(["cursor", "codex"]);
    expect(importsPreview.path).toContain(".pi/agent/fitch-mcp-adapter/mcp.json");
    expect(importsPreview.changed).toBe(true);
    expect(importsPreview.diffText).toContain("+++ after");
    expect(importsPreview.diffText).toContain('+     "codex"');

    const sharedPreview = previewSharedServerEntry(
      join(home, ".config", "mcp", "mcp.json"),
      "repoprompt",
      {
        command: "/tmp/repoprompt_cli",
        args: [],
        lifecycle: "lazy",
      },
    );
    expect(sharedPreview.existed).toBe(false);
    expect(sharedPreview.diffText).toContain('+   "mcpServers": {');
    expect(sharedPreview.diffText).toContain('+     "repoprompt": {');
  });

  it.each([
    ["malformed JSON", '{"mcpServers":{"private":{"command":"private"}'],
    ["invalid server map", '{"mcpServers":[{"private":{"command":"private"}}]}'],
    ["null server map", '{"mcpServers":null}'],
  ])("does not preview or overwrite an existing config with %s", async (_case, original) => {
    const filePath = join(mkdtempSync(join(tmpdir(), "pi-mcp-unreadable-")), ".mcp.json");
    writeFileSync(filePath, original, "utf-8");

    const { previewSharedServerEntry, writeSharedServerEntry } = await import("../config.ts");
    const entry = { url: "https://mcp.deepwiki.com/mcp" };
    expect(() => previewSharedServerEntry(filePath, "deepwiki", entry)).toThrow(
      /Cannot read MCP config|Invalid MCP config/,
    );
    expect(() => writeSharedServerEntry(filePath, "deepwiki", entry)).toThrow(
      /Cannot read MCP config|Invalid MCP config/,
    );
    expect(readFileSync(filePath, "utf-8")).toBe(original);
  });

  it("writes selected compatibility imports and a starter project config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-setup-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-setup-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    const { ensureCompatibilityImports, getPiGlobalConfigPath, writeStarterProjectConfig } =
      await import("../config.ts");
    const importResult = ensureCompatibilityImports(["cursor", "codex"]);
    expect(importResult.added).toEqual(["cursor", "codex"]);

    const piConfig: unknown = JSON.parse(readFileSync(getPiGlobalConfigPath(), "utf-8"));
    assert(isConfigObject(piConfig));
    expect(piConfig["imports"]).toEqual(["cursor", "codex"]);

    const starterPath = writeStarterProjectConfig();
    const starter: unknown = JSON.parse(readFileSync(starterPath, "utf-8"));
    assert(isConfigObject(starter));
    expect(starter["mcpServers"]).toEqual({});
  });

  it("does not replace a project config created after the scaffold preview", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-stale-scaffold-"));
    const { previewStarterProjectConfig, writeStarterProjectConfig } = await import("../config.ts");
    expect(previewStarterProjectConfig(project).existed).toBe(false);
    const filePath = join(project, ".mcp.json");
    const existing =
      '{"mcpServers":{"live":{"command":"live"}},"settings":{"toolPrefix":"none"}}\n';
    writeFileSync(filePath, existing);

    expect(() => writeStarterProjectConfig(project)).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(readFileSync(filePath, "utf8")).toBe(existing);
  });

  it("writes directTools pins directly to an external explicit .mcp.json overridePath", async () => {
    const extDir = mkdtempSync(join(tmpdir(), "pi-mcp-external-override-"));
    const cwdDir = mkdtempSync(join(tmpdir(), "pi-mcp-external-cwd-"));
    const overrideFile = join(extDir, ".mcp.json");
    writeJson(overrideFile, {
      mcpServers: {
        docs: { command: "docs-bin", args: [], directTools: false },
      },
    });

    const { getServerProvenance, writeDirectToolsConfig, loadMcpConfig } =
      await import("../config.ts");
    const provenance = getServerProvenance(overrideFile, cwdDir);
    expect(provenance.get("docs")).toEqual({ path: overrideFile, kind: "user" });

    writeDirectToolsConfig(new Map([["docs", true]]), provenance);
    expect(existsSync(join(extDir, ".pi", "fitch-mcp-adapter", "mcp.json"))).toBe(false);
    expect(readJsonServers(overrideFile)["docs"]).toEqual({
      command: "docs-bin",
      args: [],
      directTools: true,
    });
    expect(loadMcpConfig(overrideFile, cwdDir).mcpServers["docs"]).toEqual({
      command: "docs-bin",
      args: [],
      directTools: true,
    });
  });

  it("redirects directTools pins to .pi/fitch-mcp-adapter/mcp.json when --mcp-config aliases project .mcp.json", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "pi-mcp-aliased-project-"));
    const projectMcpPath = join(projectDir, ".mcp.json");
    const projectAdapterPath = join(projectDir, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(projectMcpPath, {
      mcpServers: {
        docs: { command: "docs-bin", args: [] },
      },
    });
    const beforeBytes = readFileSync(projectMcpPath, "utf-8");

    const { getServerProvenance, writeDirectToolsConfig, loadMcpConfig } =
      await import("../config.ts");
    const provenance = getServerProvenance(projectMcpPath, projectDir);
    writeDirectToolsConfig(new Map([["docs", true]]), provenance);

    expect(readFileSync(projectMcpPath, "utf-8")).toBe(beforeBytes);
    expect(readJsonServers(projectAdapterPath)).toEqual({
      docs: { directTools: true },
    });
    expect(loadMcpConfig(projectMcpPath, projectDir).mcpServers["docs"]).toEqual({
      command: "docs-bin",
      args: [],
      directTools: true,
    });
  });

  it("redirects imported, host-discovered, and compatibility-import writes away from aliased project .mcp.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-aliased-imports-home-"));
    const projectDir = mkdtempSync(join(tmpdir(), "pi-mcp-aliased-imports-proj-"));
    const projectMcpPath = join(projectDir, ".mcp.json");
    const projectAdapterPath = join(projectDir, ".pi", "fitch-mcp-adapter", "mcp.json");
    process.env["HOME"] = home;

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        fromImport: { command: "cursor-bin", args: [] },
      },
    });
    writeJson(join(home, ".windsurf", "mcp.json"), {
      mcpServers: {
        fromDiscovery: { command: "windsurf-bin", args: [] },
      },
    });
    writeJson(join(projectDir, ".vscode", "mcp.json"), {
      mcpServers: {
        fromCompat: { command: "vscode-bin", args: [] },
      },
    });
    writeJson(projectMcpPath, {
      imports: ["cursor"],
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });
    const beforeBytes = readFileSync(projectMcpPath, "utf-8");

    vi.resetModules();
    try {
      const {
        ensureCompatibilityImports,
        getServerProvenance,
        loadMcpConfig,
        writeDirectToolsConfig,
      } = await import("../config.ts");

      const compatResult = ensureCompatibilityImports(["vscode"], projectMcpPath, projectDir);
      expect(compatResult).toEqual({ path: projectAdapterPath, added: ["vscode"] });

      const provenance = getServerProvenance(projectMcpPath, projectDir);
      expect(provenance.get("fromImport")?.path).toBe(projectAdapterPath);
      expect(provenance.get("fromDiscovery")?.path).toBe(projectAdapterPath);
      expect(provenance.get("fromCompat")?.path).toBe(projectAdapterPath);

      writeDirectToolsConfig(
        new Map([
          ["fromImport", true],
          ["fromDiscovery", true],
          ["fromCompat", true],
        ]),
        provenance,
      );

      expect(readFileSync(projectMcpPath, "utf-8")).toBe(beforeBytes);
      expect(readJsonServers(projectAdapterPath)).toEqual({
        fromImport: { directTools: true },
        fromDiscovery: { directTools: true },
        fromCompat: { directTools: true },
      });

      const merged = loadMcpConfig(projectMcpPath, projectDir);
      expect(merged.mcpServers["fromImport"]).toEqual({
        command: "cursor-bin",
        args: [],
        directTools: true,
      });
      expect(merged.mcpServers["fromDiscovery"]).toEqual({
        command: "windsurf-bin",
        args: [],
        directTools: true,
      });
      expect(merged.mcpServers["fromCompat"]).toEqual({
        command: "vscode-bin",
        args: [],
        directTools: true,
      });
    } finally {
      vi.resetModules();
    }
  });
});

function readJsonServers(path: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
  assert(isConfigObject(raw));
  assert(isConfigObject(raw["mcpServers"]));
  return raw["mcpServers"];
}
