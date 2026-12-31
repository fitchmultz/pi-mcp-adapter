import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { JSONObjectSchema } from "@modelcontextprotocol/core";
import { gatewayParameters } from "../../gateway-arguments.ts";
import type { McpConfig } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";

const APP_CONTEXT_SERVER = join(import.meta.dirname, "fixtures/app-context-server.mjs");

async function harness(
  options: { tools?: string[]; excludeTools?: string[]; servers?: McpConfig["mcpServers"] } = {},
) {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const root = await mkdtemp(join(tmpdir(), "mcp-lazy-gateways-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir);
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const wrapper = join(root, "extension.ts");
  await writeFile(
    wrapper,
    `import { createMcpAdapter } from ${JSON.stringify(resolve("dist/index.js"))};
    export default createMcpAdapter({ config: { mcpServers: ${JSON.stringify(options.servers ?? {})} } });`,
  );
  const settingsManager = sdk.SettingsManager.inMemory();
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    additionalExtensionPaths: [wrapper],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const model: Model<"openai-completions"> = {
    id: "fixture",
    name: "fixture",
    api: "openai-completions",
    provider: "fixture",
    baseUrl: "http://127.0.0.1:1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100000,
    maxTokens: 1000,
  };
  modelRuntime.registerProvider("fixture", {
    baseUrl: "http://127.0.0.1:1",
    api: model.api,
    apiKey: "fixture",
    models: [model],
  });
  const { session } = await sdk.createAgentSession({
    cwd: root,
    agentDir,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: sdk.SessionManager.create(root, join(root, "sessions")),
    noTools: "builtin",
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
    ...(options.excludeTools !== undefined ? { excludeTools: options.excludeTools } : {}),
  });
  onTestFinished(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(() => session.dispose());
  });
  await session.bindExtensions({
    mode: "print",
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  const active = () =>
    session
      .getActiveToolNames()
      .filter((name) => name.startsWith("mcp"))
      .sort();
  const registered = () =>
    session
      .getAllTools()
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("mcp"))
      .sort();
  async function request(
    steps: Array<Pick<ToolCall, "name" | "arguments">>,
    inspect?: (tools: ReturnType<typeof getCurrentTools>, stage: number) => void,
  ) {
    let stage = 0;
    const before = session.messages.length;
    session.agent.streamFunction = async (_model, context) => {
      inspect?.(getCurrentTools(context.messages), stage);
      const call = steps[stage++];
      const stopReason = call ? "toolUse" : "stop";
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        content: call
          ? [{ type: "toolCall", id: `call-${before}-${stage}`, ...call }]
          : [{ type: "text", text: "done" }],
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
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: stopReason, message });
      return stream;
    };
    await session.prompt("Exercise the local MCP adapter tools.");
    await session.waitForIdle();
    expect(stage, JSON.stringify(session.messages.slice(before))).toBe(steps.length + 1);
    return session.messages.slice(before).filter((message) => message.role === "toolResult");
  }
  return { session, active, registered, request };
}

async function openAppSelector() {
  const stubBin = await mkdtemp(join(tmpdir(), "mcp-noop-browser-"));
  for (const command of ["open", "xdg-open"]) {
    const scriptPath = join(stubBin, command);
    await writeFile(scriptPath, "#!/bin/sh\nexit 0\n");
    await chmod(scriptPath, 0o755);
  }
  vi.stubEnv("MCP_UI_VIEWER", "browser");
  vi.stubEnv("BROWSER", "");
  vi.stubEnv("PATH", `${stubBin}${delimiter}${process.env["PATH"] ?? ""}`);
  onTestFinished(() => rm(stubBin, { recursive: true, force: true }));
  const h = await harness({
    servers: {
      selection: {
        command: process.execPath,
        args: [APP_CONTEXT_SERVER],
      },
    },
  });
  const [launch] = await h.request([
    {
      name: "mcp",
      arguments: {
        action: "call",
        server: "selection",
        tool: "open_selector",
      },
    },
  ]);
  const output = requireValue(launch);
  expect(output.isError).toBe(false);
  const { uiUrl } = JSONObjectSchema.parse(output.details);
  if (typeof uiUrl !== "string") {
    throw new Error("Missing app URL");
  }
  const view = new URL(uiUrl);
  const token = requireValue(view.searchParams.get("session"));
  const postProxy = async (path: string, params: Record<string, unknown>) => {
    const response = await fetch(new URL(path, view), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, params }),
    });
    expect(response.status).toBe(200);
    return response;
  };
  const contextMessages = () =>
    h.session.messages.filter(
      (message) => message.role === "custom" && message.customType === "mcp-ui-context",
    );
  return { ...h, view, postProxy, contextMessages };
}

