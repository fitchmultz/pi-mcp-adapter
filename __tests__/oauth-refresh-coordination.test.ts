import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/core";
import { z } from "zod";
import { clearAllCredentials, getAuthForUrl, saveAuthEntry } from "../mcp-auth.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { logger } from "../logger.ts";
import { startAuth } from "../mcp-auth-flow.ts";
import {
  createOAuthRuntime,
  getOAuthRequest,
  recordOAuthDiscovery,
  shutdownOAuth,
} from "../mcp-oauth-runtime.ts";
import { prepareMcpConnection } from "../proxy-connection.ts";
import { withSessionRecovery } from "../session-recovery.ts";
import { McpServerManager } from "../server-manager.ts";
import { StorageLockBusyError, withAsyncStorageLock, withStorageLock } from "../storage-lock.ts";
import { createTestState } from "./test-state.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";

interface RefreshServerConfig {
  validAccessTokens: Set<string>;
  activeRefreshToken: string;
  rotateRefreshToken: boolean;
  omitRefreshToken: boolean;
  omitScope: boolean;
  tokenDelayMs: number;
  tokenExpiresInSeconds: number;
  onTokenRequest?: (
    params: URLSearchParams,
  ) => Promise<"invalid_grant" | undefined> | "invalid_grant" | undefined;
}

class RefreshTestServer {
  origin = "";
  tokenRequests: URLSearchParams[] = [];
  unauthorizedCount = 0;
  invalidGrantCount = 0;
  callAuthorizations: Array<string | undefined> = [];
  readonly config: RefreshServerConfig;
  readonly #http: MachineHttpServer;
  #tokenSequence = 1;

  constructor(overrides: Partial<RefreshServerConfig> = {}) {
    this.config = {
      validAccessTokens: new Set(["access-1"]),
      activeRefreshToken: "refresh-1",
      rotateRefreshToken: true,
      omitRefreshToken: false,
      omitScope: false,
      tokenDelayMs: 0,
      tokenExpiresInSeconds: 3600,
      ...overrides,
    };
    this.#http = new MachineHttpServer((req, res) => this.#handle(req, res));
  }

  async listen(): Promise<string> {
    this.origin = await this.#http.listen();
    return `${this.origin}/mcp`;
  }

  async close(): Promise<void> {
    await this.#http.close();
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      machineJson(res, {
        resource: `${this.origin}/mcp`,
        authorization_servers: [this.origin],
      });
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      machineJson(res, {
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/authorize`,
        token_endpoint: `${this.origin}/token`,
        registration_endpoint: `${this.origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
      });
      return;
    }
    if (url.pathname === "/register") {
      const body = OAuthClientMetadataSchema.parse(JSON.parse(await readMachineBody(req)));
      machineJson(res, { client_id: "registered-client", ...body }, 201);
      return;
    }
    if (url.pathname === "/token") {
      await this.#handleToken(req, res);
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(req.method === "DELETE" ? 202 : 405).end();
      return;
    }
    await this.#handleMcp(req, res);
  }

  async #handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const params = new URLSearchParams(await readMachineBody(req));
    this.tokenRequests.push(params);
    if (this.config.tokenDelayMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          resolve();
        }, this.config.tokenDelayMs);
      });
    }
    const override = await this.config.onTokenRequest?.(params);
    const refreshToken = params.get("refresh_token");
    if (override === "invalid_grant" || refreshToken !== this.config.activeRefreshToken) {
      this.invalidGrantCount += 1;
      machineJson(
        res,
        { error: "invalid_grant", error_description: "Refresh token already used or revoked" },
        400,
      );
      return;
    }
    this.#tokenSequence += 1;
    const nextAccess = `access-${this.#tokenSequence}`;
    this.config.validAccessTokens.add(nextAccess);
    const payload: Record<string, unknown> = {
      access_token: nextAccess,
      token_type: "Bearer",
      expires_in: this.config.tokenExpiresInSeconds,
    };
    if (!this.config.omitRefreshToken) {
      const nextRefresh = this.config.rotateRefreshToken
        ? `refresh-${this.#tokenSequence}`
        : this.config.activeRefreshToken;
      this.config.activeRefreshToken = nextRefresh;
      payload["refresh_token"] = nextRefresh;
    }
    if (!this.config.omitScope) {
      payload["scope"] = "read write";
    }
    machineJson(res, payload);
  }

  async #handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = machineMessageSchema.parse(JSON.parse(await readMachineBody(req)));
    const authHeader = req.headers.authorization;
    const token =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : undefined;
    if (body.method === "tools/call") {
      this.callAuthorizations.push(token);
    }
    if (token === undefined || !this.config.validAccessTokens.has(token)) {
      this.unauthorizedCount += 1;
      res
        .writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource"`,
        })
        .end("Unauthorized");
      return;
    }
    if (!("id" in body)) {
      res.writeHead(202).end();
      return;
    }
    const label =
      body.method === "tools/call" && body.params !== undefined && "arguments" in body.params
        ? JSON.stringify(body.params["arguments"])
        : "ok";
    machineJson(res, {
      jsonrpc: "2.0",
      id: body.id,
      result: machineResult(body.method, "refresh-fixture", `ok:${label}`),
    });
  }
}

