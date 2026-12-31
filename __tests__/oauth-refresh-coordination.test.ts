import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.ts";
import { getAuthForUrl, saveAuthEntry } from "../mcp-auth.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import type { McpServerManager } from "../server-manager.ts";
import { createRefreshHarness } from "./oauth-refresh-harness.ts";

describe("OAuth in-process refresh coordination", () => {
  const harness = createRefreshHarness();

  afterEach(async () => {
    await harness.dispose();
  });

  it("does not start interactive auth when a caller disconnects during token refresh", async () => {
    const { server, url } = await harness.startServer({ tokenDelayMs: 150 });
    const manager = harness.trackManager();
    await harness.seedInMemory("cancel-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const connection = await manager.connect("cancel-refresh", { url, auth: "oauth" });
    server.config.validAccessTokens.clear();
    const controller = new AbortController();
    const warnings = vi.spyOn(console, "warn");
    const debug = vi.spyOn(logger, "debug");
    const begin = vi.spyOn(McpOAuthProvider.prototype, "state");
    try {
      const rejected = connection.client
        .callTool({ name: "echo", arguments: {} }, { signal: controller.signal })
        .catch((error: unknown) => error);
      await expect.poll(() => server.tokenRequests.length).toBe(1);
      controller.abort(new Error("Connection closed"));
      expect(await rejected).toBeInstanceOf(Error);
      await manager.closeAll();
      expect(warnings.mock.calls.flat().join(" ")).not.toContain("Could not refresh OAuth tokens");
      expect(debug).toHaveBeenCalledWith("MCP: OAuth request cancelled for cancel-refresh");
      expect(begin).not.toHaveBeenCalled();
      expect(
        (await getAuthForUrl({ serverName: "cancel-refresh", serverUrl: url }))?.tokens
          ?.refreshToken,
      ).toBe("refresh-1");
    } finally {
      warnings.mockRestore();
      debug.mockRestore();
      begin.mockRestore();
    }
  });

  it("keeps a shared refresh alive when its first waiter disconnects", async () => {
    const { server, url } = await harness.startServer({ tokenDelayMs: 250 });
    const manager = harness.trackManager();
    await harness.seedInMemory("surviving-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const connection = await manager.connect("surviving-refresh", { url, auth: "oauth" });
    server.config.validAccessTokens.clear();
    const controller = new AbortController();
    const first = connection.client
      .callTool({ name: "echo", arguments: { req: 1 } }, { signal: controller.signal })
      .catch((error: unknown) => error);
    const second = connection.client.callTool({ name: "echo", arguments: { req: 2 } });
    await expect.poll(() => server.tokenRequests.length).toBe(1);
    expect(server.unauthorizedCount).toBe(2);
    controller.abort(new Error("Connection closed"));
    expect(await first).toBeInstanceOf(Error);
    await expect(second).resolves.toMatchObject({
      content: [{ type: "text", text: 'ok:{"req":2}' }],
    });
    expect(server.tokenRequests).toHaveLength(1);
  });

  it("coalesces concurrent intra-process 401 refreshes with strict single-use rotating refresh tokens", async () => {
    const { server, url } = await harness.startServer({ tokenDelayMs: 100 });
    const manager = harness.trackManager();
    await harness.seedInMemory("parallel-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: "read write",
    });

    const connection = await manager.connect("parallel-refresh", { url, auth: "oauth" });
    server.config.validAccessTokens.delete("access-1");

    const results = await Promise.all([
      connection.client.callTool({ name: "echo", arguments: { req: 1 } }),
      connection.client.callTool({ name: "echo", arguments: { req: 2 } }),
      connection.client.callTool({ name: "echo", arguments: { req: 3 } }),
    ]);

    expect(results).toHaveLength(3);
    expect(server.tokenRequests).toHaveLength(1);
    expect(server.invalidGrantCount).toBe(0);
    const stored = (await getAuthForUrl({ serverName: "parallel-refresh", serverUrl: url }))
      ?.tokens;
    expect(stored?.accessToken).toBe("access-2");
    expect(stored?.refreshToken).toBe("refresh-2");
  });

  it("still requires authorization when the server rejects a revoked refresh token", async () => {
    const { server, url } = await harness.startServer({ onTokenRequest: () => "invalid_grant" });
    const manager = harness.trackManager();
    await harness.seedInMemory("revoked-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const connection = await manager.connect("revoked-refresh", { url, auth: "oauth" });
    server.config.validAccessTokens.clear();
    await expect(connection.client.callTool({ name: "echo", arguments: {} })).rejects.toThrow(
      /auth/i,
    );
    expect(server.invalidGrantCount).toBe(1);
    expect(
      (await getAuthForUrl({ serverName: "revoked-refresh", serverUrl: url }))?.tokens,
    ).toBeUndefined();
  });

  it("does not wipe newer tokens on invalid_grant when another session rotated them mid-refresh", async () => {
    const race: {
      connection?: Awaited<ReturnType<McpServerManager["connect"]>>;
      concurrentResult?: unknown;
    } = {};
    const { server, url } = await harness.startServer({
      onTokenRequest: async (): Promise<"invalid_grant"> => {
        await saveAuthEntry(
          { serverName: "cas-race", serverUrl: url },
          {
            tokens: {
              accessToken: "access-newer",
              refreshToken: "refresh-newer",
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
              issuer: server.origin,
            },
            clientInfo: {
              clientId: "test-client",
              redirectUris: ["http://localhost:19876/callback"],
              issuer: server.origin,
            },
          },
        );
        assert(race.connection !== undefined);
        race.concurrentResult = await race.connection.client.callTool({
          name: "echo",
          arguments: { concurrent: true },
        });
        return "invalid_grant";
      },
    });
    const manager = harness.trackManager();
    await harness.seedInMemory("cas-race", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const connection = await manager.connect("cas-race", { url, auth: "oauth" });
    race.connection = connection;
    server.config.validAccessTokens.delete("access-1");
    server.config.validAccessTokens.add("access-newer");

    await expect(connection.client.callTool({ name: "echo", arguments: {} })).rejects.toThrow(
      /Refresh token already used or revoked/,
    );

    expect(JSON.stringify(race.concurrentResult)).toContain("concurrent");
    const stored = (await getAuthForUrl({ serverName: "cas-race", serverUrl: url }))?.tokens;
    expect(stored?.accessToken).toBe("access-newer");
    expect(stored?.refreshToken).toBe("refresh-newer");
  });

  it("preserves stored refreshToken and scope across multiple refreshes that omit them", async () => {
    const { server, url } = await harness.startServer({
      omitRefreshToken: true,
      omitScope: true,
      rotateRefreshToken: false,
    });
    const manager = harness.trackManager();
    await harness.seedInMemory("preserve-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: "read write",
    });

    const connection = await manager.connect("preserve-refresh", { url, auth: "oauth" });
    server.config.validAccessTokens.delete("access-1");
    await connection.client.callTool({ name: "echo", arguments: { step: 1 } });

    const afterFirst = (await getAuthForUrl({ serverName: "preserve-refresh", serverUrl: url }))
      ?.tokens;
    expect(afterFirst?.accessToken).toBe("access-2");
    expect(afterFirst?.refreshToken).toBe("refresh-1");
    expect(afterFirst?.scope).toBe("read write");

    server.config.validAccessTokens.delete("access-2");
    await connection.client.callTool({ name: "echo", arguments: { step: 2 } });

    const afterSecond = (await getAuthForUrl({ serverName: "preserve-refresh", serverUrl: url }))
      ?.tokens;
    expect(afterSecond?.accessToken).toBe("access-3");
    expect(afterSecond?.refreshToken).toBe("refresh-1");
    expect(afterSecond?.scope).toBe("read write");
    expect(server.tokenRequests).toHaveLength(2);
    expect(server.tokenRequests[1]?.get("refresh_token")).toBe("refresh-1");
  });

  it("proactively refreshes tokens within 60s of expiry before any 401 occurs", async () => {
    const { server, url } = await harness.startServer();
    const manager = harness.trackManager();
    await harness.seedInMemory("proactive-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 30,
      scope: "read write",
    });

    const connection = await manager.connect("proactive-refresh", { url, auth: "oauth" });
    await connection.client.callTool({ name: "echo", arguments: { proactive: true } });

    expect(server.tokenRequests).toHaveLength(1);
    expect(server.unauthorizedCount).toBe(0);
    expect(server.callAuthorizations).toEqual(["access-2"]);
    const stored = (await getAuthForUrl({ serverName: "proactive-refresh", serverUrl: url }))
      ?.tokens;
    expect(stored?.accessToken).toBe("access-2");
    expect(stored?.refreshToken).toBe("refresh-2");
  });

  it("coalesces concurrent proactive refreshes when the AS issues short-lived tokens (<=60s)", async () => {
    const { server, url } = await harness.startServer({
      tokenDelayMs: 120,
      tokenExpiresInSeconds: 30,
      rotateRefreshToken: true,
    });
    const managerA = harness.trackManager();
    const managerB = harness.trackManager();
    await harness.seedInMemory("proactive-short", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Math.floor(Date.now() / 1000) + 30,
      scope: "read write",
    });

    const [connA, connB] = await Promise.all([
      managerA.connect("proactive-short", { url, auth: "oauth" }),
      managerB.connect("proactive-short", { url, auth: "oauth" }),
    ]);
    const results = await Promise.all([
      connA.client.callTool({ name: "echo", arguments: { n: 1 } }),
      connB.client.callTool({ name: "echo", arguments: { n: 2 } }),
    ]);

    expect(results).toHaveLength(2);
    expect(server.tokenRequests).toHaveLength(1);
    expect(server.invalidGrantCount).toBe(0);
    expect(server.unauthorizedCount).toBe(0);
    expect(server.callAuthorizations).toEqual(["access-2", "access-2"]);
  });
});