describe("lazy MCP gateways through real Pi SDK", () => {
  it("attaches only the latest pending app context once, on the next user prompt", async () => {
    const app = await openAppSelector();
    const html = await fetch(app.view);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain(await readFile("host-browser.bundle.js", "utf8"));
    const bridge = await fetch(new URL("/app-bridge.bundle.js", app.view));
    expect(bridge.status).toBe(200);
    expect(await bridge.text()).toBe(await readFile("app-bridge.bundle.js", "utf8"));

    const postSelection = async (selection: string) => {
      const response = await app.postProxy("/proxy/ui/context", {
        structuredContent: { selection },
      });
      expect(await response.json()).toEqual({ ok: true, result: {} });
    };

    const observe = vi.fn<() => void>();
    const unsubscribe = app.session.subscribe((event) => {
      if (event.type === "agent_start") {
        observe();
      }
    });
    onTestFinished(unsubscribe);
    await postSelection("obsolete");
    await postSelection("current");
    await app.session.waitForIdle();
    expect(observe).not.toHaveBeenCalled();
    expect(app.contextMessages()).toEqual([]);

    await app.session.sendCustomMessage(
      { customType: "unrelated", content: "Unrelated extension request", display: false },
      { triggerTurn: true },
    );
    expect(observe).toHaveBeenCalledTimes(1);
    expect(app.contextMessages()).toEqual([]);

    await app.session.prompt("Use the current selection");
    const [context] = app.contextMessages();
    expect(context).toMatchObject({
      display: false,
      content: 'Context from the selection MCP app:\n{"structuredContent":{"selection":"current"}}',
    });
    await app.session.prompt("Continue");
    expect(app.contextMessages()).toEqual([context]);
    expect(observe).toHaveBeenCalledTimes(3);
  }, 20_000);

  it("delivers pending app context on the next user prompt even after the UI closes", async () => {
    const app = await openAppSelector();
    await app.postProxy("/proxy/ui/context", {
      structuredContent: { selection: "survived-close" },
    });
    await app.postProxy("/proxy/ui/complete", { reason: "done" });

    await app.session.prompt("Use the closed selection");
    const [context] = app.contextMessages();
    expect(context).toMatchObject({
      display: false,
      content:
        'Context from the selection MCP app:\n{"structuredContent":{"selection":"survived-close"}}',
    });

    await app.session.prompt("Follow-up after consumption");
    expect(app.contextMessages()).toEqual([context]);
  }, 20_000);

  it("skips MCP UI cleanly when per-server uiViewer is none", async () => {
    const h = await harness({
      servers: {
        selection: {
          command: process.execPath,
          args: [APP_CONTEXT_SERVER],
          uiViewer: "none",
        },
      },
    });
    const [launch] = await h.request([
      {
        name: "mcp",
        arguments: {
          action: "call",
          server: "selection",
          tool: "open_selector",
        },
      },
    ]);
    const output = requireValue(launch);
    expect(output.isError).toBe(false);
    const details = JSONObjectSchema.parse(output.details);
    expect(details["uiOpen"]).toBeUndefined();
    expect(details["uiViewer"]).toBeUndefined();
    expect(details["uiUrl"]).toBeUndefined();
    const text = output.content
      .map((entry) => (entry.type === "text" ? entry.text : ""))
      .join("\n");
    expect(text).not.toContain("suppressed");
    expect(text).not.toContain("Open manually");
  }, 20_000);

  it("declares the gateway from startup with its complete schema", async () => {
    const h = await harness();
    expect(h.active()).toEqual(["mcp"]);
    const schemas: unknown[] = [];
    const outputs = await h.request(
      [
        { name: "mcp", arguments: { action: "ui-messages" } },
        { name: "mcp", arguments: { action: "resources" } },
      ],
      (tools) => {
        schemas.push(tools.find((tool) => tool.name === "mcp")?.parameters);
      },
    );
    expect(schemas).toHaveLength(3);
    for (const schema of schemas) {
      expect(schema).toEqual(gatewayParameters);
    }
    expect(requireValue(outputs[0]).isError).toBe(false);
    expect(requireValue(outputs[1]).isError).toBe(true);
    await h.session.reload();
    expect(h.active()).toEqual(["mcp"]);
  }, 20_000);

  it("keeps an allowlisted gateway registered and usable across reload", async () => {
    const h = await harness({ tools: ["mcp"] });
    expect(h.registered()).toEqual(["mcp"]);
    expect(h.active()).toEqual(["mcp"]);
    const [result] = await h.request([{ name: "mcp", arguments: { action: "status" } }]);
    const output = requireValue(result);
    expect(output.isError).toBe(false);
    expect(JSONObjectSchema.parse(output.details)["error"]).toBeUndefined();
    await h.session.reload();
    expect(h.registered()).toEqual(["mcp"]);
    expect(h.active()).toEqual(["mcp"]);
  }, 20_000);

  it("omits excluded gateways before and after reload", async () => {
    const h = await harness({ excludeTools: ["mcp"] });
    expect(h.registered()).toEqual([]);
    expect(h.active()).toEqual([]);
    await h.session.reload();
    expect(h.registered()).toEqual([]);
    expect(h.active()).toEqual([]);
  }, 20_000);
});
