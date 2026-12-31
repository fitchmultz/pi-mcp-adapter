import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/core";
import { z } from "zod";
import { clearAllCredentials, saveAuthEntry } from "../mcp-auth.ts";
import { McpServerManager } from "../server-manager.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";

export interface RefreshServerConfig {
  validAccessTokens: Set<string>;
  activeRefreshToken: string;
  rotateRefreshToken: boolean;
  omitRefreshToken: boolean;
  omitScope: boolean;
  tokenDelayMs: number;
  tokenExpiresInSeconds: number;
  resourcePath: string;
  clientId: string;
  wwwAuthenticateScope?: string;
  onRawRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    origin: string,
  ) => Promise<boolean> | boolean;
  onTokenRequest?: (
    params: URLSearchParams,
  ) => Promise<"invalid_grant" | undefined> | "invalid_grant" | undefined;
}

export class RefreshTestServer {
  origin = "";
  tokenRequests: URLSearchParams[] = [];
  unauthorizedCount = 0;
  invalidGrantCount = 0;
  mcpRequestCount = 0;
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
      resourcePath: "/mcp",
      clientId: "registered-client",
      ...overrides,
    };
    this.#http = new MachineHttpServer((req, res) => this.#handle(req, res));
  }

  async listen(): Promise<string> {
    this.origin = await this.#http.listen();
    return `${this.origin}${this.config.resourcePath}`;
  }

  async close(): Promise<void> {
    await this.#http.close();
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      machineJson(res, {
        resource: `${this.origin}${this.config.resourcePath}`,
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
      machineJson(res, { client_id: this.config.clientId, ...body }, 201);
      return;
    }
    if (url.pathname === "/token") {
      await this.#handleToken(req, res);
      return;
    }
    if (this.config.onRawRequest !== undefined) {
      const handled = await this.config.onRawRequest(req, res, url, this.origin);
      if (handled) {
        return;
      }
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
    this.mcpRequestCount += 1;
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
      const scopeParam =
        this.config.wwwAuthenticateScope !== undefined
          ? `, scope="${this.config.wwwAuthenticateScope}"`
          : "";
      res
        .writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource"${scopeParam}`,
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

export const workerReadySchema = z.object({ ready: z.literal(true), workerId: z.string() });
export const workerResultSchema = z.object({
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
export const cacheWorkerResultSchema = z.object({
  ok: z.literal(true),
  readsAfterConnect: z.number(),
  readsAfterCalls: z.number(),
  results: z.array(z.unknown()),
});

export class RefreshWorkerProcess {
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

  waitForLine(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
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

  waitForExit(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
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

export async function seedFakeKeyring(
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

export interface RefreshHarness {
  trackManager: () => McpServerManager;
  startServer: (
    overrides?: Partial<RefreshServerConfig>,
  ) => Promise<{ server: RefreshTestServer; url: string }>;
  seedInMemory: (
    serverName: string,
    serverUrl: string,
    origin: string,
    tokens: {
      accessToken: string;
      refreshToken?: string;
      expiresAt?: number;
      scope?: string;
    },
  ) => Promise<void>;
  createTempDir: (prefix: string) => string;
  createFakeKeyringEnv: (prefix: string) => { home: string; env: NodeJS.ProcessEnv };
  dispose: () => Promise<void>;
}

export function createRefreshHarness(): RefreshHarness {
  const managers: McpServerManager[] = [];
  const servers: RefreshTestServer[] = [];
  const tempDirs: string[] = [];
  const seededIdentities: Array<{ serverName: string; serverUrl: string }> = [];

  const createTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  return {
    trackManager(): McpServerManager {
      const manager = new McpServerManager();
      managers.push(manager);
      return manager;
    },
    async startServer(
      overrides?: Partial<RefreshServerConfig>,
    ): Promise<{ server: RefreshTestServer; url: string }> {
      const server = new RefreshTestServer(overrides);
      servers.push(server);
      const url = await server.listen();
      return { server, url };
    },
    async seedInMemory(serverName, serverUrl, origin, tokens): Promise<void> {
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
    },
    createTempDir,
    createFakeKeyringEnv(prefix: string): { home: string; env: NodeJS.ProcessEnv } {
      const home = createTempDir(prefix);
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
      return { home, env };
    },
    async dispose(): Promise<void> {
      for (const manager of managers.splice(0)) {
        await manager.closeAll();
      }
      for (const server of servers.splice(0)) {
        await server.close();
      }
      for (const identity of seededIdentities.splice(0)) {
        await clearAllCredentials(identity);
      }
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
