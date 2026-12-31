import { ProtocolErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  handleSamplingRequest,
  type SamplingCompletionResult,
  type SamplingModelAuth,
  type SamplingUIContext,
  type SamplingUsageRecord,
} from "../../sampling-handler.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import {
  createSamplingRuntime,
  samplingRequest,
  samplingResult,
  sonnet,
} from "./fixtures/sampling-runtime.ts";

describe("MCP sampling input and cancellation", () => {
  it.each([
    ...[0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map(
      (maxTokens) => ({ maxTokens }),
    ),
    ...[-0.1, Number.NaN, Number.POSITIVE_INFINITY].map((temperature) => ({ temperature })),
  ])("rejects invalid sampling bounds %j before model completion", async (params) => {
    const { options, complete } = createSamplingRuntime();
    await expect(handleSamplingRequest(options, samplingRequest(params))).rejects.toMatchObject({
      code: ProtocolErrorCode.InvalidParams,
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it("passes a supported temperature above 1 through to the model", async () => {
    const { options, complete } = createSamplingRuntime();
    await handleSamplingRequest(options, samplingRequest({ temperature: 1.8 }));
    expect(requireValue(complete.mock.calls[0])[2]?.temperature).toBe(1.8);
  });

  it.each(["auth", "request approval", "model", "response approval"] as const)(
    "returns the abort reason while waiting for %s",
    async (stage) => {
      const controller = new AbortController();
      const entered = Promise.withResolvers<undefined>();
      const hold = <T>(fallback: T) => {
        const blocked = Promise.withResolvers<T>();
        onTestFinished(() => blocked.resolve(fallback));
        return () => {
          entered.resolve(undefined);
          return blocked.promise;
        };
      };
      const confirm = vi.fn<SamplingUIContext["confirm"]>().mockResolvedValue(true);
      const { options, complete, getApiKeyAndHeaders } = createSamplingRuntime({
        autoApprove: stage === "auth" || stage === "model",
        getSignal: () => controller.signal,
        ui: { confirm },
      });
      switch (stage) {
        case "auth":
          getApiKeyAndHeaders.mockImplementationOnce(hold<SamplingModelAuth>({ ok: true }));
          break;
        case "model":
          complete.mockImplementationOnce(hold<SamplingCompletionResult>(samplingResult()));
          break;
        case "request approval":
          confirm.mockImplementationOnce(hold(false));
          break;
        case "response approval":
          confirm.mockResolvedValueOnce(true).mockImplementationOnce(hold(false));
          break;
      }

      const pending = handleSamplingRequest(options, samplingRequest());
      await entered.promise;
      const approvalSignal = confirm.mock.calls.at(-1)?.[2]?.signal;
      expect(approvalSignal).toBe(options.autoApprove ? undefined : controller.signal);
      const reason = new Error("session ended");
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    },
  );

  it("does not show a response if the turn aborts after recording billed usage", async () => {
    const controller = new AbortController();
    const reason = new Error("turn ended after completion");
    const confirm = vi.fn<SamplingUIContext["confirm"]>().mockResolvedValue(true);
    const recordUsage = vi.fn<(record: SamplingUsageRecord) => void>(() =>
      controller.abort(reason),
    );
    const { options } = createSamplingRuntime({
      autoApprove: false,
      ui: { confirm },
      recordUsage,
      getSignal: () => controller.signal,
    });

    await expect(handleSamplingRequest(options, samplingRequest())).rejects.toBe(reason);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("uses the requested model when the provider returns an empty response model", async () => {
    const recordUsage = vi.fn<(record: SamplingUsageRecord) => void>();
    const { options, complete } = createSamplingRuntime({ recordUsage });
    complete.mockResolvedValueOnce(samplingResult({ responseModel: "" }));

    const result = await handleSamplingRequest(options, samplingRequest());
    expect(result.model).toBe(`${sonnet.provider}/${sonnet.id}`);
    expect(recordUsage.mock.calls[0]?.[0].model).toBe(sonnet.id);
  });
});
