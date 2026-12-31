import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  initTheme,
  type ExtensionContext,
  type ExtensionUIContext,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createMcpAdapter } from "../../index.ts";
import { MCP_STATUS_EVENT, type McpConfig, type ServerEntry } from "../../types.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { requireValue } from "./extension-lifecycle.ts";

const serverScript = fileURLToPath(new URL("./skills-stdio-server.ts", import.meta.url));
const refreshStats = z.object({
  started: z.number(),
  waitingOnRead: z.boolean(),
  cancelled: z.number(),
});

export function skillsServer(
  mode: "valid" | "mixed" | "no-skills" | "updated" | "controlled",
  options: Partial<ServerEntry> = {},
): ServerEntry {
  return { command: process.execPath, args: [serverScript, mode], ...options };
}

function writeConfig(path: string, config: McpConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config));
}

export function createSkillsWorkspace(): ReturnType<typeof buildSkillsWorkspace> {
  return buildSkillsWorkspace();
}

function buildSkillsWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "mcp-skills-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { force: true, recursive: true });
  });
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const skillsRoot = join(agentDir, "mcp-skills");
  mkdirSync(agentDir);
  mkdirSync(project);
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  initTheme();
  return {
    root,
    agentDir,
    project,
    writeGlobal(config: McpConfig): void {
      writeConfig(join(agentDir, "fitch-mcp-adapter", "mcp.json"), config);
    },
    writeProject(config: McpConfig, cwd = project): void {
      writeConfig(join(cwd, ".mcp.json"), config);
    },
    skillNames(this: void): string[] {
      if (!existsSync(skillsRoot)) {
        return [];
      }
      return readdirSync(skillsRoot, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && entry.name === "SKILL.md")
        .map((entry) => basename(entry.parentPath))
        .sort();
    },
    mount(input: SkillsHostOptions = {}): ReturnType<typeof mountSkillsHost> {
      return mountSkillsHost(project, input);
    },
  };
}

interface SkillsHostOptions {
  cwd?: string;
  config?: McpConfig;
  trusted?: boolean;
  sessionId?: string;
}

async function mountSkillsHost(project: string, input: SkillsHostOptions) {
  const native = await createTestExtensionContext(
    "builtin",
    createMcpAdapter(input.config ? { config: input.config } : {}),
  );
  const { api, context, runner } = native;
  let cwd = input.cwd ?? project;
  let trusted = input.trusted ?? true;
  let closed = false;
  const notify = vi.fn<ExtensionUIContext["notify"]>();
  const reload = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const status = vi.fn<(payload: unknown) => void>();
  const shutdown = async (reason: "quit" | "reload" | "new") => {
    await runner.emit({ type: "session_shutdown", reason });
    closed = true;
  };
  onTestFinished(async () => {
    try {
      if (!closed) {
        await shutdown("quit");
      }
    } finally {
      await native.dispose();
    }
  });
  if (input.sessionId !== undefined) {
    vi.spyOn(context.sessionManager, "getSessionId").mockReturnValue(input.sessionId);
  }
  api.events.on(MCP_STATUS_EVENT, status);
  runner.setUIContext({ ...runner.getUIContext(), notify }, "tui");
  const createContext = runner.createContext.bind(runner);
  vi.spyOn(runner, "createContext").mockImplementation((): ExtensionContext => ({
    ...createContext(),
    cwd,
    isProjectTrusted: () => trusted,
    ui: runner.getUIContext(),
  }));
  const gateway = (args: Record<string, unknown>) =>
    requireValue(runner.getToolDefinition("mcp")).execute(
      "skills-test",
      args,
      context.signal,
      undefined,
      runner.createToolContext("skills-test", context.signal),
    );
  return {
    notify,
    reload,
    runner,
    status: () => status.mock.lastCall?.[0],
    setTrusted(value: boolean) {
      trusted = value;
    },
    async moveTo(nextCwd: string) {
      cwd = nextCwd;
      await runner.emitBeforeAgentStart({ messageType: "user", prompt: "Continue" }, { cwd });
    },
    start: (reason: SessionStartEvent["reason"] = "startup") =>
      runner.emit({ type: "session_start", reason }),
    shutdown,
    discover: (reason: "startup" | "reload" = "startup") =>
      runner.emitResourcesDiscover(cwd, reason),
    gateway,
    async command(args: string) {
      await requireValue(runner.getCommand("mcp")).handler(args, {
        ...runner.createCommandContext(),
        cwd,
        isProjectTrusted: () => trusted,
        reload,
      });
    },
    server(server: string) {
      const call = (tool: string, args?: Record<string, unknown>) =>
        gateway({ action: "call", server, tool, ...(args === undefined ? {} : { args }) });
      return {
        call,
        configure: (args: Record<string, unknown>) => call("set_refresh_mode", args),
        refresh: () => call("emit_list_changed"),
        releaseRead: () => call("release_skill_read"),
        async stats(this: void) {
          const reply = await call("get_refresh_stats");
          const text = requireValue(reply.content.find((block) => block.type === "text")).text;
          return refreshStats.parse(JSON.parse(text));
        },
      };
    },
  };
}
