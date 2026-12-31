import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createMcpAdapter } from "../../index.ts";
import { McpTraceWriter } from "../../mcp-trace.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { callbackHost, callbackRuntime } from "./fixtures/callback-lifetime.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";

it.each(["beforeExecute", "onToolCall"] as const)(
  "owns the underlying %s callback beyond abortable cancellation",
  async (kind) => {
    const t = await connectionTestContext();
    const f = await t.wire();
    const h = await callbackHost(t);
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    let armed = false;
    const callback = async () => {
      if (!armed) {
        return;
      }
      entered.resolve();
      await gate.promise;
      await writeFile(join(t.directory, kind + ".persisted"), "SYNTHETIC-CALLBACK-COMPLETED");
    };
    createMcpAdapter({
      config: f.config,
      ...(kind === "beforeExecute"
        ? { beforeExecute: callback }
        : {
            onToolCall: async (event: { phase: string }) => {
              if (event.phase === "after") {
                await callback();
              }
            },
          }),
    })(h.pi);
    t.defer(async () => {
      gate.resolve();
      await h.handlers.get("session_shutdown")();
    });
    await h.handlers.get("session_start")({}, h.ctx);
    const tool = h.tool("mcp");
    await tool.execute("connect", { action: "connect", server: f.name });
    armed = true;
    const controller = new AbortController();
    const operation = tool.execute(
      "call",
      { action: "call", tool: "echo", server: f.name },
      controller.signal,
    );
    const observed = operation.catch((error: unknown) => error);
    await entered.promise;
    controller.abort(new Error("synthetic cancellation"));
    await observed;
    gate.resolve();
    await expect
      .poll(async () =>
        readFile(join(t.directory, kind + ".persisted"), "utf8").catch(() => "pending"),
      )
      .toBe("SYNTHETIC-CALLBACK-COMPLETED");
    const prior = f.calls();
    armed = false;
    await tool.execute("next", { action: "call", tool: "echo", server: f.name });
    expect(f.calls()).toBe(prior + 1);
  },
);

it("does not couple optional trace path failures to clean shutdown", async () => {
  const t = await connectionTestContext();
  const f = await t.wire();
  const parent = join(t.directory, "not-a-directory");
  await writeFile(parent, "fixture");
  requireValue(f.config.settings).trace = { enabled: true, file: join(parent, "trace.jsonl") };
  const state = await callbackRuntime(t, f.config);
  await requireValue(state.manager.getConnection(f.name)).client.callTool({
    name: "echo",
    arguments: {},
  });
  await expect(state.owner.stop()).resolves.toBeUndefined();
});

it("retains failed native disposal until an explicit close really retries cleanup", async () => {
  const t = await connectionTestContext();
  const f = await t.wire();
  const state = await callbackRuntime(t, f.config);
  const transport = requireValue(state.manager.getConnection(f.name)).transport;
  const close = vi
    .spyOn(transport, "close")
    .mockRejectedValueOnce(new Error("synthetic close failure"));
  await expect(state.manager.close(f.name)).rejects.toThrow("cleanup failed");
  await state.manager.connect(f.name, f.definition);
  await expect(state.manager.close(f.name)).resolves.toBeUndefined();
  expect(close).toHaveBeenCalledTimes(2);
});

it("makes trace persistence failures observable only at strict persistence boundaries", async () => {
  const t = await connectionTestContext();
  const failure = new Error("synthetic disk failure");
  const writer = new McpTraceWriter({
    filePath: join(t.directory, "trace-fail"),
    writeFile: async () => {
      throw failure;
    },
  });
  await expect(writer.flush()).resolves.toBeUndefined();
  await expect(writer.flush(true)).rejects.toBe(failure);
});
