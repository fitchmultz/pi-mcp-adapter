import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createMcpAdapter } from "../../index.ts";
import { computeServerHash } from "../../metadata-cache.ts";

async function startInitAbortFixture(options: { pendingDirectToolStartup?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-init-abort-"));
  const agentDir = join(root, "agent");
  await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("MCP_DIRECT_TOOLS", undefined);

  const pending: Promise<unknown>[] = [];
  const calls: string[] = [];
  let discoveries = 0;
  let discoverySignal: AbortSignal | undefined;
  let pendingBinding: Promise<void> | undefined;
  const held = Promise.withResolvers<undefined>();
  const discovering = Promise.withResolvers<undefined>();

  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object" as const } }];
  const server = new McpServer(
    { name: "init-abort", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.server.setRequestHandler("tools/list", async (_request, ctx) => {
    discoveries += 1;
    discoverySignal = ctx.mcpReq.signal;
    discovering.resolve(undefined);
    await held.promise;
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

  const { session } = await createAgentSession({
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
  });

  onTestFinished(async () => {
    held.resolve(undefined);
    await Promise.allSettled(pending);
    await pendingBinding?.catch(() => undefined);
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(() => session.dispose());
    await server.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const binding = session.bindExtensions({
    mode: "print",
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  await discovering.promise;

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

  function call(name: string, signal?: AbortSignal) {
    const tool = session.agent.state.tools.find((entry) => entry.name === name);
    expect(tool).toBeDefined();
    if (tool === undefined) {
      throw new Error(`${name} was not registered`);
    }
    const args = name === "mcp" ? { action: "call", tool: "mcp__demo__echo", args: {} } : {};
    const result = tool.execute("init-abort", args, signal);
    pending.push(result);
    return result;
  }

  return {
    call,
    calls,
    release: () => held.resolve(undefined),
    getDiscoveries: () => discoveries,
    getDiscoverySignal: () => discoverySignal,
  };
}

describe.each(["mcp", "mcp__demo__echo"])("native registered %s initialization", (name) => {
  it.each(["before", "during"])(
    "honors cancellation %s the wait without cancelling shared startup",
    async (timing) => {
      const fixture = await startInitAbortFixture();
      const controller = new AbortController();
      const reason = new Error("caller cancelled");
      if (timing === "before") {
        controller.abort(reason);
      }
      let outcome: unknown;
      const cancelled = fixture.call(name, controller.signal).then(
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
      const sibling = fixture.call(name).then((value) => {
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
      expect(fixture.getDiscoverySignal()?.aborted).toBe(false);
      expect(fixture.calls).toEqual([]);
      expect(fixture.getDiscoveries()).toBe(1);

      fixture.release();
      const result = await sibling;
      expect(result.isError).not.toBe(true);
      expect(result.details).not.toHaveProperty("error");
      expect(JSON.stringify(result.content)).toContain("still connected");
      expect(fixture.calls).toEqual(["echo"]);
      expect(fixture.getDiscoveries()).toBe(1);
    },
  );
});

it("keeps the gateway 30-second initialization timeout", async () => {
  const fixture = await startInitAbortFixture({ pendingDirectToolStartup: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const waiting = fixture.call("mcp").then((result) => {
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
  expect(fixture.getDiscoverySignal()?.aborted).toBe(false);
  expect(fixture.calls).toEqual([]);
}, 10_000);
