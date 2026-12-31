import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MCP_SERVERS_SECTION } from "../../mcp-servers-prompt.ts";
import {
  createPrintWorkspace,
  openPrintSession,
  type PrintWorkspaceOptions,
} from "./print-session-harness.ts";

const execFileAsync = promisify(execFile);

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
      expect(h.session.getActiveToolNames()).toContain("tool_search");
      expect(h.session.getActiveToolNames().includes("codemode")).toBe(exposure === "codemode");
      const scan = vi.spyOn(h.api, "getAllTools");
      await h.section();
      await h.section();
      expect(scan).not.toHaveBeenCalled();
      await h.toolSearch("lookup", "lookup");
      expect(
        h.session.getAllTools().find((tool) => tool.name === "mcp__demo__lookup")?.exposure,
      ).toBe("deferred");
      expect(h.errors).toEqual([]);
    },
  );

  it("activates codemode when hydration reveals a schema that cannot be declared", async () => {
    const h = await openPrintSession(await createPrintWorkspace({ demoted: true }));
    expect(h.session.getActiveToolNames()).not.toContain("codemode");
    await h.toolSearch();
    expect(h.session.getAllTools().find((tool) => tool.name === "mcp__demo__echo")?.exposure).toBe(
      "codemode",
    );
    expect(h.session.getActiveToolNames()).toContain("codemode");
    expect(h.errors).toEqual([]);
  });

  it.each(["session_tree", "session_start"] as const)(
    "restores an unprefixed tool before %s returns",
    async (event) => {
      const h = await openPrintSession(await createPrintWorkspace({ toolPrefix: "none" }));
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
    },
  );

  it("refreshes the deferred prompt and reconciles a removal during the first search", async () => {
    const workspace = await createPrintWorkspace({ freezeDirectTools: true });
    const h = await openPrintSession(workspace);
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
    const search = h.toolSearch("echo", "first");
    writeFileSync(workspace.configPath, JSON.stringify({ mcpServers: {} }));
    await Promise.all([search, runner.emit({ type: "mcp_servers_change", servers: [] })]);
    expect(h.session.getAllTools().find((tool) => tool.name === "mcp__demo__echo")?.exposure).toBe(
      "hidden",
    );
    expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
    expect(await h.section()).toBeUndefined();
    expect(h.errors).toEqual([]);
  });

  it("hydrates on Turn-1 tool_search even with freezeDirectTools enabled", async () => {
    const workspace = await createPrintWorkspace({ freezeDirectTools: true });
    const h = await openPrintSession(workspace);
    expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
    expect(h.session.getActiveToolNames()).toEqual(["mcp", "tool_search"]);

    await h.toolSearch("echo", "turn1-search");
    const toolSearch = h.session.agent.state.tools.find((tool) => tool.name === "tool_search");
    assert.ok(toolSearch);
    const result = await toolSearch.execute("turn1-search", { query: "echo" });
    expect(result.details).toMatchObject({ loaded: ["mcp__demo__echo"] });
    expect(h.session.getActiveToolNames()).toContain("mcp__demo__echo");
    expect(h.errors).toEqual([]);
  }, 20_000);

  it("hydrates on Turn-1 codemode api() and nested tool execution", async () => {
    const workspace = await createPrintWorkspace({
      freezeDirectTools: true,
      toolExposure: { "*": "codemode" },
    });
    const h = await openPrintSession(workspace);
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
      content: [{ type: "toolCall", id: "turn1-codemode", name: "codemode", arguments: { code } }],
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
  }, 20_000);

  it("hydrates on Turn-1 mcp gateway execution", async () => {
    const h = await openPrintSession(await createPrintWorkspace());
    expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__echo");
    const gateway = h.session.agent.state.tools.find((tool) => tool.name === "mcp");
    assert.ok(gateway);
    const status = await gateway.execute("turn1-gateway", { action: "status" });
    expect(status.details).not.toHaveProperty("error");
    expect(h.session.getCallableToolNames()).toContain("mcp__demo__echo");
    expect(h.errors).toEqual([]);
  }, 20_000);

  it.each<{
    readonly label: string;
    readonly options: PrintWorkspaceOptions;
    readonly active: boolean;
  }>([
    { label: "directTools", options: { directTools: ["echo"] }, active: true },
    { label: "eager lifecycle", options: { lifecycle: "eager" }, active: false },
  ])(
    "still hydrates eagerly in print mode when $label is configured",
    async ({ options, active }) => {
      const h = await openPrintSession(await createPrintWorkspace(options));
      expect(h.session.getCallableToolNames()).toContain("mcp__demo__echo");
      expect(h.session.getActiveToolNames().includes("mcp__demo__echo")).toBe(active);
      expect(h.errors).toEqual([]);
    },
    20_000,
  );
});
