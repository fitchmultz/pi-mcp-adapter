import { describe, expect, it } from "vitest";
import { Client, InMemoryTransport, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { handleSamplingRequest, registerSamplingHandler } from "../../sampling-handler.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createSamplingRuntime, samplingRequest, sonnet } from "./fixtures/sampling-runtime.ts";

const haiku = {
  ...sonnet,
  id: "claude-haiku-fast",
  name: "Claude Haiku Fast",
  cost: { input: 0.1, output: 0.2 },
  contextWindow: 64_000,
};
const opus = {
  ...sonnet,
  id: "claude-opus-smart",
  name: "Claude Opus Smart",
  reasoning: true,
  cost: { input: 15, output: 75 },
  contextWindow: 1_000_000,
};
const gemini = {
  ...sonnet,
  provider: "google",
  id: "gemini-2.5-flash",
  api: "google-generative-ai",
  name: "Gemini 2.5 Flash",
};

describe("MCP sampling model preferences", () => {
  it.each([
    { label: "cost", modelPreferences: { costPriority: 1 }, current: opus, selected: haiku },
    { label: "speed", modelPreferences: { speedPriority: 1 }, current: opus, selected: haiku },
    {
      label: "intelligence",
      modelPreferences: { intelligencePriority: 1 },
      current: haiku,
      selected: opus,
    },
    {
      label: "intelligence among hinted models",
      modelPreferences: { hints: [{ name: "claude" }], intelligencePriority: 1 },
      current: haiku,
      selected: opus,
    },
  ])(
    "prioritizes $label when choosing a model",
    async ({ modelPreferences, current, selected }) => {
      const { options, complete } = createSamplingRuntime({
        models: [sonnet, haiku, opus],
        getCurrentModel: () => current,
      });

      await handleSamplingRequest(options, samplingRequest({ modelPreferences }));

      expect(requireValue(complete.mock.calls[0])[0].id).toBe(selected.id);
    },
  );

  it.each([
    {
      label: "trimmed case-insensitive model ID",
      names: [" HAIKU "],
      current: opus,
      selected: haiku,
    },
    { label: "display name", names: ["2.5 Flash"], current: opus, selected: gemini },
    { label: "provider and model ID", names: ["google/gemini"], current: opus, selected: gemini },
    {
      label: "first of several matching hints",
      names: ["gemini", "haiku"],
      current: opus,
      selected: gemini,
    },
    {
      label: "a hinted current model absent from the registry",
      names: ["opus"],
      current: opus,
      selected: opus,
    },
    { label: "the current model without hints", names: [], current: opus, selected: opus },
  ])("uses $label for sampling", async ({ names, current, selected }) => {
    const { options, complete } = createSamplingRuntime({
      models: [haiku, gemini],
      getCurrentModel: () => current,
    });

    await handleSamplingRequest(
      options,
      samplingRequest(
        names.length > 0 ? { modelPreferences: { hints: names.map((name) => ({ name })) } } : {},
      ),
    );

    expect(requireValue(complete.mock.calls[0])[0].id).toBe(selected.id);
  });

  it("falls back to an authenticated model when the preferred one has no credentials", async () => {
    const { options, complete, getApiKeyAndHeaders } = createSamplingRuntime({
      models: [haiku, opus],
      getCurrentModel: () => opus,
    });
    getApiKeyAndHeaders.mockImplementation(async (candidate) =>
      candidate.id === haiku.id ? { ok: false, error: "missing key" } : { ok: true },
    );

    await handleSamplingRequest(
      options,
      samplingRequest({ modelPreferences: { hints: [{ name: "haiku" }] } }),
    );

    expect(getApiKeyAndHeaders.mock.calls.map(([model]) => model.id)).toEqual([haiku.id, opus.id]);
    expect(requireValue(complete.mock.calls[0])[0].id).toBe(opus.id);
  });

  it("reports a protocol error without retrying identical unauthenticated models", async () => {
    const { options, complete, getApiKeyAndHeaders } = createSamplingRuntime({
      getCurrentModel: () => sonnet,
    });
    getApiKeyAndHeaders.mockResolvedValue({ ok: false, error: "no key" });

    await expect(
      handleSamplingRequest(
        options,
        samplingRequest({ modelPreferences: { hints: [{ name: "sonnet" }] } }),
      ),
    ).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
    expect(getApiKeyAndHeaders).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  });

  it("throws ProtocolError with standard JSON-RPC codes over a real MCP server wire", async () => {
    const { options, complete } = createSamplingRuntime();
    const server = new McpServer(
      { name: "sampling-wire", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.registerTool("sample_tools", { inputSchema: z.object({}) }, async (_args, ctx) => {
      try {
        await ctx.mcpReq.send({
          method: "sampling/createMessage",
          params: {
            messages: [{ role: "user", content: { type: "text", text: "hi" } }],
            maxTokens: 16,
            tools: [{ name: "unused", inputSchema: { type: "object", properties: {} } }],
          },
        });
        return { content: [{ type: "text" as const, text: "unexpected" }] };
      } catch (error) {
        const code =
          error !== null && typeof error === "object" && "code" in error ? error.code : null;
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text" as const, text: JSON.stringify({ code, message }) }] };
      }
    });

    const client = new Client(
      { name: "sampling-client", version: "1.0.0" },
      { capabilities: { sampling: {} } },
    );
    registerSamplingHandler(client, options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const outcome = await client.callTool({ name: "sample_tools", arguments: {} });
      const text = outcome.content.find((item) => item.type === "text")?.text ?? "{}";
      const parsed = z
        .object({ code: z.number().nullable(), message: z.string() })
        .parse(JSON.parse(text));
      expect(parsed.code).toBe(ProtocolErrorCode.InvalidParams);
      expect(parsed.message).toContain("MCP sampling tool use is not supported");

      expect(complete).not.toHaveBeenCalled();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
