import { useIsolatedConfigEnvironment, writeJson } from "./config-test-harness.ts";
import assert from "node:assert/strict";
import type { McpConfig, ServerEntry } from "../config-types.ts";
import { describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

describe("config precedence and trust", () => {
  useIsolatedConfigEnvironment();

  it.each([
    { protocolVersion: "future" },
    { retryOnTransportFailure: "true" },
    { oauth: { skipIssuerMetadataValidation: "true" } },
  ])("rejects invalid protocol options from files: %j", async (invalid) => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = join(home, ".pi", "agent");
    process.chdir(home);
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { invalid: { url: "https://example.invalid/mcp", ...invalid } },
    });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
  });

  it("loads standard MCP files first, then Pi overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env["HOME"] = home;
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

    expect(config.mcpServers["shared"]).toMatchObject({ command: "project-pi" });
    expect(config.mcpServers["genericOnly"]).toMatchObject({ command: "generic-only" });
    expect(config.mcpServers["piOnly"]).toMatchObject({ command: "pi-only" });
    expect(config.mcpServers["projectOnly"]).toMatchObject({ command: "project-only" });
    expect(config.mcpServers["projectPiOnly"]).toMatchObject({ command: "project-pi-only" });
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
      process.env["HOME"] = home;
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
      const definition = loadMcpConfig(undefined, home).mcpServers["bridge"];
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
      process.env["HOME"] = home;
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
    process.env["HOME"] = home;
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
    expect(merged.mcpServers["datadog"]?.uiViewer).toBe("none");
    expect(merged.mcpServers["datadog"]?.uiToolConsent).toBe("always");
  });

  it("retains legacy values through precedence, cloning and metadata identity without rewriting disk", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-project-"));
    process.env["HOME"] = home;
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
    assert(loaded.mcpServers["remote"] !== undefined);
    assert(loaded.mcpServers["absent"] !== undefined);
    expect(Object.hasOwn(loaded.mcpServers["remote"], "command")).toBe(true);
    expect(Object.hasOwn(loaded.mcpServers["absent"], "command")).toBe(false);
    expect(computeServerHash(loaded.mcpServers["remote"])).not.toBe(
      computeServerHash({ ...remote, command: "" }),
    );
    const cloned = cloneMcpConfig(loaded);
    expect(cloned).toEqual(original);
    expect(cloned.mcpServers["remote"]).not.toBe(loaded.mcpServers["remote"]);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("preserves extension fields on disk and isolates clones without losing explicit undefined", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-extensions-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-extensions-project-"));
    process.env["HOME"] = home;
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
    expect(Object.hasOwn(clone.mcpServers["remote"] ?? {}, "explicitUndefined")).toBe(true);
    assert(clone.mcpServers["remote"]?.oauth !== undefined);
    expect(clone.mcpServers["remote"].oauth).not.toBe(supplied.mcpServers.remote.oauth);
    clone.mcpServers["remote"].url = "https://changed.test/mcp";
    expect(supplied.mcpServers.remote.url).toBe("https://example.test/mcp");
  });

  it("excludes project config and project-local host imports when project trust is denied", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env["HOME"] = home;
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

    process.env["PI_CODING_AGENT_DIR"] = join(project, ".pi-agent");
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
    process.env["HOME"] = home;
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
    process.env["HOME"] = home;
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
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = projectAgentDir;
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
    process.env["HOME"] = home;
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
    process.env["HOME"] = join(project, "home");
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
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = join(project, ".pi-agent");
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
    process.env["HOME"] = home;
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
    expect(servers["toSocket"]).toEqual({ socket: "/shared.sock" });
    expect(servers["toCommand"]).toEqual({ command: "new" });
    expect(servers["toUrl"]).toEqual({ url: "https://example.test/mcp" });
  });

  it("loads tool-agnostic .agents global MCP files before Pi overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-agents-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-agents-project-"));
    process.env["HOME"] = home;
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

  it("treats the legacy prompt policy as an explicit off override", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-host-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-legacy-host-discovery-project-"));
    process.env["HOME"] = home;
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
    expect(config.mcpServers["hostOnly"]).toBeUndefined();
  });

  it("merges partial Pi overrides into shared and imported server definitions", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-merge-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-merge-project-"));
    process.env["HOME"] = home;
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

    expect(config.mcpServers["sharedServer"]).toEqual({
      command: "shared",
      args: ["--stdio"],
      env: { TOKEN: "shared-token" },
      directTools: true,
    });
    expect(config.mcpServers["importedStdio"]).toEqual({
      command: "cursor-stdio",
      args: ["--from-cursor"],
      env: { TOKEN: "cursor-token" },
      directTools: ["search"],
    });
    expect(config.mcpServers["importedHttp"]).toEqual({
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
    process.env["HOME"] = home;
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
      process.env["HOME"] = home;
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
      const entry = loadMcpConfig().mcpServers["payroll"];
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

    expect(config.mcpServers["litellm"]).toEqual({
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

    expect(config.mcpServers["litellm"]).toEqual({ url: URL_B });
    assert(config.mcpServers["litellm"] !== undefined);
    expect(config.mcpServers["litellm"].headers).toBeUndefined();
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

    expect(config.mcpServers["litellm"]).toEqual({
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

    const entry = config.mcpServers["litellm"];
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

    const entry = config.mcpServers["litellm"];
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

    const entry = config.mcpServers["litellm"];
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

    expect(config.mcpServers["litellm"]).toEqual({ url: URL_B, oauth: false });
  });

  // Three-source laundering: the accumulated (folded) entry's url — not just a
  // pairwise base — must drive the strip decision. A middle source re-supplies
  // the auth WITHOUT a url (so it is inherited against the still-url-A entry),
  // then the top source repoints the url; the top override must still strip the
  // accumulated auth.
  it("does not launder auth across three sources when the top source changes the url", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-3src-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-3src-project-"));
    process.env["HOME"] = home;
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

    const entry = config.mcpServers["litellm"];
    assert(entry !== undefined);
    expect(entry).toEqual({ url: URL_B });
    expect(entry.headers).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("secret-vk");
  });

  it("preserves the mcp toolPrefix setting from config files", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-prefix-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-prefix-project-"));
    process.env["HOME"] = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { toolPrefix: "mcp" },
      mcpServers: { demo: { command: "demo" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().settings?.toolPrefix).toBe("mcp");
  });

  it("does not inherit remote credentials or local process secrets across identity changes", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-identity-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-identity-project-"));
    process.env["HOME"] = home;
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
});
