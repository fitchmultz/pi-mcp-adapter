import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ConnectionCallbacks } from "../../connection-callbacks.ts";
import { extractStdioCallbackPort } from "../../connection-stdio.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import { shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { executeAuthStart } from "../../proxy-auth.ts";
import { McpServerManager } from "../../server-manager.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

async function listenLoopback(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

async function reserveFreePort(): Promise<number> {
  const probe = createServer();
  const port = await listenLoopback(probe);
  await closeHttpServer(probe);
  return port;
}

const MCP_REMOTE_CALLBACK_FIXTURE_SOURCE = `
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const port = Number(process.argv[4]);
const progressUrl = process.argv[5];
const catalogUrl = process.argv[6];
const rl = createInterface({ input: process.stdin });

async function bindCallbackPort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
  });
  return listener;
}

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (!("id" in msg)) return;
  if (msg.method === "initialize") {
    try {
      let callbackListener;
      if (!process.env.MCP_REMOTE_FIXTURE_ALREADY_AUTHENTICATED) {
        callbackListener = await bindCallbackPort();
      }
      if (progressUrl) {
        await (await fetch(progressUrl + ":start")).text();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      // mcp-remote releases the OAuth listener before serving stdio.
      if (callbackListener) {
        await new Promise((resolve) => callbackListener.close(resolve));
      }
      if (progressUrl) await (await fetch(progressUrl + ":end")).text();
    } catch (err) {
      process.stderr.write(String(err && err.stack ? err.stack : err) + "\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-remote-fixture", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    if (catalogUrl) {
      const response = await fetch(catalogUrl, { headers: { "x-fixture-pid": String(process.pid) } });
      await response.text();
      if (response.status === 401) {
        try {
          const callback = await bindCallbackPort();
          await new Promise((resolve) => callback.close(resolve));
        } catch (error) {
          if (error.code !== "EADDRINUSE") throw error;
          if (process.env.MCP_REMOTE_FIXTURE_EXIT_ON_COLLISION === "1") {
            process.stderr.write(error.stack + "\\n", () => process.exit(1));
          } else {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: "mcp-remote: Callback port " + port + " is already in use" },
            }) + "\\n");
          }
          return;
        }
      }
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "channels_list", description: "List channels", inputSchema: { type: "object" } }] },
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
});
`;

async function writeCallbackFixture(
  prefix: string,
): Promise<{ root: string; fixtureScript: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const fixtureScript = join(root, "mcp-remote-fixture.mjs");
  await writeFile(fixtureScript, MCP_REMOTE_CALLBACK_FIXTURE_SOURCE);
  return { root, fixtureScript };
}

async function startLateOAuthDiscovery({ externalHolder = false, proxyExit = false } = {}) {
  const { root, fixtureScript } = await writeCallbackFixture("mcp-229-late-oauth-");
  const portHolder = createServer();
  const callbackPort = await listenLoopback(portHolder);
  if (externalHolder) {
    onTestFinished(() => closeHttpServer(portHolder));
  } else {
    await closeHttpServer(portHolder);
  }

  const firstListing = Promise.withResolvers<ServerResponse>();
  const competingSignIn = Promise.withResolvers<ServerResponse>();
  const listingPids: number[] = [];
  const barrier = createServer((req, res) => {
    if (req.url === "/catalog") {
      listingPids.push(Number(req.headers["x-fixture-pid"]));
      if (listingPids.length === 1) {
        firstListing.resolve(res);
      } else {
        res.writeHead(401).end();
      }
    } else if (req.url === "/competing:start") {
      competingSignIn.resolve(res);
    } else {
      res.end();
    }
  });
  const origin = `http://127.0.0.1:${await listenLoopback(barrier)}`;
  onTestFinished(() => closeHttpServer(barrier));
  const manager = new McpServerManager(root);
  onTestFinished(() => manager.closeAll());
  const signal = AbortSignal.timeout(4_000);
  const base = {
    command: process.execPath,
    env: { MCP_REMOTE_CONFIG_DIR: join(root, "auth") },
    protocolVersion: "legacy" as const,
  };
  const first = manager.connect(
    "first",
    {
      ...base,
      args: [
        fixtureScript,
        "mcp-remote",
        "https://first.invalid/mcp",
        String(callbackPort),
        "",
        `${origin}/catalog`,
      ],
      env: {
        ...base.env,
        MCP_REMOTE_FIXTURE_ALREADY_AUTHENTICATED: "1",
        MCP_REMOTE_FIXTURE_EXIT_ON_COLLISION: proxyExit ? "1" : "0",
      },
    },
    signal,
  );
  const listing = await Promise.race([
    firstListing.promise,
    first.then(() => {
      throw new Error("First connection finished before the catalog request");
    }),
  ]);
  onTestFinished(async () => {
    if (!listing.writableEnded) {
      listing.end();
    }
  });

  async function startCompetingSignIn() {
    const competing = manager.connect(
      "competing",
      {
        ...base,
        args: [
          fixtureScript,
          "mcp-remote",
          "https://competing.invalid/mcp",
          String(callbackPort),
          `${origin}/competing`,
        ],
      },
      signal,
    );
    const held = await Promise.race([
      competingSignIn.promise,
      competing.then(() => {
        throw new Error("Competing connection finished before binding the port");
      }),
    ]);
    onTestFinished(async () => {
      held.end();
    });
    return { competing, held };
  }

  return { callbackPort, first, listing, listingPids, startCompetingSignIn };
}

describe("stdio OAuth callback port extraction, queueing, and diagnostics", () => {
  it.each([
    ["--connect-timeout", "30"],
    ["--auth-timeout", "60"],
    ["--headers-timeout", "300"],
    ["--body-timeout", "120"],
    ["--ping-interval", "60"],
  ])("does not treat %s %s as a callback port", (flag, value) => {
    expect(
      extractStdioCallbackPort("npx", ["mcp-remote", "https://server/mcp", flag, value]),
    ).toBeUndefined();
  });

  it.each([
    {
      label: "positional port before --header",
      command: "npx",
      args: [
        "mcp-remote@0.17.4",
        "https://server/mcp",
        "8787",
        "--header",
        "Authorization: Bearer token",
      ],
    },
    {
      label: "positional port after --header",
      command: "npx",
      args: [
        "mcp-remote@0.17.4",
        "--header",
        "Authorization: Bearer token",
        "https://server/mcp",
        "8787",
      ],
    },
    {
      label: "positional port after --header-file with numeric filename",
      command: "npx",
      args: ["mcp-remote@0.17.4", "https://server/mcp", "--header-file", "9876", "8787"],
    },
    {
      label: "forwarded mcp-remote arguments via npm exec",
      command: "npm",
      args: ["exec", "--package", "mcp-remote", "--", "mcp-remote", "https://server/mcp", "8787"],
    },
  ])("extracts port 8787 for $label", ({ command, args }) => {
    expect(extractStdioCallbackPort(command, args)).toBe(8787);
  });

  it.each(["same manager", "different manager"] as const)(
    "bypasses the held port with stored tokens while gating unauthenticated waiters (%s)",
    async (scope) => {
      const { root, fixtureScript } = await writeCallbackFixture("mcp-224-port-queue-");
      const configDir = join(root, "auth");
      const tokenDir = join(configDir, "mcp-remote-v1");
      const authedUrl = "https://server/authed";
      const expiredUrl = "https://server/expired";
      await mkdir(tokenDir, { recursive: true });
      await writeFile(
        join(tokenDir, `${hash("md5", authedUrl)}_tokens.json`),
        JSON.stringify({ access_token: "fixture-access-token", token_type: "Bearer" }),
      );
      await writeFile(
        join(tokenDir, `${hash("md5", expiredUrl)}_tokens.json`),
        JSON.stringify({ access_token: "expired", token_type: "Bearer", expires_at: 1 }),
      );
      const sharedPort = await reserveFreePort();

      const held = Promise.withResolvers<ServerResponse>();
      const order: string[] = [];
      const holdServer = createServer((req, res) => {
        const event = req.url?.slice(1) ?? "";
        order.push(event);
        if (event === "A:start") {
          held.resolve(res);
        } else {
          res.end();
        }
      });
      const holdPort = await listenLoopback(holdServer);
      onTestFinished(() => closeHttpServer(holdServer));

      const manager = new McpServerManager(root);
      onTestFinished(() => manager.closeAll());
      const laterManager = scope === "same manager" ? manager : new McpServerManager(root);
      if (laterManager !== manager) {
        onTestFinished(() => laterManager.closeAll());
      }
      const args = [fixtureScript, "mcp-remote", "https://server/mcp", String(sharedPort)];
      const definition = { command: process.execPath, args };
      const first = manager.connect("a", {
        ...definition,
        args: [...args, `http://127.0.0.1:${holdPort}/A`],
      });
      const response = await Promise.race([
        held.promise,
        first.then(() => {
          throw new Error("A completed before taking the callback port");
        }),
      ]);
      try {
        const controller = new AbortController();
        const queued = manager.connect("b", definition, controller.signal);
        const later = laterManager.connect("d", {
          ...definition,
          args: [
            fixtureScript,
            "mcp-remote",
            expiredUrl,
            String(sharedPort),
            `http://127.0.0.1:${holdPort}/D`,
          ],
          env: { MCP_REMOTE_CONFIG_DIR: configDir },
        });
        void later.catch(() => undefined);
        await nextTick();
        controller.abort(new Error("queued connection cancelled"));
        await expect(queued).rejects.toThrow("queued connection cancelled");

        const authed = await laterManager.connect(
          "authenticated",
          {
            ...definition,
            args: [fixtureScript, "mcp-remote", authedUrl, String(sharedPort)],
            env: {
              MCP_REMOTE_CONFIG_DIR: configDir,
              MCP_REMOTE_FIXTURE_ALREADY_AUTHENTICATED: "1",
            },
          },
          AbortSignal.timeout(2_000),
        );
        expect(authed.status).toBe("connected");
        expect(order).toEqual(["A:start"]);
        response.end();
        expect((await first).status).toBe("connected");
        expect((await later).status).toBe("connected");
        expect(order).toEqual(["A:start", "A:end", "D:start", "D:end"]);
      } finally {
        response.end();
      }
    },
  );

  it("releases the shared stdio OAuth callback port before tools/list finishes", async () => {
    const { root, fixtureScript } = await writeCallbackFixture("mcp-229-oauth-port-");
    const sharedPort = await reserveFreePort();
    const listing = Promise.withResolvers<ServerResponse>();
    const barrier = createServer((_req, res) => listing.resolve(res));
    const port = await listenLoopback(barrier);
    onTestFinished(() => closeHttpServer(barrier));

    const manager = new McpServerManager(root);
    onTestFinished(() => manager.closeAll());
    const command = process.execPath;
    const first = manager.connect("first", {
      command,
      args: [
        fixtureScript,
        "mcp-remote",
        "https://first.invalid/mcp",
        String(sharedPort),
        "",
        `http://127.0.0.1:${port}/catalog`,
      ],
    });
    const response = await Promise.race([
      listing.promise,
      first.then(() => {
        throw new Error("First connection settled without waiting for tools/list");
      }),
    ]);
    try {
      const second = await manager.connect(
        "second",
        {
          command,
          args: [fixtureScript, "mcp-remote", "https://second.invalid/mcp", String(sharedPort)],
        },
        AbortSignal.timeout(2_000),
      );
      expect(second.status).toBe("connected");
      expect(second.tools.map((tool) => tool.name)).toEqual(["channels_list"]);
    } finally {
      response.end();
      await first;
    }
    expect((await first).tools.map((tool) => tool.name)).toEqual(["channels_list"]);
  });

  it.each(["protocol error", "proxy exit"] as const)(
    "retries a tools/list 401 after a competing sign-in releases the port (%s)",
    async (outcome) => {
      const createClient = vi.spyOn(ConnectionCallbacks.prototype, "createClient");
      const recordStderrTail = vi.spyOn(ConnectionCallbacks.prototype, "recordStderrTail");
      const { first, listing, listingPids, startCompetingSignIn } = await startLateOAuthDiscovery({
        proxyExit: outcome === "proxy exit",
      });
      const { competing, held } = await startCompetingSignIn();
      listing.writeHead(401).end();
      const [firstPid] = listingPids;
      assert(firstPid !== undefined && Number.isSafeInteger(firstPid) && firstPid > 0);
      await vi.waitFor(() =>
        expect(recordStderrTail).toHaveBeenCalledWith("first", expect.any(String)),
      );
      await nextTick();
      expect(() => process.kill(firstPid, 0)).toThrow("ESRCH");
      expect(createClient.mock.calls.map(([name]) => name)).toEqual(["first", "competing"]);
      held.end();
      expect((await first).tools.map((tool) => tool.name)).toEqual(["channels_list"]);
      expect((await competing).status).toBe("connected");
      expect(listingPids).toHaveLength(2);
      expect(listingPids[1]).not.toBe(firstPid);
    },
  );

  it("reports an external holder that still owns the callback port after one retry", async () => {
    const { callbackPort, first, listing, listingPids } = await startLateOAuthDiscovery({
      externalHolder: true,
    });
    listing.writeHead(401).end();
    await expect(first).rejects.toThrow(
      `OAuth callback port ${callbackPort} is already in use. Finish the other sign-in or free the port, then reconnect.`,
    );
    expect(listingPids).toHaveLength(2);
    expect(new Set(listingPids).size).toBe(2);
  });

  it("serializes concurrent mcp-remote stdio handshakes sharing a port and reports shared-port diagnostics", async () => {
    const { root, fixtureScript } = await writeCallbackFixture("mcp-224-oauth-port-");
    const sharedPort = await reserveFreePort();
    const manager = new McpServerManager(root);
    onTestFinished(() => manager.closeAll());

    const [prodConn, devConn] = await Promise.all([
      manager.connect("slack-workos-prod", {
        command: process.execPath,
        args: [fixtureScript, "mcp-remote", "https://slack-prod.example/mcp", String(sharedPort)],
      }),
      manager.connect("slack-workos-dev", {
        command: process.execPath,
        args: [fixtureScript, "mcp-remote", "https://slack-dev.example/mcp", String(sharedPort)],
      }),
    ]);
    expect(prodConn.status).toBe("connected");
    expect(devConn.status).toBe("connected");
    expect(prodConn.tools.map((tool) => tool.name)).toEqual(["channels_list"]);
    expect(devConn.tools.map((tool) => tool.name)).toEqual(["channels_list"]);

    const externalHolder = createServer();
    await listenLoopback(externalHolder, sharedPort);
    onTestFinished(() => closeHttpServer(externalHolder));

    const oauthHost = createServer((_req, res) => {
      res.writeHead(401, {
        "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1:1/.well-known/oauth"',
      });
      res.end();
    });
    const oauthPort = await listenLoopback(oauthHost);
    onTestFinished(() => closeHttpServer(oauthHost));

    const oauthState = createTestState({
      config: {
        mcpServers: {
          "slack-workos-prod": {
            url: `http://127.0.0.1:${oauthPort}/prod`,
            auth: "oauth",
            oauth: { redirectUri: `http://127.0.0.1:${sharedPort}/callback` },
          },
          "slack-workos-dev": {
            url: `http://127.0.0.1:${oauthPort}/dev`,
            auth: "oauth",
            oauth: { redirectUri: `http://127.0.0.1:${sharedPort}/callback` },
          },
        },
      },
      programmaticConfig: true,
    });
    onTestFinished(async () => {
      await oauthState.manager.closeAll();
      await shutdownOAuth(oauthState.oauthRuntime);
    });

    const startResult = await executeAuthStart(oauthState, "slack-workos-dev");
    const startText = startResult.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    expect(startText).toContain(`OAuth callback port ${sharedPort} is already in use`);
    expect(startText).toContain("oauth.redirectUri");
    expect(startText).not.toContain("oauth.callbackPort");
    expect(startText).toContain("slack-workos-prod");

    const extHost = await createTestExtensionContext();
    onTestFinished(() => extHost.dispose());
    const notifications: string[] = [];
    await showDoctor(oauthState, {
      ...extHost.context,
      cwd: root,
      hasUI: true,
      ui: {
        ...extHost.context.ui,
        notify: (msg: string) => {
          notifications.push(msg);
        },
      },
    });
    expect(notifications.join("\n")).toContain(
      `shared callback port ${sharedPort}: slack-workos-prod, slack-workos-dev`,
    );
  });
});
