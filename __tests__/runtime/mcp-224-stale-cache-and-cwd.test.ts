import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import { setImmediate as nextTick } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type JsonObject,
  type Model,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  ProjectTrustStore,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { RESOLVE_EXECUTION_CWD_EVENT } from "../../host-contract.ts";
import type { McpAdapterOptions } from "../../host-types.ts";
import { createMcpAdapter } from "../../index.ts";
import { createInitialState } from "../../init-state.ts";
import { CACHE_MAX_AGE_MS } from "../../metadata-cache-constants.ts";
import { computeServerHash, isServerCacheValid } from "../../metadata-cache.ts";
import { createMcpRuntimeOwner } from "../../runtime-owner.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
  onTestFinished(() => closeHttpServer(server));
  return { url: `http://127.0.0.1:${port}/mcp`, connects: () => count };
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
        ...(options?.beforeExecute ? { beforeExecute: options.beforeExecute } : {}),
        ...(options?.transformConfig ? { transformConfig: options.transformConfig } : {}),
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
  onTestFinished(async () => {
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

describe("stale cache discoverability and active execution cwd", () => {
  it("keeps stale tools deferred until discovery, then activates configured pins even with freezing enabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-224-stale-cache-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentDir = join(root, "agent");
    const adapterDir = join(agentDir, "fitch-mcp-adapter");
    await mkdir(adapterDir, { recursive: true });
    vi.stubEnv("HOME", root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);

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
        mcpServers: { tars: tarsDef, "slack-workos-dev": slackDevDef },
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

  it("honors the directory owner's errors, target project trust, and one cwd snapshot per invocation", async () => {
    const rawRoot = await mkdtemp(join(tmpdir(), "mcp-224-exec-cwd-"));
    const root = await realpath(rawRoot);
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentDir = join(root, "agent");
    const launchDir = join(root, "launch");
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    const sdkDir = join(root, "sdk-agent");
    await Promise.all([
      mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true }),
      mkdir(launchDir, { recursive: true }),
      mkdir(projectA, { recursive: true }),
      mkdir(projectB, { recursive: true }),
      mkdir(sdkDir, { recursive: true }),
    ]);
    vi.stubEnv("HOME", root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);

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
    onTestFinished(() => closeHttpServer(barrier));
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
    onTestFinished(() => initOwner.stop());
    expect
      .soft(() =>
        createInitialState(initialApi, session.extensionRunner.createContext(), initOwner, {}),
      )
      .toThrow(missingCwdMessage);
  }, 20_000);
});
