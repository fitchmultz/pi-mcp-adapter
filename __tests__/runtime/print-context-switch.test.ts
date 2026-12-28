import { existsSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import adapter from "../../index.ts";
import { RESOLVE_EXECUTION_CWD_EVENT } from "../../host-contract.ts";
import { MCP_SERVERS_SECTION } from "../../mcp-servers-prompt.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import type { McpConfig, ServerEntry } from "../../types.ts";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function openPrintHost(options: {
  readonly root: string;
  readonly agentDir: string;
  readonly cwd: string;
  readonly configPath?: string;
  readonly initialCwd: string;
  readonly managerSetup?: (manager: SessionManager) => void;
}) {
  vi.stubEnv("PI_CODING_AGENT_DIR", options.agentDir);
  vi.stubEnv("HOME", options.root);
  let activeCwd = options.initialCwd;
  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.inMemory();
  settingsManager.setDefaultProjectTrust("always");
  settingsManager.setProjectTrusted(false);
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.events.on(RESOLVE_EXECUTION_CWD_EVENT, (payload: unknown) => {
          if (typeof payload === "object" && payload !== null) {
            Reflect.set(payload, "result", { cwd: activeCwd });
          }
        });
      },
      createToolSearchExtension(),
      createCodemodeExtension({ models: false }),
      (pi) => {
        api = pi;
        adapter(pi);
      },
    ],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(options.agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const manager = SessionManager.inMemory(options.cwd);
  options.managerSetup?.(manager);
  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    resourceLoader,
    sessionManager: manager,
    settingsManager,
    modelRuntime,
  });
  if (options.configPath !== undefined) {
    session.extensionRunner.setFlagValue("mcp-config", options.configPath);
  }
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
  await nextTurn();
  expect(api).toBeDefined();
  return {
    session,
    errors,
    setCwd: (cwd: string) => {
      activeCwd = cwd;
    },
    beforeAgentStart: async () =>
      session.extensionRunner.emitBeforeAgentStart(
        { messageType: "user", prompt: "hello" },
        { cwd: options.cwd },
      ),
    toolSearch: async () => {
      await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "search",
        toolName: "tool_search",
        input: { query: "echo" },
      });
    },
    dispose: async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(() => session.dispose());
    },
  };
}

interface PrintFixturePaths {
  readonly root: string;
  readonly agentDir: string;
  readonly adapterDir: string;
  readonly launchDir: string;
  readonly projectDir: string;
  readonly configPath: string;
  readonly cachePath: string;
}

