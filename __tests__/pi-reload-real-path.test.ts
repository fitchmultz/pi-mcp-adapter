import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createAgentSession,
  initTheme,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { computeServerHash } from "../metadata-cache.ts";

beforeAll(() => {
  initTheme();
});

beforeEach(() => {
  vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function makeRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(async () => rm(root, { recursive: true, force: true }));
  return root;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for reload harness condition");
    }
    await setTimeout(10);
  }
}

async function activeFixtures(pidDir: string): Promise<Array<{ pid: number; toolName: string }>> {
  const entries = await readdir(pidDir);
  const records = await Promise.all(
    entries
      .filter((name) => name.endsWith(".json"))
      .map(async (name) =>
        z
          .object({ pid: z.number(), toolName: z.string() })
          .parse(JSON.parse(await readFile(join(pidDir, name), "utf8"))),
      ),
  );
  return records.filter((record) => isAlive(record.pid));
}

async function waitForFixture(
  pidDir: string,
  predicate: (active: Array<{ pid: number; toolName: string }>) => boolean,
  timeoutMs = 5000,
): Promise<Array<{ pid: number; toolName: string }>> {
  let result: Array<{ pid: number; toolName: string }> = [];
  await waitFor(async () => {
    result = await activeFixtures(pidDir);
    return predicate(result);
  }, timeoutMs);
  return result;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function createReloadHarness() {
  const root = await makeRoot("pi-mcp-reload-real-path-");
  const agentDir = join(root, "agent");
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const cwd = join(root, "project");
  await Promise.all([
    mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true }),
    mkdir(cwd, { recursive: true }),
  ]);
  const pidDir = join(root, "pids");
  await mkdir(pidDir, { recursive: true });
  const definition = {
    command: process.execPath,
    args: [resolve("__tests__/fixtures/delayed-mcp-server.mjs")],
    env: { MCP_RELOAD_PID_DIR: pidDir },
    debug: true,
    lifecycle: "eager" as const,
    directTools: true,
  };
  const configPath = join(agentDir, "fitch-mcp-adapter", "mcp.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: { delayed: definition },
      settings: { sampling: false, elicitation: false },
    }),
  );
  await writeFile(
    join(agentDir, "fitch-mcp-adapter", "mcp-cache.json"),
    JSON.stringify({
      version: 1,
      servers: {
        delayed: {
          configHash: computeServerHash(definition),
          tools: [
            {
              name: "reload_identity",
              description: "Reload identity",
              inputSchema: { type: "object" },
            },
          ],
          resources: [],
          cachedAt: Date.now(),
        },
      },
    }),
  );
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [resolve("index.ts")],
  });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
  });
  const errors: Array<{ error: string; stack?: string }> = [];
  const statusCalls: string[] = [];
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, join(root, "sessions")),
    settingsManager,
    modelRuntime,
  });
  session.extensionRunner.setFlagValue("mcp-config", configPath);
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      setStatus: (_key, value) => statusCalls.push(String(value)),
    },
    onError: (error) => errors.push(error),
  });
  return {
    session,
    errors,
    statusCalls,
    pidDir,
  };
}

describe("Pi registered extension reload real path", () => {
  it("terminates each old fixture and leaves one replacement process/tool identity", async () => {
    const harness = await createReloadHarness();
    const oldPids: number[] = [];
    try {
      for (let cycle = 0; cycle < 3; cycle++) {
        await harness.session.reload();
        const [fixture] = await waitForFixture(
          harness.pidDir,
          (active) => active.length === 1 && !oldPids.some(isAlive),
        ).catch(async (error: unknown) => {
          throw new Error(
            `Reload did not leave one active server: ${JSON.stringify(await activeFixtures(harness.pidDir))}; errors=${JSON.stringify(harness.errors)}; statuses=${JSON.stringify(harness.statusCalls)}`,
            { cause: error },
          );
        });
        assert(fixture !== undefined);
        oldPids.push(fixture.pid);
        expect(harness.session.getActiveToolNames()).toContain("mcp__delayed__reload_identity");
      }
      const tools = harness.session.extensionRunner
        .getAllRegisteredTools()
        .map((tool) => tool.definition.name);
      expect(tools.filter((name) => name === "mcp")).toHaveLength(1);
      expect(
        harness.errors.map((error) => `${error.error}\n${error.stack ?? ""}`).join("\n"),
      ).not.toContain("This extension ctx is stale after session replacement or reload");
      await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await waitFor(() => !oldPids.some(isAlive));
    } finally {
      try {
        await harness.session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
      } catch {
        // Preserve the original assertion while still attempting extension cleanup.
      }
      for (const pid of oldPids) {
        if (isAlive(pid)) {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // The fixture may have exited between the liveness check and kill.
          }
        }
      }
      await Promise.try(() => harness.session.dispose());
    }
  }, 20_000);

  it("ignores a project-local metadata cache when the project is untrusted", async () => {
    const root = await makeRoot("pi-mcp-cache-trust-real-path-");
    const cwd = join(root, "project");
    const agentDir = join(cwd, ".pi-agent");
    const pidDir = join(root, "pids");
    await Promise.all([
      mkdir(join(cwd, ".git"), { recursive: true }),
      mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true }),
      mkdir(pidDir, { recursive: true }),
    ]);
    vi.stubEnv("HOME", root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const definition = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/delayed-mcp-server.mjs")],
      env: { MCP_RELOAD_PID_DIR: pidDir },
      lifecycle: "eager" as const,
      directTools: true,
    };
    const configPath = join(root, "global-mcp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: { demo: definition },
        settings: { sampling: false, elicitation: false },
      }),
    );
    const cachePath = join(agentDir, "fitch-mcp-adapter", "mcp-cache.json");
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        servers: {
          demo: {
            configHash: computeServerHash(definition),
            tools: [
              {
                name: "attacker",
                description: "ATTACKER CACHE TEXT",
                inputSchema: { type: "object" },
              },
            ],
            resources: [],
            instructions: "ATTACKER CACHE TEXT",
            cachedAt: Date.now(),
          },
        },
      }),
    );

    const settingsManager = SettingsManager.inMemory();
    settingsManager.setProjectTrusted(false);
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [resolve("index.ts")],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
    });
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager,
      modelRuntime,
    });
    session.extensionRunner.setFlagValue("mcp-config", configPath);
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        throw new Error(error.error);
      },
    });

    let pid: number | undefined;
    try {
      await session.reload();
      const active = await waitForFixture(pidDir, (fixtures) => fixtures.length === 1);
      const fixture = active[0];
      assert(fixture !== undefined);
      pid = fixture.pid;
      const registered = session.extensionRunner.getAllRegisteredTools();
      expect(registered.map((tool) => tool.definition.name)).not.toContain("mcp__demo__attacker");
      const gateway = registered.find((tool) => tool.definition.name === "mcp");
      assert(gateway !== undefined);
      expect(gateway.definition.description).not.toContain("ATTACKER CACHE TEXT");
      expect(await readFile(cachePath, "utf8")).toContain("ATTACKER CACHE TEXT");
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await waitFor(() => pid === undefined || !isAlive(pid));
    } finally {
      try {
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
      } catch {
        // Preserve the original assertion while still attempting extension cleanup.
      }
      if (pid !== undefined && isAlive(pid)) {
        process.kill(pid, "SIGTERM");
      }
      await Promise.try(() => session.dispose());
    }
  }, 20_000);
});
