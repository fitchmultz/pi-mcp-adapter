import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { json } from "node:stream/consumers";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enableMcpRemoteAuthPrompt,
  parseStdioMcpRemote,
  StdioDiagnostics,
} from "../../connection-stdio.ts";
import { McpServerManager } from "../../server-manager.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
} from "../fixtures/oauth-machine-wire.ts";

const serverUrl = "https://mcp.example.test/mcp";
const serverName = "remote-test";
const prompt =
  "[123] Please authorize this client by visiting:\nhttps://auth.example.test/sign-in\n";
const invalidGrant =
  '[mcp-sdk] OAuth "invalid_grant" — invalidating the stored tokens and retrying authorization. Cause: "Grant not found"';
const installedProxy = join(
  homedir(),
  ".local/share/shared-mcp/node_modules/mcp-remote/dist/proxy.js",
);
const fixtureSource = `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { setTimeout } from "node:timers/promises";

appendFileSync(process.env.FIXTURE_PID, process.pid + "\\n");
const args = process.argv.slice(2);
writeFileSync(process.env.FIXTURE_ARGS, JSON.stringify(args));
const remoteArgs = args.slice(args.indexOf("mcp-remote") + 1);
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (!("id" in request)) continue;
  if (request.method === (process.env.FIXTURE_LOG_ON ?? "initialize")) {
    if (process.env.FIXTURE_RESPECT_SILENT !== "1" || !remoteArgs.includes("--silent")) {
      const chunks = JSON.parse(process.env.FIXTURE_LOG ?? "[]");
      for (let index = 0; index < chunks.length; index++) {
        if (index > 0) await setTimeout(40);
        process.stderr.write(chunks[index]);
      }
    }
    if (process.env.FIXTURE_HOLD === "1") continue;
  }
  if (request.method === "tools/list" && process.env.FIXTURE_LIST_ERROR) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32603, message: process.env.FIXTURE_LIST_ERROR },
    }) + "\\n");
    continue;
  }
  const result = request.method === "initialize"
    ? { protocolVersion: "2025-11-25", capabilities: { tools: {} },
        serverInfo: { name: "auth-fixture", version: "1.0.0" } }
    : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
}
`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function setup({ remote = true, wrapper = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "mcp-remote-auth-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const script = join(root, remote && !wrapper ? "mcp-remote/dist/proxy.mjs" : "stdio.mjs");
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, fixtureSource);
  const configDir = join(root, "auth");
  const authDir = join(configDir, "mcp-remote-v1");
  await mkdir(authDir, { recursive: true });
  const pidFile = join(root, "pid");
  const argsFile = join(root, "args");
  const manager = new McpServerManager(root);
  cleanups.push(() => manager.closeAll());
  return {
    root,
    manager,
    authDir,
    pidFile,
    argsFile,
    definition: {
      command: process.execPath,
      args: wrapper ? [script, "--silent", "--", "mcp-remote", serverUrl] : [script, serverUrl],
      env: { MCP_REMOTE_CONFIG_DIR: configDir, FIXTURE_PID: pidFile, FIXTURE_ARGS: argsFile },
      protocolVersion: "legacy" as const,
    },
  };
}

function signInError(reason: string): string {
  return `MCP server "${serverName}" requires interactive OAuth sign-in via mcp-remote (${reason}); authenticate it interactively and reconnect.`;
}

async function expectReaped(pidFile: string): Promise<void> {
  const pids = (await readFile(pidFile, "utf8")).trim().split("\n");
  expect(pids).toHaveLength(1);
  const pid = Number(pids[0]);
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
}

async function expectAuthAbort(
  { manager, pidFile }: Pick<Awaited<ReturnType<typeof setup>>, "manager" | "pidFile">,
  definition: Parameters<McpServerManager["connect"]>[1],
  reason: string,
): Promise<number> {
  const started = performance.now();
  const failure: unknown = await manager
    .connect(serverName, definition, AbortSignal.timeout(2500))
    .catch((error: unknown) => error);
  const elapsed = performance.now() - started;
  assert(failure instanceof Error);
  expect(failure.constructor.name).toBe("McpRemoteReauthenticationError");
  expect(failure.message).toBe(signInError(reason));
  await expectReaped(pidFile);
  return elapsed;
}

