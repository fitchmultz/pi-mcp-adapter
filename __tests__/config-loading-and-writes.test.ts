import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { ServerCacheEntry } from "../types.ts";
import { validateConfigWithDiagnostics } from "../config-diagnostics.ts";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import {
  buildConfigWritePreview,
  createRawConfigObject,
  readRawConfigObject,
  readRawConfigSource,
  writeRawConfigText,
} from "../config-file.ts";
import { extractServers } from "../config-imports.ts";
import { expandImports, mergeConfigs, pruneOrphanOverrideEntries } from "../config-merge.ts";
import { mapOpenCodeEntry, mergeOpenCodeConfigs } from "../config-opencode.ts";
import { getOwnRecordValue, isConfigObject, setOwnRecordValue } from "../config-validation.ts";
import {
  bindServerWorkingDirectories,
  computeServerHash,
  getMetadataCachePath,
  getServerDefaultCwd,
  saveMetadataCache,
  saveMetadataCacheAsync,
} from "../metadata-cache.ts";
import { getGenericGlobalConfigPath, findProjectRoots, importPaths } from "../config-paths.ts";
import {
  ensureCompatibilityImports,
  getMcpDiscoverySummary,
  getServerProvenance,
  loadMcpConfig,
  previewCompatibilityImports,
  previewSharedServerEntry,
  writeDirectToolsConfig,
  writeProjectServerDisabledOverride,
  writeSharedServerEntry,
} from "../config.ts";

let root: string;
let home: string;
let project: string;
const originalEnv = new Map<string, string | undefined>();
const envNames = [
  "HOME",
  "PI_CODING_AGENT_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
] as const;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-adapter-ws3-audit-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  for (const name of envNames) {
    originalEnv.set(name, process.env[name]);
  }
  process.env["HOME"] = home;
  process.env["PI_CODING_AGENT_DIR"] = join(home, ".pi", "agent");
  delete process.env["CLAUDE_CONFIG_DIR"];
  delete process.env["CODEX_HOME"];
  delete process.env["XDG_CONFIG_HOME"];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of envNames) {
    const previous = originalEnv.get(name);
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  }
  originalEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

