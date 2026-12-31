import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { authenticate, removeAuth } from "../../mcp-auth-flow.ts";
import { authenticateServer, logoutServer, openMcpAuthPanel } from "../../commands.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { createOAuthRuntime } from "../../mcp-oauth-runtime.ts";
import { createTestState } from "../test-state.ts";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn<typeof authenticate>(),
  removeAuth: vi.fn<typeof removeAuth>(),
}));

vi.mock(import("../../mcp-auth-flow.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  authenticate: mocks.authenticate,
  removeAuth: mocks.removeAuth,
}));

async function createAuthHost() {
  const host = await createPanelHost();
  onTestFinished(host.dispose);
  return host;
}

beforeAll(() => initTheme());
beforeEach(() => {
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  mocks.authenticate.mockReset();
  mocks.removeAuth.mockReset();
});

describe("authenticateServer", () => {
  it("does not mistake inherited Object properties for auth or logout targets", async () => {
    const host = await createAuthHost();
    const state = createTestState({ programmaticConfig: true, config: { mcpServers: {} } });
    const missing = { ok: false, message: 'Server "constructor" not found in config' };
    await expect(
      authenticateServer({
        serverName: "constructor",
        config: state.config,
        ctx: host.context,
        runtime: state.oauthRuntime,
        state,
      }),
    ).resolves.toEqual(missing);
    await expect(logoutServer("constructor", state, host.context)).resolves.toEqual(missing);
    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect(mocks.removeAuth).not.toHaveBeenCalled();
  });

  it("keeps the server and OAuth errors on a single notification line", async () => {
    const host = await createAuthHost();
    const name = "docs\x1b[2J\nserver";
    mocks.authenticate.mockRejectedValueOnce(
      new Error("OAuth denied\x1b]0;forged title\x07\nby server"),
    );
    const state = createTestState({
      config: { mcpServers: { [name]: { url: "https://example.test/mcp", auth: "oauth" } } },
    });
    await authenticateServer({
      serverName: name,
      config: state.config,
      ctx: host.context,
      runtime: state.oauthRuntime,
    });

    expect(host.context.ui.setStatus).toHaveBeenCalledWith(
      "mcp-auth",
      "Authenticating docs server...",
    );
    expect(host.context.ui.notify).toHaveBeenCalledExactlyOnceWith(
      'Failed to authenticate "docs server": OAuth denied by server',
      "error",
    );
  });

  it("does not open an empty auth panel for disabled-only OAuth config", async () => {
    const host = await createAuthHost();
    const { ui } = host.context;
    const custom = vi.spyOn(ui, "custom");
    await openMcpAuthPanel(
      createTestState({
        programmaticConfig: false,
        config: {
          mcpServers: {
            disabled: { url: "https://example.test/mcp", auth: "oauth", disabled: true },
          },
        },
      }),
      host.context,
    );

    expect(ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/mcp enable disabled"),
      "warning",
    );
    expect(custom).not.toHaveBeenCalled();
  });

  it("interpolates the server URL before OAuth authentication", async () => {
    const host = await createAuthHost();
    vi.stubEnv("MCP_AUTH_URL", "https://mcp.sentry.dev/mcp");
    mocks.authenticate.mockResolvedValueOnce("authenticated");
    const definition = { url: "${MCP_AUTH_URL}", auth: "oauth" as const };
    const controller = new AbortController();
    const callback: unknown = expect.any(Function);
    const runtime = createOAuthRuntime();
    const result = await authenticateServer({
      serverName: "sentry",
      config: { mcpServers: { sentry: definition } },
      ctx: { ...host.context, signal: controller.signal },
      runtime,
    });

    expect(result.ok).toBe(true);
    expect(mocks.authenticate).toHaveBeenCalledWith(
      "sentry",
      "https://mcp.sentry.dev/mcp",
      definition,
      { onAuthorizationUrl: callback, signal: controller.signal, runtime },
    );
  });

  it("fails OAuth authentication before requests when URL variables are missing", async () => {
    const host = await createAuthHost();
    vi.stubEnv("MCP_AUTH_URL", undefined);
    const { ui } = host.context;
    const result = await authenticateServer({
      serverName: "sentry",
      config: { mcpServers: { sentry: { url: "https://${MCP_AUTH_URL}/mcp", auth: "oauth" } } },
      ctx: host.context,
      runtime: createOAuthRuntime(),
    });

    expect(result.ok).toBe(false);
    expect(result.message).toBe("Missing environment variable in MCP server URL: MCP_AUTH_URL");
    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith(
      'Failed to authenticate "sentry": Missing environment variable in MCP server URL: MCP_AUTH_URL',
      "error",
    );
  });

  it("reports only bearer credentials that remain configured after logout", async () => {
    const host = await createAuthHost();
    const url = "https://example.test/mcp";
    vi.stubEnv("PI_MCP_LOGOUT_MISSING_TOKEN", "");
    const state = createTestState({
      config: {
        mcpServers: {
          modeOnly: { url, auth: "bearer" },
          disabledAuth: { url, auth: false, bearerToken: "configured" },
          token: { url, auth: "bearer", bearerToken: "configured" },
          header: { url, headers: { authorization: "Bearer configured" } },
          headers: { url, headers: { "Accept-Language": "en-US" } },
          unresolvedHeader: {
            url,
            headers: { authorization: "Bearer ${PI_MCP_LOGOUT_MISSING_TOKEN}" },
          },
        },
      },
    });
    for (const name of ["modeOnly", "disabledAuth"]) {
      expect((await logoutServer(name, state, host.context)).message).toBe(
        `OAuth credentials cleared for "${name}".`,
      );
    }
    for (const name of ["token", "header"]) {
      expect((await logoutServer(name, state, host.context)).message).toContain(
        "Configured bearer credentials remain active.",
      );
    }
    expect((await logoutServer("headers", state, host.context)).message).toContain(
      "Custom headers are still configured.",
    );
    expect((await logoutServer("unresolvedHeader", state, host.context)).message).toContain(
      "Custom headers are still configured.",
    );
  });

  it("uses the HTTP URL when local transport fields are empty", async () => {
    const host = await createAuthHost();
    const url = "https://example.test/mcp";
    const cases = [
      {
        name: "enabled",
        definition: { url, auth: false as const, command: "", socket: "" },
        level: "error" as const,
        prefix: 'Server "enabled" cannot use OAuth authentication.',
      },
      {
        name: "disabled",
        definition: { url, auth: false as const, command: "", socket: "", disabled: true },
        level: "warning" as const,
        prefix: 'Server "disabled" is disabled and cannot use OAuth authentication.',
      },
    ];
    for (const { name, definition, level, prefix } of cases) {
      const message = `${prefix} Authentication is disabled by "auth": false. Remove it to use OAuth.`;
      const result = await authenticateServer({
        serverName: name,
        config: { mcpServers: { [name]: definition } },
        ctx: host.context,
        runtime: createOAuthRuntime(),
      });
      expect(result).toEqual({ ok: false, message });
      expect(host.context.ui.notify).toHaveBeenCalledWith(message, level);
    }
  });

  it("explains why an invalid server is unavailable for logout", async () => {
    const host = await createAuthHost();
    const state = createTestState({
      programmaticConfig: true,
      configErrors: [
        {
          severity: "error",
          kind: "invalid_server",
          serverName: "invalid",
          filePath: "mcp.json",
          message: "Invalid URL",
        },
      ],
    });
    const result = await logoutServer("invalid", state, host.context);
    expect(result.message).toContain("rejected by config validation: Invalid URL");
    expect(mocks.removeAuth).not.toHaveBeenCalled();
  });

  it("reports credential removal failures without escaping the logout command boundary", async () => {
    const host = await createAuthHost();
    mocks.removeAuth.mockRejectedValueOnce(
      new Error("simulated secure credential store unavailable"),
    );
    const state = createTestState({
      config: { mcpServers: { sentry: { url: "https://mcp.sentry.dev/mcp", auth: "oauth" } } },
    });
    const close = vi.spyOn(state.manager, "close");
    const result = await logoutServer("sentry", state, host.context);

    expect(result).toEqual({ ok: false, message: "simulated secure credential store unavailable" });
    expect(close).not.toHaveBeenCalled();
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      'Failed to clear OAuth credentials for "sentry": simulated secure credential store unavailable',
      "error",
    );
  });

  it("reports a close failure accurately after credentials were removed", async () => {
    const host = await createAuthHost();
    const state = createTestState({
      config: { mcpServers: { sentry: { url: "https://mcp.sentry.dev/mcp", auth: "oauth" } } },
    });
    vi.spyOn(state.manager, "close").mockRejectedValueOnce(new Error("close failed"));
    const result = await logoutServer("sentry", state, host.context);

    expect(result).toEqual({ ok: false, message: "close failed" });
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      'OAuth credentials were cleared for "sentry", but its connection could not be closed: close failed',
      "error",
    );
  });

  it("surfaces the exact OAuth URL through UI notification", async () => {
    const host = await createAuthHost();
    const authorizationUrl =
      "https://auth.example.com/authorize?resource=https%3A%2F%2Fmcp.sentry.dev%2Fmcp";
    const callback: unknown = expect.any(Function);
    mocks.authenticate.mockImplementationOnce(async (_name, _url, _definition, options) => {
      await options.onAuthorizationUrl?.(authorizationUrl);
      return "authenticated";
    });
    const runtime = createOAuthRuntime();
    const result = await authenticateServer({
      serverName: "sentry",
      config: { mcpServers: { sentry: { url: "https://mcp.sentry.dev/mcp", auth: "oauth" } } },
      ctx: host.context,
      runtime,
    });

    expect(result.ok).toBe(true);
    expect(mocks.authenticate).toHaveBeenCalledWith(
      "sentry",
      "https://mcp.sentry.dev/mcp",
      {
        url: "https://mcp.sentry.dev/mcp",
        auth: "oauth",
      },
      {
        onAuthorizationUrl: callback,
        runtime,
      },
    );
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(authorizationUrl),
      "info",
    );
  });
});