async function listenForOAuth() {
  const requests: string[] = [];
  const server = new MachineHttpServer(async (req, res) => {
    const { origin } = server;
    const url = `${origin}/mcp`;
    switch (req.url ?? "") {
      case "/mcp":
        requests.push("challenge");
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        });
        res.end();
        break;
      case "/.well-known/oauth-protected-resource/mcp":
        machineJson(res, { resource: url, authorization_servers: [origin] });
        break;
      case "/.well-known/oauth-authorization-server":
        machineJson(res, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          code_challenge_methods_supported: ["S256"],
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["none"],
        });
        break;
      case "/register": {
        const metadata = OAuthClientMetadataSchema.parse(await json(req));
        machineJson(res, { ...metadata, client_id: "fixture" }, 201);
        break;
      }
      case "/token":
        requests.push("refresh");
        machineJson(res, { error: "invalid_grant" }, 400);
        break;
      default:
        res.writeHead(404).end();
    }
  });
  const origin = await server.listen();
  cleanups.push(() => server.close());
  return { url: `${origin}/mcp`, requests };
}

async function installedProxyArgs(root: string, url: string): Promise<string[]> {
  const preload = join(root, "no-browser.mjs");
  // Keep the real proxy and OAuth stack, but never open the developer's browser.
  await writeFile(
    preload,
    `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
appendFileSync(process.env.FIXTURE_PID, process.pid + "\\n");
childProcess.spawn = () => { throw new Error("Browser helpers disabled in this test"); };
syncBuiltinESMExports();
`,
  );
  return ["--import", preload, installedProxy, url, "--silent", "--transport", "http-only"];
}

