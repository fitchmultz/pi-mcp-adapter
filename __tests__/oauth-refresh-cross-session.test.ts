import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearAllCredentials } from "../mcp-auth.ts";
import { createOAuthRuntime, getOAuthRequest } from "../mcp-oauth-runtime.ts";
import { prepareMcpConnection } from "../proxy-connection.ts";
import { withSessionRecovery } from "../session-recovery.ts";
import { StorageLockBusyError, withAsyncStorageLock, withStorageLock } from "../storage-lock.ts";
import { makeTempDir } from "./fixtures/temp-dir.ts";
import { createTestState } from "./test-state.ts";
import {
  cacheWorkerResultSchema,
  createRefreshHarness,
  RefreshWorkerProcess,
  seedFakeKeyring,
  workerReadySchema,
  workerResultSchema,
} from "./oauth-refresh-harness.ts";

describe("OAuth cross-process refresh locking and cross-session recovery", () => {
  const harness = createRefreshHarness();

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    "serializes concurrent cross-process 401 refreshes over rotating refresh tokens",
    { timeout: 20_000 },
    async () => {
      const { server, url } = await harness.startServer({
        tokenDelayMs: 150,
        tokenExpiresInSeconds: 30,
      });
      const { home, env } = await harness.createFakeKeyringEnv("mcp-204-cross-proc-");

      await seedFakeKeyring(
        env,
        { serverName: "shared-refresh", serverUrl: url },
        {
          tokens: {
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            scope: "read write",
            issuer: server.origin,
          },
          clientInfo: {
            clientId: "shared-client",
            redirectUris: ["http://localhost:19876/callback"],
            issuer: server.origin,
          },
        },
      );

      const workerA = new RefreshWorkerProcess(["refresh", url, "worker-a", "shared-refresh"], env);
      const workerB = new RefreshWorkerProcess(["refresh", url, "worker-b", "shared-refresh"], env);

      try {
        const [readyA, readyB] = await Promise.all([workerA.waitForLine(), workerB.waitForLine()]);
        expect(workerReadySchema.parse(JSON.parse(readyA)).workerId).toBe("worker-a");
        expect(workerReadySchema.parse(JSON.parse(readyB)).workerId).toBe("worker-b");

        server.config.validAccessTokens.delete("access-1");

        const exits = Promise.all([workerA.waitForExit(), workerB.waitForExit()]);
        workerA.release();
        workerB.release();

        const [outA, outB] = await exits;
        const parsedA = workerResultSchema.parse(JSON.parse(outA));
        const parsedB = workerResultSchema.parse(JSON.parse(outB));

        expect(parsedA.result.content[0]?.text).toContain("worker-a");
        expect(parsedB.result.content[0]?.text).toContain("worker-b");
        expect(server.tokenRequests).toHaveLength(1);
        expect(server.invalidGrantCount).toBe(0);
        expect(parsedA.stored?.accessToken).toBe("access-2");
        expect(parsedA.stored?.refreshToken).toBe("refresh-2");
        expect(parsedB.stored?.accessToken).toBe("access-2");
        expect(parsedB.stored?.refreshToken).toBe("refresh-2");

        const locksDir = join(home, ".fitch-mcp-adapter", "locks");
        const refreshLocks = readdirSync(locksDir).filter(
          (name) => name.startsWith("refresh-") && name.endsWith(".sqlite"),
        );
        expect(refreshLocks).toHaveLength(1);
        const refreshLockPath = join(locksDir, refreshLocks[0] ?? "");
        expect(statSync(refreshLockPath).mode & 0o777).toBe(0o600);
        expect(withStorageLock(refreshLockPath, () => true)).toBe(true);
      } finally {
        workerA.kill();
        workerB.kill();
      }
    },
  );

  it("refuses to run unlocked when the async SQLite refresh lock stays busy past its wait budget", async () => {
    const dir = await makeTempDir("mcp-204-lock-busy-");
    const lockPath = join(dir, "refresh-busy.sqlite");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const holder = new DatabaseSync(lockPath);
    holder.exec("BEGIN EXCLUSIVE");
    let ranUnlocked = false;
    try {
      await expect(
        withAsyncStorageLock(
          lockPath,
          async () => {
            ranUnlocked = true;
            await Promise.resolve();
          },
          { timeoutMs: 80, initialPollMs: 10, maxPollMs: 25 },
        ),
      ).rejects.toBeInstanceOf(StorageLockBusyError);
      expect(ranUnlocked).toBe(false);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    const afterRelease = await withAsyncStorageLock(
      lockPath,
      async () => {
        await Promise.resolve();
        return "acquired";
      },
      { timeoutMs: 100, initialPollMs: 10, maxPollMs: 25 },
    );
    expect(afterRelease).toBe("acquired");
  });

  it(
    "reuses cached in-memory tokens across repeated HTTP calls without re-reading the keyring",
    { timeout: 15_000 },
    async () => {
      const { server, url } = await harness.startServer();
      const { env } = await harness.createFakeKeyringEnv("mcp-204-token-cache-");

      await seedFakeKeyring(
        env,
        { serverName: "cached-token", serverUrl: url },
        {
          tokens: {
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            issuer: server.origin,
          },
          clientInfo: {
            clientId: "cache-client",
            redirectUris: ["http://localhost:19876/callback"],
            issuer: server.origin,
          },
        },
      );

      const worker = new RefreshWorkerProcess(["cache", url, "cache-worker", "cached-token"], env);
      try {
        const output = await worker.waitForExit();
        const parsed = cacheWorkerResultSchema.parse(JSON.parse(output));
        expect(parsed.results).toHaveLength(4);
        expect(parsed.readsAfterConnect).toBeGreaterThan(0);
        expect(parsed.readsAfterCalls).toBe(parsed.readsAfterConnect);
      } finally {
        worker.kill();
      }
    },
  );

  it("automatically reconnects a needs-auth server when another session saves fresh credentials", async () => {
    const { server, url } = await harness.startServer({
      validAccessTokens: new Set(["session-b-token"]),
    });
    const manager = harness.trackManager();
    const oauthRuntime = createOAuthRuntime();
    manager.setOAuthRuntime(oauthRuntime);
    const definition = { url, auth: "oauth" as const };
    const state = createTestState({
      config: { settings: { autoAuth: false }, mcpServers: { remote: definition } },
      manager,
      oauthRuntime,
    });

    const firstAttempt = await prepareMcpConnection(state, "remote");
    expect(firstAttempt.error?.details).toMatchObject({ error: "auth_required", server: "remote" });
    expect(manager.getConnection("remote")?.status).toBe("needs-auth");

    const secondAttempt = await prepareMcpConnection(state, "remote");
    expect(secondAttempt.error?.details).toMatchObject({
      error: "auth_required",
      server: "remote",
    });

    await harness.seedInMemory("remote", url, server.origin, {
      accessToken: "session-b-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const recovered = await prepareMcpConnection(state, "remote");
    expect(recovered.error).toBeUndefined();
    expect(recovered.connection?.status).toBe("connected");
    assert(recovered.connection !== undefined);
    const callResult = await recovered.connection.client.callTool({
      name: "echo",
      arguments: { crossSession: true },
    });
    expect(JSON.stringify(callResult)).toContain("crossSession");

    const secondManager = harness.trackManager();
    secondManager.setOAuthRuntime(createOAuthRuntime());
    await clearAllCredentials({ serverName: "remote", serverUrl: url });
    const stale = await secondManager.connect("remote", definition);
    expect(stale.status).toBe("needs-auth");

    await harness.seedInMemory("remote", url, server.origin, {
      accessToken: "session-b-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const recoveryResult = await withSessionRecovery(
      {
        manager: secondManager,
        config: { settings: { autoAuth: false }, mcpServers: { remote: definition } },
      },
      "remote",
      (conn) => conn.client.callTool({ name: "echo", arguments: { direct: true } }),
    );
    expect(JSON.stringify(recoveryResult)).toContain("direct");
    expect(secondManager.getConnection("remote")?.status).toBe("connected");
  });

  it.each(["explicit oauth", "URL-only implicit oauth"])(
    "observes OAuth challenges on legacy SSE servers and records challenge metadata (%s)",
    async (mode) => {
      const { server, url } = await harness.startServer({
        resourcePath: "/sse",
        clientId: "sse-client",
        onRawRequest(req, res, reqUrl, origin) {
          if (req.method === "POST" && reqUrl.pathname === "/sse") {
            res.writeHead(405).end("Method Not Allowed");
            return true;
          }
          if (req.method === "GET" && reqUrl.pathname === "/sse") {
            res
              .writeHead(401, {
                "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="sse:read"`,
              })
              .end("Unauthorized");
            return true;
          }
          res.writeHead(404).end();
          return true;
        },
      });

      const manager = harness.trackManager();
      const oauthRuntime = createOAuthRuntime();
      manager.setOAuthRuntime(oauthRuntime);

      const connection = await manager.connect(
        "legacy-sse",
        mode === "explicit oauth" ? { url, auth: "oauth" } : { url },
      );
      expect(connection.status).toBe("needs-auth");

      const recorded = getOAuthRequest("legacy-sse", url, oauthRuntime);
      expect(recorded).toBeDefined();
      expect(recorded?.discovered?.resourceMetadataUrl?.href).toBe(
        `${server.origin}/.well-known/oauth-protected-resource`,
      );
      expect(recorded?.discovered?.scope).toBe("sse:read");
    },
  );

  it("ignores partial-scope credentials for a 401 discovered scope until a peer saves the required scope", async () => {
    const { server, url } = await harness.startServer({
      validAccessTokens: new Set(["write-token"]),
      wwwAuthenticateScope: "write",
      clientId: "scoped-client",
    });

    const manager = harness.trackManager();
    const oauthRuntime = createOAuthRuntime();
    manager.setOAuthRuntime(oauthRuntime);
    const definition = { url, auth: "oauth" as const };

    const initial = await manager.connect("scoped-remote", definition);
    expect(initial.status).toBe("needs-auth");
    expect(getOAuthRequest("scoped-remote", url, oauthRuntime)?.discovered?.scope).toBe("write");

    const state = createTestState({
      manager,
      oauthRuntime,
      config: { settings: { autoAuth: false }, mcpServers: { "scoped-remote": definition } },
    });

    const requestsBeforePartial = server.mcpRequestCount;
    await harness.seedInMemory("scoped-remote", url, server.origin, {
      accessToken: "read-only-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: "read",
    });
    const partialAttempt = await prepareMcpConnection(state, "scoped-remote");
    expect(partialAttempt.error).toBeDefined();
    expect(manager.getConnection("scoped-remote")?.status).toBe("needs-auth");
    expect(server.mcpRequestCount).toBe(requestsBeforePartial);

    await harness.seedInMemory("scoped-remote", url, server.origin, {
      accessToken: "write-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: "read write",
    });
    const recovered = await prepareMcpConnection(state, "scoped-remote");
    expect(recovered.error).toBeUndefined();
    expect(recovered.connection?.status).toBe("connected");
    expect(server.mcpRequestCount).toBeGreaterThan(requestsBeforePartial);
  });
});
