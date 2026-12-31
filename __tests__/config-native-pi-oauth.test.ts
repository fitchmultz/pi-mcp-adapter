import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";

describe("native Pi OAuth configuration", () => {
  useIsolatedConfigEnvironment();

  it("translates HTTP OAuth fields and isolates invalid entries from valid siblings", async () => {
    const { project } = createConfigWorkspace();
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
    const { project } = createConfigWorkspace();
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
    const { project } = createConfigWorkspace();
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
    const { project } = createConfigWorkspace();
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
    vi.stubEnv("MCP_OAUTH_CALLBACK_PORT", String(blockedPort));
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
      await new Promise<void>((done) => {
        blocker.close(() => done());
      });
    }
  }, 15_000);

  it.each([
    { scope: undefined, expected: "http://127.0.0.1/oauth/callback" },
    { scope: "write", expected: undefined },
  ])(
    "keeps native callback semantics through a config transform: %j",
    async ({ scope, expected }) => {
      const { project } = createConfigWorkspace();
      writeJson(join(project, ".pi", "mcp.json"), {
        mcpServers: {
          portless: {
            url: "https://mcp.example.com/portless",
            oauth: { callbackUrl: "http://127.0.0.1/oauth/callback" },
          },
        },
      });
      const { loadMcpConfig } = await import("../config.ts");
      const { resolveRawHostConfig } = await import("../host-config-resolve.ts");
      const { extractOAuthConfig } = await import("../mcp-oauth-discovery.ts");
      const { createTestExtensionContext } = await import("./test-extension-context.ts");
      const host = await createTestExtensionContext();
      try {
        const { config } = resolveRawHostConfig({
          pi: host.api,
          ctx: host.context,
          sessionConfig: loadMcpConfig(undefined, project),
          options: {
            transformConfig(input) {
              const definition = input.mcpServers["portless"];
              assert(definition !== undefined && typeof definition.oauth === "object");
              return {
                ...input,
                mcpServers: {
                  portless: {
                    ...definition,
                    directTools: true,
                    oauth:
                      scope === undefined
                        ? { ...definition.oauth }
                        : { ...definition.oauth, scope },
                  },
                },
              };
            },
          },
        });
        const definition = config.mcpServers["portless"];
        assert(definition);
        expect(extractOAuthConfig(definition).nativeCallbackUrl).toBe(expected);
      } finally {
        await host.dispose();
      }
    },
  );
});
