import { vi, type Mock } from "vitest";
import type {
  handleSamplingRequest,
  SamplingCompletionResult,
  SamplingHandlerOptions,
  SamplingModel,
} from "../../../sampling-handler.ts";

export const sonnet: SamplingModel = {
  provider: "anthropic",
  id: "claude-sonnet",
  api: "anthropic-messages",
  name: "Claude Sonnet",
  reasoning: false,
  cost: { input: 1, output: 2 },
  contextWindow: 200_000,
};

type SamplingRequest = Parameters<typeof handleSamplingRequest>[1];

export function samplingRequest(
  overrides: Partial<SamplingRequest["params"]> = {},
): SamplingRequest {
  return {
    method: "sampling/createMessage",
    params: {
      messages: [{ role: "user", content: { type: "text", text: "Hello" } }],
      maxTokens: 50,
      ...overrides,
    },
  };
}

export function samplingResult(
  overrides: Partial<SamplingCompletionResult> = {},
): SamplingCompletionResult {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Bonjour" }],
    provider: "anthropic",
    model: "claude-sonnet",
    usage: {
      input: 15,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    ...overrides,
  };
}

export function createSamplingRuntime({
  models = [sonnet],
  ...overrides
}: Partial<Omit<SamplingHandlerOptions, "modelRegistry">> & {
  models?: readonly SamplingModel[];
} = {}): {
  options: SamplingHandlerOptions;
  complete: Mock<SamplingHandlerOptions["modelRegistry"]["complete"]>;
  getApiKeyAndHeaders: Mock<SamplingHandlerOptions["modelRegistry"]["getApiKeyAndHeaders"]>;
} {
  const complete = vi
    .fn<SamplingHandlerOptions["modelRegistry"]["complete"]>()
    .mockImplementation(async () => samplingResult());
  const getApiKeyAndHeaders = vi
    .fn<SamplingHandlerOptions["modelRegistry"]["getApiKeyAndHeaders"]>()
    .mockResolvedValue({ ok: true });
  const options: SamplingHandlerOptions = {
    serverName: "i18n",
    autoApprove: true,
    modelRegistry: { getAvailable: () => models, complete, getApiKeyAndHeaders },
    getCurrentModel: () => undefined,
    getSignal: () => undefined,
    ...overrides,
  };
  return { options, complete, getApiKeyAndHeaders };
}
