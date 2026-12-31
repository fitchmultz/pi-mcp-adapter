import { existsSync, symlinkSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import { MCP_SERVERS_SECTION } from "../../mcp-servers-prompt.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import type { McpConfig, ServerEntry } from "../../types.ts";
import { openPrintHost } from "./print-session-harness.ts";

interface PrintFixturePaths {
  readonly root: string;
  readonly agentDir: string;
  readonly adapterDir: string;
  readonly launchDir: string;
  readonly projectDir: string;
  readonly configPath: string;
  readonly cachePath: string;
}

interface FrozenPrintHostOptions {
  readonly server: (paths: PrintFixturePaths) => ServerEntry;
  readonly extraServers?: McpConfig["mcpServers"];
  readonly cacheSymlinkIntoLaunchDir?: boolean;
}

async function openFrozenPrintHost(input: FrozenPrintHostOptions) {
  const root = await makeTempDir("pi-mcp-print-switch-");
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
        configHash: computeServerHash(docs, projectDir),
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
    defaultProjectTrust: "always",
    projectTrusted: false,
  });
  return { ...host, ...paths };
}

describe("deferred print context switches", () => {
  it("restores branch tools before the first prompt when a cwd switch enables an eager server", async () => {
    const root = await makeTempDir("pi-mcp-print-switch-");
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
      defaultProjectTrust: "always",
      projectTrusted: false,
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
    const first = await host.section();
    expect(first).toContain("- docs");
    host.setCwd(host.projectDir);
    await host.toolSearch();
    expect(host.session.getCallableToolNames()).toContain("mcp__docs__echo");
    expect(await host.section()).toBe(first);
    expect(existsSync(eventsPath)).toBe(false);
    expect(host.errors).toEqual([]);
  }, 20_000);

  it.each<{ readonly label: string; readonly options: FrozenPrintHostOptions }>([
    {
      label: "an enabled stdio server has no explicit cwd",
      options: {
        server: (): ServerEntry => ({
          command: process.execPath,
          args: [resolve("__tests__/fixtures/output-server.mjs")],
          lifecycle: "lazy",
        }),
      },
    },
    {
      label: "a stdio server has relative cwd",
      options: {
        server: (): ServerEntry => ({
          command: process.execPath,
          args: [resolve("__tests__/fixtures/output-server.mjs")],
          cwd: ".",
          lifecycle: "lazy",
        }),
      },
    },
    {
      label: "symlinked cache eligibility flips on trusted cwd switch",
      options: {
        cacheSymlinkIntoLaunchDir: true,
        server: ({ launchDir }: PrintFixturePaths): ServerEntry => ({
          command: process.execPath,
          args: [resolve("__tests__/fixtures/output-server.mjs")],
          cwd: launchDir,
          lifecycle: "lazy",
        }),
      },
    },
  ])(
    "drops the frozen prompt section on cwd change when $label",
    async ({ options }) => {
      const host = await openFrozenPrintHost(options);
      const first = await host.section();
      expect(first).toContain("- docs");
      expect(first).not.toContain("Server instructions.");
      host.setCwd(host.projectDir);
      await host.toolSearch();
      const second = await host.section();
      expect(second).not.toBe(first);
      expect(second).toContain("Server instructions.");
      expect(host.errors).toEqual([]);
    },
    20_000,
  );

  it("transforms a workspace prompt found only after hydrating and switching cwd", async () => {
    const root = await makeTempDir("pi-mcp-print-switch-");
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
      defaultProjectTrust: "always",
      projectTrusted: false,
    });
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
  }, 20_000);
});