async function openFrozenPrintHost(input: {
  readonly server: (paths: PrintFixturePaths) => ServerEntry;
  readonly extraServers?: McpConfig["mcpServers"];
  readonly cacheSymlinkIntoLaunchDir?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-print-switch-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const adapterDir = join(agentDir, "fitch-mcp-adapter");
  const launchDir = join(root, "launch");
  const projectDir = join(root, "project");
  await Promise.all([mkdir(adapterDir, { recursive: true }), mkdir(launchDir), mkdir(projectDir)]);
  const paths: PrintFixturePaths = {
    root,
    agentDir,
    adapterDir,
    launchDir,
    projectDir,
    configPath: join(adapterDir, "mcp.json"),
    cachePath: join(adapterDir, "mcp-cache.json"),
  };
  const docs = input.server(paths);
  const cachePayload = JSON.stringify({
    version: 2,
    servers: {
      docs: {
        configHash: computeServerHash(docs, docs.cwd ?? projectDir),
        cachedAt: Date.now(),
        instructions: "Server instructions.",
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
  });
  const cacheWrite =
    input.cacheSymlinkIntoLaunchDir === true
      ? (async () => {
          const launchCachePath = join(launchDir, "mcp-cache.json");
          await writeFile(launchCachePath, cachePayload);
          symlinkSync(launchCachePath, paths.cachePath);
        })()
      : writeFile(paths.cachePath, cachePayload);
  await Promise.all([
    writeFile(
      paths.configPath,
      JSON.stringify({
        mcpServers: { docs, ...input.extraServers },
        settings: {
          sampling: false,
          elicitation: false,
          freezeDirectTools: true,
        },
      }),
    ),
    cacheWrite,
  ]);
  const host = await openPrintHost({
    root,
    agentDir,
    cwd: launchDir,
    configPath: paths.configPath,
    initialCwd: launchDir,
  });
  return { ...host, ...paths };
}

describe("deferred print context switches", () => {
  it("restores branch tools before the first prompt when a cwd switch enables an eager server", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-mcp-print-switch-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const launchDir = join(root, "launch");
    const projectDir = join(root, "project");
    await Promise.all([
      mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true }),
      mkdir(launchDir),
      mkdir(join(projectDir, ".pi", "fitch-mcp-adapter"), { recursive: true }),
    ]);
    const startLog = join(root, "disabled-start.log");
    await writeFile(
      join(agentDir, "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({ mcpServers: {} }),
    );
    await writeFile(
      join(projectDir, ".pi", "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          proj: {
            command: process.execPath,
            args: [resolve("__tests__/fixtures/delayed-mcp-server.mjs")],
            env: { MCP_TOOLS_LIST_DELAY_MS: "1300" },
            lifecycle: "eager",
            toolPrefix: "none",
          },
          disabled: {
            command: process.execPath,
            args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
            env: { MCP_START_LOG_FILE: startLog },
            lifecycle: "eager",
            disabled: true,
          },
        },
      }),
    );
    const host = await openPrintHost({
      root,
      agentDir,
      cwd: launchDir,
      initialCwd: launchDir,
      managerSetup: (manager) => {
        manager.appendMessage({
          role: "system",
          content: "",
          timestamp: Date.now(),
          toolsAdded: [
            {
              name: "reload_identity",
              description: "Saved tool",
              parameters: { type: "object" },
            },
          ],
        });
      },
    });
    try {
      host.setCwd(projectDir);
      const before = await host.beforeAgentStart();
      expect(before.systemPromptOptions.sections[MCP_SERVERS_SECTION]).toContain("- proj");
      expect(before.systemPromptOptions.sections[MCP_SERVERS_SECTION]).not.toContain("disabled");
      expect(host.session.getActiveToolNames()).toEqual(
        expect.arrayContaining(["reload_identity", "tool_search"]),
      );
      expect(host.session.getCallableToolNames()).toContain("reload_identity");
      expect(existsSync(startLog)).toBe(false);
      expect(host.errors).toEqual([]);
    } finally {
      await host.dispose();
    }
  }, 20_000);

  it("keeps the frozen prompt section when a cwd switch precedes first hydration", async () => {
    let eventsPath = "";
    const host = await openFrozenPrintHost({
      server: ({ root, launchDir }) => {
        eventsPath = join(root, "docs-start.events");
        return {
          command: process.execPath,
          args: [resolve("__tests__/fixtures/lazy-startup-mcp-server.mjs")],
          env: {
            MCP_STARTUP_FIXTURE_EVENTS: eventsPath,
            MCP_STARTUP_FIXTURE_NAME: "docs",
          },
          cwd: launchDir,
          lifecycle: "lazy",
        };
      },
      extraServers: { disabled: { command: "unused", disabled: true } },
    });
    try {
      const first = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(first).toContain("- docs");
      host.setCwd(host.projectDir);
      await host.toolSearch();
      expect(host.session.getCallableToolNames()).toContain("mcp__docs__echo");
      const second = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(second).toBe(first);
      expect(existsSync(eventsPath)).toBe(false);
      expect(host.errors).toEqual([]);
    } finally {
      await host.dispose();
    }
  }, 20_000);

  it("drops the frozen prompt section when an enabled stdio server has no explicit cwd on cwd change", async () => {
    const host = await openFrozenPrintHost({
      server: () => ({
        command: process.execPath,
        args: [resolve("__tests__/fixtures/output-server.mjs")],
        lifecycle: "lazy",
      }),
    });
    try {
      const first = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(first).toContain("- docs");
      expect(first).not.toContain("Server instructions.");
      host.setCwd(host.projectDir);
      await host.toolSearch();
      const second = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(second).not.toBe(first);
      expect(second).toContain("Server instructions.");
      expect(host.errors).toEqual([]);
    } finally {
      await host.dispose();
    }
  }, 20_000);

  it("drops the frozen prompt section when a stdio server has relative cwd on cwd change", async () => {
    const host = await openFrozenPrintHost({
      server: () => ({
        command: process.execPath,
        args: [resolve("__tests__/fixtures/output-server.mjs")],
        cwd: ".",
        lifecycle: "lazy",
      }),
    });
    try {
      const first = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(first).toContain("- docs");
      expect(first).not.toContain("Server instructions.");
      host.setCwd(host.projectDir);
      await host.toolSearch();
      const second = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(second).not.toBe(first);
      expect(second).toContain("Server instructions.");
      expect(host.errors).toEqual([]);
    } finally {
      await host.dispose();
    }
  }, 20_000);

  it("drops the frozen prompt section when symlinked cache eligibility flips on trusted cwd switch", async () => {
    const host = await openFrozenPrintHost({
      cacheSymlinkIntoLaunchDir: true,
      server: ({ launchDir }) => ({
        command: process.execPath,
        args: [resolve("__tests__/fixtures/output-server.mjs")],
        cwd: launchDir,
        lifecycle: "lazy",
      }),
    });
    try {
      const first = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(first).toContain("- docs");
      expect(first).not.toContain("Server instructions.");
      host.setCwd(host.projectDir);
      await host.toolSearch();
      const second = (await host.beforeAgentStart()).systemPromptOptions.sections[
        MCP_SERVERS_SECTION
      ];
      expect(second).not.toBe(first);
      expect(second).toContain("Server instructions.");
      expect(host.errors).toEqual([]);
    } finally {
      await host.dispose();
    }
  }, 20_000);

  it("transforms a workspace prompt found only after hydrating and switching cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-mcp-print-switch-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const launchDir = join(root, "launch");
    const projectDir = join(root, "project");
    await Promise.all([
      mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true }),
      mkdir(launchDir),
      mkdir(join(projectDir, ".pi", "fitch-mcp-adapter"), { recursive: true }),
    ]);
    const docs: ServerEntry = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/prompts-server.mjs")],
      lifecycle: "lazy",
    };
    await Promise.all([
      writeFile(
        join(agentDir, "fitch-mcp-adapter", "mcp.json"),
        JSON.stringify({ mcpServers: {} }),
      ),
      writeFile(
        join(agentDir, "fitch-mcp-adapter", "mcp-cache.json"),
        JSON.stringify({
          version: 2,
          servers: {
            docs: {
              configHash: computeServerHash(docs, projectDir),
              cachedAt: Date.now(),
              tools: [{ name: "noop", inputSchema: { type: "object", properties: {} } }],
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
              resources: [],
            },
          },
        }),
      ),
      writeFile(
        join(projectDir, ".pi", "fitch-mcp-adapter", "mcp.json"),
        JSON.stringify({
          mcpServers: { docs },
          settings: { sampling: false, elicitation: false },
        }),
      ),
    ]);
    const host = await openPrintHost({
      root,
      agentDir,
      cwd: launchDir,
      initialCwd: launchDir,
    });
    try {
      await host.toolSearch();
      host.setCwd(projectDir);
      const result = await host.session.extensionRunner.emitInput(
        "/mcp__docs__brief mcp",
        undefined,
        "interactive",
        undefined,
      );
      expect(result).toMatchObject({
        action: "transform",
        text: "Give me the brief on mcp for today.",
      });
      expect(host.errors).toEqual([]);
    } finally {
      await host.dispose();
    }
  }, 20_000);
});
