import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { computeServerHash } from "../../metadata-cache.ts";
import type { McpConfig, ServerCacheEntry } from "../../types.ts";

const reportSchema = z.object({
  startupRemovals: z.array(z.string()),
  liveSkillRemovals: z.array(z.string()),
  startupLiveModules: z.array(z.string()),
  sourceLoaded: z.boolean(),
  activeTools: z.array(z.string()),
  errors: z.array(z.unknown()),
  tools: z.array(z.object({ name: z.string(), description: z.string(), parameters: z.unknown() })),
  commands: z.array(z.object({ name: z.string(), description: z.string() })),
  startupStatus: z.unknown(),
  startupSdkModules: z.array(z.string()),
  afterCallSdkModules: z.array(z.string()),
  startupZodModules: z.array(z.string()),
  afterCallZodModules: z.array(z.string()),
  unusedCallModules: z.array(z.string()),
  npmResolverModules: z.array(z.string()),
  eventsBeforeCall: z.array(z.unknown()),
  eventsAfterCall: z.array(z.unknown()),
  call: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.unknown()),
    details: z.object({ error: z.string().optional() }),
  }),
});

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// The parent may import the SDK transitively while calculating cache hashes. Only
// the fresh native Pi child is measured: Vitest's module graph is not the runtime.
describe.each(["index.ts", "dist/index.js"])("native Pi lazy startup: %s", (entry) => {
  it("loads cached surfaces without the SDK, then connects on the first stdio call", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-mcp-lazy-startup-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const projectDir = join(root, "project");
    const adapterDir = join(agentDir, "fitch-mcp-adapter");
    const eventsPath = join(root, "server-events.jsonl");
    await Promise.all([mkdir(adapterDir, { recursive: true }), mkdir(projectDir)]);

    const config: McpConfig = {
      mcpServers: {},
      settings: { sampling: false, elicitation: false },
    };
    const servers: Record<string, ServerCacheEntry> = {};
    const serverNames = Array.from(
      { length: 15 },
      (_, index) => `lazy${String(index).padStart(2, "0")}`,
    );
    for (const name of serverNames) {
      const definition = {
        command: process.execPath,
        args: [resolve("__tests__/fixtures/lazy-startup-mcp-server.mjs")],
        env: { MCP_STARTUP_FIXTURE_EVENTS: eventsPath, MCP_STARTUP_FIXTURE_NAME: name },
        lifecycle: "lazy" as const,
        directTools: name === "lazy00" ? ["echo"] : false,
      };
      config.mcpServers[name] = definition;
      servers[name] = {
        configHash: computeServerHash(definition, projectDir),
        cachedAt: Date.now(),
        tools: [
          {
            name: "echo",
            description: `Cached echo from ${name}`,
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
          {
            name: "dashboard",
            description: `Cached UI tool from ${name}`,
            inputSchema: { type: "object", properties: {} },
            _meta: {
              ui: { resourceUri: `ui://${name}/dashboard`, visibility: ["model", "app"] },
            },
          },
        ],
        resources: [
          {
            name: "guide",
            uri: `docs://${name}/guide`,
            description: `Cached guide from ${name}`,
            mimeType: "text/plain",
          },
        ],
        prompts: [
          {
            name: "brief",
            description: `Cached brief from ${name}`,
            arguments: [{ name: "topic", required: true }],
          },
        ],
        instructions: `Cached instructions from ${name}`,
      };
    }
    const configPath = join(adapterDir, "mcp.json");
    await Promise.all([
      writeFile(configPath, JSON.stringify(config)),
      writeFile(join(adapterDir, "mcp-cache.json"), JSON.stringify({ version: 2, servers })),
    ]);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      PI_CODING_AGENT_DIR: agentDir,
      MCP_CHILD_CONFIG: configPath,
      MCP_CHILD_PROJECT_DIR: projectDir,
      MCP_CHILD_ADAPTER_PATH: resolve(entry),
      MCP_STARTUP_FIXTURE_EVENTS: eventsPath,
    };
    delete env["MCP_DIRECT_TOOLS"];
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [resolve("__tests__/runtime/fixtures/lazy-mcp-startup-child.ts")],
      { cwd: process.cwd(), env, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
    );
    expect(stderr).not.toContain("MCP initialization failed");
    const line = stdout.split("\n").find((value) => value.startsWith("LAZY_MCP_STARTUP="));
    if (line === undefined) {
      throw new Error(`Missing startup report:\n${stdout}`);
    }
    const report = reportSchema.parse(JSON.parse(line.slice("LAZY_MCP_STARTUP=".length)));
    expect(report.sourceLoaded).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["mcp", "mcp__lazy00__echo"]),
    );
    expect(
      report.tools
        .filter((tool) => /^mcp__lazy\d+__/.test(tool.name))
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(serverNames.flatMap((name) => [`mcp__${name}__dashboard`, `mcp__${name}__echo`]));
    const cachedEcho = report.tools.find((tool) => tool.name === "mcp__lazy00__echo");
    expect(cachedEcho?.description).toContain("Cached echo from lazy00");
    expect(cachedEcho?.parameters).toMatchObject({
      required: ["text"],
      properties: { text: { type: "string" } },
    });
    expect(report.activeTools).toEqual(["mcp", "mcp__lazy00__echo"]);
    expect(report.commands.filter((command) => command.name.startsWith("mcp__"))).toEqual(
      serverNames.map((name) => ({
        name: `mcp__${name}__brief`,
        description: `MCP: Cached brief from ${name}`,
      })),
    );
    expect(report.startupStatus).toEqual({
      version: 1,
      totalTools: 30,
      totalResources: 15,
      connectedCount: 0,
      disabledCount: 0,
      servers: serverNames.map((name) => ({
        name,
        status: "cached",
        catalogKnown: true,
        toolCount: 2,
        resourceCount: 1,
        disabled: false,
      })),
    });
    expect(report.eventsBeforeCall).toEqual([]);
    expect(report.call.isError, JSON.stringify(report.call)).not.toBe(true);
    expect(report.call.details.error, JSON.stringify(report.call)).toBeUndefined();
    expect(report.call.content).toContainEqual({ type: "text", text: "lazy00: first use" });
    expect(report.eventsAfterCall).toEqual([
      { event: "spawn", server: "lazy00" },
      { event: "call", server: "lazy00", text: "first use" },
    ]);
    expect(
      report.afterCallSdkModules.some((url) => /@modelcontextprotocol\/client\//.test(url)),
    ).toBe(true);
    expect(
      report.afterCallSdkModules.some((url) => /@modelcontextprotocol\/core\//.test(url)),
    ).toBe(true);
    expect(report.afterCallZodModules).not.toEqual([]);
    // Keep these last so the baseline also exercises the real first-call boundary.
    expect.soft(report.startupRemovals).toEqual([]);
    expect(report.liveSkillRemovals).toEqual([]);
    expect.soft(report.startupLiveModules).toEqual([]);
    expect(report.startupSdkModules).toEqual([]);
    expect(report.startupZodModules).toEqual([]);
    expect(report.npmResolverModules).toEqual([]);
    expect(report.unusedCallModules).toEqual([]);
  }, 70_000);
});