const workerScript = fileURLToPath(new URL("./fixtures/oauth-refresh-worker.ts", import.meta.url));

const workerReadySchema = z.object({ ready: z.literal(true), workerId: z.string() });
const workerResultSchema = z.object({
  ok: z.literal(true),
  workerId: z.string(),
  result: z.object({
    content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  }),
  stored: z
    .object({
      accessToken: z.string(),
      refreshToken: z.string().optional(),
    })
    .optional(),
});
const cacheWorkerResultSchema = z.object({
  ok: z.literal(true),
  readsAfterConnect: z.number(),
  readsAfterCalls: z.number(),
  results: z.array(z.unknown()),
});

class RefreshWorkerProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderr = "";

  constructor(args: string[], env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [workerScript, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
  }

  async waitForLine(): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const check = () => {
        const newline = this.buffer.indexOf("\n");
        if (newline !== -1) {
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          cleanup();
          resolve(line);
        }
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`Worker exited early (${String(code)}): ${this.stderr}`));
      };
      const cleanup = () => {
        this.child.stdout.off("data", check);
        this.child.off("exit", onExit);
      };
      this.child.stdout.on("data", check);
      this.child.once("exit", onExit);
      check();
    });
  }

  async waitForExit(): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      this.child.once("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Worker failed (${String(code)}): ${this.stderr}`));
          return;
        }
        resolve(this.buffer.trim());
      });
    });
  }

  release(): void {
    this.child.stdin.end("g");
  }

  kill(): void {
    this.child.kill();
  }
}

async function seedFakeKeyring(
  env: NodeJS.ProcessEnv,
  identity: { serverName: string; serverUrl: string },
  entry: Record<string, unknown>,
): Promise<void> {
  const inline = `
    import { registerHooks } from "node:module";
    import { fileURLToPath } from "node:url";
    process.dlopen = () => { throw new Error("forbidden"); };
    delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
    const binding = fileURLToPath(${JSON.stringify(new URL("./fixtures/android-keyring-test-binding.cjs", import.meta.url).href)});
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "@napi-rs/keyring") return nextResolve(binding, context);
        return nextResolve(specifier, context);
      },
    });
    const auth = await import(${JSON.stringify(new URL("../mcp-auth.ts", import.meta.url).href)});
    await auth.saveAuthEntry(${JSON.stringify(identity)}, ${JSON.stringify(entry)});
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", inline], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Seed worker failed (${String(code)}): ${stderr}`));
      }
    });
  });
}

