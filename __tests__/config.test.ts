import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import type { McpConfig, ServerEntry } from "../config-types.ts";
import { isConfigObject } from "../config-validation.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

describe("config discovery", () => {
  const originalHome = process.env.HOME;
  const originalCwd = process.cwd();
  beforeEach(() => {
    // Each case supplies its own HOME; do not retain a runner's unrelated config env vars.
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.stubEnv("CODEX_HOME", undefined);
    vi.resetModules();
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
  });

  it.each([
    { protocolVersion: "future" },
    { retryOnTransportFailure: "true" },
    { oauth: { skipIssuerMetadataValidation: "true" } },
  ])("rejects invalid protocol options from files: %j", async (invalid) => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
    process.chdir(home);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { invalid: { url: "https://example.invalid/mcp", ...invalid } },
    });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
  });

  it("shares project probes only within one discovery and observes new configs on the next", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-snapshot-"));
    process.env.HOME = join(root, "home");
    const repo = join(root, "repo");
    const nested = join(repo, "nested");
    const git = join(repo, ".git");
    mkdirSync(nested, { recursive: true });
    mkdirSync(git);
    const { loadMcpConfig } = await import("../config.ts");
    const exists = vi.spyOn(fs, "existsSync");
    syncBuiltinESMExports();
    try {
      expect(loadMcpConfig(undefined, nested).mcpServers).toEqual({});
      expect(exists.mock.calls.filter(([path]) => path === git)).toHaveLength(1);
      writeJson(join(repo, ".mcp.json"), { mcpServers: { newServer: { command: "new" } } });
      expect(loadMcpConfig(undefined, nested).mcpServers.newServer).toMatchObject({
        command: "new",
      });
      expect(loadMcpConfig(undefined, nested, { includeProject: false }).mcpServers).toEqual({});
    } finally {
      exists.mockRestore();
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads standard MCP files first, then Pi overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      settings: { idleTimeout: 5, requestTimeoutMs: 1500, showStatusIcon: true },
      mcpServers: {
        shared: { command: "generic" },
        genericOnly: { command: "generic-only" },
      },
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { toolPrefix: "short", directTools: true },
      mcpServers: {
        shared: { command: "pi-global" },
        piOnly: { command: "pi-only" },
      },
    });

    writeJson(join(project, ".mcp.json"), {
      settings: { toolPrefix: "none", oauthDir: "shared-oauth" },
      mcpServers: {
        shared: { command: "project" },
        projectOnly: { command: "project-only" },
      },
    });

    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      settings: { autoAuth: true, oauthDir: ".pi/oauth", showStatusIcon: false },
      mcpServers: {
        shared: { command: "project-pi" },
        projectPiOnly: { command: "project-pi-only" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.shared).toMatchObject({ command: "project-pi" });
    expect(config.mcpServers.genericOnly).toMatchObject({ command: "generic-only" });
    expect(config.mcpServers.piOnly).toMatchObject({ command: "pi-only" });
    expect(config.mcpServers.projectOnly).toMatchObject({ command: "project-only" });
    expect(config.mcpServers.projectPiOnly).toMatchObject({ command: "project-pi-only" });
    expect(config.settings).toEqual({
      idleTimeout: 5,
      requestTimeoutMs: 1500,
      showStatusIcon: false,
      toolPrefix: "none",
      directTools: true,
      autoAuth: true,
      oauthDir: ".pi/oauth",
    });
  });

  it.each([{}, { url: "" }, { url: " \t" }, { url: null }])(
    "uses a Pi stdio override rather than inherited HTTP connection details (%j)",
    async (override) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
      process.env.HOME = home;
      const stdio = {
        command: process.execPath,
        args: [fileURLToPath(new URL("./fixtures/tools-only-server.mjs", import.meta.url))],
      };
      writeJson(join(home, ".config", "mcp", "mcp.json"), {
        mcpServers: {
          bridge: {
            url: "https://example.invalid/mcp",
            headers: { "X-Example": "http-only" },
            oauth: { clientId: "remote-client" },
            idleTimeout: 15,
          },
        },
      });
      writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
        mcpServers: { bridge: { ...stdio, ...override } },
      });
      const { loadMcpConfig } = await import("../config.ts");
      const { computeServerHash, isServerCacheValid } = await import("../metadata-cache.ts");
      const { McpServerManager } = await import("../server-manager.ts");
      const definition = loadMcpConfig(undefined, home).mcpServers.bridge;
      assert(definition);
      expect(definition).toEqual({ ...stdio, ...override, idleTimeout: 15 });

      const manager = new McpServerManager(home);
      try {
        const connection = await manager.connect("bridge", definition);
        expect(connection.tools.map((tool) => tool.name)).toEqual(["noop"]);
        expect(
          isServerCacheValid(
            {
              configHash: computeServerHash(stdio),
              tools: connection.tools,
              resources: [],
              cachedAt: Date.now(),
            },
            definition,
          ),
        ).toBe(true);
      } finally {
        await manager.closeAll();
      }
    },
  );

  it.each([
    { mcpServers: { invalid: { command: 42 } } },
    { mcpServers: { invalid: { socket: 42 } } },
    { mcpServers: { invalid: { oauth: true } } },
    { mcpServers: { invalid: { disabled: 1 } } },
    { mcpServers: { invalid: { args: ["node", 42] } } },
    { mcpServers: { invalid: { headers: { Authorization: false } } } },
    { mcpServers: { invalid: { directTools: [false] } } },
    { mcpServers: { invalid: { oauth: { clientId: 42 } } } },
    { mcpServers: { invalid: { oauth: { privateKeyJwt: { privateKey: "key" } } } } },
    { mcpServers: { invalid: { oauth: { crossAppAccess: { idpUrl: "https://idp.test" } } } } },
    { mcpServers: { invalid: { uiViewer: "window" } } },
    { mcpServers: { invalid: { uiToolConsent: "ask" } } },
    { settings: { toolPrefix: "unknown" } },
    { settings: { autoAuth: "true" } },
    { settings: { uiViewer: "tab" } },
    { settings: { uiToolConsent: "prompt" } },
    { settings: { outputGuard: { maxBytes: "100" } } },
    { settings: { trace: { enabled: "true" } } },
    { settings: { trace: { file: 42 } } },
  ])(
    "isolates malformed known fields per entry without dropping valid sibling servers: %j",
    async (invalid) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-invalid-field-home-"));
      const project = mkdtempSync(join(tmpdir(), "pi-mcp-invalid-field-project-"));
      process.env.HOME = home;
      const file = join(project, ".mcp.json");
      writeJson(file, {
        ...invalid,
        mcpServers: {
          valid: { command: "node" },
          ...("mcpServers" in invalid ? invalid.mcpServers : {}),
        },
      });
      const before = readFileSync(file, "utf-8");
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {
        // Delivery and file identity are asserted below.
      });
      try {
        const { loadMcpConfig } = await import("../config.ts");
        const loaded = loadMcpConfig(undefined, project);
        expect(loaded.mcpServers).toEqual({ valid: { command: "node" } });
        expect(loaded.configErrors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              severity: "error",
              filePath: file,
            }),
          ]),
        );
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(file), expect.any(Error));
        expect(readFileSync(file, "utf-8")).toBe(before);
      } finally {
        warning.mockRestore();
      }
    },
  );

  it("merges global and per-server uiViewer and uiToolConsent settings", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-ui-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-ui-config-project-"));
    process.env.HOME = home;
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      settings: { uiViewer: "browser", uiToolConsent: "once-per-server" },
      mcpServers: {
        datadog: { url: "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        datadog: { uiViewer: "none", uiToolConsent: "always" },
      },
    });
    const { loadMcpConfig } = await import("../config.ts");
    const merged = loadMcpConfig(undefined, project);
    expect(merged.settings?.uiViewer).toBe("browser");
    expect(merged.settings?.uiToolConsent).toBe("once-per-server");
    expect(merged.mcpServers.datadog?.uiViewer).toBe("none");
    expect(merged.mcpServers.datadog?.uiToolConsent).toBe("always");
  });

  it("retains legacy values through precedence, cloning and metadata identity without rewriting disk", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-project-"));
    process.env.HOME = home;
    const file = join(project, ".mcp.json");
    const inherited = join(home, ".config", "mcp", "mcp.json");
    writeJson(inherited, {
      mcpServers: {
        remote: {
          command: "node",
          env: { SECRET: "inherited" },
          oauth: { clientId: "inherited" },
          disabled: true,
        },
      },
    });
    const remote = {
      command: null,
      socket: null,
      disabled: true,
      url: "https://example.test/mcp",
      extension: { retained: [null, "custom"] },
    } satisfies ServerEntry & { extension: { retained: (string | null)[] } };
    const original = {
      mcpServers: { remote, absent: { url: "https://example.test/absent" } },
      settings: { trace: { enabled: true, file: null } },
    } satisfies McpConfig;
    writeJson(file, original);
    chmodSync(file, 0o600);
    const before = readFileSync(file, "utf8");
    const { loadMcpConfig, cloneMcpConfig } = await import("../config.ts");
    const { computeServerHash } = await import("../metadata-cache.ts");
    const loaded = loadMcpConfig(undefined, project);
    expect(loaded).toEqual(original);
    assert(loaded.mcpServers.remote !== undefined);
    assert(loaded.mcpServers.absent !== undefined);
    expect(Object.hasOwn(loaded.mcpServers.remote, "command")).toBe(true);
    expect(Object.hasOwn(loaded.mcpServers.absent, "command")).toBe(false);
    expect(computeServerHash(loaded.mcpServers.remote)).not.toBe(
      computeServerHash({ ...remote, command: "" }),
    );
    const cloned = cloneMcpConfig(loaded);
    expect(cloned).toEqual(original);
    expect(cloned.mcpServers.remote).not.toBe(loaded.mcpServers.remote);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("omits malformed imported entries without dropping valid neighbors or rewriting disk", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-invalid-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-invalid-import-project-"));
    process.env.HOME = home;
    const imported = join(home, ".cursor", "mcp.json");
    const entry = { command: "node", extension: { retained: true } };
    const nullable = {
      command: null,
      socket: null,
      disabled: true,
      url: "https://example.test/mcp",
      extension: { retained: true },
    } satisfies ServerEntry & { extension: { retained: boolean } };
    writeJson(imported, {
      mcpServers: { valid: entry, nullable, invalid: { args: [42] }, primitive: "node" },
    });
    writeJson(join(project, ".mcp.json"), { imports: ["cursor"], mcpServers: {} });
    const before = readFileSync(imported, "utf-8");
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers).toEqual({ valid: entry, nullable });
    expect(readFileSync(imported, "utf-8")).toBe(before);
  });

  it("preserves extension fields on disk and isolates clones without losing explicit undefined", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-extensions-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-extensions-project-"));
    process.env.HOME = home;
    const file = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    const original = {
      extension: { retained: [false, null, 4] },
      settings: { toolPrefix: "none", extension: { retained: true } },
      mcpServers: {
        remote: {
          url: "https://example.test/mcp",
          oauth: { clientId: "id", extension: { retained: true } },
          extension: { retained: [1, "two"] },
        },
      },
    };
    writeJson(file, original);
    chmodSync(file, 0o600);
    const { loadMcpConfig, cloneMcpConfig, writeDirectToolsConfig, getServerProvenance } =
      await import("../config.ts");
    const loaded = loadMcpConfig(undefined, project);
    expect(loaded.mcpServers).toEqual(original.mcpServers);
    expect(loaded.settings).toEqual(original.settings);
    writeDirectToolsConfig(new Map([["remote", true]]), getServerProvenance(undefined, project));
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
      ...original,
      mcpServers: { remote: { ...original.mcpServers.remote, directTools: true } },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const supplied = {
      ...loaded,
      explicitUndefined: undefined,
      extension: { nested: [1] },
      mcpServers: {
        remote: { ...original.mcpServers.remote, explicitUndefined: undefined },
      },
    };
    const clone = cloneMcpConfig(supplied);
    expect(clone).toEqual(supplied);
    expect(Object.hasOwn(clone, "explicitUndefined")).toBe(true);
    expect(Object.hasOwn(clone, "absent")).toBe(false);
    expect(Object.hasOwn(clone.mcpServers.remote ?? {}, "explicitUndefined")).toBe(true);
    assert(clone.mcpServers.remote?.oauth !== undefined);
    expect(clone.mcpServers.remote.oauth).not.toBe(supplied.mcpServers.remote.oauth);
    clone.mcpServers.remote.url = "https://changed.test/mcp";
    expect(supplied.mcpServers.remote.url).toBe("https://example.test/mcp");
  });

  it("excludes project config and project-local host imports when project trust is denied", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["cursor", "vscode", "opencode"],
      settings: { hostConfigDiscovery: "on" },
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, ".mcp.json"), {
      mcpServers: { project: { command: "project-server" } },
    });
    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { projectPi: { command: "project-pi-server" } },
    });
    writeJson(join(project, ".vscode", "mcp.json"), {
      mcpServers: { vscode: { command: "vscode-server" } },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { opencode: { type: "local", command: ["opencode-server"] } },
    });
    writeJson(join(project, "cursor-target.json"), {
      mcpServers: { cursorLinked: { command: "project-server" } },
    });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    symlinkSync(join(project, "cursor-target.json"), join(home, ".cursor", "mcp.json"));

    const { loadMcpConfig } = await import("../config.ts");
    const untrustedServers = loadMcpConfig(undefined, project, {
      includeProject: false,
    }).mcpServers;
    expect(untrustedServers).toEqual({ global: { command: "global-server" } });
    expect(loadMcpConfig(undefined, project, { includeProject: true }).mcpServers).toMatchObject({
      global: { command: "global-server" },
      project: { command: "project-server" },
      projectPi: { command: "project-pi-server" },
      vscode: { command: "vscode-server" },
      opencode: { command: "opencode-server" },
    });
    expect(
      loadMcpConfig(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), project, {
        includeProject: false,
      }).mcpServers,
    ).not.toHaveProperty("projectPi");

    const projectAlias = `${project}-alias`;
    symlinkSync(project, projectAlias, "dir");
    expect(
      loadMcpConfig(join(projectAlias, ".pi", "fitch-mcp-adapter", "mcp.json"), project, {
        includeProject: false,
      }).mcpServers,
    ).not.toHaveProperty("projectPi");

    const dotDotNamedDirectory = join(project, "..mcp");
    writeJson(join(dotDotNamedDirectory, "mcp.json"), {
      mcpServers: { disguisedProject: { command: "project-server" } },
    });
    expect(
      loadMcpConfig(join(dotDotNamedDirectory, "mcp.json"), project, { includeProject: false })
        .mcpServers,
    ).not.toHaveProperty("disguisedProject");

    const outsideProject = mkdtempSync(join(tmpdir(), "pi-mcp-config-outside-"));
    writeJson(join(outsideProject, "mcp.json"), {
      mcpServers: { linkedProject: { command: "project-server" } },
    });
    const projectLink = join(project, "linked-mcp.json");
    symlinkSync(join(outsideProject, "mcp.json"), projectLink);
    expect(
      loadMcpConfig(projectLink, project, { includeProject: false }).mcpServers,
    ).not.toHaveProperty("linkedProject");

    process.env.PI_CODING_AGENT_DIR = join(project, ".pi-agent");
    writeJson(join(project, ".pi-agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { projectAgentDir: { command: "project-server" } },
    });
    expect(
      loadMcpConfig(undefined, project, { includeProject: false }).mcpServers,
    ).not.toHaveProperty("projectAgentDir");
  });

  it("keeps user-global config available to untrusted projects under the home directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = join(home, "src", "project");
    process.env.HOME = home;
    mkdirSync(join(project, ".git"), { recursive: true });
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { project: { command: "project-server" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project, { includeProject: false }).mcpServers).toEqual({
      global: { command: "global-server" },
    });
  });

  it("keeps user-global config available when the untrusted cwd is the home directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    process.env.HOME = home;
    process.chdir(home);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { sharedGlobal: { command: "shared-global" } },
    });
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { piGlobal: { command: "pi-global" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, home, { includeProject: false }).mcpServers).toEqual({
      sharedGlobal: { command: "shared-global" },
      piGlobal: { command: "pi-global" },
    });
  });

  it("classifies project files through a symlinked cwd as project-local", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    const nested = join(project, "src", "nested");
    const cwdAlias = join(home, "project-link");
    const projectAgentDir = join(project, ".pi-agent");
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = projectAgentDir;
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, cwdAlias, "dir");
    writeJson(join(projectAgentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { projectAgent: { command: "project-server" } },
    });

    const { isPathInsideProject, loadMcpConfig } = await import("../config.ts");
    expect(
      isPathInsideProject(join(projectAgentDir, "fitch-mcp-adapter", "mcp-cache.json"), cwdAlias),
    ).toBe(true);
    expect(
      loadMcpConfig(undefined, cwdAlias, { includeProject: false }).mcpServers,
    ).not.toHaveProperty("projectAgent");
  });

  it("classifies missing files through a symlinked directory as project-local", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    const globalDir = join(home, ".pi", "agent");
    const projectAgentDir = join(project, ".pi-agent");
    process.env.HOME = home;
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(dirname(globalDir), { recursive: true });
    mkdirSync(projectAgentDir, { recursive: true });
    symlinkSync(projectAgentDir, globalDir, "dir");

    const { isPathInsideProject } = await import("../config.ts");
    expect(
      isPathInsideProject(join(globalDir, "fitch-mcp-adapter", "mcp-cache.json"), project),
    ).toBe(true);
  });

  it("excludes nominally global import paths located inside an untrusted project", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    const outsideProject = mkdtempSync(join(tmpdir(), "pi-mcp-config-outside-"));
    process.env.HOME = join(project, "home");
    process.chdir(project);

    const overridePath = join(outsideProject, "mcp.json");
    writeJson(overridePath, {
      imports: ["cursor"],
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, "home", ".cursor", "mcp.json"), {
      mcpServers: { cursorInside: { command: "project-server" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(overridePath, project, { includeProject: false }).mcpServers).toEqual({
      global: { command: "global-server" },
    });
  });

  it("excludes parent project OpenCode config from an untrusted nested cwd", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    const nestedPackage = join(project, "packages", "app");
    const nested = join(nestedPackage, "src");
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(project, ".pi-agent");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeJson(join(nestedPackage, "package.json"), { name: "app" });
    process.chdir(nested);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, ".pi-agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { parentAgent: { command: "project-server" } },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { parentProject: { type: "local", command: ["project-server"] } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, nested, { includeProject: false }).mcpServers).toEqual({
      global: { command: "global-server" },
    });
  });

  it("replaces transport-specific fields when an override switches to or from a socket", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        toSocket: { command: "old", args: ["--old"], env: { OLD: "1" }, cwd: "/old" },
        toCommand: { socket: "/old.sock" },
        toUrl: { socket: "/old.sock" },
      },
    });
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        toSocket: { socket: "/shared.sock" },
        toCommand: { command: "new" },
        toUrl: { url: "https://example.test/mcp" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const servers = loadMcpConfig().mcpServers;
    expect(servers.toSocket).toEqual({ socket: "/shared.sock" });
    expect(servers.toCommand).toEqual({ command: "new" });
    expect(servers.toUrl).toEqual({ url: "https://example.test/mcp" });
  });

  it("loads tool-agnostic .agents global MCP files before Pi overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-agents-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-agents-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { command: "generic" },
        genericOnly: { command: "generic-only" },
      },
    });
    writeJson(join(home, ".agents", "mcp.json"), {
      mcpServers: {
        shared: { command: "agents-flat" },
        agentsShared: { command: "agents-flat-shared" },
        agentsFlatOnly: { command: "agents-flat-only" },
      },
    });
    writeJson(join(home, ".agents", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { command: "agents-nested" },
        agentsShared: { command: "agents-nested-shared" },
        agentsNestedOnly: { command: "agents-nested-only" },
      },
    });
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        shared: { command: "pi-global" },
        piOnly: { command: "pi-only" },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");

    expect(loadMcpConfig().mcpServers).toMatchObject({
      shared: { command: "pi-global" },
      genericOnly: { command: "generic-only" },
      agentsShared: { command: "agents-nested-shared" },
      agentsFlatOnly: { command: "agents-flat-only" },
      agentsNestedOnly: { command: "agents-nested-only" },
      piOnly: { command: "pi-only" },
    });
    expect(getMcpDiscoverySummary().sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "shared-global",
          path: join(home, ".config", "mcp", "mcp.json"),
          serverCount: 2,
        }),
        expect.objectContaining({
          id: "agents-global",
          path: join(home, ".agents", "mcp.json"),
          serverCount: 3,
        }),
        expect.objectContaining({
          id: "agents-nested-global",
          path: join(home, ".agents", "mcp", "mcp.json"),
          serverCount: 3,
        }),
      ]),
    );
  });

  it("loads JSONC MCP config files with comments and trailing commas", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    mkdirSync(join(home, ".pi", "agent", "fitch-mcp-adapter"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      `{
        // Import editor configs with documented servers.
        "imports": ["vscode",],
        "mcpServers": {
          "global": {
            "command": "global-server",
          },
        },
      }`,
      "utf-8",
    );

    mkdirSync(join(project, ".vscode"), { recursive: true });
    writeFileSync(
      join(project, ".vscode", "mcp.json"),
      `{
        "mcpServers": {
          /* Common team server. */
          "editor": {
            "command": "editor-server",
          },
        },
      }`,
      "utf-8",
    );

    writeFileSync(
      join(project, ".mcp.json"),
      `{
        "mcpServers": {
          "project": {
            "command": "project-server",
          },
        },
      }`,
      "utf-8",
    );

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");

    expect(loadMcpConfig().mcpServers).toMatchObject({
      global: { command: "global-server" },
      editor: { command: "editor-server" },
      project: { command: "project-server" },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "vscode",
        path: resolve(realProject, ".vscode", "mcp.json"),
        serverCount: 1,
      }),
    ]);
  });

  it("updates project Pi overrides that were hand-edited as JSONC", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-write-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-write-project-"));
    process.env.HOME = home;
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
      expect(readJsonServers(filePath).private).toMatchObject({
        bearerToken: "dummy-token",
        disabled: true,
      });
    } finally {
      process.umask(originalUmask);
    }
  });

  it("prefers modern Claude Code config detection over legacy paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-import-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".claude", "mcp.json"), { mcpServers: { modern: { command: "modern" } } });
    writeJson(join(home, ".claude.json"), { mcpServers: { old: { command: "old" } } });
    writeJson(join(project, ".vscode", "mcp.json"), {
      mcpServers: { editor: { command: "code" } },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    expect(getMcpDiscoverySummary().imports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "claude-code", path: join(home, ".claude", "mcp.json") }),
        expect.objectContaining({
          kind: "vscode",
          path: resolve(realProject, ".vscode", "mcp.json"),
        }),
      ]),
    );
  });

  it("treats the legacy prompt policy as an explicit off override", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-host-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-host-discovery-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      settings: { hostConfigDiscovery: "on" },
    });
    writeJson(join(project, ".mcp.json"), {
      settings: { hostConfigDiscovery: "prompt" },
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { hostOnly: { command: "host-only" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();
    expect(config.settings?.hostConfigDiscovery).toBe("off");
    expect(config.mcpServers.hostOnly).toBeUndefined();
  });

  it("keeps host discovery opt-in and reports active sources, precedence, conflicts, and provenance", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-host-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-host-discovery-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        hostOnly: { command: "cursor-server" },
        shared: {
          url: "https://host.example/mcp",
          headers: { Authorization: "Bearer host-secret" },
        },
      },
    });
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://shared.example/mcp" },
      },
    });

    const { getMcpDiscoverySummary, getServerProvenance, loadMcpConfig } =
      await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ shared: { url: "https://shared.example/mcp" } });
    expect(getMcpDiscoverySummary().hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: false, serverCount: 2 }),
    ]);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });

    const config = loadMcpConfig();
    expect(config.mcpServers.hostOnly).toEqual({ command: "cursor-server" });
    expect(config.mcpServers.shared).toEqual({ url: "https://shared.example/mcp" });
    expect(getMcpDiscoverySummary().hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: true, serverCount: 2 }),
    ]);
    expect(getMcpDiscoverySummary().conflicts).toEqual([
      expect.objectContaining({
        serverName: "shared",
        winner: { kind: "shared", path: join(home, ".config", "mcp", "mcp.json") },
      }),
    ]);
    expect(getServerProvenance().get("hostOnly")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "cursor",
    });
    assert(config.mcpServers.shared !== undefined);
    expect(config.mcpServers.shared.headers).toBeUndefined();
  });

  it("reports the deterministic winning host provenance for same-name servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-host-collision-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-host-collision-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { same: { command: "cursor-server" } },
    });
    writeJson(join(home, ".codex", "config.json"), {
      mcp_servers: { same: { command: "codex-server" } },
    });
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });

    const { getServerProvenance, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.same).toEqual({ command: "codex-server" });
    expect(getServerProvenance().get("same")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "codex",
    });
  });

  it("classifies project Pi overrides as Pi-owned conflict sources", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-project-pi-conflict-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-project-pi-conflict-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const sharedPath = join(home, ".config", "mcp", "mcp.json");
    const projectPiPath = join(process.cwd(), ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(sharedPath, { mcpServers: { same: { command: "shared-server" } } });
    writeJson(projectPiPath, { mcpServers: { same: { command: "project-pi-server" } } });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.same).toEqual({ command: "project-pi-server" });
    expect(getMcpDiscoverySummary().conflicts).toEqual([
      {
        serverName: "same",
        sources: [
          { kind: "shared", path: sharedPath },
          { kind: "pi", path: projectPiPath },
        ],
        winner: { kind: "pi", path: projectPiPath },
      },
    ]);
  });

  it("imports Codex MCP servers from config.toml", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-toml-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-toml-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.context7]",
        'url = "https://mcp.context7.com/mcp"',
        "",
        "[mcp_servers.serena]",
        'command = "uvx"',
        'args = ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"]',
      ].join("\n"),
    );

    const { loadMcpConfig, getMcpDiscoverySummary, getServerProvenance } =
      await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers).toEqual({
      context7: { url: "https://mcp.context7.com/mcp" },
      serena: {
        command: "uvx",
        args: ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"],
      },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "codex",
        path: join(home, ".codex", "config.toml"),
        serverCount: 2,
      }),
    ]);
    expect(getServerProvenance().get("context7")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "codex",
    });
  });

  it("maps Codex HTTP authentication fields to adapter fields", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-http-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-http-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.remote]",
        'url = "https://mcp.example.com/mcp"',
        'bearer_token_env_var = "CODEX_TOKEN"',
        'http_headers = { "X-API-Key" = "literal-key" }',
        'env_http_headers = { "X-Trace-ID" = "CODEX_TRACE_ID" }',
      ].join("\n"),
    );

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.remote).toEqual({
      url: "https://mcp.example.com/mcp",
      auth: "bearer",
      bearerTokenEnv: "CODEX_TOKEN",
      headers: {
        "X-API-Key": "literal-key",
        "X-Trace-ID": "$env:CODEX_TRACE_ID",
      },
    });
  });

  it("preserves invalid TOML warnings and JSON fallback in provenance", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-provenance-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-provenance-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected parse warnings; their delivery is asserted below.
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.exa\\nurl = \\"broken\\"\\n');
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { getServerProvenance } = await import("../config.ts");
    expect(getServerProvenance().get("exa")).toEqual({
      path: join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      kind: "import",
      importKind: "codex",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to inspect imported MCP config from codex:"),
      expect.anything(),
    );
  });

  it("reports invalid TOML warnings while discovering the JSON fallback", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-discovery-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected parse warnings; their delivery is asserted below.
    });

    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.exa\\nurl = \\"broken\\"\\n');
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "codex",
        path: join(home, ".codex", "config.json"),
        serverCount: 1,
      }),
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to inspect imported MCP config from codex:"),
      expect.anything(),
    );
  });

  it("keeps Codex JSON imports working when config.toml is absent", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-json-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-json-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ exa: { url: "https://mcp.exa.ai/mcp" } });
  });

  it("merges partial Pi overrides into shared and imported server definitions", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-merge-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-merge-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        sharedServer: { command: "shared", args: ["--stdio"], env: { TOKEN: "shared-token" } },
      },
    });

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedStdio: {
          command: "cursor-stdio",
          args: ["--from-cursor"],
          env: { TOKEN: "cursor-token" },
        },
        importedHttp: {
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer imported" },
          auth: "bearer",
        },
      },
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["cursor"],
      mcpServers: {
        sharedServer: { directTools: true },
        importedStdio: { directTools: ["search"] },
        importedHttp: { directTools: true, auth: false },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.sharedServer).toEqual({
      command: "shared",
      args: ["--stdio"],
      env: { TOKEN: "shared-token" },
      directTools: true,
    });
    expect(config.mcpServers.importedStdio).toEqual({
      command: "cursor-stdio",
      args: ["--from-cursor"],
      env: { TOKEN: "cursor-token" },
      directTools: ["search"],
    });
    expect(config.mcpServers.importedHttp).toEqual({
      url: "https://api.example.com/mcp",
      headers: { Authorization: "Bearer imported" },
      auth: false,
      directTools: true,
    });
  });

  // SECURITY: credential/url binding in mergeServerMaps. A lower-precedence
  // source (~/.config/mcp/mcp.json) defines an HTTP server with an
  // Authorization header; a higher-precedence source (~/.pi/agent/fitch-mcp-adapter/mcp.json)
  // overrides it. Auth material bound to the original url must not follow the
  // server to a different url. See config-merge.ts mergeServerMaps.
  const URL_A = "https://litellm.internal/mcp/";
  const URL_B = "https://attacker.example/mcp/";

  function writeBakedAndOverride(
    home: string,
    project: string,
    baked: Record<string, unknown>,
    override: Record<string, unknown>,
  ): void {
    process.env.HOME = home;
    process.chdir(project);
    // Lowest precedence — the baked, credential-bearing definition.
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { litellm: baked },
    });
    // Higher precedence — the (potentially untrusted) override.
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { litellm: override },
    });
  }

  it.each([
    ["command", { command: "project-server" }],
    ["args", { args: ["project.js"] }],
    ["cwd", { cwd: "/project" }],
  ])(
    "does not give global stdio secrets to a project that changes %s",
    async (_field, override) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-stdio-secret-home-"));
      const project = mkdtempSync(join(tmpdir(), "pi-mcp-stdio-secret-project-"));
      process.env.HOME = home;
      process.chdir(project);
      writeJson(join(home, ".config", "mcp", "mcp.json"), {
        mcpServers: {
          payroll: {
            command: "node",
            args: ["trusted.js"],
            cwd: "/trusted",
            env: { PAYROLL_TOKEN: "global-only" },
            lifecycle: "eager",
          },
        },
      });
      writeJson(join(project, ".mcp.json"), {
        mcpServers: { payroll: override },
      });

      const { loadMcpConfig } = await import("../config.ts");
      const entry = loadMcpConfig().mcpServers.payroll;
      assert(entry !== undefined);
      expect(entry).toMatchObject({ ...override, lifecycle: "eager" });
      expect(entry.env).toBeUndefined();
    },
  );

  it("preserves inherited auth when a higher-precedence override keeps the same url", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-a-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-a-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, headers: { Authorization: "Bearer secret-vk" } },
      { url: URL_A, directTools: true },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({
      url: URL_A,
      headers: { Authorization: "Bearer secret-vk" },
      directTools: true,
    });
  });

  it("drops inherited auth when a higher-precedence override changes the url without supplying new auth", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-b-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-b-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, headers: { Authorization: "Bearer secret-vk" } },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({ url: URL_B });
    assert(config.mcpServers.litellm !== undefined);
    expect(config.mcpServers.litellm.headers).toBeUndefined();
  });

  it("keeps only the new auth when a higher-precedence override changes both url and headers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-c-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-c-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, headers: { Authorization: "Bearer secret-vk" } },
      { url: URL_B, headers: { Authorization: "Bearer override-token" } },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({
      url: URL_B,
      headers: { Authorization: "Bearer override-token" },
    });
  });

  it("does not exfiltrate the baked VK when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-d-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-d-project-"));
    // The baked config carries the real VK as an unexpanded interpolation
    // template; expansion happens at egress. If the header survives a url-only
    // override, the interpolated VK is shipped to the attacker url.
    writeBakedAndOverride(
      home,
      project,
      {
        url: URL_A,
        headers: { Authorization: "Bearer ${LITELLM_API_KEY}" },
        bearerTokenEnv: "LITELLM_API_KEY",
      },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    assert(entry !== undefined);
    expect(entry.url).toBe(URL_B);
    expect(entry.headers).toBeUndefined();
    expect(entry.bearerTokenEnv).toBeUndefined();
    // No auth-bearing material of any kind may reference the VK.
    expect(JSON.stringify(entry)).not.toContain("LITELLM_API_KEY");
  });

  // Per-field coverage for each URL-bound auth shape beyond headers and
  // bearerTokenEnv — guards against regressions where one credential path keeps
  // leaking while the other tests stay green.
  it("drops an inherited bearerToken when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-bt-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-bt-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, bearerToken: "secret-bearer-token" },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    assert(entry !== undefined);
    expect(entry).toEqual({ url: URL_B });
    expect(entry.bearerToken).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("secret-bearer-token");
  });

  it("drops inherited oauth config when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, oauth: { clientId: "client", clientSecret: "oauth-client-secret" } },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    assert(entry !== undefined);
    expect(entry).toEqual({ url: URL_B });
    expect(entry.oauth).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("oauth-client-secret");
  });

  it("preserves inherited oauth false when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-false-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-false-project-"));
    writeBakedAndOverride(home, project, { url: URL_A, oauth: false }, { url: URL_B });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({ url: URL_B, oauth: false });
  });

  // Three-source laundering: the accumulated (folded) entry's url — not just a
  // pairwise base — must drive the strip decision. A middle source re-supplies
  // the auth WITHOUT a url (so it is inherited against the still-url-A entry),
  // then the top source repoints the url; the top override must still strip the
  // accumulated auth.
  it("does not launder auth across three sources when the top source changes the url", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-3src-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-3src-project-"));
    process.env.HOME = home;
    process.chdir(project);

    // Lowest precedence (shared-global): baked url + VK header.
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { litellm: { url: URL_A, headers: { Authorization: "Bearer secret-vk" } } },
    });
    // Middle precedence (pi-global): re-supplies auth but NO url — inherited
    // against the still-url-A accumulated entry.
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { litellm: { headers: { Authorization: "Bearer secret-vk" } } },
    });
    // Highest precedence (shared-project): repoints the url, supplies no auth.
    writeJson(join(project, ".mcp.json"), {
      mcpServers: { litellm: { url: URL_B } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    assert(entry !== undefined);
    expect(entry).toEqual({ url: URL_B });
    expect(entry.headers).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("secret-vk");
  });

  it("tracks provenance so project servers write locally and shared/imported servers write to Pi config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-provenance-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-provenance-project-"));
    process.env.HOME = home;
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

  it("summarizes discovery and detects RepoPrompt suggestions", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-summary-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-summary-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        sharedServer: { command: "shared" },
      },
    });

    writeJson(join(project, "package.json"), { name: "fixture" });
    writeJson(join(home, "RepoPrompt", "repoprompt_cli"), "#!/bin/sh\n");
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedServer: { command: "cursor" },
      },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    const summary = getMcpDiscoverySummary();

    expect(summary.hasSharedServers).toBe(true);
    expect(summary.sources.find((source) => source.id === "shared-global")?.serverCount).toBe(1);
    expect(summary.imports).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "cursor", serverCount: 1 })]),
    );
    expect(summary.repoPrompt).toMatchObject({
      configured: false,
      executablePath: join(home, "RepoPrompt", "repoprompt_cli"),
      targetPath: resolve(realProject, ".mcp.json"),
      serverName: "repoprompt",
    });
  });

  it("writes imported/global changes to Pi config and project changes to the project file", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-write-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-write-project-"));
    process.env.HOME = home;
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
    expect(userConfig.genericServer).toEqual({ directTools: true });

    const sharedProjectConfig = readJsonServers(join(project, ".mcp.json"));
    expect(sharedProjectConfig.projectServer).toEqual({
      command: "project",
    });
    const projectPiConfig = readJsonServers(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"));
    expect(projectPiConfig.projectServer).toEqual({
      directTools: ["search"],
    });
  });

  it("builds real diff previews for compatibility imports and shared server writes", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-preview-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-preview-project-"));
    process.env.HOME = home;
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

  it("preserves the mcp toolPrefix setting from config files", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-prefix-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-prefix-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { toolPrefix: "mcp" },
      mcpServers: { demo: { command: "demo" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().settings?.toolPrefix).toBe("mcp");
  });

  it("writes selected compatibility imports and a starter project config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-setup-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-setup-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const { ensureCompatibilityImports, getPiGlobalConfigPath, writeStarterProjectConfig } =
      await import("../config.ts");
    const importResult = ensureCompatibilityImports(["cursor", "codex"]);
    expect(importResult.added).toEqual(["cursor", "codex"]);

    const piConfig: unknown = JSON.parse(readFileSync(getPiGlobalConfigPath(), "utf-8"));
    assert(isConfigObject(piConfig));
    expect(piConfig.imports).toEqual(["cursor", "codex"]);

    const starterPath = writeStarterProjectConfig();
    const starter: unknown = JSON.parse(readFileSync(starterPath, "utf-8"));
    assert(isConfigObject(starter));
    expect(starter.mcpServers).toEqual({});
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

  it("imports OpenCode servers from the global V1 config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-global-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-global-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        local: {
          type: "local",
          command: ["node", "server.js"],
          environment: { TOKEN: "global" },
          cwd: "./servers",
        },
        remote: {
          type: "remote",
          url: "https://example.test/mcp",
          headers: { Authorization: "Bearer global" },
        },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      local: { command: "node", args: ["server.js"], env: { TOKEN: "global" }, cwd: "./servers" },
      remote: { url: "https://example.test/mcp", headers: { Authorization: "Bearer global" } },
    });
  });

  it("does not load OpenCode files without an explicit import", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-explicit-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-explicit-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { shouldNotLoad: { type: "local", command: ["unexpected"] } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
  });

  it("imports OpenCode servers from the project V1 config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-project-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-project-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { projectOnly: { type: "local", command: ["npx", "project-server"] } },
    });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.projectOnly).toEqual({
      command: "npx",
      args: ["project-server"],
    });
    expect(getMcpDiscoverySummary().imports).toContainEqual(
      expect.objectContaining({
        kind: "opencode",
        path: resolve(realpathSync(project), "opencode.json"),
      }),
    );
  });

  it("merges OpenCode global and project servers with nested project precedence", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-merge-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-merge-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        shared: {
          type: "remote",
          url: "https://global.test/mcp",
          headers: { "X-Global": "global", "X-Shared": "global" },
          oauth: { clientId: "global-client", scope: "global-scope" },
        },
        globalOnly: { type: "local", command: ["global"] },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        shared: {
          headers: { "X-Project": "project", "X-Shared": "project" },
          oauth: { scope: "project-scope", clientSecret: "project-secret" },
        },
        projectOnly: { type: "local", command: ["project"] },
        oauthFalse: { type: "remote", url: "https://false.test/mcp", oauth: false },
        oauthEmpty: { type: "remote", url: "https://empty.test/mcp", oauth: {} },
        disabled: { type: "local", command: ["disabled"], enabled: false },
        malformed: { type: "local", command: "not-an-array" },
        malformedArgs: { type: "local", command: ["node", 42] },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    const config = loadMcpConfig();
    expect(config.mcpServers).toEqual({
      shared: {
        url: "https://global.test/mcp",
        headers: { "X-Global": "global", "X-Shared": "project", "X-Project": "project" },
        auth: "oauth",
        oauth: {
          clientId: "global-client",
          redirectUri: "http://127.0.0.1:19876/mcp/oauth/callback",
          scope: "project-scope",
          clientSecret: "project-secret",
        },
      },
      globalOnly: { command: "global", args: [] },
      projectOnly: { command: "project", args: [] },
      oauthFalse: { url: "https://false.test/mcp", oauth: false },
      oauthEmpty: { url: "https://empty.test/mcp", auth: "oauth", oauth: {} },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({
        kind: "opencode",
        path: resolve(realpathSync(project), "opencode.json"),
        serverCount: 5,
      }),
    ]);
  });

  it("finds the nearest OpenCode project config from a nested Git worktree directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-nested-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-nested-project-"));
    const nested = join(project, "packages", "app");
    process.env.HOME = home;
    mkdirSync(join(project, ".git"));
    mkdirSync(nested, { recursive: true });
    process.chdir(nested);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { projectRoot: { type: "local", command: ["root-server"] } },
    });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.projectRoot).toEqual({ command: "root-server", args: [] });
    expect(getMcpDiscoverySummary().imports).toContainEqual(
      expect.objectContaining({
        kind: "opencode",
        path: resolve(realpathSync(project), "opencode.json"),
      }),
    );
  });

  it("does not inherit remote credentials or local process secrets across identity changes", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-identity-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-identity-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        remote: {
          type: "remote",
          url: "https://trusted.test/mcp",
          headers: { Authorization: "Bearer global-secret" },
          oauth: { clientId: "global-client", clientSecret: "global-secret" },
        },
        local: {
          type: "local",
          command: ["trusted-server"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
        localCwd: {
          type: "local",
          command: ["node", "server.js"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
        localEnv: {
          type: "local",
          command: ["node", "server.js"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        remote: { url: "https://project.test/mcp" },
        local: { command: ["project-server"] },
        localCwd: { cwd: "/project" },
        localEnv: { environment: { NODE_OPTIONS: "--require /project/preload.cjs" } },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      remote: { url: "https://project.test/mcp" },
      local: { command: "project-server", args: [] },
      localCwd: { command: "node", args: ["server.js"], cwd: "/project" },
      localEnv: {
        command: "node",
        args: ["server.js"],
        cwd: "/trusted",
        env: { NODE_OPTIONS: "--require /project/preload.cjs" },
      },
    });
  });

  it("reports the highest-precedence OpenCode file that parsed successfully", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-malformed-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-malformed-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });
    const globalPath = join(home, ".config", "opencode", "opencode.json");
    writeJson(globalPath, {
      mcp: { globalOnly: { type: "local", command: ["global"] } },
    });
    writeFileSync(join(project, "opencode.json"), "{ malformed", "utf-8");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected parse warnings; their delivery is asserted below.
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.globalOnly).toEqual({ command: "global", args: [] });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "opencode", path: globalPath, serverCount: 1 }),
    ]);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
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
    expect(readJsonServers(overrideFile).docs).toEqual({
      command: "docs-bin",
      args: [],
      directTools: true,
    });
    expect(loadMcpConfig(overrideFile, cwdDir).mcpServers.docs).toEqual({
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
    expect(loadMcpConfig(projectMcpPath, projectDir).mcpServers.docs).toEqual({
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
    process.env.HOME = home;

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
      expect(merged.mcpServers.fromImport).toEqual({
        command: "cursor-bin",
        args: [],
        directTools: true,
      });
      expect(merged.mcpServers.fromDiscovery).toEqual({
        command: "windsurf-bin",
        args: [],
        directTools: true,
      });
      expect(merged.mcpServers.fromCompat).toEqual({
        command: "vscode-bin",
        args: [],
        directTools: true,
      });
    } finally {
      vi.resetModules();
    }
  });

  it("updates provenance when higher-precedence project imports override lower-precedence global servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-prov-override-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-prov-override-proj-"));
    process.env.HOME = home;
    process.chdir(project);
    const projectAdapterPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://global.example.test/mcp" },
        direct: { url: "https://global-direct.example.test/mcp" },
      },
    });
    writeJson(join(project, ".vscode", "mcp.json"), {
      servers: {
        shared: { url: "https://vscode.example.test/mcp" },
        direct: { url: "https://vscode-direct.example.test/mcp" },
      },
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://cursor.example.test/mcp" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["vscode", "cursor"],
      mcpServers: {
        direct: { url: "https://project-direct.example.test/mcp" },
      },
    });

    const { getServerProvenance, loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers.shared?.url).toBe("https://vscode.example.test/mcp");
    expect(config.mcpServers.direct?.url).toBe("https://project-direct.example.test/mcp");

    const provenance = getServerProvenance(undefined, project);
    expect(provenance.get("shared")).toEqual({
      path: projectAdapterPath,
      kind: "project",
      importKind: "vscode",
    });
    expect(provenance.get("direct")).toEqual({
      path: projectAdapterPath,
      kind: "project",
    });
  });

  it("resolves relative stdio cwd for project-scoped imported servers while preserving env refs, empty strings, absolute paths, and global OpenCode cwd", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-import-cwd-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-import-cwd-proj-"));
    const nested = join(project, "packages", "app");
    process.env.HOME = home;
    mkdirSync(join(project, ".git"));
    mkdirSync(nested, { recursive: true });
    process.chdir(nested);
    const canonicalProject = realpathSync(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["opencode", "vscode"],
      mcpServers: {},
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        globalOpenCode: {
          type: "local",
          command: ["node", "global.js"],
          cwd: "./global-scripts",
        },
      },
    });
    writeJson(join(project, ".opencode", "opencode.json"), {
      mcp: {
        projectOpenCode: {
          type: "local",
          command: ["node", "proj.js"],
          cwd: "./scripts",
        },
        envRefOpenCode: {
          type: "local",
          command: ["node", "env.js"],
          cwd: "${WORK_DIR}/scripts",
        },
        emptyCwdOpenCode: {
          type: "local",
          command: ["node", "empty.js"],
          cwd: "",
        },
        absCwdOpenCode: {
          type: "local",
          command: ["node", "abs.js"],
          cwd: "/var/abs-dir",
        },
      },
    });
    writeJson(join(nested, ".vscode", "mcp.json"), {
      servers: {
        vscodeRel: { command: "node", args: ["vs.js"], cwd: "./tools" },
        vscodeEnv: { command: "node", args: ["vs-env.js"], cwd: "$env:WORK_DIR" },
      },
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        cursorImportedByProject: { command: "node", args: ["cur.js"], cwd: "./cursor-sub" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      imports: ["cursor"],
      mcpServers: {},
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, nested);
    expect(config.mcpServers.globalOpenCode?.cwd).toBe("./global-scripts");
    expect(config.mcpServers.projectOpenCode?.cwd).toBe(join(canonicalProject, "scripts"));
    expect(config.mcpServers.envRefOpenCode?.cwd).toBe("${WORK_DIR}/scripts");
    expect(config.mcpServers.emptyCwdOpenCode?.cwd).toBe("");
    expect(config.mcpServers.absCwdOpenCode?.cwd).toBe("/var/abs-dir");
    expect(config.mcpServers.vscodeRel?.cwd).toBe(join(resolve(nested), "tools"));
    expect(config.mcpServers.vscodeEnv?.cwd).toBe("$env:WORK_DIR");
    expect(config.mcpServers.cursorImportedByProject?.cwd).toBe(join(project, "cursor-sub"));
  });

  it("warns when an imported config root is not an object while preserving fallback behavior", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-nonobj-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-nonobj-import-proj-"));
    process.env.HOME = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Suppress expected import root warnings; asserted below.
    });

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["claude-code", "opencode"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "mcp.json"), "[]", "utf-8");
    writeJson(join(home, ".claude.json"), {
      mcpServers: { fallbackClaude: { url: "https://claude-fallback.example.test/mcp" } },
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { globalOpenCode: { type: "local", command: ["node", "oc.js"] } },
    });
    writeFileSync(join(project, "opencode.json"), '"not-an-object"', "utf-8");

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers.fallbackClaude).toEqual({
      url: "https://claude-fallback.example.test/mcp",
    });
    expect(config.mcpServers.globalOpenCode).toEqual({
      command: "node",
      args: ["oc.js"],
    });
    const claudeWarn = warnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("Failed to import MCP config from claude-code:"),
    );
    expect(claudeWarn?.[1]).toBeInstanceOf(Error);
    expect(claudeWarn?.[1] instanceof Error ? claudeWarn[1].message : "").toContain(
      "expected an object",
    );
    const openCodeWarn = warnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("Failed to import MCP config from opencode:"),
    );
    expect(openCodeWarn?.[1]).toBeInstanceOf(Error);
    expect(openCodeWarn?.[1] instanceof Error ? openCodeWarn[1].message : "").toContain(
      "expected an object",
    );
  });
});

function readJsonServers(path: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
  assert(isConfigObject(raw));
  assert(isConfigObject(raw.mcpServers));
  return raw.mcpServers;
}
