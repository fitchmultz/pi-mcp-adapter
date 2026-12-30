import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpAdapter } from "../../index.ts";
import { computeServerHash } from "../../metadata-cache.ts";

let root: string;
let session: AgentSession | undefined;
let server: McpServer | undefined;
let release: (() => void) | undefined;
let discoverySignal: AbortSignal;
let pending: Promise<unknown>[] = [];
let calls: string[] = [];
let discoveries: number;
let pendingBinding: Promise<void> | undefined;
const originalDirectTools = process.env["MCP_DIRECT_TOOLS"];

async function start(options: { pendingDirectToolStartup?: boolean } = {}) {
  root = await mkdtemp(join(tmpdir(), "pi-mcp-init-abort-"));
  const agentDir = join(root, "agent");
  await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  delete process.env["MCP_DIRECT_TOOLS"];
  pending = [];
  calls = [];
  discoveries = 0;
  pendingBinding = undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const discovering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object" as const } }];
  server = new McpServer({ name: "init-abort", version: "1" }, { capabilities: { tools: {} } });
  server.server.setRequestHandler("tools/list", async (_request, ctx) => {
    discoveries++;
    discoverySignal = ctx.mcpReq.signal;
    entered();
    await held;
    return { tools };
  });
  server.server.setRequestHandler("tools/call", (request) => {
    calls.push(request.params.name);
    return { content: [{ type: "text", text: "still connected" }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    enableJsonResponse: true,
  });
  await server.connect(transport);
  // Exercise both native HTTP transports without opening a network listener.
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const request = new Request(input, init);
      if (request.url !== "https://unused.invalid/mcp") {
        throw new Error(`Unexpected network request: ${request.url}`);
      }
      return transport.handleRequest(request);
    }),
  );
  const definition = {
    url: "https://unused.invalid/mcp",
    auth: false as const,
    lifecycle: "eager" as const,
    directTools: true,
  };
  await writeFile(
    join(agentDir, "fitch-mcp-adapter", "mcp-cache.json"),
    JSON.stringify({
      version: 2,
      servers:
        options.pendingDirectToolStartup === true
          ? {}
          : {
              demo: {
                configHash: computeServerHash(definition),
                tools,
                resources: [],
                cachedAt: Date.now(),
              },
            },
    }),
  );
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      createMcpAdapter({
        config: {
          mcpServers: { demo: definition },
          settings: { sampling: false, elicitation: false },
        },
      }),
    ],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  ({ session } = await createAgentSession({
    cwd: root,
    agentDir,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(root),
    modelRuntime: await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    }),
    noTools: "builtin",
  }));
  const binding = session.bindExtensions({
    mode: "print",
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  await discovering;
  let startedTool: boolean;
  if (options.pendingDirectToolStartup === true) {
    pendingBinding = binding;
    startedTool = session.agent.state.tools.some((tool) => tool.name === "mcp");
  } else {
    await binding;
    startedTool = session.getActiveToolNames().includes("mcp");
  }
  expect(startedTool).toBe(true);
  expect(calls).toEqual([]);
  expect(discoveries).toBe(1);
}

afterEach(async () => {
  release?.();
  await Promise.allSettled(pending);
  await pendingBinding?.catch(() => undefined);
  pendingBinding = undefined;
  await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  await Promise.try(() => session?.dispose());
  await server?.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (originalDirectTools === undefined) {
    delete process.env["MCP_DIRECT_TOOLS"];
  } else {
    process.env["MCP_DIRECT_TOOLS"] = originalDirectTools;
  }
  await rm(root, { recursive: true, force: true });
});

function call(name: string, signal?: AbortSignal) {
  const tool = session?.agent.state.tools.find((entry) => entry.name === name);
  expect(tool).toBeDefined();
  if (tool === undefined) {
    throw new Error(`${name} was not registered`);
  }
  const args = name === "mcp" ? { action: "call", tool: "mcp__demo__echo", args: {} } : {};
  const result = tool.execute("init-abort", args, signal);
  pending.push(result);
  return result;
}

describe.each(["mcp", "mcp__demo__echo"])("native registered %s initialization", (name) => {
  it.each(["before", "during"])(
    "honors cancellation %s the wait without cancelling shared startup",
    async (timing) => {
      await start();
      const controller = new AbortController();
      const reason = new Error("caller cancelled");
      if (timing === "before") {
        controller.abort(reason);
      }
      let outcome: unknown;
      const cancelled = call(name, controller.signal).then(
        (value) => {
          outcome = value;
          return value;
        },
        (error: unknown) => {
          outcome = error;
          return error;
        },
      );
      let siblingSettled = false;
      const sibling = call(name).then((value) => {
        siblingSettled = true;
        return value;
      });
      await setImmediate();
      expect(outcome).toBe(timing === "before" ? reason : undefined);
      if (timing === "during") {
        controller.abort(reason);
      }
      await expect.poll(() => outcome, { timeout: 500, interval: 10 }).toBe(reason);
      await cancelled;
      expect(siblingSettled).toBe(false);
      expect(discoverySignal.aborted).toBe(false);
      expect(calls).toEqual([]);
      expect(discoveries).toBe(1);

      release?.();
      const result = await sibling;
      expect(result.isError).not.toBe(true);
      expect(result.details).not.toHaveProperty("error");
      expect(JSON.stringify(result.content)).toContain("still connected");
      expect(calls).toEqual(["echo"]);
      expect(discoveries).toBe(1);
    },
  );
});

it("keeps the gateway 30-second initialization timeout", async () => {
  await start({ pendingDirectToolStartup: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const waiting = call("mcp").then((result) => {
    settled = true;
    return result;
  });
  for (const deadline = Date.now() + 4000; vi.getTimerCount() === 0;) {
    if (Date.now() >= deadline) {
      throw new Error("Gateway did not start waiting for initialization");
    }
    await setImmediate();
  }
  await vi.advanceTimersByTimeAsync(29_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const result = await waiting;
  expect(result.details).toMatchObject({ error: "init_timeout", timeoutMs: 30_000 });
  expect(result.isError).toBe(true);
  expect(discoverySignal.aborted).toBe(false);
  expect(calls).toEqual([]);
}, 10_000);
