import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import assert from "node:assert/strict";
import type { McpConfig, ServerEntry } from "../config-types.ts";
import { describe, expect, it } from "vitest";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

describe("config precedence", () => {
  useIsolatedConfigEnvironment();

  it("loads standard MCP files first, then Pi overrides", async () => {
    const { home, project } = createConfigWorkspace();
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
      const { home } = createConfigWorkspace();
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

  it("merges global and per-server uiViewer and uiToolConsent settings", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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
    const { project } = createConfigWorkspace();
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

  it("replaces transport-specific fields when an override switches to or from a socket", async () => {
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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
    const { home, project } = createConfigWorkspace();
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

  it("preserves the mcp toolPrefix setting from config files", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      settings: { toolPrefix: "mcp" },
      mcpServers: { demo: { command: "demo" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().settings?.toolPrefix).toBe("mcp");
  });
});
