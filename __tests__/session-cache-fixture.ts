import { setImmediate } from "node:timers/promises";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { computeServerHash } from "../metadata-cache.ts";

export function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "synthetic",
    model: "fixture",
    timestamp: Date.now(),
    content,
    stopReason,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

type CachePaths = { root: string; cachePath: string; configPath: string };
type CachedDefinition = { command: string; lifecycle: "lazy"; directTools: string[] };

function cachedDemo(description: string, configHash: string, cachedAt: number) {
  return {
    version: 2,
    servers: {
      demo: {
        configHash,
        cachedAt,
        resources: [],
        tools: [
          { name: "pinned", description: "Pinned", inputSchema: { type: "object" } },
          {
            name: "search",
            description,
            inputSchema: {
              type: "object",
              properties: { query: { type: "string", description } },
            },
          },
        ],
      },
    },
  };
}

type SessionCacheHarness = CachePaths & {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  shutdown: () => Promise<void>;
  errors: string[];
  cache: (description: string) => ReturnType<typeof cachedDemo>;
  definition: CachedDefinition;
};

export async function harness(
  cachedAt: number = Date.now(),
  extensionPath: string = resolve("index.ts"),
  initialServers?: Record<string, { command: string; args: string[]; lifecycle: "eager" | "lazy" }>,
  prepare?: (paths: CachePaths) => Promise<string>,
): Promise<SessionCacheHarness> {
  const root = await mkdtemp(join(tmpdir(), "mcp-session-cache-real-"));
  const lifecycle: { shutdown?: () => Promise<void> } = {};
  onTestFinished(async () => {
    try {
      await lifecycle.shutdown?.();
      const evidenceDir = process.env["PI_COMPAT_EVIDENCE_DIR"];
      if (
        evidenceDir !== undefined &&
        evidenceDir.length > 0 &&
        (await readdir(root)).includes("sessions")
      ) {
        await cp(
          join(root, "sessions"),
          join(evidenceDir, "session-cache-journals", basename(root)),
          {
            recursive: true,
          },
        );
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  const agentDir = join(root, "agent");
  const adapterDir = join(agentDir, "fitch-mcp-adapter");
  await mkdir(adapterDir, { recursive: true });
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
  const definition: CachedDefinition = {
    command: "synthetic-never-started",
    lifecycle: "lazy",
    directTools: ["pinned"],
  };
  const cachePath = join(adapterDir, "mcp-cache.json");
  const configPath = join(adapterDir, "mcp.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: initialServers ?? { demo: { ...definition, url: "" } },
      settings: { sampling: false, elicitation: false },
    }),
  );
  const cache = (description: string) =>
    cachedDemo(description, computeServerHash(definition, root), cachedAt);
  await writeFile(cachePath, JSON.stringify(cache("original")));
  const cwd = (await prepare?.({ root, cachePath, configPath })) ?? root;
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    additionalExtensionPaths: [extensionPath],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });
  const manager = SessionManager.create(cwd, join(root, "sessions"));
  manager.appendMessage(
    assistantMessage([{ type: "text", text: "Public synthetic session." }], "stop"),
  );
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    modelRuntime,
    sessionManager: manager,
    noTools: "builtin",
  });
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    closing ??= (async () => {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        await Promise.try(() => session.dispose());
      }
    })();
    return closing;
  };
  lifecycle.shutdown = shutdown;
  session.extensionRunner.setFlagValue("mcp-config", configPath);
  const errors: string[] = [];
  await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error.error) });
  await setImmediate();
  return { root, session, shutdown, errors, cachePath, cache, configPath, definition };
}

export function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}
