import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type JsonObject,
  type Model,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ModelRuntime,
  ProjectTrustStore,
  SettingsManager,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { z } from "zod";
import { ConnectionCallbacks } from "../../connection-callbacks.ts";
import { extractStdioCallbackPort } from "../../connection-stdio.ts";
import { createMcpAdapter } from "../../index.ts";
import { RESOLVE_EXECUTION_CWD_EVENT } from "../../host-contract.ts";
import { createInitialState } from "../../init-state.ts";
import { CACHE_MAX_AGE_MS } from "../../metadata-cache-constants.ts";
import { computeServerHash, isServerCacheValid } from "../../metadata-cache.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import { executeAuthStart } from "../../proxy-auth.ts";
import { createMcpRuntimeOwner } from "../../runtime-owner.ts";
import { McpServerManager } from "../../server-manager.ts";
import type { McpAdapterOptions } from "../../host-types.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

const originalEnv = {
  HOME: process.env["HOME"],
  PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
  MCP_DIRECT_TOOLS: process.env["MCP_DIRECT_TOOLS"],
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

const FIXTURE_MODEL: Model<"openai-completions"> = {
  id: "fixture",
  name: "fixture",
  api: "openai-completions",
  provider: "fixture",
  baseUrl: "http://127.0.0.1:1",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
};

function createFixtureStream(
  call: { name: string; arguments: JsonObject } | undefined,
  id: string,
) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: call
      ? [{ type: "toolCall", id, name: call.name, arguments: call.arguments }]
      : [{ type: "text", text: "done" }],
    api: FIXTURE_MODEL.api,
    provider: FIXTURE_MODEL.provider,
    model: FIXTURE_MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: call ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });
    if (call) {
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
      stream.push({
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { type: "toolCall", id, name: call.name, arguments: call.arguments },
        partial: message,
      });
    } else {
      stream.push({ type: "text_delta", contentIndex: 0, delta: "done", partial: message });
    }
    stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
    stream.end();
  });
  return stream;
}

function writeJsonResponse(res: ServerResponse, id: string | number, result: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function handleMcpHttpPost(
  label: string,
  tools: ReadonlyArray<{ name: string; description: string }>,
  onConnect: () => void,
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const raw: unknown = JSON.parse(await readStreamText(req));
    const parsed = JSONRPCMessageSchema.parse(raw);
    if (!("id" in parsed) || !("method" in parsed)) {
      res.writeHead(202).end();
      return;
    }
    if (parsed.method === "initialize") {
      onConnect();
      writeJsonResponse(res, parsed.id, {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: label, version: "1.0.0" },
      });
      return;
    }
    if (parsed.method === "tools/list") {
      writeJsonResponse(res, parsed.id, {
        tools: tools.map((tool) => ({
          ...tool,
          inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
        })),
      });
      return;
    }
    if (parsed.method === "tools/call") {
      writeJsonResponse(res, parsed.id, {
        content: [{ type: "text", text: `${label}:ok` }],
      });
      return;
    }
    writeJsonResponse(res, parsed.id, {});
  };
}

async function startCountingMcpHttpServer(
  label: string,
  tools: ReadonlyArray<{ name: string; description: string }>,
): Promise<{ readonly url: string; readonly connects: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    handleMcpHttpPost(label, tools, () => {
      count += 1;
    })(req, res).catch(() => {
      res.destroy();
    });
  });
  const port = await listenLoopback(server);
  cleanups.push(() => closeHttpServer(server));
  return { url: `http://127.0.0.1:${port}/mcp`, connects: () => count };
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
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

async function createPiTestSession(
  root: string,
  agentDir: string,
  options?: {
    readonly cwd?: string;
    readonly extraExtension?: ExtensionFactory;
    readonly beforeExecute?: McpAdapterOptions["beforeExecute"];
    readonly transformConfig?: McpAdapterOptions["transformConfig"];
  },
) {
  const cwd = options?.cwd ?? root;
  const settingsManager = SettingsManager.create(cwd, agentDir);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider("fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture",
    api: "openai-completions",
    models: [FIXTURE_MODEL],
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      ...(options?.extraExtension ? [options.extraExtension] : []),
      createMcpAdapter({
        ...(options?.beforeExecute && { beforeExecute: options.beforeExecute }),
        ...(options?.transformConfig && { transformConfig: options.transformConfig }),
      }),
      createCodemodeExtension({ models: false }),
      createToolSearchExtension(),
    ],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model: FIXTURE_MODEL,
    noTools: "builtin",
  });
  await session.bindExtensions({
    mode: "rpc",
    onError(error) {
      throw new Error(error.error);
    },
  });
  await session.extensionRunner.emit({ type: "session_start", reason: "startup" });
  cleanups.push(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(() => session.dispose());
  });
  const runTool = async (name: string, args: JsonObject): Promise<ToolResultMessage> => {
    let issued = false;
    const before = session.messages.length;
    session.agent.streamFunction = () => {
      const call = issued ? undefined : { name, arguments: args };
      issued = true;
      return createFixtureStream(call, `call-${before}`);
    };
    await session.prompt("run");
    const found = session.messages.slice(before).find((entry) => entry.role === "toolResult");
    assert.ok(found, `expected toolResult for ${name}`);
    return found;
  };
  return { session, runTool, settingsManager };
}

