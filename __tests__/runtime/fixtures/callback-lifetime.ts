import assert from "node:assert/strict";
import {
  initTheme,
  type ExtensionContext,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { beforeAll, vi, type Mock, type MockInstance } from "vitest";
import { initializeMcp } from "../../../init.ts";
import { createMcpRuntimeOwner } from "../../../runtime-owner.ts";
import type { McpExtensionState } from "../../../state.ts";
import type { McpConfig } from "../../../types.ts";
import { createLifecycleHost } from "../../fixtures/extension-lifecycle.ts";
import type { ConnectionTestContext } from "./connection-test-context.ts";

beforeAll(() => {
  initTheme();
});

export function samplingResponse(text = "SYNTHETIC-SAMPLE"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "synthetic",
    model: "synthetic",
    stopReason: "stop",
    timestamp: Date.now(),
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

type LifecycleHost = Awaited<ReturnType<typeof createLifecycleHost>>;
type CallbackHost = LifecycleHost & {
  pi: LifecycleHost["api"];
  ctx: ExtensionContext;
  ui: ExtensionUIContext & {
    select: Mock<ExtensionUIContext["select"]>;
    notify: Mock<ExtensionUIContext["notify"]>;
    confirm: Mock<ExtensionUIContext["confirm"]>;
  };
  complete: MockInstance<ExtensionContext["modelRegistry"]["complete"]>;
};

export async function callbackHost(t: ConnectionTestContext): Promise<CallbackHost> {
  const native = await createLifecycleHost();
  t.defer(async () => {
    await native.dispose();
    assert.deepEqual(native.errors, []);
  });
  const model: Model<"openai-completions"> = {
    id: "synthetic",
    provider: "synthetic",
    name: "Synthetic local fixture",
    api: "openai-completions",
    baseUrl: "https://synthetic.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100000,
    maxTokens: 1000,
  };
  const ui = {
    ...native.runner.getUIContext(),
    setStatus: vi.fn<ExtensionUIContext["setStatus"]>(),
    notify: vi.fn<ExtensionUIContext["notify"]>(),
    confirm: vi.fn<ExtensionUIContext["confirm"]>().mockResolvedValue(true),
    select: vi
      .fn<ExtensionUIContext["select"]>()
      .mockImplementation(async (title) => (title.startsWith("Review") ? "Submit" : "Continue")),
    input: vi.fn<ExtensionUIContext["input"]>().mockResolvedValue("synthetic"),
  };
  const nativeContext = native.runner.createContext();
  vi.spyOn(nativeContext.modelRegistry, "getAvailable").mockReturnValue([model]);
  vi.spyOn(nativeContext.modelRegistry, "getApiKeyAndHeaders").mockResolvedValue({ ok: true });
  const complete = vi
    .spyOn(nativeContext.modelRegistry, "complete")
    .mockResolvedValue(samplingResponse());
  vi.spyOn(native.api, "exec").mockResolvedValue({
    stdout: "",
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
  });
  const ctx: ExtensionContext = {
    ...nativeContext,
    cwd: t.directory,
    mode: "tui",
    hasUI: true,
    isProjectTrusted: () => true,
    model,
    ui,
  };
  return { ...native, pi: native.api, ctx, ui, complete };
}

export async function callbackRuntime(
  t: ConnectionTestContext,
  config: McpConfig,
  suppliedHost?: CallbackHost,
): Promise<McpExtensionState> {
  const h = suppliedHost ?? (await callbackHost(t));
  const owner = createMcpRuntimeOwner();
  const state = await initializeMcp(h.pi, h.ctx, owner, { config });
  t.defer(() => owner.stop());
  for (const [name, definition] of Object.entries(config.mcpServers)) {
    await state.manager.connect(name, definition);
  }
  return state;
}
