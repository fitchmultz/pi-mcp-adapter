import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateConfigWithDiagnostics } from "../config-diagnostics.ts";

const tempDirs: string[] = [];
const originalHome = process.env["HOME"];
const originalAgentDir = process.env["PI_CODING_AGENT_DIR"];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonFile(path: string, data: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2), "utf8");
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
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
});

describe("MCP per-entry config validation and single-pass discovery", () => {
  it("isolates invalid server entries, settings, and imports while preserving valid siblings", async () => {
    const home = makeTempDir("pi-mcp-diag-home-");
    const project = makeTempDir("pi-mcp-diag-proj-");
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = join(home, ".pi", "agent");

    const projectConfig = join(project, ".mcp.json");
    writeJsonFile(projectConfig, {
      imports: ["cursor", "unsupported-host"],
      settings: {
        toolPrefix: "short",
        requestTimeoutMs: 0,
        idleTimeout: -2,
        outputGuard: { maxBytes: -10, maxLines: 500 },
      },
      mcpServers: {
        alpha: { url: "https://alpha.example.test/mcp" },
        broken: { command: 42 },
        beta: { command: "node", args: ["server.js"] },
      },
    });

    vi.resetModules();
    const { loadMcpConfig } = await import("../config.ts");
    const loaded = loadMcpConfig(undefined, project);
    expect(Object.keys(loaded.mcpServers)).toEqual(["alpha", "beta"]);
    expect(loaded.imports).toEqual(["cursor"]);
    expect(loaded.settings).toEqual({
      toolPrefix: "short",
      requestTimeoutMs: 0,
      outputGuard: { maxLines: 500 },
    });

    const errors = loaded.configErrors ?? [];
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          kind: "invalid_server",
          serverName: "broken",
          field: "command",
        }),
        expect.objectContaining({
          severity: "error",
          kind: "invalid_numeric_bound",
          field: "idleTimeout",
        }),
        expect.objectContaining({
          severity: "error",
          kind: "invalid_numeric_bound",
          field: "outputGuard.maxBytes",
        }),
        expect.objectContaining({
          severity: "error",
          kind: "invalid_import",
          field: "imports",
        }),
      ]),
    );
    expect(errors.some((e) => e.field === "requestTimeoutMs")).toBe(false);
  });

  it("rejects NaN, Infinity, non-positive lifetimeSeconds/timeout, and negative limits while allowing <= 0 requestTimeoutMs and 0 non-negative limits", () => {
    const filePath = "/tmp/test-mcp.json";
    const bad = validateConfigWithDiagnostics(
      {
        settings: {
          requestTimeoutMs: Number.NaN,
          idleTimeout: -0.5,
          outputGuard: { maxBytes: Number.POSITIVE_INFINITY, maxLines: -1, detailsMaxBytes: 0 },
          trace: { maxBytes: -1, maxEvents: Number.NaN },
        },
        mcpServers: {
          s1: {
            url: "https://example.test/mcp",
            requestTimeoutMs: 0,
          },
          s2: {
            url: "https://example.test/mcp2",
            oauth: {
              privateKeyJwt: {
                privateKey: "pem",
                algorithm: "RS256",
                lifetimeSeconds: 0,
              },
            },
          },
          s3: {
            command: "node",
            idleTimeout: 0,
            requestTimeoutMs: 5000,
          },
          s4: {
            url: "https://example.test/mcp4",
            requestTimeoutMs: Number.POSITIVE_INFINITY,
          },
        },
      },
      filePath,
    );

    expect(Object.keys(bad.config.mcpServers)).toEqual(["s1", "s3"]);
    expect(bad.config.mcpServers["s1"]).toEqual({
      url: "https://example.test/mcp",
      requestTimeoutMs: 0,
    });
    expect(bad.config.settings?.outputGuard).toEqual({ detailsMaxBytes: 0 });
    expect(bad.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "invalid_numeric_bound", field: "requestTimeoutMs" }),
        expect.objectContaining({ kind: "invalid_numeric_bound", field: "idleTimeout" }),
        expect.objectContaining({ kind: "invalid_numeric_bound", field: "outputGuard.maxBytes" }),
        expect.objectContaining({ kind: "invalid_numeric_bound", field: "outputGuard.maxLines" }),
        expect.objectContaining({ kind: "invalid_numeric_bound", field: "trace.maxBytes" }),
        expect.objectContaining({ kind: "invalid_numeric_bound", field: "trace.maxEvents" }),
        expect.objectContaining({
          kind: "invalid_numeric_bound",
          serverName: "s4",
          field: "requestTimeoutMs",
        }),
        expect.objectContaining({
          kind: "invalid_numeric_bound",
          serverName: "s2",
          field: "oauth.privateKeyJwt.lifetimeSeconds",
        }),
      ]),
    );
    expect(bad.errors.find((e) => e.field === "idleTimeout")?.message).toContain("(got -0.5)");
    expect(bad.errors.some((e) => e.serverName === "s1")).toBe(false);
  });

  it("records unknown and typo key warnings with helpful placement hints", () => {
    const result = validateConfigWithDiagnostics(
      {
        directTool: true,
        timeout: 1000,
        settings: { disable: true, timeout: -5 },
        mcpServers: {
          srv: {
            url: "https://example.test/mcp",
            directTool: true,
            disable: true,
            timeout: 5000,
            oauth: { clientId: "id", extraAuthField: "x" },
          },
        },
      },
      "/tmp/typo.json",
    );

    expect(result.config.mcpServers["srv"]).toBeDefined();
    const topDirectTool = result.errors.find(
      (e) =>
        e.severity === "warning" &&
        e.kind === "unknown_key" &&
        e.field === "directTool" &&
        e.serverName === undefined,
    );
    expect(topDirectTool?.message).toContain("settings.directTools");
    const srvDirectTool = result.errors.find(
      (e) =>
        e.severity === "warning" &&
        e.kind === "unknown_key" &&
        e.field === "directTool" &&
        e.serverName === "srv",
    );
    expect(srvDirectTool?.message).toContain("directTools");
    const oauthExtra = result.errors.find(
      (e) =>
        e.severity === "warning" &&
        e.kind === "unknown_key" &&
        e.field === "oauth.extraAuthField" &&
        e.serverName === "srv",
    );
    expect(oauthExtra?.message).toContain('server "srv" oauth');
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          kind: "unknown_key",
          field: "disable",
        }),
        expect.objectContaining({
          severity: "warning",
          kind: "unknown_key",
          field: "timeout",
        }),
      ]),
    );
    const timeoutWarning = result.errors.find(
      (error) => error.kind === "unknown_key" && error.field === "timeout",
    );
    expect(timeoutWarning?.message).toContain("requestTimeoutMs");
  });

  it("reads each config file at most once per snapshot and reports blocked untrusted project servers", async () => {
    const home = makeTempDir("pi-mcp-cache-home-");
    const project = makeTempDir("pi-mcp-cache-proj-");
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = join(home, ".pi", "agent");

    const globalShared = join(home, ".config", "mcp", "mcp.json");
    const projectShared = join(project, ".mcp.json");
    const projectPi = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJsonFile(globalShared, {
      mcpServers: { sharedSrv: { url: "https://shared.example.test/mcp" } },
    });
    writeJsonFile(projectShared, {
      mcpServers: { projSrv: { command: "node", args: ["proj.js"] } },
    });
    writeJsonFile(projectPi, {
      mcpServers: { sharedSrv: { disabled: true }, projSrv: { directTools: true } },
    });

    vi.resetModules();
    const configImports = await import("../config-imports.ts");
    const { inspectMcpConfigSnapshot } = await import("../config.ts");
    const spy = vi.spyOn(configImports, "readValidatedConfigWithDiagnostics");
    const snapshot = inspectMcpConfigSnapshot(undefined, project, { includeProject: true });
    const readsPerPath = new Map<string, number>();
    for (const [filePath] of spy.mock.calls) {
      readsPerPath.set(filePath, (readsPerPath.get(filePath) ?? 0) + 1);
    }

    expect(readsPerPath.get(globalShared)).toBe(1);
    expect(readsPerPath.get(projectShared)).toBe(1);
    expect(readsPerPath.get(projectPi)).toBe(1);
    expect(Object.keys(snapshot.config.mcpServers)).toEqual(["sharedSrv", "projSrv"]);

    const untrusted = inspectMcpConfigSnapshot(undefined, project, { includeProject: false });
    expect(Object.keys(untrusted.config.mcpServers)).toEqual(["sharedSrv"]);
    // Globally defined sharedSrv must not appear as blocked when overridden only in an untrusted project.
    expect(untrusted.blockedServers).toEqual([
      expect.objectContaining({
        name: "projSrv",
        sourcePath: projectShared,
        reason: "Project is not trusted",
      }),
    ]);
    expect(untrusted.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: projectShared,
          status: "blocked",
          blockedReason: "Project is not trusted",
        }),
      ]),
    );
  });

  it("marks existing native Pi configs as excluded when disabled by host and skips OpenCode enabled: false without warnings", async () => {
    const home = makeTempDir("pi-mcp-excl-home-");
    const project = makeTempDir("pi-mcp-excl-proj-");
    const agentDir = join(home, ".pi", "agent");
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;

    const nativeUserPath = join(agentDir, "mcp.json");
    writeJsonFile(nativeUserPath, {
      mcpServers: { nativeSrv: { command: "echo" } },
    });
    const cursorPath = join(home, ".cursor", "mcp.json");
    writeJsonFile(cursorPath, {
      mcpServers: { cursorSrv: { command: "echo" } },
    });
    const openCodePath = join(project, "opencode.json");
    writeJsonFile(openCodePath, {
      mcp: {
        disabledSrv: { type: "local", command: ["echo"], enabled: false },
        activeSrv: { type: "local", command: ["echo"], enabled: true },
      },
    });
    writeJsonFile(join(project, ".mcp.json"), {
      imports: ["opencode"],
      mcpServers: {},
    });

    vi.resetModules();
    const { inspectMcpConfigSnapshot } = await import("../config.ts");
    const snapshot = inspectMcpConfigSnapshot(undefined, project, { includeNativePi: false });

    expect(snapshot.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: nativeUserPath,
          status: "excluded",
          excludedReason: "Native Pi user config disabled",
        }),
        expect.objectContaining({
          path: cursorPath,
          kind: "import",
          importKind: "cursor",
          status: "excluded",
          excludedReason: "Host config discovery is off",
        }),
      ]),
    );
    expect(snapshot.errors.filter((error) => error.serverName === "disabledSrv")).toEqual([]);
    expect(snapshot.config.mcpServers["activeSrv"]).toBeDefined();
    expect(snapshot.config.mcpServers["disabledSrv"]).toBeUndefined();
    expect(snapshot.config.mcpServers["cursorSrv"]).toBeUndefined();
  });

  it("handles Object.prototype key names in settings and unknown-key hints without crashing or leaking native function source", () => {
    const raw: unknown = JSON.parse(`{
      "hasOwnProperty": 1,
      "settings": {
        "__proto__": { "polluted": true },
        "hasOwnProperty": "custom",
        "toString": "ok",
        "toolPrefix": "short",
        "outputGuard": {
          "__proto__": { "polluted": true },
          "hasOwnProperty": 42,
          "maxBytes": 2048
        },
        "trace": {
          "__proto__": { "polluted": true },
          "constructor": "custom",
          "enabled": true
        }
      },
      "mcpServers": {
        "srv": {
          "url": "https://example.test/mcp",
          "hasOwnProperty": true
        }
      }
    }`);

    const result = validateConfigWithDiagnostics(raw, "/tmp/proto-settings.json");
    const settings = result.config.settings;
    expect(settings).toBeDefined();
    expect(settings?.toolPrefix).toBe("short");
    expect(Object.getPrototypeOf(settings)).toBe(Object.prototype);
    expect(Object.hasOwn(settings ?? {}, "__proto__")).toBe(true);
    expect(Object.hasOwn(settings ?? {}, "hasOwnProperty")).toBe(true);
    const outputGuard = settings?.outputGuard;
    if (typeof outputGuard !== "object") {
      throw new Error("Expected outputGuard settings object");
    }
    expect(Object.getPrototypeOf(outputGuard)).toBe(Object.prototype);
    expect(Object.hasOwn(outputGuard, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(settings?.trace)).toBe(Object.prototype);
    expect(Object.hasOwn(settings?.trace ?? {}, "__proto__")).toBe(true);

    const unknownWarnings = result.errors.filter((error) => error.kind === "unknown_key");
    expect(unknownWarnings.length).toBeGreaterThanOrEqual(7);
    for (const warning of unknownWarnings) {
      expect(warning.message).not.toContain("[native code]");
      expect(warning.message).not.toContain("function ");
    }
  });

  it("reports unknown keys inside oauth.privateKeyJwt and oauth.crossAppAccess while allowing extension", () => {
    const result = validateConfigWithDiagnostics(
      {
        mcpServers: {
          jwtSrv: {
            url: "https://jwt.example.test/mcp",
            oauth: {
              privateKeyJwt: {
                privateKey: "key",
                algorithm: "RS256",
                lifetime: 60,
                extension: { custom: true },
              },
            },
          },
          xaaSrv: {
            url: "https://xaa.example.test/mcp",
            oauth: {
              crossAppAccess: {
                idpUrl: "https://idp.example.test",
                clientId: "client-id",
                idToken: "id-token",
                idpURL: "https://typo.example.test",
                extension: { custom: true },
              },
            },
          },
        },
      },
      "/tmp/nested-oauth-typos.json",
    );

    expect(result.config.mcpServers["jwtSrv"]).toBeDefined();
    expect(result.config.mcpServers["xaaSrv"]).toBeDefined();
    const jwtWarning = result.errors.find(
      (error) =>
        error.severity === "warning" &&
        error.kind === "unknown_key" &&
        error.serverName === "jwtSrv" &&
        error.field === "oauth.privateKeyJwt.lifetime",
    );
    expect(jwtWarning?.message).toContain('server "jwtSrv" oauth.privateKeyJwt');
    const xaaWarning = result.errors.find(
      (error) =>
        error.severity === "warning" &&
        error.kind === "unknown_key" &&
        error.serverName === "xaaSrv" &&
        error.field === "oauth.crossAppAccess.idpURL",
    );
    expect(xaaWarning?.message).toContain('server "xaaSrv" oauth.crossAppAccess');
    expect(
      result.errors.some(
        (error) =>
          error.kind === "unknown_key" &&
          (error.field === "oauth.privateKeyJwt.extension" ||
            error.field === "oauth.crossAppAccess.extension"),
      ),
    ).toBe(false);
  });

  it("reports project scope for project-local imports and global scope for user-global imports in source reports", async () => {
    const home = makeTempDir("pi-mcp-import-scope-home-");
    const project = makeTempDir("pi-mcp-import-scope-proj-");
    process.env["HOME"] = home;
    process.env["PI_CODING_AGENT_DIR"] = join(home, ".pi", "agent");

    const cursorPath = join(home, ".cursor", "mcp.json");
    const vscodePath = join(project, ".vscode", "mcp.json");
    const openCodePath = join(project, "opencode.json");
    writeJsonFile(cursorPath, {
      mcpServers: { cursorSrv: { command: "echo" } },
    });
    writeJsonFile(vscodePath, {
      servers: { vscodeSrv: { command: "echo" } },
    });
    writeJsonFile(openCodePath, {
      mcp: { openCodeSrv: { type: "local", command: ["echo"] } },
    });
    writeJsonFile(join(project, ".mcp.json"), {
      imports: ["vscode", "opencode"],
      mcpServers: {},
    });

    vi.resetModules();
    const { inspectMcpConfigSnapshot } = await import("../config.ts");
    const snapshot = inspectMcpConfigSnapshot(undefined, project, { includeProject: true });

    expect(snapshot.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "import-cursor",
          kind: "import",
          importKind: "cursor",
          scope: "global",
        }),
        expect.objectContaining({
          id: "import-vscode",
          kind: "import",
          importKind: "vscode",
          scope: "project",
        }),
        expect.objectContaining({
          id: "import-opencode",
          kind: "import",
          importKind: "opencode",
          scope: "project",
        }),
      ]),
    );
  });
});