describe("OAuth refresh coordination and MCP-204 recovery", () => {
  const managers: McpServerManager[] = [];
  const servers: RefreshTestServer[] = [];
  const rawServers: MachineHttpServer[] = [];
  const tempDirs: string[] = [];
  const seededIdentities: Array<{ serverName: string; serverUrl: string }> = [];

  beforeEach(() => {
    process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"] = "memory";
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      await manager.closeAll();
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const server of rawServers.splice(0)) {
      await server.close();
    }
    for (const identity of seededIdentities.splice(0)) {
      await clearAllCredentials(identity);
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function trackManager(): McpServerManager {
    const manager = new McpServerManager();
    managers.push(manager);
    return manager;
  }

  async function startServer(overrides?: Partial<RefreshServerConfig>): Promise<{
    server: RefreshTestServer;
    url: string;
  }> {
    const server = new RefreshTestServer(overrides);
    servers.push(server);
    const url = await server.listen();
    return { server, url };
  }

  async function seedInMemory(
    serverName: string,
    serverUrl: string,
    origin: string,
    tokens: {
      accessToken: string;
      refreshToken?: string;
      expiresAt?: number;
      scope?: string;
    },
  ): Promise<void> {
    const identity = { serverName, serverUrl };
    seededIdentities.push(identity);
    await saveAuthEntry(identity, {
      tokens: { ...tokens, issuer: origin },
      clientInfo: {
        clientId: "test-client",
        redirectUris: ["http://localhost:19876/callback"],
        issuer: origin,
      },
    });
  }

  it("does not start interactive auth when a caller disconnects during token refresh", async () => {
    const { server, url } = await startServer({ tokenDelayMs: 150 });
    const manager = trackManager();
    await seedInMemory("cancel-refresh", url, server.origin, {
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
      const result = connection.client.callTool(
        { name: "echo", arguments: {} },
        { signal: controller.signal },
      );
      const rejected = result.catch((error: unknown) => error);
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
    const { server, url } = await startServer({ tokenDelayMs: 250 });
    const manager = trackManager();
    await seedInMemory("surviving-refresh", url, server.origin, {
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
    const { server, url } = await startServer({ tokenDelayMs: 100 });
    const manager = trackManager();
    const now = Math.floor(Date.now() / 1000);
    await seedInMemory("parallel-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: now + 3600,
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
    const { server, url } = await startServer({ onTokenRequest: () => "invalid_grant" });
    const manager = trackManager();
    await seedInMemory("revoked-refresh", url, server.origin, {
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
    const { server, url } = await startServer({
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
        // Trigger a concurrent request on the same connection while the failing refresh is in flight
        // so provider.tokens() observes access-newer/refresh-newer from storage before invalid_grant.
        assert(race.connection !== undefined);
        race.concurrentResult = await race.connection.client.callTool({
          name: "echo",
          arguments: { concurrent: true },
        });
        return "invalid_grant";
      },
    });
    const manager = trackManager();
    const now = Math.floor(Date.now() / 1000);
    await seedInMemory("cas-race", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: now + 3600,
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

  it(
    "serializes concurrent cross-process 401 refreshes over rotating refresh tokens",
    { timeout: 20_000 },
    async () => {
      // Short-lived (30s) tokens also verify that the waiting process adopting access-2 after 401
      // records a proactive cooldown instead of immediately refreshing access-2 on retry.
      const { server, url } = await startServer({ tokenDelayMs: 150, tokenExpiresInSeconds: 30 });
      const home = mkdtempSync(join(tmpdir(), "mcp-204-cross-proc-"));
      tempDirs.push(home);
      const keyringFile = join(home, "keyring.json");
      writeFileSync(keyringFile, "{}");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: join(home, "agent"),
        FITCH_MCP_OAUTH_DIR: join(home, "oauth"),
        PI_MCP_ADAPTER_FAKE_NATIVE_KEYRING: keyringFile,
      };
      delete env["PI_MCP_ADAPTER_TEST_AUTH_STORE"];

      const now = Math.floor(Date.now() / 1000);
      await seedFakeKeyring(
        env,
        { serverName: "shared-refresh", serverUrl: url },
        {
          tokens: {
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: now + 3600,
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
    const dir = mkdtempSync(join(tmpdir(), "mcp-204-lock-busy-"));
    tempDirs.push(dir);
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

  it("preserves stored refreshToken and scope across multiple refreshes that omit them", async () => {
    const { server, url } = await startServer({
      omitRefreshToken: true,
      omitScope: true,
      rotateRefreshToken: false,
    });
    const manager = trackManager();
    const now = Math.floor(Date.now() / 1000);
    await seedInMemory("preserve-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: now + 3600,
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
    const { server, url } = await startServer();
    const manager = trackManager();
    const now = Math.floor(Date.now() / 1000);
    await seedInMemory("proactive-refresh", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: now + 30,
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
    const { server, url } = await startServer({
      tokenDelayMs: 120,
      tokenExpiresInSeconds: 30,
      rotateRefreshToken: true,
    });
    const managerA = trackManager();
    const managerB = trackManager();
    const now = Math.floor(Date.now() / 1000);
    await seedInMemory("proactive-short", url, server.origin, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: now + 30,
      scope: "read write",
    });

    // Two independent managers observe the same expiring 30s token with no local cooldown yet,
    // so both enter coordinateOAuthRefresh concurrently and the waiter must adopt access-2.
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

  it(
    "reuses cached in-memory tokens across repeated HTTP calls without re-reading the keyring",
    { timeout: 15_000 },
    async () => {
      const { server, url } = await startServer();
      const home = mkdtempSync(join(tmpdir(), "mcp-204-token-cache-"));
      tempDirs.push(home);
      const keyringFile = join(home, "keyring.json");
      writeFileSync(keyringFile, "{}");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: join(home, "agent"),
        FITCH_MCP_OAUTH_DIR: join(home, "oauth"),
        PI_MCP_ADAPTER_FAKE_NATIVE_KEYRING: keyringFile,
      };
      delete env["PI_MCP_ADAPTER_TEST_AUTH_STORE"];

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
    const { server, url } = await startServer({ validAccessTokens: new Set(["session-b-token"]) });
    const manager = trackManager();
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

    // Still no fresh credentials: stays in needs-auth without looping.
    const secondAttempt = await prepareMcpConnection(state, "remote");
    expect(secondAttempt.error?.details).toMatchObject({
      error: "auth_required",
      server: "remote",
    });

    // Simulate another Pi session completing OAuth and saving fresh tokens.
    await seedInMemory("remote", url, server.origin, {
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

    // Also verify withSessionRecovery directly picks up fresh credentials from needs-auth.
    const secondManager = trackManager();
    const secondRuntime = createOAuthRuntime();
    secondManager.setOAuthRuntime(secondRuntime);
    await clearAllCredentials({ serverName: "remote", serverUrl: url });
    const stale = await secondManager.connect("remote", definition);
    expect(stale.status).toBe("needs-auth");

    await seedInMemory("remote", url, server.origin, {
      accessToken: "session-b-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const recoveryResult = await withSessionRecovery(
      {
        manager: secondManager,
        config: { settings: { autoAuth: false }, mcpServers: { remote: definition } },
      },
      "remote",
      async (conn) => await conn.client.callTool({ name: "echo", arguments: { direct: true } }),
    );
    expect(JSON.stringify(recoveryResult)).toContain("direct");
    expect(secondManager.getConnection("remote")?.status).toBe("connected");
  });

  it.each(["explicit oauth", "URL-only implicit oauth"])(
    "observes OAuth challenges on legacy SSE servers and records challenge metadata (%s)",
    async (mode) => {
      let sseOrigin = "";
      const sseServer = new MachineHttpServer(async (req, res) => {
        const url = new URL(req.url ?? "/", sseOrigin);
        if (url.pathname === "/.well-known/oauth-protected-resource") {
          machineJson(res, {
            resource: `${sseOrigin}/sse`,
            authorization_servers: [sseOrigin],
          });
          return;
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          machineJson(res, {
            issuer: sseOrigin,
            authorization_endpoint: `${sseOrigin}/authorize`,
            token_endpoint: `${sseOrigin}/token`,
            registration_endpoint: `${sseOrigin}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
          return;
        }
        if (url.pathname === "/register") {
          const body = OAuthClientMetadataSchema.parse(JSON.parse(await readMachineBody(req)));
          machineJson(res, { client_id: "sse-client", ...body }, 201);
          return;
        }
        if (req.method === "POST" && url.pathname === "/sse") {
          // Force fallback from Streamable HTTP to legacy SSE transport.
          res.writeHead(405).end("Method Not Allowed");
          return;
        }
        if (req.method === "GET" && url.pathname === "/sse") {
          res
            .writeHead(401, {
              "www-authenticate": `Bearer resource_metadata="${sseOrigin}/.well-known/oauth-protected-resource", scope="sse:read"`,
            })
            .end("Unauthorized");
          return;
        }
        res.writeHead(404).end();
      });
      rawServers.push(sseServer);
      sseOrigin = await sseServer.listen();
      const sseUrl = `${sseOrigin}/sse`;

      const manager = trackManager();
      const oauthRuntime = createOAuthRuntime();
      manager.setOAuthRuntime(oauthRuntime);

      const connection = await manager.connect(
        "legacy-sse",
        mode === "explicit oauth" ? { url: sseUrl, auth: "oauth" } : { url: sseUrl },
      );
      expect(connection.status).toBe("needs-auth");

      const recorded = getOAuthRequest("legacy-sse", sseUrl, oauthRuntime);
      expect(recorded).toBeDefined();
      expect(recorded?.discovered?.resourceMetadataUrl?.href).toBe(
        `${sseOrigin}/.well-known/oauth-protected-resource`,
      );
      expect(recorded?.discovered?.scope).toBe("sse:read");
    },
  );

  it("ignores partial-scope credentials for a 401 discovered scope until a peer saves the required scope", async () => {
    let origin = "";
    let mcpRequests = 0;
    const scopedServer = new MachineHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        machineJson(res, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
        });
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        machineJson(res, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        });
        return;
      }
      if (url.pathname === "/register") {
        const body = OAuthClientMetadataSchema.parse(JSON.parse(await readMachineBody(req)));
        machineJson(res, { client_id: "scoped-client", ...body }, 201);
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(req.method === "DELETE" ? 202 : 405).end();
        return;
      }
      mcpRequests += 1;
      const body = machineMessageSchema.parse(JSON.parse(await readMachineBody(req)));
      if (req.headers.authorization !== "Bearer write-token") {
        res
          .writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="write"`,
          })
          .end("Unauthorized");
        return;
      }
      if (!("id" in body)) {
        res.writeHead(202).end();
        return;
      }
      machineJson(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: machineResult(body.method, "scoped-fixture", "ok:write"),
      });
    });
    rawServers.push(scopedServer);
    origin = await scopedServer.listen();
    const url = `${origin}/mcp`;

    const manager = trackManager();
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

    // Peer stores a read-only token that misses the 401 discovered scope: stay needs-auth without reconnecting.
    const requestsBeforePartial = mcpRequests;
    await seedInMemory("scoped-remote", url, origin, {
      accessToken: "read-only-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: "read",
    });
    const partialAttempt = await prepareMcpConnection(state, "scoped-remote");
    expect(partialAttempt.error).toBeDefined();
    expect(manager.getConnection("scoped-remote")?.status).toBe("needs-auth");
    expect(mcpRequests).toBe(requestsBeforePartial);

    // Peer stores a token covering the 401 discovered scope: pick it up and reconnect cleanly.
    await seedInMemory("scoped-remote", url, origin, {
      accessToken: "write-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: "read write",
    });
    const recovered = await prepareMcpConnection(state, "scoped-remote");
    expect(recovered.error).toBeUndefined();
    expect(recovered.connection?.status).toBe("connected");
    expect(mcpRequests).toBeGreaterThan(requestsBeforePartial);
  });

  it("replaces a narrower pending authorization URL when a 401 records a wider discovered scope", async () => {
    const { server, url } = await startServer();
    const oauthRuntime = createOAuthRuntime();
    const definition = { url, auth: "oauth" as const };
    try {
      recordOAuthDiscovery(
        {
          serverName: "pending-scope",
          serverUrl: url,
          runtime: oauthRuntime,
        },
        {
          resourceMetadataUrl: new URL(`${server.origin}/.well-known/oauth-protected-resource`),
          scope: "read",
        },
      );
      const first = await startAuth("pending-scope", url, definition, { runtime: oauthRuntime });
      expect(new URL(first.authorizationUrl).searchParams.get("scope")).toBe("read");

      recordOAuthDiscovery(
        {
          serverName: "pending-scope",
          serverUrl: url,
          runtime: oauthRuntime,
        },
        { scope: "write" },
      );
      const second = await startAuth("pending-scope", url, definition, { runtime: oauthRuntime });
      expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
      expect(new URL(second.authorizationUrl).searchParams.get("scope")).toBe("write");
    } finally {
      await shutdownOAuth(oauthRuntime);
    }
  });
});
