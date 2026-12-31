import { describe, expect, it, vi } from "vitest";
import type { CreateMessageRequest } from "@modelcontextprotocol/client";
import {
  handleSamplingRequest,
  type SamplingModel,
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

describe("MCP sampling", () => {
  it("records billed completion before asking to return the response", async () => {
    const recordUsage = vi.fn<(record: SamplingUsageRecord) => void>();
    const billed = samplingResult({ responseModel: "claude-sonnet-actual" });
    const confirm = vi
      .fn<SamplingUIContext["confirm"]>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        expect(recordUsage).toHaveBeenCalledExactlyOnceWith({
          kind: "mcp_sampling",
          provider: "anthropic",
          model: "claude-sonnet-actual",
          usage: billed.usage,
          note: "i18n",
        });
        return false;
      });
    const { options, complete } = createSamplingRuntime({
      autoApprove: false,
      ui: { confirm },
      recordUsage,
    });
    complete.mockResolvedValueOnce(billed);

    await expect(handleSamplingRequest(options, samplingRequest())).rejects.toThrow(
      /sampling request was declined/u,
    );
  });

  it.each([
    ["error", /model call failed/u],
    ["aborted", /model call was aborted/u],
  ] as const)("does not record usage for a model call ending in %s", async (stopReason, error) => {
    const recordUsage = vi.fn<(record: SamplingUsageRecord) => void>();
    const { options, complete } = createSamplingRuntime({ recordUsage });
    complete.mockResolvedValueOnce(samplingResult({ stopReason }));

    await expect(handleSamplingRequest(options, samplingRequest())).rejects.toThrow(error);
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("converts approved MCP sampling requests through Pi's model runtime", async () => {
    const { options, complete } = createSamplingRuntime();
    const result = await handleSamplingRequest(
      options,
      samplingRequest({
        systemPrompt: "Translate tersely.",
        messages: [{ role: "user", content: { type: "text", text: "Hello" } }],
        maxTokens: 50,
        temperature: 0.2,
        metadata: { locale: "fr" },
      }),
    );

    const timestamp: unknown = expect.any(Number);
    expect(complete).toHaveBeenCalledWith(
      sonnet,
      {
        systemPrompt: "Translate tersely.",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Hello" }],
            timestamp,
          },
        ],
      },
      {
        maxTokens: 50,
        temperature: 0.2,
        metadata: { locale: "fr" },
        signal: undefined,
      },
    );
    expect(result).toEqual({
      role: "assistant",
      content: { type: "text", text: "Bonjour" },
      model: "anthropic/claude-sonnet",
      stopReason: "endTurn",
    });
  });

  it.each(
    ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"].flatMap((id) =>
      ["openai-responses", "azure-openai-responses", "openai-codex-responses"].map((api) => ({
        id,
        api,
      })),
    ),
  )("omits unsupported temperature for $id on $api", async ({ id, api }) => {
    const current = {
      ...sonnet,
      provider: "openai",
      id,
      api,
      compat: { sessionAffinityFormat: "openai-nosession" },
    };
    const { options, complete } = createSamplingRuntime({ getCurrentModel: () => current });

    await handleSamplingRequest(options, samplingRequest({ temperature: 0.4 }));

    const completionOptions = requireValue(complete.mock.calls[0])[2];
    expect(completionOptions).not.toHaveProperty("temperature");
    expect(completionOptions).toHaveProperty("maxTokens", 50);
  });

  it.each([
    {
      provider: "anthropic",
      id: "claude-opus-4-7",
      api: "anthropic-messages",
      support: false,
      expected: undefined,
    },
    {
      provider: "openai",
      id: "gpt-6-astra",
      api: "openai-responses",
      support: true,
      expected: 0.4,
    },
    {
      provider: "openai",
      id: "gpt-6-luna",
      api: "openai-responses",
      support: "effort-none",
      expected: 0.4,
    },
  ])(
    "honors $id temperature compatibility of $support",
    async ({ provider, id, api, support, expected }) => {
      const current: SamplingModel = {
        ...sonnet,
        provider,
        id,
        api,
        compat: { supportsTemperature: support },
      };
      const { options, complete } = createSamplingRuntime({ getCurrentModel: () => current });

      await handleSamplingRequest(options, samplingRequest({ temperature: 0.4 }));

      const completionOptions = requireValue(complete.mock.calls[0])[2];
      expect(completionOptions?.temperature).toBe(expected);
      expect(Object.hasOwn(completionOptions ?? {}, "temperature")).toBe(expected !== undefined);
    },
  );

  it("does not sample when approval is required and there is no UI", async () => {
    const { options, complete } = createSamplingRuntime({ autoApprove: false });

    await expect(handleSamplingRequest(options, samplingRequest())).rejects.toThrow(
      "MCP sampling requires interactive approval",
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it("asks for approval with inspectable request and response content", async () => {
    const ui = { confirm: vi.fn<SamplingUIContext["confirm"]>().mockResolvedValue(true) };
    const { options } = createSamplingRuntime({ autoApprove: false, ui });

    await handleSamplingRequest(
      options,
      samplingRequest({
        systemPrompt: "Translate tersely.",
        messages: [
          { role: "user", content: { type: "text", text: "Hello" } },
          {
            role: "assistant",
            content: [
              { type: "text", text: "French:" },
              { type: "text", text: "Bonjour" },
            ],
          },
        ],
        maxTokens: 50,
      }),
    );

    expect(ui.confirm).toHaveBeenCalledTimes(2);
    expect(requireValue(ui.confirm.mock.calls[0])[0]).toBe("Approve MCP sampling request");
    expect(requireValue(ui.confirm.mock.calls[0])[1]).toContain("System: Translate tersely.");
    expect(requireValue(ui.confirm.mock.calls[0])[1]).toContain("1. user: Hello");
    expect(requireValue(ui.confirm.mock.calls[0])[1]).toContain("2. assistant: French:\nBonjour");
    expect(requireValue(ui.confirm.mock.calls[1])[0]).toBe("Return MCP sampling response");
    expect(requireValue(ui.confirm.mock.calls[1])[1]).toContain("Bonjour");
  });

  it("sanitizes terminal formatting in sampling approvals without collapsing line breaks", async () => {
    const ui = { confirm: vi.fn<SamplingUIContext["confirm"]>().mockResolvedValue(true) };
    const { options, complete } = createSamplingRuntime({
      autoApprove: false,
      ui,
      serverName: "\u001b[31mi18n\u001b[0m",
    });
    complete.mockResolvedValueOnce(
      samplingResult({
        content: [{ type: "text", text: "\u001b[32mBonjour\u001b[0m\r\nSecond line" }],
      }),
    );

    await handleSamplingRequest(
      options,
      samplingRequest({
        systemPrompt: "\u001b[31mTranslate\u001b[0m\r\nKeep lines.",
        messages: [
          {
            role: "user",
            content: { type: "text", text: "Hello\r\n\u001b]0;window title\u0007there" },
          },
        ],
        maxTokens: 50,
      }),
    );

    const requestApproval = requireValue(ui.confirm.mock.calls[0])[1];
    const responseApproval = requireValue(ui.confirm.mock.calls[1])[1];
    expect(requestApproval).toContain("1. user: Hello\nthere");
    expect(requestApproval).toContain("System: Translate\nKeep lines.");
    expect(responseApproval).toContain("Bonjour\nSecond line");
    for (const message of [requestApproval, responseApproval]) {
      expect(message).not.toMatch(/[\u001b\r\u0007]/);
      expect(message).not.toContain("window title");
    }
  });

  const unsupported: Array<{ label: string; params: Partial<CreateMessageRequest["params"]> }> = [
    {
      label: "image content",
      params: {
        messages: [
          { role: "user", content: { type: "image", data: "abc", mimeType: "image/png" } },
        ],
      },
    },
    {
      label: "audio content",
      params: {
        messages: [
          { role: "user", content: { type: "audio", data: "abc", mimeType: "audio/wav" } },
        ],
      },
    },
    { label: "context inclusion", params: { includeContext: "thisServer" } },
  ];
  it.each(unsupported)(
    "rejects unsupported $label before model completion",
    async ({ label, params }) => {
      const { options, complete } = createSamplingRuntime();
      await expect(handleSamplingRequest(options, samplingRequest(params))).rejects.toThrow(
        `MCP sampling ${label} is not supported`,
      );
      expect(complete).not.toHaveBeenCalled();
    },
  );
});
