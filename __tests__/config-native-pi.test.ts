import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { McpConfig } from "../config-types.ts";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function isMcpConfig(value: unknown): value is McpConfig {
  return (
    typeof value === "object" &&
    value !== null &&
    "mcpServers" in value &&
    typeof value.mcpServers === "object" &&
    value.mcpServers !== null
  );
}

function readHostConfig(
  target: object,
  property: "sessionConfig" | "config",
): McpConfig | undefined {
  const value: unknown = Reflect.get(target, property);
  return isMcpConfig(value) ? value : undefined;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for native Pi MCP session condition");
    }
    await delay(20);
  }
}

describe("native Pi project .pi/mcp.json support", () => {
  const originalHome = process.env["HOME"];
  const originalAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const originalCwd = process.cwd();
  const originalDirectTools = process.env["MCP_DIRECT_TOOLS"];
  const tempRoots: string[] = [];

  function createWorkspace(): { root: string; home: string; agentDir: string; project: string } {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-native-pi-"));
    tempRoots.push(root);
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const project = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["MCP_DIRECT_TOOLS"];
    return { root, home, agentDir, project };
  }

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = originalHome;
    }
    if (originalAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = originalAgentDir;
    }
    if (originalDirectTools === undefined) {
      delete process.env["MCP_DIRECT_TOOLS"];
    } else {
      process.env["MCP_DIRECT_TOOLS"] = originalDirectTools;
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts only Pi’s native protocol choices in a native project config", async () => {
    const { project } = createWorkspace();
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
    const { root, project } = createWorkspace();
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
    const { project } = createWorkspace();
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
    const { project } = createWorkspace();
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
    expect(Object.getOwnPropertyDescriptor(exposure, "__proto__")).toEqual({
      value: "hidden",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(exposure).toMatchObject({ other: "direct", "*": "codemode" });
  });

  it("keeps own __proto__ server names in registered-server translation", async () => {
    const { translateRegisteredMcpServers } = await import("../config-native-pi.ts");
    const { project } = createWorkspace();
    const { mcpServers } = translateRegisteredMcpServers(
      [{ name: "__proto__", config: { command: "echo" }, extensionPath: join(project, "ext.ts") }],
      project,
    );
    expect(Object.getPrototypeOf(mcpServers)).toBe(Object.prototype);
    expect(Object.keys(mcpServers)).toEqual(["__proto__"]);
    expect(mcpServers["__proto__"]).toEqual({ command: "echo", lifecycle: "eager" });
  });

  it("translates stdio exposure, timeout, home expansion, and relative cwd against the project root", async () => {
    const { project } = createWorkspace();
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
    const { project } = createWorkspace();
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
    expect(isServerToolAllowed("delete_all", "srv", "server", wildcardDef ?? {})).toBe(false);
    expect(isServerToolAllowed("search", "srv", "server", wildcardDef ?? {})).toBe(true);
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

  it("translates HTTP OAuth fields and isolates invalid entries from valid siblings", async () => {
    const { project } = createWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* suppress expected warning */
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        remotePort: {
          type: "streamable-http",
          url: "https://mcp.example.com/mcp",
          headers: { "X-Env": "${TOKEN}" },
          oauth: {
            clientId: "cid",
            clientSecret: "${SECRET}",
            callbackPort: 8765,
            clientRegistration: "dcr",
            scope: "read write",
          },
        },
        remoteCombinedCallback: {
          url: "http://localhost/oauth/callback",
          oauth: {
            callbackUrl: "http://localhost/oauth/callback",
            callbackPort: 9123,
            clientName: "Custom Client",
            authServerMetadataUrl:
              "https://auth.example.com/.well-known/oauth-authorization-server",
          },
        },
        remotePortlessCallback: {
          url: "https://mcp.example.com/portless",
          oauth: {
            callbackUrl: "http://localhost/oauth/callback",
          },
        },
        remotePortlessFixedClient: {
          url: "https://mcp.example.com/fixed-portless",
          oauth: {
            clientId: "preregistered",
            callbackUrl: "http://localhost/oauth/callback",
          },
        },
        remoteCustomHeaderOnly: {
          url: "https://mcp.example.com/tenant",
          headers: { "X-Tenant": "acme" },
        },
        remoteStaticBearer: {
          url: "https://mcp.example.com/static",
          headers: { authorization: "Bearer ${STATIC_TOKEN}" },
        },
        badProviderAuth: {
          url: "https://mcp.example.com/provider",
          auth: { provider: "github" },
        },
        badSse: {
          type: "sse",
          url: "https://mcp.example.com/sse",
        },
        badEnabled: {
          command: "uv",
          enabled: "false",
        },
        badCimd: {
          url: "https://mcp.example.com/cimd",
          oauth: { clientId: "cid", clientRegistration: "cimd" },
        },
        badHeaderValue: {
          url: "https://mcp.example.com/bad-header",
          headers: { Authorization: 42 },
        },
        badEnvValue: {
          command: "uv",
          env: { API_KEY: 42 },
        },
        legacyAdapterDisabled: {
          command: "uv",
          disabled: true,
          directTools: true,
        },
        legacyAdapterSocket: {
          socket: "/tmp/legacy.sock",
        },
        legacyAdapterApproveTools: {
          command: "uv",
          approveTools: true,
        },
        legacyAdapterGrantType: {
          url: "https://mcp.example.com/client-creds",
          oauth: {
            grantType: "client_credentials",
            authorizationParams: { audience: "https://api.example.com" },
          },
        },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const { supportsOAuth } = await import("../mcp-oauth-runtime.ts");
    const { getConfiguredOAuthCallbackPort } = await import("../mcp-oauth-callback-config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(Object.keys(config.mcpServers).sort()).toEqual([
      "remoteCombinedCallback",
      "remoteCustomHeaderOnly",
      "remotePort",
      "remotePortlessCallback",
      "remotePortlessFixedClient",
      "remoteStaticBearer",
    ]);
    expect(config.mcpServers["remotePort"]).toEqual({
      url: "https://mcp.example.com/mcp",
      auth: "oauth",
      headers: { "X-Env": "${TOKEN}" },
      oauth: {
        clientId: "cid",
        clientSecret: "${SECRET}",
        scope: "read write",
        redirectUri: "http://127.0.0.1:8765/callback",
        clientMetadataUrl: false,
      },
    });
    expect(config.mcpServers["remoteCombinedCallback"]).toEqual({
      url: "http://localhost/oauth/callback",
      auth: "oauth",
      oauth: {
        clientName: "Custom Client",
        redirectUri: "http://localhost:9123/oauth/callback",
      },
    });
    expect(config.mcpServers["remotePortlessCallback"]).toEqual({
      url: "https://mcp.example.com/portless",
      auth: "oauth",
      oauth: {},
    });
    expect(config.mcpServers["remotePortlessFixedClient"]).toEqual({
      url: "https://mcp.example.com/fixed-portless",
      auth: "oauth",
      oauth: {
        clientId: "preregistered",
        redirectUri: `http://localhost:${getConfiguredOAuthCallbackPort()}/oauth/callback`,
      },
    });
    expect(config.mcpServers["remoteCustomHeaderOnly"]).toEqual({
      url: "https://mcp.example.com/tenant",
      auth: "oauth",
      headers: { "X-Tenant": "acme" },
    });
    expect(config.mcpServers["remoteStaticBearer"]).toEqual({
      url: "https://mcp.example.com/static",
      headers: { authorization: "Bearer ${STATIC_TOKEN}" },
    });
    expect(supportsOAuth(config.mcpServers["remotePort"] ?? {})).toBe(true);
    expect(supportsOAuth(config.mcpServers["remoteCustomHeaderOnly"] ?? {})).toBe(true);
    expect(supportsOAuth(config.mcpServers["remoteStaticBearer"] ?? {})).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badProviderAuth"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badSse"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badEnabled"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badCimd"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badHeaderValue"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badEnvValue"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("legacyAdapterDisabled"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("legacyAdapterSocket"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("legacyAdapterApproveTools"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("legacyAdapterGrantType"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("oauth.authServerMetadataUrl"));
    expect(warn.mock.calls.flat().join("\n")).not.toContain("oauth.callbackUrl without a port");
  });

  it.each([
    ["userinfo", "http://user:password@localhost/callback"],
    ["empty query", "http://localhost/callback?"],
    ["empty fragment", "http://localhost/callback#"],
    ["port zero", "http://localhost:0/callback"],
    ["out-of-range port", "http://localhost:65536/callback"],
  ])("rejects a native OAuth callback with %s", async (_reason, callbackUrl) => {
    const { parseNativePiGlobalConfigText } = await import("../config-native-pi.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { project } = createWorkspace();
    const loaded = parseNativePiGlobalConfigText(
      JSON.stringify({
        mcpServers: { bad: { url: "https://example.test/mcp", oauth: { callbackUrl } } },
      }),
      join(project, "mcp.json"),
      project,
    );

    expect(loaded?.config.mcpServers).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("oauth.callbackUrl"));
  });

  it("preserves explicitly chosen HTTP port 80 and rejects mismatched ports", async () => {
    const { parseNativePiGlobalConfigText } = await import("../config-native-pi.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { project } = createWorkspace();
    const url = "https://example.test/mcp";
    const callbackUrl = "  http://[::1]:080/callback  ";
    const loaded = parseNativePiGlobalConfigText(
      JSON.stringify({
        mcpServers: {
          explicit: { url, oauth: { callbackUrl } },
          matching: { url, oauth: { callbackUrl, callbackPort: 80 } },
          implicit: { url, oauth: { callbackUrl: "http://[::1]/callback", callbackPort: 80 } },
          mismatch: { url, oauth: { callbackUrl, callbackPort: 8765 } },
        },
      }),
      join(project, "mcp.json"),
      project,
    );

    const expected = { url, auth: "oauth", oauth: { redirectUri: "http://[::1]:80/callback" } };
    expect(loaded?.config.mcpServers).toEqual({
      explicit: expected,
      matching: expected,
      implicit: expected,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("name different ports"));
  });

  it("uses an OS-assigned callback port for native portless callbackUrl when the configured port is occupied", async () => {
    const { project } = createWorkspace();
    const blocker = createServer();
    await new Promise<void>((done, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", done);
    });
    const blocked = blocker.address();
    if (blocked === null || typeof blocked === "string") {
      throw new Error("Expected a TCP blocker port");
    }
    const blockedPort = blocked.port;
    const originalPortEnv = process.env["MCP_OAUTH_CALLBACK_PORT"];
    process.env["MCP_OAUTH_CALLBACK_PORT"] = String(blockedPort);
    vi.resetModules();
    try {
      const { CimdFixture } = await import("./fixtures/oauth-cimd.ts");
      const fixture = new CimdFixture();
      try {
        await fixture.listen();
        writeJson(join(project, ".pi", "mcp.json"), {
          mcpServers: {
            [fixture.name]: {
              url: fixture.definition.url,
              oauth: { callbackUrl: "http://127.0.0.1/oauth/callback" },
            },
          },
        });
        writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
          mcpServers: {
            [fixture.name]: { directTools: true },
          },
        });
        const { cloneMcpConfig, loadMcpConfig } = await import("../config.ts");
        const definition = cloneMcpConfig(loadMcpConfig(undefined, project)).mcpServers[
          fixture.name
        ];
        if (
          definition?.auth !== "oauth" ||
          definition.oauth === undefined ||
          definition.directTools !== true
        ) {
          throw new Error("Expected the native OAuth server to load");
        }
        fixture.definition.auth = definition.auth;
        fixture.definition.oauth = definition.oauth;

        const { authorizationUrl } = await fixture.start();
        const callback = await fixture.authorize(authorizationUrl);
        const redirectUri = new URL(callback);
        expect(redirectUri.hostname).toBe("127.0.0.1");
        expect(redirectUri.pathname).toBe("/oauth/callback");
        expect(Number(redirectUri.port)).toBeGreaterThan(0);
        expect(Number(redirectUri.port)).not.toBe(blockedPort);
        expect(fixture.authorizations[0]?.searchParams.get("redirect_uri")).toBe(
          `http://127.0.0.1:${redirectUri.port}/oauth/callback`,
        );
        expect((await fetch(callback)).status).toBe(200);
        expect(await fixture.complete(callback)).toBe("authenticated");
        expect((await fixture.stored())?.tokens?.accessToken).toBeTruthy();
        expect(fixture.registrations.length).toBeGreaterThan(0);
      } finally {
        await fixture.close("native-portless-callback");
      }
    } finally {
      if (originalPortEnv === undefined) {
        delete process.env["MCP_OAUTH_CALLBACK_PORT"];
      } else {
        process.env["MCP_OAUTH_CALLBACK_PORT"] = originalPortEnv;
      }
      await new Promise<void>((done) => {
        blocker.close(() => done());
      });
      vi.resetModules();
    }
  }, 15_000);

  it("preserves native portless callback provenance across config copies and transforms", async () => {
    const { project } = createWorkspace();
    const callbackUrl = "http://127.0.0.1/oauth/callback";
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        portless: {
          url: "https://mcp.example.com/portless",
          oauth: { callbackUrl },
        },
      },
    });
    const { cloneMcpConfig, loadMcpConfig } = await import("../config.ts");
    const { resolveRawHostConfig } = await import("../host-config-resolve.ts");
    const { extractOAuthConfig } = await import("../mcp-oauth-discovery.ts");
    const { createMcpAdapter } = await import("../index.ts");
    const { McpHostRuntime } = await import("../host-runtime.ts");
    const { createTestExtensionContext } = await import("./test-extension-context.ts");
    const loaded = loadMcpConfig(undefined, project);
    const cloned = cloneMcpConfig(loaded);
    const clonedDefinition = cloned.mcpServers["portless"];
    if (!clonedDefinition) {
      throw new Error("missing cloned portless server");
    }
    expect(extractOAuthConfig(clonedDefinition).nativeCallbackUrl).toBe(callbackUrl);
    const host = await createTestExtensionContext();
    let installed = false;
    try {
      const transformed = resolveRawHostConfig({
        pi: host.api,
        ctx: host.context,
        options: {
          transformConfig: (config) => {
            const definition = config.mcpServers["portless"];
            if (!definition) {
              throw new Error("missing portless server");
            }
            return {
              ...config,
              mcpServers: {
                ...config.mcpServers,
                portless: {
                  ...definition,
                  description: "Transformed",
                  headers: { "X-Test": "1" },
                  directTools: true,
                  oauth: {
                    ...(typeof definition.oauth === "object" ? definition.oauth : {}),
                  },
                },
              },
            };
          },
        },
        sessionConfig: loaded,
      }).config.mcpServers["portless"];
      if (!transformed) {
        throw new Error("missing transformed portless server");
      }
      expect(extractOAuthConfig(transformed).nativeCallbackUrl).toBe(callbackUrl);

      const rebound = resolveRawHostConfig({
        pi: host.api,
        ctx: host.context,
        options: {
          transformConfig: (config) => {
            const definition = config.mcpServers["portless"];
            if (!definition) {
              throw new Error("missing portless server");
            }
            return {
              ...config,
              mcpServers: {
                ...config.mcpServers,
                portless: {
                  ...definition,
                  oauth: {
                    ...(typeof definition.oauth === "object" ? definition.oauth : {}),
                    scope: "write",
                  },
                },
              },
            };
          },
        },
        sessionConfig: loaded,
      }).config.mcpServers["portless"];
      if (!rebound) {
        throw new Error("missing rebound portless server");
      }
      expect(extractOAuthConfig(rebound).nativeCallbackUrl).toBeUndefined();

      let capturedConfig: McpConfig | undefined;
      const install = vi.spyOn(McpHostRuntime.prototype, "install").mockImplementation(function (
        this: unknown,
      ) {
        if (typeof this !== "object" || this === null) {
          throw new Error("missing adapter host instance");
        }
        capturedConfig = readHostConfig(this, "sessionConfig");
      });
      try {
        const adapter = createMcpAdapter({ config: loaded });
        adapter(host.api);
      } finally {
        install.mockRestore();
      }
      if (!capturedConfig) {
        throw new Error("missing adapter host config");
      }
      const capturedDefinition = capturedConfig.mcpServers["portless"];
      if (!capturedDefinition) {
        throw new Error("missing captured portless server");
      }
      expect(extractOAuthConfig(capturedDefinition).nativeCallbackUrl).toBe(callbackUrl);

      const runtime = new McpHostRuntime(host.api, {
        config: loaded,
        transformConfig: (config) => {
          const definition = config.mcpServers["portless"];
          if (!definition) {
            throw new Error("missing portless server");
          }
          return {
            ...config,
            mcpServers: {
              ...config.mcpServers,
              portless: {
                ...definition,
                description: "Runtime transformed",
                headers: { "X-Test": "1" },
                oauth: {
                  ...(typeof definition.oauth === "object" ? definition.oauth : {}),
                },
              },
            },
          };
        },
      });
      runtime.install();
      installed = true;
      await host.runner.emit({ type: "session_start", reason: "startup" });
      const finalConfig = readHostConfig(runtime, "config");
      if (!finalConfig) {
        throw new Error("missing final runtime config");
      }
      const finalDefinition = finalConfig.mcpServers["portless"];
      if (!finalDefinition) {
        throw new Error("missing final portless server");
      }
      expect(extractOAuthConfig(finalDefinition).nativeCallbackUrl).toBe(callbackUrl);
    } finally {
      if (installed) {
        await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      }
      await host.dispose();
    }
  });

  it("skips a legacy adapter-format .pi/mcp.json with top-level adapter keys instead of misinterpreting it", async () => {
    const { project } = createWorkspace();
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

  it("replaces lower-precedence definitions wholesale while merging override-only entries", async () => {
    const { agentDir, project } = createWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* suppress expected warning */
    });
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        globalStdio: { command: "global-cmd", directTools: true },
        globalDisabled: { command: "disabled-cmd", disabled: true },
        replacedStdio: {
          command: "node",
          args: ["old-server.js", "--legacy"],
          cwd: "/var/old-cwd",
          env: { SECRET: "keep-out" },
          disabled: true,
        },
        switched: {
          command: "old-stdio",
          args: ["--old"],
          cwd: "/var/old-cwd",
          env: { SECRET: "keep-out" },
        },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        globalStdio: { enabled: false },
        globalDisabled: { enabled: true, exposure: "direct" },
        replacedStdio: { command: "python3", exposure: "direct" },
        switched: { url: "https://switched.example/mcp" },
        orphanOverride: { enabled: false },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["globalStdio"]).toMatchObject({
      command: "global-cmd",
      disabled: true,
    });
    expect(config.mcpServers["globalDisabled"]).toMatchObject({
      command: "disabled-cmd",
      disabled: false,
      directTools: true,
    });
    expect(config.mcpServers["replacedStdio"]).toEqual({
      command: "python3",
      directTools: true,
    });
    expect(config.mcpServers["switched"]).toEqual({
      url: "https://switched.example/mcp",
    });
    expect(config.mcpServers["orphanOverride"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("orphanOverride"));
  });

  it("enforces precedence (.mcp.json < .pi/mcp.json < .pi/fitch-mcp-adapter/mcp.json), trust gating, and read-only writes", async () => {
    const { project } = createWorkspace();
    const nativePath = join(project, ".pi", "mcp.json");
    const adapterProjectPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        layered: { command: "shared-project" },
        fromSharedOnly: { command: "shared-only" },
      },
    });
    const nativeContents = `${JSON.stringify(
      {
        mcpServers: {
          layered: { command: "native-pi", exposure: "direct" },
          nativeOnly: { command: "native-only" },
          nativeDisabled: { command: "native-disabled", enabled: false },
        },
      },
      null,
      2,
    )}\n`;
    mkdirSync(dirname(nativePath), { recursive: true });
    writeFileSync(nativePath, nativeContents, "utf-8");

    writeJson(adapterProjectPath, {
      mcpServers: {
        layered: { command: "adapter-project" },
      },
    });

    const {
      loadMcpConfig,
      getMcpDiscoverySummary,
      getServerProvenance,
      writeDirectToolsConfig,
      writeProjectServerDisabledOverride,
    } = await import("../config.ts");

    const trusted = loadMcpConfig(undefined, project, { includeProject: true });
    expect(trusted.mcpServers["layered"]).toMatchObject({ command: "adapter-project" });
    expect(trusted.mcpServers["fromSharedOnly"]).toMatchObject({ command: "shared-only" });
    expect(trusted.mcpServers["nativeOnly"]).toMatchObject({ command: "native-only" });
    expect(trusted.mcpServers["nativeDisabled"]).toMatchObject({
      command: "native-disabled",
      disabled: true,
    });

    const untrusted = loadMcpConfig(undefined, project, { includeProject: false });
    expect(untrusted.mcpServers).toEqual({});

    const summary = getMcpDiscoverySummary(undefined, project);
    expect(summary.sources).toContainEqual(
      expect.objectContaining({
        id: "native-pi-project",
        path: nativePath,
        exists: true,
        scope: "project",
        kind: "shared",
        serverCount: 3,
      }),
    );

    const provenance = getServerProvenance(undefined, project);
    expect(provenance.get("nativeOnly")).toEqual({
      path: adapterProjectPath,
      kind: "project",
    });

    writeDirectToolsConfig(new Map([["nativeOnly", true]]), provenance);
    writeProjectServerDisabledOverride(undefined, project, "nativeOnly", true);
    writeProjectServerDisabledOverride(undefined, project, "nativeDisabled", false);

    // Native .pi/mcp.json must never be mutated by adapter writes.
    expect(readFileSync(nativePath, "utf-8")).toBe(nativeContents);

    const afterWrites = loadMcpConfig(undefined, project);
    expect(afterWrites.mcpServers["nativeOnly"]).toMatchObject({
      command: "native-only",
      directTools: true,
      disabled: true,
    });
    expect(afterWrites.mcpServers["nativeDisabled"]).toMatchObject({
      command: "native-disabled",
      disabled: false,
    });
  });

  function readStartCount(logPath: string): number {
    if (!existsSync(logPath)) {
      return 0;
    }
    return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length;
  }

  it("bootstraps direct tools once from a trusted project .pi/mcp.json when replacing Pi's CLI builtin:mcp", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const startLog = join(root, "native-direct-starts.log");
    const disabledLog = join(root, "native-disabled-starts.log");
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        "native-direct": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: ".",
          env: { MCP_START_LOG_FILE: startLog },
          exposure: "direct",
        },
        "native-disabled": {
          command: process.execPath,
          args: [fixtureServer],
          env: { MCP_START_LOG_FILE: disabledLog },
          enabled: false,
          exposure: "direct",
        },
      },
    });

    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(() => session.getActiveToolNames().includes("mcp__native_direct__noop"));
      expect(session.getActiveToolNames()).toContain("mcp__native_direct__noop");
      expect(session.getAllTools().some((tool) => tool.name === "mcp")).toBe(true);
      expect(session.getActiveToolNames()).not.toContain("mcp__native_disabled__noop");
      expect(readStartCount(startLog)).toBe(1);
      expect(readStartCount(disabledLog)).toBe(0);
    } finally {
      await Promise.try(() => session.dispose());
    }
  }, 15_000);

  it("skips project .pi/mcp.json when an inline SDK createMcpExtension() coexists so servers never start twice", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const startLog = join(root, "builtin-owner-starts.log");
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        "control-global": {
          command: process.execPath,
          args: [fixtureServer],
          directTools: true,
        },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        "native-direct": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: ".",
          env: { MCP_START_LOG_FILE: startLog },
          exposure: "direct",
        },
      },
    });

    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [createMcpExtension()],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(
        () =>
          session.getActiveToolNames().includes("mcp__control_global__noop") &&
          session.getActiveToolNames().includes("mcp__native_direct__noop"),
        8000,
      );
      expect(session.getActiveToolNames()).not.toContain("native_direct_noop");
      expect(session.getAllTools().map((tool) => tool.name)).not.toContain("native_direct_noop");
      expect(readStartCount(startLog)).toBe(1);
    } finally {
      await Promise.try(() => session.dispose());
    }
  }, 15_000);

  it("skips project .pi/mcp.json in an untrusted real Pi session", async () => {
    initTheme();
    const { root, agentDir, project } = createWorkspace();
    const fixtureServer = resolve("__tests__/fixtures/tools-only-server.mjs");
    const startLog = join(root, "untrusted-starts.log");
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        "control-global": {
          command: process.execPath,
          args: [fixtureServer],
          directTools: true,
        },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        "native-direct": {
          command: process.execPath,
          args: [fixtureServer],
          cwd: ".",
          env: { MCP_START_LOG_FILE: startLog },
          exposure: "direct",
        },
      },
    });

    const settingsManager = SettingsManager.inMemory();
    settingsManager.setProjectTrusted(false);
    const loader = new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
      ],
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd: project,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.create(project, join(root, "sessions")),
      settingsManager,
      modelRuntime,
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: session.extensionRunner.getUIContext(),
      });
      await waitFor(() => session.getActiveToolNames().includes("mcp__control_global__noop"), 8000);
      expect(session.getActiveToolNames()).not.toContain("mcp__native_direct__noop");
      expect(readStartCount(startLog)).toBe(0);
    } finally {
      await Promise.try(() => session.dispose());
    }
  });

  it("loads global <agentDir>/mcp.json read-only, lets project .pi/mcp.json override global entries, and preserves CIMD + wildcard-hidden toolExposure", async () => {
    const { agentDir, home, project } = createWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* suppress expected warning */
    });
    const globalNativePath = join(agentDir, "mcp.json");
    const globalNativePayload = {
      mcpServers: {
        globalDocs: {
          url: "https://docs.example.com/mcp",
          description: "Global company documentation",
          oauth: { clientRegistration: "cimd" },
          toolExposure: {
            "*": "hidden",
            search_docs: "direct",
            get_doc: "deferred",
          },
        },
        globalOnly: {
          command: "global-bin",
          description: "Global CLI server",
        },
        invalidOverride: {
          enabled: false,
        },
        badCimdSecret: {
          url: "https://bad-cimd.example.com/mcp",
          oauth: { clientRegistration: "cimd", clientSecret: "top-secret" },
        },
        badCimdPath: {
          url: "https://bad-cimd-path.example.com/mcp",
          oauth: {
            clientRegistration: "cimd",
            callbackUrl: "http://127.0.0.1:8765/custom-path",
          },
        },
      },
    };
    writeJson(globalNativePath, globalNativePayload);
    const beforeGlobalBytes = readFileSync(globalNativePath, "utf-8");

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        globalOnly: { command: "shared-lower-priority" },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        globalOnly: { enabled: false },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary, getServerProvenance, writeDirectToolsConfig } =
      await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["globalDocs"]).toEqual({
      url: "https://docs.example.com/mcp",
      description: "Global company documentation",
      auth: "oauth",
      oauth: { clientRegistration: "cimd" },
      toolExposure: {
        "*": "hidden",
        search_docs: "direct",
        get_doc: "deferred",
      },
    });
    expect(config.mcpServers["globalOnly"]).toEqual({
      command: "global-bin",
      description: "Global CLI server",
      disabled: true,
    });
    expect(config.mcpServers["invalidOverride"]).toBeUndefined();
    expect(config.mcpServers["badCimdSecret"]).toBeUndefined();
    expect(config.mcpServers["badCimdPath"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalidOverride"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badCimdSecret"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badCimdPath"));

    // Coexistence option skips BOTH global and project native Pi configs.
    const skipped = loadMcpConfig(undefined, project, { includeNativePi: false });
    expect(skipped.mcpServers["globalDocs"]).toBeUndefined();
    expect(skipped.mcpServers["globalOnly"]).toEqual({ command: "shared-lower-priority" });

    const summary = getMcpDiscoverySummary(undefined, project);
    expect(summary.sources).toContainEqual(
      expect.objectContaining({
        id: "native-pi-global",
        path: globalNativePath,
        scope: "global",
        kind: "shared",
        serverCount: 2,
      }),
    );

    const provenance = getServerProvenance(undefined, project);
    writeDirectToolsConfig(new Map([["globalDocs", true]]), provenance);
    expect(readFileSync(globalNativePath, "utf-8")).toBe(beforeGlobalBytes);
    expect(
      JSON.parse(readFileSync(join(agentDir, "fitch-mcp-adapter", "mcp.json"), "utf-8")),
    ).toEqual({
      mcpServers: { globalDocs: { directTools: true } },
    });
  });

  it("matches Pi exposure/toolExposure precedence when project .pi/mcp.json overrides global <agentDir>/mcp.json", async () => {
    const { agentDir, project } = createWorkspace();
    writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        docs: {
          url: "https://docs.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
        allHidden: {
          url: "https://hidden.example.com/mcp",
          exposure: "hidden",
        },
        disabledGlobal: {
          url: "https://disabled.example.com/mcp",
          enabled: false,
        },
        scoped: {
          url: "https://scoped.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        docs: { exposure: "direct" },
        allHidden: { exposure: "direct" },
        disabledGlobal: { exposure: "direct" },
        scoped: { toolExposure: { ping: "direct" } },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["docs"]).toEqual({
      url: "https://docs.example.com/mcp",
      toolExposure: {
        search: "direct",
        "*": "direct",
      },
    });
    expect(config.mcpServers["allHidden"]).toEqual({
      url: "https://hidden.example.com/mcp",
      directTools: true,
    });
    expect(config.mcpServers["disabledGlobal"]).toEqual({
      url: "https://disabled.example.com/mcp",
      directTools: true,
      disabled: true,
    });
    expect(config.mcpServers["scoped"]).toEqual({
      url: "https://scoped.example.com/mcp",
      toolExposure: {
        ping: "direct",
        "*": "hidden",
      },
    });
  });

  it("preserves global hidden exposure across adapter pins when project .pi/mcp.json overrides toolExposure", async () => {
    const { agentDir, project } = createWorkspace();
    writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        scoped: {
          url: "https://scoped.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
        pinnedDisabled: {
          url: "https://disabled.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
        reEnabled: {
          url: "https://reenabled.example.com/mcp",
          enabled: false,
        },
      },
    });
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        scoped: { directTools: true },
        pinnedDisabled: { disabled: true },
        reEnabled: { directTools: true },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        scoped: { toolExposure: { ping: "direct" } },
        pinnedDisabled: { toolExposure: { ping: "direct" } },
        reEnabled: { enabled: true },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const { isServerToolAllowed } = await import("../tool-names.ts");
    const config = loadMcpConfig(undefined, project);

    const scoped = config.mcpServers["scoped"];
    expect(scoped).toEqual({
      url: "https://scoped.example.com/mcp",
      toolExposure: {
        ping: "direct",
        "*": "hidden",
      },
    });
    if (!scoped) {
      throw new Error("Expected scoped server entry");
    }
    expect(isServerToolAllowed("ping", "scoped", "server", scoped)).toBe(true);
    expect(isServerToolAllowed("other", "scoped", "server", scoped)).toBe(false);
    expect(config.mcpServers["pinnedDisabled"]).toEqual({
      url: "https://disabled.example.com/mcp",
      toolExposure: {
        ping: "direct",
        "*": "hidden",
      },
      disabled: true,
    });
    expect(config.mcpServers["reEnabled"]).toEqual({
      url: "https://reenabled.example.com/mcp",
      directTools: true,
      disabled: false,
    });
  });
});