describe("mcp-remote OAuth during stdio connection", () => {
  it.each(
    [[], ["not-a-url"], ["https://"], ["--header", "https://test.invalid"]].map((args) => ({
      args,
    })),
  )("does not identify mcp-remote without a valid server URL ($args)", ({ args }) => {
    expect(parseStdioMcpRemote("mcp-remote", args)).toBeUndefined();
  });

  it.each([
    { command: "npx", launcher: ["mcp-remote@0.17.4"] },
    { command: "npx", launcher: ["--package", "mcp-remote", "--", "mcp-remote"] },
    { command: "npm", launcher: ["exec", "--package", "mcp-remote", "--", "mcp-remote"] },
  ])("strips only mcp-remote's --silent under $command $launcher", ({ command, launcher }) => {
    const args = [...launcher, serverUrl, "8787", "--header-file", "--silent", "--silent"];
    expect(parseStdioMcpRemote(command, args)).toEqual({
      browserOAuth: true,
      port: 8787,
      tokenUrl: undefined,
    });
    expect(enableMcpRemoteAuthPrompt(command, args)).toEqual(args.slice(0, -1));
  });

  it.each([
    ["--header-command", "--silent"],
    ["--instructions-file", "instructions.txt"],
  ])("removes mcp-remote %s before reading the URL and port", (flag, value) => {
    const args = ["-y", "mcp-remote", flag, value, serverUrl, "8787", "--silent"];
    expect(parseStdioMcpRemote("npx", args)).toEqual({
      browserOAuth: true,
      port: 8787,
      tokenUrl: undefined,
    });
    expect(enableMcpRemoteAuthPrompt("npx", args)).toEqual(args.slice(0, -1));
  });

  it.each([
    ["--static-oauth-client-info", '{"client_id":"fixture"}'],
    ["--static-oauth-client-metadata", '{"client_name":"fixture"}'],
    ["--client-metadata-url", "https://auth.example.test/client.json"],
  ])("surfaces the browser prompt with %s and --silent", async (flag, value) => {
    const setupResult = await setup({ wrapper: true });
    const { definition, argsFile } = setupResult;
    const args = [...definition.args, flag, value, "--silent"];
    const elapsed = await expectAuthAbort(
      setupResult,
      {
        ...definition,
        args,
        env: {
          ...definition.env,
          FIXTURE_LOG: JSON.stringify([prompt]),
          FIXTURE_RESPECT_SILENT: "1",
          FIXTURE_HOLD: "1",
        },
      },
      "interactive sign-in requested",
    );
    expect(elapsed).toBeLessThan(2000);
    expect(JSON.parse(await readFile(argsFile, "utf8"))).toEqual(args.slice(1, -1));
    expect(args.at(-1)).toBe("--silent");
  });

  it("connects after an invalid_grant warning if the child recovers without asking for sign-in", async () => {
    const { manager, definition } = await setup();
    const connection = await manager.connect(serverName, {
      ...definition,
      env: { ...definition.env, FIXTURE_LOG: JSON.stringify([`${invalidGrant}\n`]) },
    });
    expect(connection.tools.map((tool) => tool.name)).toEqual(["ping"]);
    expect(connection.getStderrTail?.()).toContain(invalidGrant);
  });

  it("connects without an auth challenge when only old OAuth client registration remains", async () => {
    const { manager, authDir, definition } = await setup();
    await writeFile(
      join(authDir, `${hash("md5", serverUrl)}_client_info.json`),
      '{"client_id":"fixture"}',
    );
    const connection = await manager.connect(serverName, definition);
    expect(connection.tools.map((tool) => tool.name)).toEqual(["ping"]);
  });

  it("uses the OAuth warning even when a long error body and subsequent output push it out of the stderr tail", async () => {
    const setupResult = await setup();
    const { definition } = setupResult;
    const elapsed = await expectAuthAbort(
      setupResult,
      {
        ...definition,
        env: {
          ...definition.env,
          FIXTURE_LOG: JSON.stringify([
            `${invalidGrant}${"x".repeat(11_000)}\n${prompt}${"y".repeat(11_000)}\n`,
          ]),
          FIXTURE_HOLD: "1",
        },
      },
      "OAuth invalid_grant",
    );
    expect(elapsed).toBeLessThan(2000);
  });

  it("aborts and reaps the auto probe when the OAuth warning and prompt arrive in pieces", async () => {
    const setupResult = await setup();
    const { definition } = setupResult;
    const elapsed = await expectAuthAbort(
      setupResult,
      {
        ...definition,
        protocolVersion: "auto",
        env: {
          ...definition.env,
          FIXTURE_LOG_ON: "server/discover",
          FIXTURE_LOG: JSON.stringify([
            invalidGrant.slice(0, 21),
            `${invalidGrant.slice(21)}\n${prompt.slice(0, 20)}`,
            prompt.slice(20),
          ]),
          FIXTURE_HOLD: "1",
        },
      },
      "OAuth invalid_grant",
    );
    expect(elapsed).toBeLessThan(2000);
  });

  it("remembers a browser prompt received before a handshake subscribes", () => {
    const stderr = new PassThrough();
    const diagnostics = new StdioDiagnostics(undefined, true);
    diagnostics.attach(stderr);
    try {
      stderr.write(`${invalidGrant}\nPlease authorize this client by visiting:\n`);
      stderr.write("x".repeat(11_000));
      const signal = diagnostics.watchMcpRemoteAuth(serverName);
      expect(() => signal?.throwIfAborted()).toThrow(signInError("OAuth invalid_grant"));
    } finally {
      diagnostics.detach();
      stderr.destroy();
    }
  });

  it.each(["--device-code", "--client-credentials"])(
    "leaves --silent and the handshake alone for %s",
    async (flag) => {
      const { manager, definition, argsFile } = await setup();
      const connection = await manager.connect(serverName, {
        ...definition,
        args: [...definition.args, flag, "--silent"],
        env: { ...definition.env, FIXTURE_LOG: JSON.stringify([prompt]) },
      });
      expect(connection.tools.map((tool) => tool.name)).toEqual(["ping"]);
      expect(JSON.parse(await readFile(argsFile, "utf8"))).toEqual([serverUrl, flag, "--silent"]);
      expect(parseStdioMcpRemote("mcp-remote", [serverUrl, flag, "--silent"])).toEqual({
        browserOAuth: false,
        port: undefined,
        tokenUrl: undefined,
      });
    },
  );

  it.each([
    { remote: false, method: "initialize" },
    { remote: true, method: "tools/list" },
  ])("ignores a browser prompt with remote=$remote, method=$method", async ({ remote, method }) => {
    const { manager, definition } = await setup({ remote });
    const connection = await manager.connect(serverName, {
      ...definition,
      env: { ...definition.env, FIXTURE_LOG: JSON.stringify([prompt]), FIXTURE_LOG_ON: method },
    });
    expect(connection.tools.map((tool) => tool.name)).toEqual(["ping"]);
    await vi.waitFor(() => {
      expect(connection.getStderrTail?.()).toContain(prompt.trim());
    });
  });

  it("explains a callback-port collision reported by mcp-remote during tools/list", async () => {
    const { manager, definition } = await setup();
    const port = 8787;
    await expect(
      manager.connect(serverName, {
        ...definition,
        args: [...definition.args, String(port)],
        env: {
          ...definition.env,
          FIXTURE_LIST_ERROR: `mcp-remote: Callback port ${port} is already in use`,
        },
      }),
    ).rejects.toThrow(
      `OAuth callback port ${port} is already in use. Finish the other sign-in or free the port, then reconnect.`,
    );
  });

  it("leaves --silent in place when the adapter inherits stderr in debug mode", async () => {
    const { manager, definition, argsFile } = await setup();
    const connection = await manager.connect(serverName, {
      ...definition,
      args: [...definition.args, "--silent"],
      debug: true,
    });
    expect(connection.tools.map((tool) => tool.name)).toEqual(["ping"]);
    expect(JSON.parse(await readFile(argsFile, "utf8"))).toEqual([serverUrl, "--silent"]);
  });

  it.skipIf(!existsSync(installedProxy)).each([
    { refresh: false, reason: "interactive sign-in requested" },
    { refresh: true, reason: "OAuth invalid_grant" },
  ])(
    "fails fast with real mcp-remote and auto negotiation (refresh token: $refresh)",
    async ({ refresh, reason }) => {
      const { url, requests } = await listenForOAuth();
      const setupResult = await setup();
      const { root, authDir, definition } = setupResult;
      await writeFile(
        join(authDir, `${hash("md5", url)}_tokens.json`),
        JSON.stringify({
          access_token: "rejected",
          token_type: "Bearer",
          ...(refresh ? { refresh_token: "rejected" } : { expires_at: 1 }),
        }),
      );
      const elapsed = await expectAuthAbort(
        setupResult,
        {
          ...definition,
          protocolVersion: "auto",
          args: [...(await installedProxyArgs(root, url)), "--auth-timeout", "300"],
        },
        reason,
      );
      // The native stdio transport allows two seconds for EOF before sending SIGTERM.
      expect(elapsed).toBeLessThan(3000);
      expect(requests).toContain("challenge");
      expect(requests.includes("refresh")).toBe(refresh);
    },
  );

  it.skipIf(!existsSync(installedProxy)).each(["legacy", "modern"])(
    "connects a healthy %s server through one real mcp-remote process with auto negotiation",
    async (era) => {
      const methods: string[] = [];
      const server = new MachineHttpServer(async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const message = machineMessageSchema.parse(await json(req));
        methods.push(message.method);
        if (!("id" in message)) {
          res.writeHead(202).end();
        } else if (message.method === "server/discover" && era === "legacy") {
          machineJson(res, {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          });
        } else {
          machineJson(res, {
            jsonrpc: "2.0",
            id: message.id,
            result: machineResult(message.method, "loopback", "ok"),
          });
        }
      });
      const origin = await server.listen();
      cleanups.push(() => server.close());
      const { definition, manager, pidFile, root } = await setup();
      const args = await installedProxyArgs(root, `${origin}/mcp`);
      const connection = await manager.connect(
        serverName,
        {
          ...definition,
          protocolVersion: "auto",
          args: era === "modern" ? [...args, "--protocol", "auto"] : args,
        },
        AbortSignal.timeout(2500),
      );
      expect(connection.tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(methods).toContain("server/discover");
      expect(methods.includes("initialize")).toBe(era === "legacy");
      await manager.closeAll();
      await expectReaped(pidFile);
    },
  );
});