describe("config loading, discovery, diagnostics, and writes", () => {
  it("enforces private metadata cache directory and file permissions", async () => {
    const agentDir = join(root, "agent");
    const cacheDir = dirname(getMetadataCachePath(agentDir));
    const cachePath = getMetadataCachePath(agentDir);
    const definition = { command: "synthetic-server" };
    const cacheEntry = (): ServerCacheEntry => ({
      configHash: computeServerHash(definition),
      cachedAt: Date.now(),
      tools: [],
      resources: [],
    });
    const cache = { version: 2 as const, servers: { demo: cacheEntry() } };
    saveMetadataCache(cache, true, [], undefined, agentDir);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);

    chmodSync(cacheDir, 0o755);
    chmodSync(cachePath, 0o644);
    const inode = statSync(cachePath, { bigint: true }).ino;
    saveMetadataCache(cache, true, [], undefined, agentDir);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    expect(statSync(cachePath, { bigint: true }).ino).toBe(inode);

    cache.servers.demo = { ...cacheEntry(), instructions: "async" };
    await saveMetadataCacheAsync(cache, true, [], { agentDir });
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it("resolves relative and empty stdio cwd against the workspace but hashes missing variables literally", () => {
    const workspaceA = join(project, "a");
    const workspaceB = join(project, "b");
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });
    const childFor = (rootDir: string, cwd: string) => {
      const child = { command: "node", args: ["server.mjs"], cwd };
      bindServerWorkingDirectories({ mcpServers: { child } }, rootDir);
      return child;
    };
    const fixed = join(project, "fixed");
    expect(getServerDefaultCwd(childFor(workspaceA, fixed))).toBe(
      getServerDefaultCwd(childFor(workspaceB, fixed)),
    );
    const relativeA = childFor(workspaceA, "./tools");
    const relativeB = childFor(workspaceB, "./tools");
    expect(computeServerHash(relativeA)).not.toBe(computeServerHash(relativeB));
    expect(computeServerHash(relativeA)).toBe(
      computeServerHash({ ...relativeA, cwd: join(workspaceA, "tools") }),
    );

    const emptyA = childFor(workspaceA, "");
    const emptyB = childFor(workspaceB, "");
    expect(computeServerHash(emptyA)).not.toBe(computeServerHash(emptyB));
    expect(computeServerHash(emptyA)).toBe(computeServerHash({ ...emptyA, cwd: workspaceA }));

    const unresolved = computeServerHash(childFor(workspaceA, "${CODEX_HOME}"));
    expect(unresolved).not.toBe(computeServerHash(emptyA));
    expect(unresolved).not.toBe(computeServerHash(childFor(workspaceA, "${CLAUDE_CONFIG_DIR}")));
  });

  it.each(["discovered", "imported"])(
    "attributes %s transport conflicts to the original file",
    (mode) => {
      const filePath = join(home, ".cursor", "mcp.json");
      writeJson(filePath, {
        mcpServers: { conflict: { command: "node", url: "https://example.test" } },
      });
      writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
        ...(mode === "discovered"
          ? { settings: { hostConfigDiscovery: "on" } }
          : { imports: ["cursor"] }),
        mcpServers: { conflict: { directTools: true } },
      });
      const issue = loadMcpConfig(undefined, project).configErrors?.find(
        (error) => error.serverName === "conflict",
      );
      expect(issue?.message).toContain("multiple transports");
      expect(issue?.filePath).toBe(filePath);
    },
  );

  it("reports transport conflicts from effective definitions and cleanly replaces transport fields", () => {
    const sharedPath = join(project, ".mcp.json");
    const adapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(sharedPath, {
      mcpServers: {
        both: { command: "node", args: ["server.mjs"], url: "https://invalid.example/mcp" },
        remote: {
          url: "https://remote.example/mcp",
          auth: "bearer",
          headers: { Authorization: "Bearer lower" },
          bearerToken: "lower-token",
        },
        overrideOnly: { command: "node", args: ["override.mjs"] },
      },
    });
    const invalid = loadMcpConfig(undefined, project);
    expect(invalid.mcpServers["both"]).toBeDefined();
    expect(invalid.configErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          kind: "invalid_server",
          serverName: "both",
          filePath: sharedPath,
          field: "url",
        }),
      ]),
    );
    expect(invalid.configErrors?.find((error) => error.serverName === "both")?.message).toContain(
      "multiple transports",
    );

    writeJson(adapterPath, {
      mcpServers: {
        both: { url: "https://fixed.example/mcp" },
        remote: { command: "node", args: ["remote.mjs"] },
        overrideOnly: { disabled: true },
      },
    });
    const fixed = loadMcpConfig(undefined, project);
    expect(fixed.mcpServers["both"]).toEqual({ url: "https://fixed.example/mcp" });
    expect(fixed.mcpServers["remote"]).toEqual({ command: "node", args: ["remote.mjs"] });
    expect(fixed.mcpServers["overrideOnly"]).toEqual({
      command: "node",
      args: ["override.mjs"],
      disabled: true,
    });
    expect(
      fixed.configErrors?.some(
        (error) => error.kind === "invalid_server" && error.message.includes("multiple transports"),
      ) ?? false,
    ).toBe(false);
  });

  it("reports protocol prefixes, nested OAuth requirements, enum choices, and wrong-typed numbers", () => {
    const protocol = validateConfigWithDiagnostics(
      { mcpServers: { broken: { url: "https://example.test/mcp", protocolVersion: "future" } } },
      "/tmp/protocol.json",
    );
    expect(protocol.errors).toHaveLength(1);
    expect(protocol.errors[0]).toMatchObject({
      kind: "invalid_server",
      serverName: "broken",
    });
    expect(protocol.errors[0]?.message).toMatch(/^Server "broken":/);

    const result = validateConfigWithDiagnostics(
      {
        timeout: 1000,
        settings: { timeout: 1000, requestTimeoutMs: "10", lifecycle: "often" },
        mcpServers: {
          invalid: {
            url: "https://example.test/mcp",
            lifecycle: "sometimes",
            oauth: {
              grantType: "password",
              clientRegistration: "magic",
              privateKeyJwt: { privateKey: "super-secret-private-key" },
              crossAppAccess: { idpUrl: "https://idp.example", clientId: "client" },
            },
            toolExposure: { search: "sometimes" },
          },
        },
      },
      "/tmp/diagnostics.json",
    );
    expect(
      result.errors.some(
        (error) => error.kind === "invalid_numeric_bound" && error.field === "timeout",
      ),
    ).toBe(false);
    const expectMessage = (field: string, serverName: string | undefined, fragment: string) => {
      const error = result.errors.find(
        (candidate) => candidate.field === field && candidate.serverName === serverName,
      );
      expect(error, `${field} diagnostic`).toBeDefined();
      expect(error?.message).toContain(fragment);
      return error;
    };
    expect(expectMessage("timeout", undefined, "requestTimeoutMs")).toMatchObject({
      severity: "warning",
      kind: "unknown_key",
    });
    expect(expectMessage("requestTimeoutMs", undefined, "(got string)")).toMatchObject({
      kind: "invalid_numeric_bound",
    });
    expectMessage("lifecycle", "invalid", '"keep-alive", "lazy", "lazy-keep-alive", or "eager"');
    expectMessage("oauth.grantType", "invalid", '"authorization_code" or "client_credentials"');
    expectMessage("oauth.clientRegistration", "invalid", '"auto", "dcr", or "cimd"');
    expectMessage("oauth.privateKeyJwt.algorithm", "invalid", "required");
    expectMessage("oauth.crossAppAccess.idToken", "invalid", "required");
    expectMessage(
      "toolExposure",
      "invalid",
      'must be an object mapping tool names to "codemode", "deferred", "direct", or "hidden"',
    );
    expect(JSON.stringify(result.errors)).not.toContain("super-secret-private-key");
  });

  it("preserves JSONC on no-op previews/writes and handles symlink targets atomically", () => {
    const file = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(file), { recursive: true });
    const original = `{\n  // keep this comment\n  "mcpServers": {\n    "srv": { "command": "node" }\n  }\n}\n`;
    writeFileSync(file, original);
    chmodSync(file, 0o600);
    const inode = statSync(file, { bigint: true }).ino;
    const noop = previewSharedServerEntry(file, "srv", { command: "node" });
    expect(noop.changed).toBe(false);
    expect(noop.beforeText).toBe(original);
    expect(noop.afterText).toBe(original);
    expect(noop.diffText).toBe("(no changes)");
    writeSharedServerEntry(file, "srv", { command: "node" });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(statSync(file, { bigint: true }).ino).toBe(inode);

    const edit = previewSharedServerEntry(file, "srv", { command: "python" });
    expect(edit.changed).toBe(true);
    expect(edit.beforeText).toContain("keep this comment");
    expect(edit.afterText).toContain("keep this comment");
    expect(edit.afterText).toContain('"command": "python"');
    expect(edit.diffText).toContain("keep this comment");
    writeSharedServerEntry(file, "srv", { command: "python" });
    expect(readFileSync(file, "utf8")).toContain("keep this comment");
    expect(readFileSync(file, "utf8")).toContain('"python"');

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
    writeRawConfigText(dangling, '{"mcpServers":{}}\n');
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(existsSync(join(project, "missing", "created.json"))).toBe(true);
    expect(readFileSync(dangling, "utf8")).toBe('{"mcpServers":{}}\n');

    const togglePath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(togglePath), { recursive: true });
    writeFileSync(
      togglePath,
      `{\n  "mcpServers": {\n    "srv": {\n      // keep the server comment\n      "description": "kept",\n      "disabled": true\n    }\n  }\n}\n`,
    );
    expect(writeProjectServerDisabledOverride(undefined, project, "srv", false)).toEqual({
      path: togglePath,
      changed: true,
    });
    const toggled = readFileSync(togglePath, "utf8");
    expect(toggled).toContain("// keep the server comment");
    expect(toggled).toContain('"description": "kept"');
    expect(toggled).not.toContain('"disabled"');
  });

  it("removes the sole trailing-comma override when re-enabling an inherited server", () => {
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

  it("preserves sibling comments when re-enabling server overrides", () => {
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

  it("does not block server re-enable on unrecognized import entries", () => {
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

  it("honors host config env overrides, tilde overrides, canonical project ancestry, and BOM JSONC", () => {
    const xdg = join(root, "xdg");
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    process.env["XDG_CONFIG_HOME"] = xdg;
    process.env["CLAUDE_CONFIG_DIR"] = claude;
    process.env["CODEX_HOME"] = codex;
    const paths = importPaths();
    expect(paths.opencode).toEqual([
      join(xdg, "opencode", "opencode.json"),
      join(xdg, "opencode", "opencode.jsonc"),
    ]);
    expect(paths["claude-code"]).toContain(join(claude, "mcp.json"));
    expect(paths["claude-code"]).toContain(join(claude, ".claude.json"));
    expect(paths.codex).toContain(join(codex, "config.toml"));
    expect(paths.windsurf.slice(0, 3)).toEqual([
      join(home, ".codeium", "windsurf", "mcp_config.json"),
      join(home, ".codeium", "windsurf-next", "mcp_config.json"),
      join(home, ".windsurf", "mcp.json"),
    ]);
    expect(getGenericGlobalConfigPath()).toBe(join(home, ".config", "mcp", "mcp.json"));

    writeJson(join(home, "custom.json"), {
      mcpServers: { tilde: { command: "node" } },
    });
    expect(
      loadMcpConfig("~/custom.json", project, { includeProject: false }).mcpServers["tilde"],
    ).toEqual({
      command: "node",
    });

    const outer = join(root, "outer");
    const targetRepo = join(root, "target-repo");
    const nested = join(targetRepo, "nested");
    mkdirSync(join(outer, ".git"), { recursive: true });
    mkdirSync(join(targetRepo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    const aliasCwd = join(outer, "link");
    symlinkSync(nested, aliasCwd, "dir");
    writeJson(join(outer, ".mcp.json"), { mcpServers: { outer: { command: "outer" } } });
    writeJson(join(targetRepo, ".mcp.json"), {
      mcpServers: { target: { command: "target" } },
    });
    expect(findProjectRoots(aliasCwd)[0]).toBe(realpathSync(targetRepo));
    expect(loadMcpConfig(undefined, aliasCwd).mcpServers).toHaveProperty("target");
    expect(loadMcpConfig(undefined, aliasCwd).mcpServers).not.toHaveProperty("outer");

    const openCodePath = join(project, ".opencode", "opencode.jsonc");
    mkdirSync(dirname(openCodePath), { recursive: true });
    writeFileSync(
      openCodePath,
      `\uFEFF{\n  // comment\n  "mcp": {\n    "scoped": {\n      "type": "remote",\n      "url": "https://scoped.example/mcp",\n      "oauth": { "clientId": "cid", "callbackPort": 8765 }\n    }\n  }\n}\n`,
    );
    writeJson(join(project, ".mcp.json"), { imports: ["opencode"], mcpServers: {} });
    expect(loadMcpConfig(undefined, project).mcpServers["scoped"]).toEqual({
      url: "https://scoped.example/mcp",
      auth: "oauth",
      oauth: {
        clientId: "cid",
        redirectUri: "http://127.0.0.1:8765/mcp/oauth/callback",
      },
    });

    writeJson(join(project, ".vscode", "mcp.json"), {
      servers: {
        fromServers: { type: "stdio", command: "node", args: ["vscode.mjs"] },
      },
      mcpServers: { fallback: { command: "fallback" } },
    });
    writeJson(join(project, ".mcp.json"), { imports: ["vscode"], mcpServers: {} });
    const vscodeConfig = loadMcpConfig(undefined, project);
    expect(vscodeConfig.mcpServers["fromServers"]).toEqual({
      type: "stdio",
      command: "node",
      args: ["vscode.mjs"],
    });
    expect(vscodeConfig.mcpServers["fallback"]).toBeUndefined();
  });

  it("prioritizes explicit Codex bearer credentials and explains unsupported chatgpt auth", () => {
    const codexDir = join(root, "codex");
    process.env["CODEX_HOME"] = codexDir;
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "config.toml"),
      [
        "[mcp_servers.bearer]",
        'url = "https://bearer.example/mcp"',
        'auth = "chatgpt"',
        'bearer_token_env_var = "CODEX_TOKEN"',
        "",
        "[mcp_servers.session]",
        'url = "https://session.example/mcp"',
        'auth = "chatgpt"',
      ].join("\n"),
    );
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    const config = loadMcpConfig(undefined, project, { includeProject: false });
    expect(config.mcpServers["bearer"]).toEqual({
      url: "https://bearer.example/mcp",
      auth: "bearer",
      bearerTokenEnv: "CODEX_TOKEN",
    });
    expect(config.mcpServers["session"]).toBeUndefined();
    expect(config.configErrors).toHaveLength(1);
    expect(config.configErrors?.[0]).toMatchObject({
      severity: "warning",
      kind: "invalid_server",
      serverName: "session",
    });
    expect(config.configErrors?.[0]?.message).toContain('auth "chatgpt"');
  });

  it("keeps native auth warning accurate and hidden exposure independent from disabled", () => {
    writeJson(join(home, ".pi", "agent", "mcp.json"), {
      mcpServers: {
        provider: { url: "https://provider.example/mcp", auth: { provider: "github" } },
        hiddenOnly: { command: "uv", exposure: "hidden" },
        hiddenDisabled: { command: "uv", exposure: "hidden", enabled: false },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), { mcpServers: {} });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["provider"]).toBeUndefined();
    expect(config.mcpServers["hiddenOnly"]).toEqual({
      command: "uv",
      toolExposure: { "*": "hidden" },
    });
    expect(config.mcpServers["hiddenDisabled"]).toEqual({
      command: "uv",
      disabled: true,
      toolExposure: { "*": "hidden" },
    });
    expect(warn.mock.calls.flat().join("\n")).toContain("provider-token auth");
    expect(warn.mock.calls.flat().join("\n")).not.toContain("project native Pi auth");
  });

  it("derives active host imports and conflict winners from effective imports", () => {
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { shared: { command: "cursor" } },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["cursor"],
      mcpServers: { shared: { command: "project" } },
    });
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["shared"]).toEqual({ command: "project" });
    const summary = getMcpDiscoverySummary(undefined, project);
    expect(summary.hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: true }),
    ]);
    expect(summary.conflicts).toEqual([
      expect.objectContaining({
        serverName: "shared",
        winner: { kind: "shared", path: join(project, ".mcp.json") },
      }),
    ]);
    expect(getServerProvenance(undefined, project).get("shared")).toEqual({
      path: join(project, ".pi", "fitch-mcp-adapter", "mcp.json"),
      kind: "project",
      importKind: undefined,
    });
  });

  it("shares JSONC-preserving compatibility previews with actual writes", () => {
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

  it("surfaces runtime OAuth semantic diagnostics without dropping the server", () => {
    const result = validateConfigWithDiagnostics(
      {
        mcpServers: {
          incompatible: {
            url: "https://oauth.example/mcp",
            oauth: {
              privateKeyJwt: { privateKey: "secret-key", algorithm: "RS256" },
              clientSecret: "client-secret",
            },
          },
          crossApp: {
            url: "https://cross.example/mcp",
            oauth: {
              grantType: "client_credentials",
              crossAppAccess: {
                idpUrl: "https://idp.example",
                clientId: "client",
                idToken: "${ID_TOKEN}",
              },
            },
          },
          dynamicMetadata: {
            url: "https://dynamic.example/mcp",
            oauth: {
              clientMetadataUrl: "${META_URL}",
              privateKeyJwt: { privateKey: "secret-key", algorithm: "RS256" },
            },
          },
        },
      },
      "/tmp/oauth.json",
    );
    expect(result.config.mcpServers["incompatible"]).toBeDefined();
    expect(result.config.mcpServers["crossApp"]).toBeDefined();
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          kind: "invalid_server",
          serverName: "incompatible",
          field: "oauth",
        }),
        expect.objectContaining({
          severity: "warning",
          kind: "invalid_server",
          serverName: "crossApp",
          field: "oauth",
        }),
      ]),
    );
    expect(result.errors.find((error) => error.serverName === "incompatible")?.message).toContain(
      "cannot be combined with clientSecret",
    );
    expect(result.errors.find((error) => error.serverName === "crossApp")?.message).toContain(
      "omit grantType",
    );
    expect(result.errors.some((error) => error.serverName === "dynamicMetadata")).toBe(false);
    expect(result.config.mcpServers["dynamicMetadata"]).toBeDefined();
  });

  it("preserves own __proto__, toString, and constructor keys without prototype mutation across validation, merge, imports, and writes", () => {
    const record: Record<string, string> = {};
    setOwnRecordValue(record, "__proto__", "proto-val");
    setOwnRecordValue(record, "toString", "str-val");
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(getOwnRecordValue(record, "__proto__")).toBe("proto-val");
    expect(getOwnRecordValue(record, "toString")).toBe("str-val");
    expect(getOwnRecordValue(record, "constructor")).toBeUndefined();

    const parsedRaw: unknown = JSON.parse(`{
      "mcpServers": {
        "__proto__": { "command": "proto-bin" },
        "toString": { "url": "https://tostring.example/mcp" },
        "constructor": { "directTools": true }
      }
    }`);
    const validated = validateConfigWithDiagnostics(parsedRaw, "/tmp/proto-servers.json");
    expect(Object.getPrototypeOf(validated.config.mcpServers)).toBe(Object.prototype);
    expect(Object.hasOwn(validated.config.mcpServers, "__proto__")).toBe(true);
    expect(getOwnRecordValue(validated.config.mcpServers, "__proto__")).toEqual({
      command: "proto-bin",
    });
    expect(getOwnRecordValue(validated.config.mcpServers, "toString")).toEqual({
      url: "https://tostring.example/mcp",
    });

    const pruned = pruneOrphanOverrideEntries(validated.config);
    expect(Object.getPrototypeOf(pruned.mcpServers)).toBe(Object.prototype);
    expect(Object.hasOwn(pruned.mcpServers, "__proto__")).toBe(true);
    expect(Object.hasOwn(pruned.mcpServers, "constructor")).toBe(false);

    const overrideServers: Record<string, { directTools?: boolean; url?: string }> = {};
    setOwnRecordValue(overrideServers, "__proto__", { directTools: true });
    setOwnRecordValue(overrideServers, "constructor", { url: "https://ctor.example/mcp" });
    const merged = mergeConfigs(pruned, { mcpServers: overrideServers });
    expect(Object.getPrototypeOf(merged.mcpServers)).toBe(Object.prototype);
    expect(getOwnRecordValue(merged.mcpServers, "__proto__")).toEqual({
      command: "proto-bin",
      directTools: true,
    });
    expect(getOwnRecordValue(merged.mcpServers, "constructor")).toEqual({
      url: "https://ctor.example/mcp",
    });

    const importedRaw: unknown = JSON.parse(`{
      "mcpServers": {
        "__proto__": { "url": "https://imp-proto.example/mcp" },
        "toString": { "url": "https://imp-tostring.example/mcp" }
      }
    }`);
    const expanded = expandImports({ mcpServers: {}, imports: ["cursor"] }, project, true, () => ({
      path: join(home, ".cursor", "mcp.json"),
      value: importedRaw,
    }));
    expect(Object.getPrototypeOf(expanded.mcpServers)).toBe(Object.prototype);
    expect(getOwnRecordValue(expanded.mcpServers, "__proto__")).toEqual({
      url: "https://imp-proto.example/mcp",
    });
    expect(getOwnRecordValue(expanded.mcpServers, "toString")).toEqual({
      url: "https://imp-tostring.example/mcp",
    });

    const codexRaw: unknown = JSON.parse(`{
      "mcp_servers": {
        "__proto__": {
          "url": "https://codex.example/mcp",
          "env_http_headers": { "__proto__": "PROTO_ENV", "toString": "STR_ENV" }
        }
      }
    }`);
    const codexServers = extractServers(codexRaw, "codex");
    const codexEntry = getOwnRecordValue(codexServers, "__proto__");
    expect(codexEntry?.headers).toBeDefined();
    expect(Object.getPrototypeOf(codexEntry?.headers)).toBe(Object.prototype);
    expect(getOwnRecordValue(codexEntry?.headers ?? {}, "__proto__")).toBe("$env:PROTO_ENV");
    expect(getOwnRecordValue(codexEntry?.headers ?? {}, "toString")).toBe("$env:STR_ENV");

    const openCodeBase: unknown = JSON.parse(`{
      "mcp": {
        "__proto__": {
          "type": "local",
          "command": ["node", "a.js"],
          "environment": { "__proto__": "ENV_A" }
        }
      }
    }`);
    const openCodeNext: unknown = JSON.parse(`{
      "mcp": {
        "toString": {
          "type": "remote",
          "url": "https://oc.example/mcp",
          "headers": { "__proto__": "HDR_A" }
        }
      }
    }`);
    if (!isConfigObject(openCodeBase) || !isConfigObject(openCodeNext)) {
      throw new Error("Expected OpenCode config objects");
    }
    const mergedOpenCode = mergeOpenCodeConfigs(openCodeBase, openCodeNext);
    if (!isConfigObject(mergedOpenCode["mcp"])) {
      throw new Error("Expected merged OpenCode mcp object");
    }
    expect(Object.getPrototypeOf(mergedOpenCode["mcp"])).toBe(Object.prototype);
    const ocProto = mapOpenCodeEntry(getOwnRecordValue(mergedOpenCode["mcp"], "__proto__"));
    const ocToString = mapOpenCodeEntry(getOwnRecordValue(mergedOpenCode["mcp"], "toString"));
    expect(getOwnRecordValue(ocProto?.env ?? {}, "__proto__")).toBe("ENV_A");
    expect(getOwnRecordValue(ocToString?.headers ?? {}, "__proto__")).toBe("HDR_A");

    const targetFile = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeSharedServerEntry(targetFile, "toString", { command: "str-bin" });
    writeSharedServerEntry(targetFile, "__proto__", { command: "proto-bin" });
    writeDirectToolsConfig(
      new Map([
        ["toString", true],
        ["__proto__", true],
      ]),
      new Map([
        ["toString", { path: targetFile, kind: "project" }],
        ["__proto__", { path: targetFile, kind: "project" }],
      ]),
    );
    expect(writeProjectServerDisabledOverride(undefined, project, "toString", true)).toEqual({
      path: targetFile,
      changed: true,
    });
    expect(writeProjectServerDisabledOverride(undefined, project, "__proto__", true)).toEqual({
      path: targetFile,
      changed: true,
    });
    const onDisk: unknown = JSON.parse(readFileSync(targetFile, "utf-8"));
    if (!isConfigObject(onDisk) || !isConfigObject(onDisk["mcpServers"])) {
      throw new Error("Expected persisted mcpServers object");
    }
    expect(getOwnRecordValue(onDisk["mcpServers"], "toString")).toEqual({
      command: "str-bin",
      directTools: true,
      disabled: true,
    });
    expect(getOwnRecordValue(onDisk["mcpServers"], "__proto__")).toEqual({
      command: "proto-bin",
      directTools: true,
      disabled: true,
    });
  });

  it("reads config snapshots once, parses rawText without disk checks, and wraps EISDIR errors with file path and cause", () => {
    const missingPath = join(project, "does-not-exist.json");
    expect(readRawConfigObject(missingPath, '{"mcpServers":{"a":{"command":"node"}}}')).toEqual({
      mcpServers: { a: { command: "node" } },
    });
    expect(readRawConfigSource(missingPath)).toEqual({ existed: false, text: "", raw: {} });

    const dirTarget = join(project, "config-as-dir");
    mkdirSync(dirTarget, { recursive: true });
    let sourceError: unknown;
    try {
      readRawConfigSource(dirTarget);
    } catch (error) {
      sourceError = error;
    }
    if (!(sourceError instanceof Error)) {
      throw new Error("Expected readRawConfigSource to throw an Error");
    }
    expect(sourceError.message).toContain(`Cannot read MCP config at ${dirTarget}:`);
    expect(sourceError.cause).toMatchObject({ code: "EISDIR" });

    let previewError: unknown;
    try {
      buildConfigWritePreview(dirTarget, { mcpServers: {} });
    } catch (error) {
      previewError = error;
    }
    if (!(previewError instanceof Error)) {
      throw new Error("Expected buildConfigWritePreview to throw an Error");
    }
    expect(previewError.message).toContain(`Cannot read MCP config at ${dirTarget}:`);
    expect(previewError.cause).toMatchObject({ code: "EISDIR" });

    const existingFile = join(project, "single-read.json");
    const rawContent = `{\n  // single snapshot\n  "mcpServers": {}\n}\n`;
    writeFileSync(existingFile, rawContent);
    const unchanged = buildConfigWritePreview(existingFile, { mcpServers: {} });
    expect(unchanged.existed).toBe(true);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.beforeText).toBe(rawContent);
    expect(unchanged.afterText).toBe(rawContent);
  });

  it.skipIf(process.platform === "win32")(
    "enforces 0600 permissions under restrictive umask while preserving existing file modes",
    () => {
      const originalUmask = process.umask(0o277);
      try {
        const createdPath = join(project, "created-umask.json");
        createRawConfigObject(createdPath, { mcpServers: {} });
        expect(statSync(createdPath).mode & 0o777).toBe(0o600);

        const newWrittenPath = join(project, "written-umask.json");
        writeRawConfigText(newWrittenPath, '{"mcpServers":{}}\n');
        expect(statSync(newWrittenPath).mode & 0o777).toBe(0o600);

        const sharedModePath = join(project, "shared-mode.json");
        writeFileSync(sharedModePath, '{"mcpServers":{}}\n');
        chmodSync(sharedModePath, 0o644);
        writeRawConfigText(sharedModePath, '{"mcpServers":{"a":{"command":"node"}}}\n');
        expect(statSync(sharedModePath).mode & 0o777).toBe(0o644);
      } finally {
        process.umask(originalUmask);
      }
    },
  );
});
