import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createPromptCommand } from "../../prompts.ts";
import type { PromptMetadata } from "../../types.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import { createInMemoryPeer, defaultPeerReply, stdioDef } from "./fixtures/manager-peer.ts";

const brief: PromptMetadata = {
  serverName: "demo",
  originalName: "brief",
  commandName: "mcp__demo__brief",
  description: "Brief",
  arguments: [{ name: "topic", required: false }],
};

async function setup(
  onRequest: NonNullable<NonNullable<Parameters<typeof createInMemoryPeer>[1]>["onRequest"]>,
) {
  const t = await connectionTestContext();
  const host = await createTestExtensionContext();
  t.defer(host.dispose);
  const manager = t.manager();
  const peer = createInMemoryPeer(t, { onRequest });
  manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
  const state = createTestState({
    manager,
    config: { mcpServers: { demo: stdioDef } },
    promptMetadata: new Map([["demo", [brief]]]),
  });
  t.defer(() => state.owner.stop());
  const notify = vi.fn<typeof host.commandContext.ui.notify>();
  const sendUserMessage = vi.spyOn(host.api, "sendUserMessage").mockImplementation(() => undefined);
  return {
    host,
    state,
    notify,
    sendUserMessage,
    context: { ...host.commandContext, hasUI: true, ui: { ...host.commandContext.ui, notify } },
  };
}

const capabilities = { prompts: {}, completions: {} };

describe("MCP prompt lifecycle", () => {
  it("requests completions for the current prompt, then stops after removal", async () => {
    const requests: Record<string, unknown>[] = [];
    const { host, state } = await setup((method, params) => {
      if (method === "completion/complete") {
        requests.push(params);
        return { completion: { values: ["us-east"] } };
      }
      return defaultPeerReply(method, capabilities);
    });
    await state.manager.connect("demo", stdioDef);
    const current = {
      ...brief,
      originalName: "renamed",
      arguments: [{ name: "region", required: false }],
    };
    let active: PromptMetadata | undefined = current;
    const command = createPromptCommand(
      host.api,
      () => state,
      brief,
      () => active,
    );
    assert.ok(command.getArgumentCompletions);

    expect(await command.getArgumentCompletions("us")).toEqual([
      { value: "us-east", label: "us-east" },
    ]);
    active = undefined;
    expect(await command.getArgumentCompletions("us")).toBeNull();
    expect(requests).toEqual([
      {
        ref: { type: "ref/prompt", name: "renamed" },
        argument: { name: "region", value: "us" },
      },
    ]);
  });

  it.each(["command", "completion"] as const)(
    "suppresses a late %s result after the session stops",
    async (operation) => {
      const requested = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const methodToHold = operation === "command" ? "prompts/get" : "completion/complete";
      const { host, state, context, sendUserMessage } = await setup(async (method) => {
        if (method === "prompts/list") {
          return { prompts: [{ name: brief.originalName, arguments: brief.arguments }] };
        }
        if (method === methodToHold) {
          requested.resolve(undefined);
          await release.promise;
        }
        return defaultPeerReply(method, capabilities);
      });
      await state.manager.connect("demo", stdioDef);
      const command = createPromptCommand(host.api, () => state, brief);
      assert.ok(command.getArgumentCompletions);
      const pending =
        operation === "command"
          ? command.handler("", context)
          : command.getArgumentCompletions("a");
      await requested.promise;
      const stopped = state.owner.stop("session ended");
      release.resolve(undefined);
      await stopped;

      await expect(pending).resolves.toBe(operation === "command" ? undefined : null);
      expect(sendUserMessage).not.toHaveBeenCalled();
    },
  );

  it("does not fetch or deliver a prompt for a cancelled command", async () => {
    const methods: string[] = [];
    const { host, state, context, notify, sendUserMessage } = await setup((method) => {
      methods.push(method);
      return defaultPeerReply(method, capabilities);
    });

    await createPromptCommand(host.api, () => state, brief).handler("", {
      ...context,
      signal: AbortSignal.abort(new Error("cancelled")),
    });

    expect(methods).not.toContain("prompts/get");
    expect(notify).not.toHaveBeenCalled();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});
