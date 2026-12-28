import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { computeServerHash } from "../../metadata-cache.ts";
import { MCP_SERVERS_SECTION } from "../../mcp-servers-prompt.ts";
import type { McpConfig, ServerCacheEntry } from "../../types.ts";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const idleProbeSchema = z.object({
  loadedDist: z.array(z.string()),
  loadedDeferredModules: z.array(z.string()),
  cacheDiskAccesses: z.array(z.string()),
  activeTools: z.array(z.string()),
  callableTools: z.array(z.string()),
  mcpServersSection: z.string(),
  errors: z.array(z.string()),
});

async function createPrintWorkspace(options?: {
  directTools?: true | string[] | false;
  lifecycle?: "lazy" | "eager" | "keep-alive";
  freezeDirectTools?: boolean;
  toolExposure?: Record<string, "direct" | "deferred" | "codemode" | "hidden">;
}) {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-print-hydrate-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const adapterDir = join(agentDir, "fitch-mcp-adapter");
  const projectDir = join(root, "project");
  await Promise.all([mkdir(adapterDir, { recursive: true }), mkdir(projectDir)]);

  const fixtureScript = resolve("__tests__/fixtures/output-server.mjs");
  const demoDef = {
    command: process.execPath,
    args: [fixtureScript],
    lifecycle: options?.lifecycle ?? ("lazy" as const),
    description: "Demo print server",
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
        tools: [
          {
            name: "echo",
            description: "Echo a message back",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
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
  return { root, agentDir, projectDir, configPath, cachePath };
}

async function openPrintSession(workspace: Awaited<ReturnType<typeof createPrintWorkspace>>) {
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
    additionalExtensionPaths: [resolve("index.ts")],
    extensionFactories: [createToolSearchExtension(), createCodemodeExtension({ models: false })],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(workspace.agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const { session } = await createAgentSession({
    cwd: workspace.projectDir,
    agentDir: workspace.agentDir,
    resourceLoader,
    sessionManager: SessionManager.inMemory(workspace.projectDir),
    settingsManager,
    modelRuntime,
    noTools: "builtin",
  });
  session.extensionRunner.setFlagValue("mcp-config", workspace.configPath);
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
  await nextTurn();
  return {
    session,
    errors,
    dispose: async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(() => session.dispose());
    },
  };
}

describe("print-mode on-demand catalog hydration", () => {
  it("defers metadata-cache, host-live-toggle, disk cache reads, cached tool registration, and warmup on idle print startup", async () => {
    const workspace = await createPrintWorkspace({ freezeDirectTools: true });
    const distEntry = resolve("dist/index.js");
    const distMarker = `${pathToFileURL(resolve("dist")).href.replace(/\/+$/, "")}/`;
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
      const origReadFileSync = fs.readFileSync;
      fs.readFileSync = (path, ...rest) => {
        trackCache("readFileSync", path);
        return origReadFileSync(path, ...rest);
      };
      const origStatSync = fs.statSync;
      fs.statSync = (path, ...rest) => {
        trackCache("statSync", path);
        return origStatSync(path, ...rest);
      };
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
      const loader = new sdk.DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        noThemes: true,
        additionalExtensionPaths: [${JSON.stringify(distEntry)}],
        extensionFactories: [
          sdk.createToolSearchExtension(),
          sdk.createCodemodeExtension({ models: false }),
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

      const distMarker = ${JSON.stringify(distMarker)};
      const loadedDist = [...loaded]
        .filter((url) => url.includes(distMarker))
        .map((url) => url.slice(url.indexOf(distMarker) + distMarker.length))
        .sort();
      const deferredEntrypoints = new Set([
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
  }, 30_000);

  it("hydrates on Turn-1 tool_search even with freezeDirectTools enabled", async () => {
    const workspace = await createPrintWorkspace({ freezeDirectTools: true });
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = workspace.agentDir;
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
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
      await h.dispose();
    }
  }, 20_000);

  it("hydrates on Turn-1 codemode api() and nested tool execution", async () => {
    const workspace = await createPrintWorkspace({
      freezeDirectTools: true,
      toolExposure: { "*": "codemode" },
    });
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = workspace.agentDir;
    const h = await openPrintSession(workspace);
    try {
      expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
      expect(h.session.getActiveToolNames().sort()).toEqual(["codemode", "mcp", "tool_search"]);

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
      expect(h.errors).toEqual([]);
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
      await h.dispose();
    }
  }, 20_000);

  it("hydrates on Turn-1 mcp gateway execution", async () => {
    const workspace = await createPrintWorkspace();
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = workspace.agentDir;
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
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
      await h.dispose();
    }
  }, 20_000);

  it("still hydrates eagerly in print mode when directTools or startsAtBoot is configured", async () => {
    for (const options of [{ directTools: ["echo"] }, { lifecycle: "eager" as const }]) {
      const workspace = await createPrintWorkspace(options);
      const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = workspace.agentDir;
      const h = await openPrintSession(workspace);
      try {
        expect(h.session.getCallableToolNames()).toContain("mcp__demo__echo");
        expect(h.session.getActiveToolNames().includes("mcp__demo__echo")).toBe(
          options.directTools !== undefined,
        );
        expect(h.errors).toEqual([]);
      } finally {
        if (prevAgentDir === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = prevAgentDir;
        }
        await h.dispose();
      }
    }
  }, 25_000);
});