function textBlocks(result: Pick<ToolResultMessage, "content">): string {
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

const storedCacheEnvelopeSchema = z.object({
  version: z.number(),
  servers: z.record(
    z.string(),
    z.looseObject({
      configHash: z.string(),
      cachedAt: z.number(),
      tools: z.array(z.looseObject({ name: z.string() })),
    }),
  ),
});

const CWD_STDIO_FIXTURE_SOURCE = `
import { createInterface } from "node:readline";
const label = process.argv[2] ?? "cwd";
if (process.argv[3]) await fetch(process.argv[3]);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (!("id" in msg)) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {}, prompts: {} },
        serverInfo: { name: label, version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "pwd", description: "Print cwd", inputSchema: { type: "object" } }] },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: label + ":" + process.cwd() }] },
    }) + "\\n");
    return;
  }
  if (msg.method === "prompts/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { prompts: [{ name: "brief" }] } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
});
`;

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

async function startLateOAuthDiscovery({ externalHolder = false, proxyExit = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "mcp-229-late-oauth-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const fixtureScript = join(root, "mcp-remote-fixture.mjs");
  await writeFile(fixtureScript, MCP_REMOTE_CALLBACK_FIXTURE_SOURCE);
  const portHolder = createServer();
  const callbackPort = await listenLoopback(portHolder);
  if (externalHolder) {
    cleanups.push(() => closeHttpServer(portHolder));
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
  cleanups.push(() => closeHttpServer(barrier));
  const manager = new McpServerManager(root);
  cleanups.push(() => manager.closeAll());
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
  cleanups.push(async () => {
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
    cleanups.push(async () => {
      held.end();
    });
    return { competing, held };
  }

  return { callbackPort, first, listing, listingPids, startCompetingSignIn };
}

describe("MCP-224 stale cache discoverability, OAuth callback port 8787, and active cwd", () => {
  it("keeps stale tools deferred until discovery, then activates configured pins even with freezing enabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-224-stale-cache-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const agentDir = join(root, "agent");
    const adapterDir = join(agentDir, "fitch-mcp-adapter");
    await mkdir(adapterDir, { recursive: true });
    process.env["HOME"] = root;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["MCP_DIRECT_TOOLS"];

    const tarsServer = await startCountingMcpHttpServer("tars", [
      { name: "tars_query", description: "Query TARS knowledge" },
      { name: "tars_live_only", description: "Added after cache went stale" },
      { name: "tars_unpinned", description: "Stays deferred after discovery" },
    ]);
    const slackDevServer = await startCountingMcpHttpServer("slack-workos-dev", [
      { name: "channels_list", description: "List Slack channels in dev workspace" },
    ]);

    const tarsDef = {
      url: tarsServer.url,
      auth: false as const,
      lifecycle: "lazy" as const,
      directTools: ["tars_live_only"],
    };
    const slackDevDef = {
      url: slackDevServer.url,
      auth: false as const,
      lifecycle: "lazy" as const,
    };
    const tenDaysAgo = Date.now() - (CACHE_MAX_AGE_MS + 3 * 24 * 60 * 60 * 1000);
    const cachePath = join(adapterDir, "mcp-cache.json");

    await writeFile(
      join(adapterDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          tars: tarsDef,
          "slack-workos-dev": slackDevDef,
        },
        settings: { sampling: false, elicitation: false, freezeDirectTools: true },
      }),
    );
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 2,
        servers: {
          tars: {
            configHash: computeServerHash(tarsDef),
            cachedAt: tenDaysAgo,
            instructions: "Search TARS knowledge.",
            tools: [
              {
                name: "tars_query",
                description: "Query TARS knowledge",
                inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
              },
            ],
            resources: [],
          },
          "slack-workos-dev": {
            configHash: computeServerHash({ ...slackDevDef, url: tarsServer.url }),
            cachedAt: tenDaysAgo,
            instructions: "Use the old Slack workspace.",
            tools: [
              {
                name: "old_channels_list",
                description: "List channels in the old Slack workspace",
                inputSchema: { type: "object" },
              },
            ],
            resources: [],
          },
        },
      }),
    );

    const { session, runTool } = await createPiTestSession(root, agentDir);
    await nextTick();

    expect.soft(tarsServer.connects()).toBe(0);
    expect(slackDevServer.connects()).toBe(0);
    expect(session.getActiveToolNames()).not.toContain("mcp__tars__tars_query");
    expect(session.getActiveToolNames()).not.toContain("mcp__slack_workos_dev__channels_list");
    expect(session.getCallableToolNames()).toContain("mcp__tars__tars_query");
    expect(session.getCallableToolNames()).not.toContain(
      "mcp__slack_workos_dev__old_channels_list",
    );

    const foundTars = await runTool("tool_search", { query: "tars_query" });
    expect(foundTars.isError, textBlocks(foundTars)).toBe(false);
    expect(textBlocks(foundTars)).toContain("mcp__tars__tars_query");
    const section = session.agent.state.systemPrompt;
    expect(section).toContain("Search TARS knowledge.");
    expect(section).not.toContain("Use the old Slack workspace.");
    expect(tarsServer.connects()).toBe(0);
    expect(slackDevServer.connects()).toBe(0);

    // Activate codemode and verify searchTools + lazy call + automatic metadata cache refresh.
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    const coded = await runTool("codemode", {
      code: `
        const matches = await searchTools("tars_query");
        const response = await tools.mcp__tars__tars_query({ prompt: "hello" });
        text(JSON.stringify({
          matchedNames: matches.map((entry) => entry.name),
          reply: response.content[0].text,
        }));
      `,
    });
    expect(coded.isError, textBlocks(coded)).toBe(false);
    const lastTextBlock = coded.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .at(-1);
    assert.ok(lastTextBlock !== undefined, `unexpected codemode output: ${textBlocks(coded)}`);
    const parsedCodeResult = z
      .object({ matchedNames: z.array(z.string()), reply: z.string() })
      .parse(JSON.parse(lastTextBlock));
    expect(parsedCodeResult.matchedNames).toContain("mcp__tars__tars_query");
    expect(parsedCodeResult.reply).toBe("tars:ok");
    expect(tarsServer.connects()).toBe(1);
    expect(slackDevServer.connects()).toBe(0);

    // Connecting tars automatically refreshed mcp-cache.json with live tools and fresh configHash.
    const refreshedCache = storedCacheEnvelopeSchema.parse(
      JSON.parse(await readFile(cachePath, "utf8")),
    );
    const refreshedTars = refreshedCache.servers["tars"];
    assert.ok(refreshedTars);
    expect(isServerCacheValid(refreshedTars, tarsDef)).toBe(true);
    expect(refreshedTars.tools.map((tool) => tool.name)).toEqual([
      "tars_query",
      "tars_live_only",
      "tars_unpinned",
    ]);
    expect(session.getActiveToolNames()).toContain("mcp__tars__tars_live_only");
    expect(session.getActiveToolNames()).not.toContain("mcp__tars__tars_unpinned");
    expect(session.getCallableToolNames()).toContain("mcp__tars__tars_unpinned");
  }, 20_000);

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

  it.each(
    [
      ["https://server/mcp", "8787", "--header", "Authorization: Bearer token"],
      ["--header", "Authorization: Bearer token", "https://server/mcp", "8787"],
      ["https://server/mcp", "--header-file", "9876", "8787"],
    ].map((args) => ({ args })),
  )("finds a positional port with headers in $args", ({ args }) => {
    expect(extractStdioCallbackPort("npx", ["mcp-remote@0.17.4", ...args])).toBe(8787);
  });

  it("finds the port in the mcp-remote arguments forwarded by npm exec", () => {
    expect(
      extractStdioCallbackPort("npm", [
        "exec",
        "--package",
        "mcp-remote",
        "--",
        "mcp-remote",
        "https://server/mcp",
        "8787",
      ]),
    ).toBe(8787);
  });

  it.each(["same manager", "different manager"] as const)(
    "bypasses the held port with stored tokens but keeps unauthenticated waiters gated (%s)",
    async (scope) => {
      const root = await mkdtemp(join(tmpdir(), "mcp-224-port-queue-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const fixtureScript = join(root, "mcp-remote-fixture.mjs");
      await writeFile(fixtureScript, MCP_REMOTE_CALLBACK_FIXTURE_SOURCE);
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
      const probe = createServer();
      const sharedPort = await listenLoopback(probe);
      await closeHttpServer(probe);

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
      cleanups.push(() => closeHttpServer(holdServer));
      const manager = new McpServerManager(root);
      cleanups.push(() => manager.closeAll());
      const laterManager = scope === "same manager" ? manager : new McpServerManager(root);
      if (laterManager !== manager) {
        cleanups.push(() => laterManager.closeAll());
      }
      const createClient = vi.spyOn(ConnectionCallbacks.prototype, "createClient");
      cleanups.push(async () => {
        createClient.mockRestore();
      });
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
        controller.abort(new Error("queued connection cancelled"));
        await expect(queued).rejects.toThrow("queued connection cancelled");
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
        // The SDK is already loaded. An ungated attempt claims a client before the next I/O turn.
        await nextTick();
        expect.soft(createClient.mock.calls.map(([name]) => name)).toEqual(["a"]);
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
    const root = await mkdtemp(join(tmpdir(), "mcp-229-oauth-port-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fixtureScript = join(root, "mcp-remote-fixture.mjs");
    await writeFile(fixtureScript, MCP_REMOTE_CALLBACK_FIXTURE_SOURCE);
    const probe = createServer();
    const sharedPort = await listenLoopback(probe);
    await closeHttpServer(probe);

    const listing = Promise.withResolvers<ServerResponse>();
    const barrier = createServer((_req, res) => listing.resolve(res));
    const port = await listenLoopback(barrier);
    cleanups.push(() => closeHttpServer(barrier));
    const manager = new McpServerManager(root);
    cleanups.push(() => manager.closeAll());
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
      cleanups.push(async () => {
        createClient.mockRestore();
        recordStderrTail.mockRestore();
      });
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

  it("serializes concurrent mcp-remote stdio handshakes sharing callbackPort 8787 and reports shared-port diagnostics", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-224-oauth-port-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const fixtureScript = join(root, "mcp-remote-fixture.mjs");
    await writeFile(fixtureScript, MCP_REMOTE_CALLBACK_FIXTURE_SOURCE);

    const probe = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      probe.once("error", rejectListen);
      probe.listen(0, "127.0.0.1", () => resolveListen());
    });
    const probeAddress = probe.address();
    assert.ok(probeAddress !== null && typeof probeAddress === "object");
    const sharedPort = probeAddress.port;
    await closeHttpServer(probe);

    const manager = new McpServerManager(root);
    cleanups.push(() => manager.closeAll());
    const prodDef = {
      command: process.execPath,
      args: [fixtureScript, "mcp-remote", "https://slack-prod.example/mcp", String(sharedPort)],
    };
    const devDef = {
      command: process.execPath,
      args: [fixtureScript, "mcp-remote", "https://slack-dev.example/mcp", String(sharedPort)],
    };

    const [prodConn, devConn] = await Promise.all([
      manager.connect("slack-workos-prod", prodDef),
      manager.connect("slack-workos-dev", devDef),
    ]);
    expect(prodConn.status).toBe("connected");
    expect(devConn.status).toBe("connected");
    expect(prodConn.tools.map((tool) => tool.name)).toEqual(["channels_list"]);
    expect(devConn.tools.map((tool) => tool.name)).toEqual(["channels_list"]);

    // Hold sharedPort externally and verify executeAuthStart + showDoctor name the colliding sibling.
    const externalHolder = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      externalHolder.once("error", rejectListen);
      externalHolder.listen(sharedPort, "127.0.0.1", () => resolveListen());
    });
    cleanups.push(() => closeHttpServer(externalHolder));

    const oauthHost = createServer((_req, res) => {
      res.writeHead(401, {
        "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1:1/.well-known/oauth"',
      });
      res.end();
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      oauthHost.once("error", rejectListen);
      oauthHost.listen(0, "127.0.0.1", () => resolveListen());
    });
    cleanups.push(() => closeHttpServer(oauthHost));
    const oauthAddr = oauthHost.address();
    assert.ok(oauthAddr !== null && typeof oauthAddr === "object");

    const oauthState = createTestState({
      config: {
        mcpServers: {
          "slack-workos-prod": {
            url: `http://127.0.0.1:${oauthAddr.port}/prod`,
            auth: "oauth",
            oauth: { redirectUri: `http://127.0.0.1:${sharedPort}/callback` },
          },
          "slack-workos-dev": {
            url: `http://127.0.0.1:${oauthAddr.port}/dev`,
            auth: "oauth",
            oauth: { redirectUri: `http://127.0.0.1:${sharedPort}/callback` },
          },
        },
      },
      programmaticConfig: true,
    });
    cleanups.push(() => oauthState.manager.closeAll());

    const startResult = await executeAuthStart(oauthState, "slack-workos-dev");
    const startText = startResult.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    expect(startText).toContain(`OAuth callback port ${sharedPort} is already in use`);
    expect(startText).toContain("oauth.redirectUri");
    expect(startText).not.toContain("oauth.callbackPort");
    expect(startText).toContain("slack-workos-prod");

    const extHost = await createTestExtensionContext();
    cleanups.push(() => extHost.dispose());
    const notifications: string[] = [];
    const doctorCtx = {
      ...extHost.context,
      cwd: root,
      hasUI: true,
      ui: {
        ...extHost.context.ui,
        notify: (msg: string) => {
          notifications.push(msg);
        },
      },
    };
    await showDoctor(oauthState, doctorCtx);
    expect(notifications.join("\n")).toContain(
      `shared callback port ${sharedPort}: slack-workos-prod, slack-workos-dev`,
    );
  });

  it("honors the directory owner's errors, the target project's trust, and one cwd snapshot per MCP invocation", async () => {
    const rawRoot = await mkdtemp(join(tmpdir(), "mcp-224-exec-cwd-"));
    const root = await realpath(rawRoot);
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const agentDir = join(root, "agent");
    const launchDir = join(root, "launch");
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
    await mkdir(launchDir, { recursive: true });
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    process.env["HOME"] = root;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    delete process.env["MCP_DIRECT_TOOLS"];
    const sdkDir = join(root, "sdk-agent");
    await mkdir(sdkDir);
    const trust = new ProjectTrustStore(sdkDir);
    trust.set(launchDir, true);
    trust.set(projectA, true);

    const cwdFixture = join(root, "cwd-stdio-server.mjs");
    const held = Promise.withResolvers<ServerResponse>();
    let hold = true;
    const barrier = createServer((_req, res) => {
      if (hold) {
        hold = false;
        held.resolve(res);
      } else {
        res.end();
      }
    });
    const port = await listenLoopback(barrier);
    cleanups.push(() => closeHttpServer(barrier));
    await writeFile(cwdFixture, CWD_STDIO_FIXTURE_SOURCE);
    await writeFile(
      join(projectA, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "proj-a": { command: process.execPath, args: [cwdFixture, "proj-a"] },
        },
      }),
    );
    await writeFile(
      join(projectB, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "proj-b": {
            command: process.execPath,
            args: [cwdFixture, "proj-b", `http://127.0.0.1:${port}`],
            directTools: true,
            lifecycle: "eager",
          },
        },
      }),
    );

    let activeExecutionCwd = launchDir;
    let resolutions = 0;
    let cwdAtHook: string | undefined;
    let executionCwdAtHook: unknown;
    let ownerApi: ExtensionAPI | undefined;
    const missingCwdMessage = `Execution directory no longer exists: ${projectB}`;
    const { session, runTool, settingsManager } = await createPiTestSession(root, sdkDir, {
      cwd: launchDir,
      transformConfig: (config) => config,
      extraExtension: (pi) => {
        ownerApi = pi;
        pi.events.on(RESOLVE_EXECUTION_CWD_EVENT, (payload: unknown) => {
          if (typeof payload === "object" && payload !== null) {
            resolutions += 1;
            Reflect.set(payload, "result", {
              cwd: activeExecutionCwd,
              ...(existsSync(activeExecutionCwd) ? {} : { error: missingCwdMessage }),
            });
          }
        });
      },
      beforeExecute: async (id, ctx) => {
        if (id === "cwd-snapshot") {
          activeExecutionCwd = projectB;
          cwdAtHook = ctx.cwd;
          if ("executionCwd" in ctx) {
            executionCwdAtHook = ctx.executionCwd;
          }
        }
      },
    });
    activeExecutionCwd = projectA;

    // Turn 1: session.prompt() emits before_agent_start, reconciling from launchDir -> projectA via resolve-execution-cwd.
    const callA = await runTool("mcp", {
      action: "call",
      server: "proj-a",
      tool: "pwd",
      args: {},
    });
    expect(callA.isError, textBlocks(callA)).toBe(false);
    expect(textBlocks(callA)).toContain(`proj-a:${projectA}`);

    const mcpTool = session.agent.state.tools.find((candidate) => candidate.name === "mcp");
    assert.ok(mcpTool);
    const gateway = session.extensionRunner.getToolDefinition("mcp");
    assert.ok(gateway);
    const toolContext = session.extensionRunner.createToolContext("cwd-snapshot", undefined);
    const beforeSnapshot = resolutions;
    const snapshotStatus = await gateway.execute(
      "cwd-snapshot",
      { action: "status" },
      undefined,
      undefined,
      toolContext,
    );
    expect(cwdAtHook).toBe(projectA);
    expect(executionCwdAtHook).toBe("executionCwd" in toolContext ? projectA : undefined);
    expect.soft(resolutions - beforeSnapshot).toBe(1);
    expect.soft(textBlocks(snapshotStatus)).toContain("proj-a");

    const command = session.extensionRunner.getCommand("mcp__proj_a__brief");
    assert.ok(command);
    const cmdCtx = session.extensionRunner.createCommandContext();
    const notify = vi.fn<typeof cmdCtx.ui.notify>();
    await command.handler("", { ...cmdCtx, hasUI: true, ui: { ...cmdCtx.ui, notify } });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("no longer available"), "error");
    const untrustedStatus = await mcpTool.execute("untrusted-project", { action: "status" });
    expect.soft(textBlocks(untrustedStatus)).not.toContain("proj-b");
    expect.soft(session.getCallableToolNames()).not.toContain("mcp__proj_b__pwd");

    activeExecutionCwd = projectA;
    await mcpTool.execute("back-to-a", { action: "status" });
    settingsManager.setDefaultProjectTrust("always");
    activeExecutionCwd = projectB;
    const switching = mcpTool.execute("switch-to-b", { action: "status" });
    const response = await Promise.race([
      held.promise,
      switching.then(() => {
        throw new Error("Default trust did not allow project B to start");
      }),
    ]);
    activeExecutionCwd = projectA;
    const returning = mcpTool.execute("return-to-a", { action: "status" });
    await nextTick();
    response.end();
    await switching;
    expect(textBlocks(await returning)).toContain("proj-a");
    activeExecutionCwd = projectB;
    trust.set(projectB, false);
    expect(textBlocks(await mcpTool.execute("revoked", { action: "status" }))).not.toContain(
      "proj-b",
    );
    trust.set(projectB, true);
    const midTurnCallB = await mcpTool.execute("mid-turn-call-b", {
      action: "call",
      server: "proj-b",
      tool: "pwd",
      args: {},
    });
    const midTurnText = textBlocks(midTurnCallB);
    expect(midTurnCallB.isError, midTurnText).not.toBe(true);
    expect(midTurnText).toContain(`proj-b:${projectB}`);
    expect(session.getCallableToolNames()).not.toContain("mcp__proj_a__pwd");

    const directTool = session.agent.state.tools.find(
      (candidate) => candidate.name === "mcp__proj_b__pwd",
    );
    assert.ok(directTool);
    await rm(projectB, { recursive: true });
    await expect
      .soft(directTool.execute("missing-cwd-direct", {}))
      .rejects.toThrow(missingCwdMessage);
    await expect
      .soft(mcpTool.execute("missing-cwd-gateway", { action: "status" }))
      .rejects.toThrow(missingCwdMessage);
    await expect.soft(session.prompt("/mcp doctor")).rejects.toThrow(missingCwdMessage);
    await expect.soft(session.prompt("/mcp-auth proj-b")).rejects.toThrow(missingCwdMessage);
    await expect(
      session.extensionRunner.emit({ type: "mcp_servers_change", servers: [] }),
    ).rejects.toThrow(missingCwdMessage);

    assert.ok(ownerApi);
    const initialApi = ownerApi;
    const initOwner = createMcpRuntimeOwner();
    cleanups.push(() => initOwner.stop());
    expect
      .soft(() =>
        createInitialState(initialApi, session.extensionRunner.createContext(), initOwner, {}),
      )
      .toThrow(missingCwdMessage);
  }, 20_000);
});
