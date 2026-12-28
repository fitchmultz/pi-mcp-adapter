import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import adapter from "../../index.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import { MCP_SERVERS_SECTION } from "../../mcp-servers-prompt.ts";
import type { McpConfig, ServerCacheEntry } from "../../types.ts";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const fixtureModel: Model<"openai-completions"> = {
  id: "fixture",
  name: "fixture",
  api: "openai-completions",
  provider: "fixture",
  baseUrl: "http://127.0.0.1:1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const idleProbeSchema = z.object({
  loadedDist: z.array(z.string()),
  loadedDeferredModules: z.array(z.string()),
  cacheDiskAccesses: z.array(z.string()),
  activeTools: z.array(z.string()),
  callableTools: z.array(z.string()),
  mcpServersSection: z.string(),
  inputResults: z.array(z.string()),
  errors: z.array(z.string()),
});

async function createPrintWorkspace(options?: {
  toolPrefix?: "none";
  demoted?: boolean;
  directTools?: true | string[] | false;
  lifecycle?: "lazy" | "eager" | "keep-alive";
  freezeDirectTools?: boolean;
  toolExposure?: Record<string, "direct" | "deferred" | "codemode" | "hidden">;
  prompts?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-print-hydrate-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const adapterDir = join(agentDir, "fitch-mcp-adapter");
  const projectDir = join(root, "project");
  await Promise.all([mkdir(adapterDir, { recursive: true }), mkdir(projectDir)]);

  const fixtureScript = resolve(
    options?.prompts === true
      ? "__tests__/fixtures/prompts-server.mjs"
      : "__tests__/fixtures/output-server.mjs",
  );
  const demoDef = {
    command: process.execPath,
    args: [fixtureScript],
    lifecycle: options?.lifecycle ?? ("lazy" as const),
    description: "Demo print server",
    ...(options?.toolPrefix !== undefined ? { toolPrefix: options.toolPrefix } : {}),
    ...(options?.directTools !== undefined ? { directTools: options.directTools } : {}),
    ...(options?.toolExposure !== undefined ? { toolExposure: options.toolExposure } : {}),
  };
  const config: McpConfig = {
    mcpServers: { demo: demoDef },
    settings: {
      sampling: false,
      elicitation: false,
      ...(options?.freezeDirectTools === true ? { freezeDirectTools: true } : {}),
    },
  };
  const cache: { version: number; servers: Record<string, ServerCacheEntry> } = {
    version: 2,
    servers: {
      demo: {
        configHash: computeServerHash(demoDef, projectDir),
        cachedAt: Date.now(),
        tools:
          options?.prompts === true
            ? [{ name: "noop", inputSchema: { type: "object", properties: {} } }]
            : [
                { name: "lookup", inputSchema: { type: "object", properties: {} } },
                {
                  name: "echo",
                  description: "Echo a message back",
                  inputSchema: {
                    type: "object",
                    properties: {
                      text: { type: "string" },
                      ...(options?.demoted === true ? { $invalid: { type: "string" } } : {}),
                    },
                    required: ["text"],
                  },
                },
              ],
        ...(options?.prompts === true
          ? {
              prompts: [
                {
                  name: "brief",
                  description: "Daily brief on a topic",
                  arguments: [
                    { name: "topic", description: "Topic to summarize", required: true },
                    { name: "date", description: "Optional ISO date", required: false },
                  ],
                },
              ],
            }
          : {}),
        resources: [],
      },
    },
  };
  const configPath = join(adapterDir, "mcp.json");
  const cachePath = join(adapterDir, "mcp-cache.json");
  await Promise.all([
    writeFile(configPath, JSON.stringify(config)),
    writeFile(cachePath, JSON.stringify(cache)),
  ]);
  return { root, agentDir, projectDir, configPath, config };
}

async function openPrintSession(
  workspace: Awaited<ReturnType<typeof createPrintWorkspace>>,
  options?: {
    readonly fixtureModel?: boolean;
    readonly slowInputMs?: number;
    readonly handledInputLog?: string[];
  },
) {
  vi.stubEnv("PI_CODING_AGENT_DIR", workspace.agentDir);
  vi.stubEnv("HOME", workspace.root);
  const slowInputMs = options?.slowInputMs;
  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace.projectDir,
    agentDir: workspace.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    extensionFactories: [
      createToolSearchExtension(),
      createCodemodeExtension({ models: false }),
      (pi) => {
        api = pi;
        adapter(pi);
      },
      ...(slowInputMs === undefined
        ? []
        : [
            (pi: ExtensionAPI) => {
              pi.on("input", async () => {
                await delay(slowInputMs);
              });
            },
          ]),
      ...(options?.handledInputLog === undefined
        ? []
        : [
            (pi: ExtensionAPI) => {
              pi.on("input", (event) => {
                options.handledInputLog?.push(event.text);
                return { action: "handled" as const };
              });
            },
          ]),
    ],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(workspace.agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  if (options?.fixtureModel === true) {
    modelRuntime.registerProvider(fixtureModel.provider, {
      baseUrl: fixtureModel.baseUrl,
      api: fixtureModel.api,
      apiKey: "fixture",
      models: [fixtureModel],
    });
  }
  const { session } = await createAgentSession({
    cwd: workspace.projectDir,
    agentDir: workspace.agentDir,
    resourceLoader,
    sessionManager: SessionManager.inMemory(workspace.projectDir),
    settingsManager,
    modelRuntime,
    ...(options?.fixtureModel === true ? { model: fixtureModel } : {}),
    noTools: "builtin",
  });
  session.extensionRunner.setFlagValue("mcp-config", workspace.configPath);
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
  if (options?.fixtureModel === true) {
    session.agent.streamFunction = () => {
      const message: AssistantMessage = {
        role: "assistant",
        api: fixtureModel.api,
        provider: fixtureModel.provider,
        model: fixtureModel.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: "fixture response" }],
        stopReason: "stop",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = createAssistantMessageEventStream();
      setTimeout(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      }, 50);
      return stream;
    };
  }
  await nextTurn();
  assert.ok(api);
  return {
    api,
    section: async () =>
      (
        await session.extensionRunner.emitBeforeAgentStart(
          { messageType: "user", prompt: "hello" },
          { cwd: workspace.projectDir },
        )
      ).systemPromptOptions.sections[MCP_SERVERS_SECTION],
    session,
    errors,
    dispose: async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(() => session.dispose());
    },
  };
}

