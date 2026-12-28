import {
  loadMcpConfig,
  McpServerManager,
  type ServerElicitationConfig,
  type ServerSamplingConfig,
} from "@fitchmultz/pi-mcp-adapter/runtime";
import {
  createDurableMcpAdapter,
  type DurableExtension,
  type DurableToolExecutionResult,
} from "@fitchmultz/pi-mcp-adapter/durable";

// Strictly check both declaration graphs with no Pi, Chord, or TypeBox aliases.
const manager = new McpServerManager();
const samplingConfig: ServerSamplingConfig = {
  autoApprove: true,
  modelRegistry: {
    getAvailable: () => [],
    getApiKeyAndHeaders: async () => ({ ok: true }),
    complete: async () => ({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      provider: "test",
      model: "test-model",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
    }),
  },
  getCurrentModel: () => undefined,
  getSignal: () => undefined,
};
const elicitationConfig: ServerElicitationConfig = {
  allowUrl: false,
  ui: {
    select: async () => undefined,
    input: async () => undefined,
    notify: () => {},
  },
};
manager.setSamplingConfig(samplingConfig);
manager.setElicitationConfig(elicitationConfig);

export const extension: DurableExtension = createDurableMcpAdapter({
  config: loadMcpConfig(),
}).extension;
export const result: DurableToolExecutionResult = { output: [{ type: "text", text: "ok" }] };
