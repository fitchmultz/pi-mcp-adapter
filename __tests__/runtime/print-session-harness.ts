import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { onTestFinished, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import adapter from "../../index.ts";
import { RESOLVE_EXECUTION_CWD_EVENT } from "../../host-contract.ts";
import { MCP_SERVERS_SECTION } from "../../mcp-servers-prompt.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import type { McpConfig, ServerCacheEntry } from "../../types.ts";

export const ONE_PIXEL_PNG =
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

export interface PrintWorkspaceOptions {
  readonly toolPrefix?: "none";
  readonly demoted?: boolean;
  readonly directTools?: true | string[] | false;
  readonly lifecycle?: "lazy" | "eager" | "keep-alive";
  readonly freezeDirectTools?: boolean;
  readonly toolExposure?: Record<string, "direct" | "deferred" | "codemode" | "hidden">;
  readonly prompts?: boolean;
}

export interface PrintWorkspace {
  readonly root: string;
  readonly agentDir: string;
  readonly projectDir: string;
  readonly configPath: string;
  readonly config: McpConfig;
}

export interface OpenPrintHostOptions {
  readonly root: string;
  readonly agentDir: string;
  readonly cwd: string;
  readonly configPath?: string;
  readonly initialCwd?: string;
  readonly defaultProjectTrust?: Parameters<SettingsManager["setDefaultProjectTrust"]>[0];
  readonly projectTrusted?: boolean;
  readonly noTools?: "builtin";
  readonly managerSetup?: (manager: SessionManager) => void;
  readonly fixtureModel?: boolean;
  readonly slowInputMs?: number;
  readonly handledInputLog?: string[];
}

export interface PrintSessionOptions {
  readonly fixtureModel?: boolean;
  readonly slowInputMs?: number;
  readonly handledInputLog?: string[];
}

export interface PrintHost {
  readonly api: ExtensionAPI;
  readonly session: AgentSession;
  readonly errors: string[];
  readonly setCwd: (cwd: string) => void;
  readonly beforeAgentStart: () => ReturnType<
    AgentSession["extensionRunner"]["emitBeforeAgentStart"]
  >;
  readonly section: () => Promise<string | undefined>;
  readonly toolSearch: (query?: string, toolCallId?: string) => Promise<void>;
}

export async function createTempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function createPrintWorkspace(
  options?: PrintWorkspaceOptions,
): Promise<PrintWorkspace> {
  const root = await createTempRoot("pi-mcp-print-hydrate-");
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

export async function openPrintHost(options: OpenPrintHostOptions): Promise<PrintHost> {
  vi.stubEnv("PI_CODING_AGENT_DIR", options.agentDir);
  vi.stubEnv("HOME", options.root);
  let activeCwd = options.initialCwd ?? options.cwd;
  const slowInputMs = options.slowInputMs;
  const handledInputLog = options.handledInputLog;
  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.inMemory();
  if (options.defaultProjectTrust !== undefined) {
    settingsManager.setDefaultProjectTrust(options.defaultProjectTrust);
  }
  if (options.projectTrusted !== undefined) {
    settingsManager.setProjectTrusted(options.projectTrusted);
  }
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
      ...(options.initialCwd === undefined
        ? []
        : [
            (pi: ExtensionAPI) => {
              pi.events.on(RESOLVE_EXECUTION_CWD_EVENT, (payload: unknown) => {
                if (typeof payload === "object" && payload !== null) {
                  Reflect.set(payload, "result", { cwd: activeCwd });
                }
              });
            },
          ]),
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
      ...(handledInputLog === undefined
        ? []
        : [
            (pi: ExtensionAPI) => {
              pi.on("input", (event) => {
                handledInputLog.push(event.text);
                return { action: "handled" as const };
              });
            },
          ]),
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(options.agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  if (options.fixtureModel === true) {
    modelRuntime.registerProvider(fixtureModel.provider, {
      baseUrl: fixtureModel.baseUrl,
      api: fixtureModel.api,
      apiKey: "fixture",
      models: [fixtureModel],
    });
  }
  const manager = SessionManager.inMemory(options.cwd);
  options.managerSetup?.(manager);
  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    resourceLoader,
    sessionManager: manager,
    settingsManager,
    modelRuntime,
    ...(options.fixtureModel === true ? { model: fixtureModel } : {}),
    ...(options.noTools !== undefined ? { noTools: options.noTools } : {}),
  });
  if (options.configPath !== undefined) {
    session.extensionRunner.setFlagValue("mcp-config", options.configPath);
  }
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
  if (options.fixtureModel === true) {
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
  onTestFinished(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(() => session.dispose());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const beforeAgentStart = () =>
    session.extensionRunner.emitBeforeAgentStart(
      { messageType: "user", prompt: "hello" },
      { cwd: options.cwd },
    );
  return {
    api,
    session,
    errors,
    setCwd: (cwd: string) => {
      activeCwd = cwd;
    },
    beforeAgentStart,
    section: async () =>
      (await beforeAgentStart()).systemPromptOptions.sections[MCP_SERVERS_SECTION],
    toolSearch: async (query = "echo", toolCallId = "search") => {
      await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId,
        toolName: "tool_search",
        input: { query },
      });
    },
  };
}

export function openPrintSession(
  workspace: PrintWorkspace,
  options?: PrintSessionOptions,
): Promise<PrintHost> {
  return openPrintHost({
    root: workspace.root,
    agentDir: workspace.agentDir,
    cwd: workspace.projectDir,
    configPath: workspace.configPath,
    noTools: "builtin",
    ...options,
  });
}
