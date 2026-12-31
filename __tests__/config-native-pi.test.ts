import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";

describe("native Pi configuration translation", () => {
  useIsolatedConfigEnvironment();

  it("accepts only Pi’s native protocol choices in a native project config", async () => {
    const { project } = createConfigWorkspace();
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        modern: { command: "local-server", protocol: "2026-07-28" },
        legacy: { command: "local-server", protocol: "2025-11-25" },
        auto: { url: "https://auto.example.com/mcp", protocol: "auto" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const { mcpServers } = loadMcpConfig(undefined, project);
    expect(Object.keys(mcpServers).sort()).toEqual(["auto", "modern"]);
    expect(mcpServers).toMatchObject({
      modern: { protocolVersion: "2026-07-28" },
      auto: { protocolVersion: "auto" },
    });
  });

  it("initializes native auto stdio in a single server process", async () => {
    const { root, project } = createConfigWorkspace();
    const pids = join(root, "pids");
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        auto: {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("./fixtures/legacy-no-discover-server.mjs", import.meta.url)),
          ],
          env: { MCP_HANDSHAKE_PIDS: pids, MCP_EXIT_ON_DISCOVER: "1" },
          protocol: "auto",
          timeout: 1,
        },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const definition = loadMcpConfig(undefined, project).mcpServers["auto"];
    if (!definition) {
      throw new Error("Expected the configured stdio server");
    }
    const { McpServerManager } = await import("../server-manager.ts");
    const manager = new McpServerManager();
    try {
      const connection = await manager.connect("auto", definition);
      expect(connection.tools.map((tool) => tool.name)).toEqual(["classic_initialize_reached"]);
      expect(readFileSync(pids, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      await manager.closeAll();
    }
  });

  it("clamps native timeouts to usable timer delays", async () => {
    const { parseNativePiGlobalConfigText } = await import("../config-native-pi.ts");
    const { project } = createConfigWorkspace();
    const loaded = parseNativePiGlobalConfigText(
      '{"mcpServers":{"tiny":{"command":"echo","timeout":0.0004},"huge":{"command":"echo","timeout":1e308}}}',
      join(project, "mcp.json"),
      project,
    );

    expect(loaded?.config.mcpServers["tiny"]?.requestTimeoutMs).toBe(1);
    expect(loaded?.config.mcpServers["huge"]?.requestTimeoutMs).toBe(2_147_483_647);
  });

  it("keeps own __proto__ server and tool names in native JSON translation", async () => {
    const { parseNativePiGlobalConfigText } = await import("../config-native-pi.ts");
    const { project } = createConfigWorkspace();
    const loaded = parseNativePiGlobalConfigText(
      '{"mcpServers":{"__proto__":{"command":"echo","toolExposure":{"__proto__":"hidden","other":"direct"}}}}',
      join(project, "mcp.json"),
      project,
    );
    const servers = loaded?.config.mcpServers ?? {};
    expect(Object.keys(servers)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(servers)).toBe(Object.prototype);
    const exposure = servers["__proto__"]?.toolExposure ?? {};
    expect(Object.getPrototypeOf(exposure)).toBe(Object.prototype);
    expect(Object.hasOwn(exposure, "__proto__")).toBe(true);
    expect(exposure["__proto__"]).toBe("hidden");
    expect(exposure).toMatchObject({ other: "direct", "*": "codemode" });
  });

  it("keeps own __proto__ server names in registered-server translation", async () => {
    const { translateRegisteredMcpServers } = await import("../config-native-pi.ts");
    const { project } = createConfigWorkspace();
    const { mcpServers } = translateRegisteredMcpServers(
      [{ name: "__proto__", config: { command: "echo" }, extensionPath: join(project, "ext.ts") }],
      project,
    );
    expect(Object.getPrototypeOf(mcpServers)).toBe(Object.prototype);
    expect(Object.keys(mcpServers)).toEqual(["__proto__"]);
    expect(mcpServers["__proto__"]).toEqual({ command: "echo", lifecycle: "eager" });
  });

  it("translates stdio exposure, timeout, home expansion, and relative cwd against the project root", async () => {
    const { project } = createConfigWorkspace();
    const nativePath = join(project, ".pi", "mcp.json");
    writeJson(nativePath, {
      autoEnableCodemode: false,
      mcpServers: {
        "koinonia-codex": {
          command: "uv",
          args: ["run", "koinonia-mcp", "~/data"],
          cwd: ".",
          exposure: "direct",
          timeout: 45,
          description: "Project knowledge base",
        },
        tildeBin: {
          type: "stdio",
          command: "~/bin/server",
          cwd: "~/work",
          exposure: "codemode-deferred",
        },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["koinonia-codex"]).toEqual({
      command: "uv",
      args: ["run", "koinonia-mcp", join(homedir(), "data")],
      cwd: resolve(project),
      description: "Project knowledge base",
      directTools: true,
      requestTimeoutMs: 45_000,
    });
    expect(config.mcpServers["tildeBin"]).toEqual({
      command: join(homedir(), "bin", "server"),
      cwd: join(homedir(), "work"),
      toolExposure: { "*": "codemode" },
    });
  });

  it("honors enabled: false, exposure: hidden, and toolExposure safely", async () => {
    const { project } = createConfigWorkspace();
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        off: { command: "uv", enabled: false, exposure: "direct" },
        allHidden: { command: "uv", enabled: true, exposure: "hidden" },
        allowlist: {
          command: "uv",
          exposure: "hidden",
          toolExposure: {
            search: "direct",
            "read_*": "deferred",
            secret: "hidden",
          },
        },
        wildcardWithExactHidden: {
          command: "uv",
          exposure: "hidden",
          toolExposure: {
            "*": "codemode",
            delete_all: "hidden",
          },
        },
        orderedHiddenBeforeWildcard: {
          command: "uv",
          exposure: "hidden",
          toolExposure: {
            "delete_*": "hidden",
            "*": "codemode",
          },
        },
        conflictingExactVisible: {
          command: "uv",
          exposure: "direct",
          toolExposure: {
            "read_*": "hidden",
            read_public: "direct",
          },
        },
        conflictingPatternOrder: {
          command: "uv",
          exposure: "codemode",
          toolExposure: {
            "read_*": "codemode",
            "*": "hidden",
          },
        },
        selectiveDirect: {
          command: "uv",
          exposure: "deferred",
          toolExposure: {
            ping: "direct",
            "admin_*": "hidden",
          },
        },
        directMinusHidden: {
          command: "uv",
          exposure: "direct",
          toolExposure: {
            danger: "hidden",
            slow: "deferred",
          },
        },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const { isServerToolAllowed } = await import("../tool-names.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["off"]).toMatchObject({ command: "uv", disabled: true });
    expect(config.mcpServers["allHidden"]).toEqual({
      command: "uv",
      disabled: false,
      toolExposure: { "*": "hidden" },
    });
    expect(config.mcpServers["allowlist"]).toEqual({
      command: "uv",
      toolExposure: {
        search: "direct",
        "read_*": "deferred",
        secret: "hidden",
        "*": "hidden",
      },
    });
    expect(config.mcpServers["wildcardWithExactHidden"]).toEqual({
      command: "uv",
      toolExposure: {
        "*": "codemode",
        delete_all: "hidden",
      },
    });
    const wildcardDef = config.mcpServers["wildcardWithExactHidden"];
    assert(wildcardDef);
    expect(isServerToolAllowed("delete_all", "srv", "server", wildcardDef)).toBe(false);
    expect(isServerToolAllowed("search", "srv", "server", wildcardDef)).toBe(true);
    expect(config.mcpServers["orderedHiddenBeforeWildcard"]).toEqual({
      command: "uv",
      toolExposure: {
        "delete_*": "hidden",
        "*": "codemode",
      },
    });
    expect(config.mcpServers["conflictingExactVisible"]).toEqual({
      command: "uv",
      toolExposure: {
        "read_*": "hidden",
        read_public: "direct",
        "*": "direct",
      },
    });
    const exactVisibleDef = config.mcpServers["conflictingExactVisible"];
    if (!exactVisibleDef) {
      throw new Error("Expected conflictingExactVisible to translate cleanly");
    }
    expect(isServerToolAllowed("read_public", "srv", "server", exactVisibleDef)).toBe(true);
    expect(isServerToolAllowed("read_secret", "srv", "server", exactVisibleDef)).toBe(false);
    expect(isServerToolAllowed("write_doc", "srv", "server", exactVisibleDef)).toBe(true);
    expect(config.mcpServers["conflictingPatternOrder"]).toEqual({
      command: "uv",
      toolExposure: {
        "read_*": "codemode",
        "*": "hidden",
      },
    });
    expect(config.mcpServers["selectiveDirect"]).toEqual({
      command: "uv",
      toolExposure: {
        ping: "direct",
        "admin_*": "hidden",
        "*": "deferred",
      },
    });
    expect(config.mcpServers["directMinusHidden"]).toEqual({
      command: "uv",
      toolExposure: {
        danger: "hidden",
        slow: "deferred",
        "*": "direct",
      },
    });
  });

  it("skips a legacy adapter-format .pi/mcp.json with top-level adapter keys instead of misinterpreting it", async () => {
    const { project } = createConfigWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* suppress expected warning */
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      settings: { idleTimeout: 5 },
      mcpServers: {
        legacy: { command: "uv" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers["legacy"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("top-level adapter-only fields"));
  });
});
