import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { validateConfigWithDiagnostics } from "../config-diagnostics.ts";

describe("configuration diagnostics", () => {
  useIsolatedConfigEnvironment();

  it("isolates invalid server entries, settings, and imports while preserving valid siblings", async () => {
    const { project } = createConfigWorkspace();

    const projectConfig = join(project, ".mcp.json");
    writeJson(projectConfig, {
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

  it.each([
    {
      mcpServers: {
        invalid: { url: "https://invalid.example.test/mcp", protocolVersion: "future" },
      },
    },
    { mcpServers: { invalid: { retryOnTransportFailure: "true" } } },
    { mcpServers: { invalid: { oauth: { skipIssuerMetadataValidation: "true" } } } },
    { mcpServers: { invalid: { socket: 42 } } },
    { mcpServers: { invalid: { oauth: true } } },
    { mcpServers: { invalid: { disabled: 1 } } },
    { mcpServers: { invalid: { args: ["node", 42] } } },
    { mcpServers: { invalid: { headers: { Authorization: false } } } },
    { mcpServers: { invalid: { directTools: [false] } } },
    { mcpServers: { invalid: { oauth: { clientId: 42 } } } },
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
      const { project } = createConfigWorkspace();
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

  it("reports transport conflicts from effective definitions and cleanly replaces transport fields", async () => {
    const { project } = createConfigWorkspace();
    const { loadMcpConfig } = await import("../config.ts");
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

  it.each(["discovered", "imported"])(
    "attributes %s transport conflicts to the original file",
    async (mode) => {
      const { home, project } = createConfigWorkspace();
      const { loadMcpConfig } = await import("../config.ts");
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
});