describe("print-mode on-demand catalog hydration", () => {
  it.each(["index.ts", "dist/index.js"])(
    "keeps the catalog cold on untrusted idle print startup via %s",
    async (entry) => {
      const workspace = await createPrintWorkspace({ freezeDirectTools: true });
      const entryUrl = pathToFileURL(resolve(entry)).href;
      const source = entry === "index.ts";
      const distMarker = pathToFileURL(resolve(source ? "." : "dist")).href + "/";
      const probeScript = `
      import fs from "node:fs";
      import { registerHooks, syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      import { setImmediate as nextTurn } from "node:timers/promises";

      const loaded = new Set();
      registerHooks({
        load(url, context, next) {
          const result = next(url, context);
          loaded.add(url);
          return result;
        },
      });

      const cacheDiskAccesses = [];
      const trackCache = (op, path) => {
        if (String(path).endsWith("mcp-cache.json")) {
          cacheDiskAccesses.push(op + ":" + String(path));
        }
      };
      for (const op of ["existsSync", "realpathSync", "readFileSync", "statSync"]) {
        const original = fs[op];
        fs[op] = Object.assign((path, ...rest) => {
          trackCache(op, path);
          return original(path, ...rest);
        }, original);
      }
      const origReadFile = fs.promises.readFile;
      fs.promises.readFile = (path, ...rest) => {
        trackCache("promises.readFile", path);
        return origReadFile(path, ...rest);
      };
      syncBuiltinESMExports();

      const sdk = await import("@earendil-works/pi-coding-agent");
      const agentDir = process.env.PI_CODING_AGENT_DIR;
      const projectDir = process.env.PRINT_PROJECT_DIR;
      const configPath = process.env.PRINT_CONFIG_PATH;
      const settingsManager = sdk.SettingsManager.inMemory();
      settingsManager.setProjectTrusted(false);
      const source = ${source};
      const loader = new sdk.DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        noThemes: true,
        additionalExtensionPaths: source ? [] : [${JSON.stringify(resolve(entry))}],
        extensionFactories: [
          sdk.createToolSearchExtension(),
          sdk.createCodemodeExtension({ models: false }),
          ...(source ? [(await import(${JSON.stringify(entryUrl)})).default] : []),
        ],
      });
      await loader.reload();
      const modelRuntime = await sdk.ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: null,
        allowModelNetwork: false,
      });
      const { session } = await sdk.createAgentSession({
        cwd: projectDir,
        agentDir,
        resourceLoader: loader,
        sessionManager: sdk.SessionManager.inMemory(projectDir),
        settingsManager,
        modelRuntime,
        noTools: "builtin",
      });
      session.extensionRunner.setFlagValue("mcp-config", configPath);
      const errors = [];
      await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
      await nextTurn();
      const before = await session.extensionRunner.emitBeforeAgentStart(
        { messageType: "user", prompt: "hello" },
        { cwd: projectDir },
      );
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 80));
      const ordinaryInput = await session.extensionRunner.emitInput(
        "ordinary print prose /mcp__demo__brief",
        undefined,
        "interactive",
        undefined,
      );
      const unrelatedSlash = await session.extensionRunner.emitInput(
        "/not-an-mcp-command topic",
        undefined,
        "interactive",
        undefined,
      );

      const distMarker = ${JSON.stringify(distMarker)};
      const loadedDist = [...loaded]
        .filter((url) => url.startsWith(distMarker) && !url.includes("/node_modules/"))
        .map((url) => url.slice(distMarker.length).replace(/\\.ts$/, ".js"))
        .sort();
      const deferredEntrypoints = new Set([
        "metadata-cache.js",
        "host-live-toggle.js",
        "host-reconcile.js",
        "commands.js",
        "host-gateway.js",
        "prompt-tools.js",
        "prompts.js",
        "init-catalog.js",
        "mcp-skills-store.js",
        "mcp-skills-reload.js",
        "host-state-cleanup.js",
      ]);

      const report = {
        loadedDist,
        loadedDeferredModules: loadedDist.filter((file) => deferredEntrypoints.has(file)),
        cacheDiskAccesses,
        activeTools: session.getActiveToolNames().sort(),
        callableTools: session.getCallableToolNames().sort(),
        mcpServersSection: before.systemPromptOptions.sections[${JSON.stringify(MCP_SERVERS_SECTION)}] ?? "",
        inputResults: [ordinaryInput.action, unrelatedSlash.action],
        errors,
      };
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(() => session.dispose());
      console.log(JSON.stringify(report));
    `;

      const { stdout } = await execFileAsync(
        process.execPath,
        ["--input-type=module", "-e", probeScript],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            HOME: workspace.root,
            PI_CODING_AGENT_DIR: workspace.agentDir,
            PRINT_PROJECT_DIR: workspace.projectDir,
            PRINT_CONFIG_PATH: workspace.configPath,
          },
          timeout: 30_000,
        },
      );
      const report = idleProbeSchema.parse(JSON.parse(stdout.trim().split("\n").pop() ?? "{}"));
      expect(report.errors).toEqual([]);
      expect(report.loadedDist).toContain("index.js");
      expect(report.loadedDeferredModules).toEqual([]);
      expect(report.cacheDiskAccesses).toEqual([]);
      expect(report.callableTools).not.toContain("mcp__demo__echo");
      expect(report.activeTools).toEqual(["mcp", "tool_search"]);
      expect(report.mcpServersSection).toContain("- demo: Demo print server");
      expect(report.inputResults).toEqual(["continue", "continue"]);
    },
    30_000,
  );

  it.each(["codemode", "hidden"] as const)(
    "activates search for a deferred exception to %s without rescanning on later turns",
    async (exposure) => {
      const workspace = await createPrintWorkspace({
        toolExposure: { "*": exposure, lookup: "deferred" },
      });
      const h = await openPrintSession(workspace);
      try {
        expect(h.session.getActiveToolNames()).toContain("tool_search");
        expect(h.session.getActiveToolNames().includes("codemode")).toBe(exposure === "codemode");
        const scan = vi.spyOn(h.api, "getAllTools");
        await h.section();
        await h.section();
        expect(scan).not.toHaveBeenCalled();
        await h.session.extensionRunner.emitToolCall({
          type: "tool_call",
          toolCallId: "lookup",
          toolName: "tool_search",
          input: { query: "lookup" },
        });
        expect(
          h.session.getAllTools().find((tool) => tool.name === "mcp__demo__lookup")?.exposure,
        ).toBe("deferred");
        expect(h.errors).toEqual([]);
      } finally {
        await h.dispose();
      }
    },
  );

  it("activates codemode when hydration reveals a schema that cannot be declared", async () => {
    const h = await openPrintSession(await createPrintWorkspace({ demoted: true }));
    try {
      expect(h.session.getActiveToolNames()).not.toContain("codemode");
      await h.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "search",
        toolName: "tool_search",
        input: { query: "echo" },
      });
      expect(
        h.session.getAllTools().find((tool) => tool.name === "mcp__demo__echo")?.exposure,
      ).toBe("codemode");
      expect(h.session.getActiveToolNames()).toContain("codemode");
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it.each(["session_tree", "session_start"] as const)(
    "restores an unprefixed tool before %s returns",
    async (event) => {
      const h = await openPrintSession(await createPrintWorkspace({ toolPrefix: "none" }));
      try {
        expect(h.session.getCallableToolNames()).not.toContain("echo");
        const manager = h.session.sessionManager;
        const oldLeafId = manager.getLeafId();
        const newLeafId = manager.appendMessage({
          role: "system",
          content: "",
          timestamp: Date.now(),
          toolsAdded: [{ name: "echo", description: "Saved tool", parameters: { type: "object" } }],
        });
        if (event === "session_start") {
          await h.session.extensionRunner.emit({ type: event, reason: "resume" });
        } else {
          await h.session.extensionRunner.emit({ type: event, oldLeafId, newLeafId });
        }
        expect(h.session.getCallableToolNames()).toContain("echo");
        expect(h.errors).toEqual([]);
      } finally {
        await h.dispose();
      }
    },
  );

  it("refreshes the deferred prompt and reconciles a removal during the first search", async () => {
    const workspace = await createPrintWorkspace({ freezeDirectTools: true });
    const h = await openPrintSession(workspace);
    try {
      const runner = h.session.extensionRunner;
      expect(await h.section()).toContain("- demo:");
      const { config } = workspace;
      await writeFile(
        workspace.configPath,
        JSON.stringify({
          ...config,
          mcpServers: {
            ...config.mcpServers,
            extra: { command: "unused", description: "New server" },
          },
        }),
      );
      await runner.emit({ type: "mcp_servers_change", servers: [] });
      expect(await h.section()).toContain("- extra: New server");
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
      const search = runner.emitToolCall({
        type: "tool_call",
        toolCallId: "first",
        toolName: "tool_search",
        input: { query: "echo" },
      });
      writeFileSync(workspace.configPath, JSON.stringify({ mcpServers: {} }));
      await Promise.all([search, runner.emit({ type: "mcp_servers_change", servers: [] })]);
      expect(
        h.session.getAllTools().find((tool) => tool.name === "mcp__demo__echo")?.exposure,
      ).toBe("hidden");
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
      expect(await h.section()).toBeUndefined();
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it("hydrates on Turn-1 tool_search even with freezeDirectTools enabled", async () => {
    const workspace = await createPrintWorkspace({ freezeDirectTools: true });
    const h = await openPrintSession(workspace);
    try {
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
      expect(h.session.getActiveToolNames()).toEqual(["mcp", "tool_search"]);

      await h.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "turn1-search",
        toolName: "tool_search",
        input: { query: "echo" },
      });
      const toolSearch = h.session.agent.state.tools.find((tool) => tool.name === "tool_search");
      assert.ok(toolSearch);
      const result = await toolSearch.execute("turn1-search", { query: "echo" });
      expect(result.details).toMatchObject({ loaded: ["mcp__demo__echo"] });
      expect(h.session.getActiveToolNames()).toContain("mcp__demo__echo");
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("hydrates on Turn-1 codemode api() and nested tool execution", async () => {
    const workspace = await createPrintWorkspace({
      freezeDirectTools: true,
      toolExposure: { "*": "codemode" },
    });
    const h = await openPrintSession(workspace);
    try {
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
      expect(h.session.getActiveToolNames().sort()).toEqual(["codemode", "mcp"]);
      const section = await h.section();
      expect(section).toContain("- demo: Demo print server");
      await h.session.extensionRunner.emit({ type: "mcp_servers_change", servers: [] });

      const code = `
        const docs = await api("mcp_demo");
        const out = await tools.mcp__demo__echo({ text: "hello-turn1" });
        return { docs, out };
      `;
      await h.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "turn1-codemode",
        toolName: "codemode",
        input: { code },
      });
      const codemode = h.session.agent.state.tools.find((tool) => tool.name === "codemode");
      assert.ok(codemode);
      h.session.agent.state.messages.push({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "turn1-codemode",
            name: "codemode",
            arguments: { code },
          },
        ],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-test",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      });
      const result = await codemode.execute("turn1-codemode", { code });
      const text = result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      expect(text).toContain("mcp__demo__echo");
      expect(text).toContain("hello-turn1");
      expect(await h.section()).toBe(section);
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("hydrates on Turn-1 mcp gateway execution", async () => {
    const workspace = await createPrintWorkspace();
    const h = await openPrintSession(workspace);
    try {
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
      const gateway = h.session.agent.state.tools.find((tool) => tool.name === "mcp");
      assert.ok(gateway);
      const status = await gateway.execute("turn1-gateway", { action: "status" });
      expect(status.details).not.toHaveProperty("error");
      expect(h.session.getCallableToolNames()).toContain("mcp__demo__echo");
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("executes a cached lazy MCP prompt command on first print input", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    try {
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      await h.session.prompt("/mcp__demo__brief mcp");
      expect(h.session.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "fixture response" }],
      });
      expect(h.session.messages).toContainEqual(
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: "Give me the brief on mcp for today." }],
        }),
      );
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("executes a known MCP prompt immediately after an unknown MCP prompt hydrates in print mode", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    try {
      await h.session.prompt("/mcp__demo__unknown x");
      expect(h.session.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "fixture response" }],
      });

      const assistantCountBefore = h.session.messages.filter(
        (message) => message.role === "assistant",
      ).length;
      await h.session.prompt("/mcp__demo__brief second");
      const assistantMessages = h.session.messages.filter(
        (message) => message.role === "assistant",
      );
      expect(assistantMessages).toHaveLength(assistantCountBefore + 1);
      expect(assistantMessages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "fixture response" }],
      });
      expect(h.session.messages).toContainEqual(
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: "Give me the brief on second for today." }],
        }),
      );
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("transforms MCP prompts in an eager print session without registering slash commands", async () => {
    const workspace = await createPrintWorkspace({ prompts: true, lifecycle: "eager" });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    try {
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      await h.session.prompt("/mcp__demo__brief mcp", {
        images: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
      });
      const user = h.session.messages.at(-2);
      assert.ok(user !== undefined && user.role === "user" && Array.isArray(user.content));
      expect(
        user.content.some(
          (block) => block.type === "text" && block.text === "Give me the brief on mcp for today.",
        ),
      ).toBe(true);
      expect(
        user.content.some((block) => block.type === "image" && block.mimeType === "image/png"),
      ).toBe(true);
      expect(h.session.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "fixture response" }],
      });
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("waits for the full assistant turn when another input handler yields", async () => {
    const workspace = await createPrintWorkspace({ prompts: true, lifecycle: "eager" });
    const h = await openPrintSession(workspace, { fixtureModel: true, slowInputMs: 50 });
    try {
      await h.session.prompt("/mcp__demo__brief mcp");
      expect(h.session.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "fixture response" }],
      });
      expect(h.session.messages).toContainEqual(
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: "Give me the brief on mcp for today." }],
        }),
      );
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("completes cleanly when another input handler handles an eager print prompt", async () => {
    const handledInputs: string[] = [];
    const workspace = await createPrintWorkspace({ prompts: true, lifecycle: "eager" });
    const h = await openPrintSession(workspace, {
      fixtureModel: true,
      handledInputLog: handledInputs,
    });
    try {
      await h.session.prompt("/mcp__demo__brief mcp");
      expect(handledInputs).toEqual(["Give me the brief on mcp for today."]);
      expect(h.session.messages).toEqual([]);
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("returns handled when the print session restarts during prompts/get", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const marker = join(workspace.root, "prompts-get-started");
    const release = join(workspace.root, "prompts-get-release");
    vi.stubEnv("MCP_TEST_PROMPTS_HOLD_MARKER", marker);
    vi.stubEnv("MCP_TEST_PROMPTS_HOLD_RELEASE", release);
    const h = await openPrintSession(workspace, { fixtureModel: true });
    const writeError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const prompt = h.session.prompt("/mcp__demo__brief wait");
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
      const restart = h.session.extensionRunner.emit({ type: "session_start", reason: "startup" });
      writeFileSync(release, "release");
      await Promise.all([prompt, restart]);
      expect(h.session.messages.filter((message) => message.role === "user")).toEqual([]);
      expect(h.session.messages.filter((message) => message.role === "assistant")).toEqual([]);
      expect(writeError).not.toHaveBeenCalled();
      expect(h.errors).toEqual([]);
    } finally {
      writeFileSync(release, "release");
      writeError.mockRestore();
      await h.dispose();
    }
  }, 20_000);

  it("handles a recognized MCP prompt with missing required args without sending raw text", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    const writeError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await h.session.prompt("/mcp__demo__brief");
      expect(h.session.messages).toEqual([]);
      expect(writeError).toHaveBeenCalledWith(expect.stringContaining("Missing required argument"));
      expect(h.errors).toEqual([]);
    } finally {
      writeError.mockRestore();
      await h.dispose();
    }
  }, 20_000);

  it("preserves attached images when transforming a deferred MCP prompt", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    try {
      await h.session.prompt("/mcp__demo__brief mcp", {
        images: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
      });
      const user = h.session.messages.at(-2);
      assert.ok(user !== undefined && user.role === "user" && Array.isArray(user.content));
      expect(
        user.content.some(
          (block) => block.type === "text" && block.text === "Give me the brief on mcp for today.",
        ),
      ).toBe(true);
      expect(
        user.content.some((block) => block.type === "image" && block.mimeType === "image/png"),
      ).toBe(true);
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("surfaces a recognized MCP prompt server failure in print mode without sending raw text", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    const writeError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await h.session.prompt("/mcp__demo__brief server-error");
      expect(h.session.messages).toEqual([]);
      expect(writeError).toHaveBeenCalledWith(
        expect.stringContaining("Prompt backend unavailable"),
      );
      expect(h.errors).toEqual([]);
    } finally {
      writeError.mockRestore();
      await h.dispose();
    }
  }, 20_000);

  it("leaves ordinary print prose and unrelated slash commands for the model", async () => {
    const workspace = await createPrintWorkspace({ prompts: true });
    const h = await openPrintSession(workspace, { fixtureModel: true });
    try {
      for (const prompt of ["ordinary prose /mcp__demo__brief", "/not-an-mcp-command topic"]) {
        await h.session.prompt(prompt);
        expect(h.session.messages.at(-2)).toMatchObject({
          role: "user",
          content: [{ type: "text", text: prompt }],
        });
        expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
          false,
        );
        expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__noop");
      }
      await h.session.prompt("/mcp__demo__brief mcp", { source: "extension" });
      expect(h.session.messages.at(-2)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "/mcp__demo__brief mcp" }],
      });
      expect(h.api.getCommands().some((command) => command.name === "mcp__demo__brief")).toBe(
        false,
      );
      expect(h.errors).toEqual([]);
    } finally {
      await h.dispose();
    }
  }, 20_000);

  it("still hydrates eagerly in print mode when directTools or startsAtBoot is configured", async () => {
    for (const options of [{ directTools: ["echo"] }, { lifecycle: "eager" as const }]) {
      const workspace = await createPrintWorkspace(options);
      const h = await openPrintSession(workspace);
      try {
        expect(h.session.getCallableToolNames()).toContain("mcp__demo__echo");
        expect(h.session.getActiveToolNames().includes("mcp__demo__echo")).toBe(
          options.directTools !== undefined,
        );
        expect(h.errors).toEqual([]);
      } finally {
        await h.dispose();
      }
    }
  }, 25_000);
});
