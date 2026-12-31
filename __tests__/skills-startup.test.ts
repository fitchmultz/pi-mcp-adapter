import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { HostSkillsTracker } from "../mcp-skills-store.ts";
import type { McpConfig } from "../types.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

const configCases: { mode: string; config: McpConfig }[] = [
  {
    mode: "globally disabled",
    config: {
      settings: { exposeSkills: false },
      mcpServers: { live: { command: "unused", lifecycle: "eager" } },
    },
  },
  {
    mode: "disabled on the eager server",
    config: {
      mcpServers: { live: { command: "unused", lifecycle: "eager", exposeSkills: false } },
    },
  },
  { mode: "lazy", config: { mcpServers: { live: { command: "unused", lifecycle: "lazy" } } } },
  {
    mode: "lazy keep-alive",
    config: { mcpServers: { live: { command: "unused", lifecycle: "lazy-keep-alive" } } },
  },
];

it.each(configCases)("skips the skill startup grace period when $mode", async ({ config }) => {
  const { context, dispose } = await createTestExtensionContext();
  onTestFinished(dispose);
  const pendingInit = Promise.withResolvers<never>();
  const tracker = new HostSkillsTracker();
  const begin = performance.now();
  const discovered = await tracker.discover({
    ctx: context,
    readHostState: () => ({
      initPromise: pendingInit.promise,
      startPromise: null,
      state: null,
      config,
    }),
  });
  expect(discovered).toBeUndefined();
  expect(performance.now() - begin).toBeLessThan(1_000);
});

it("captures Pi context before it goes stale and spends one grace budget across startup", async () => {
  const native = await createTestExtensionContext();
  onTestFinished(native.dispose);
  const starting = Promise.withResolvers<undefined>();
  const pendingInit = Promise.withResolvers<never>();
  const tracker = new HostSkillsTracker({ startupDiscoveryWaitMs: 1_000 });
  const clock = vi.spyOn(globalThis.performance, "now").mockReturnValue(1_000);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const discovery = tracker.discover({
    ctx: native.context,
    readHostState: () => ({
      state: null,
      startPromise: starting.promise,
      initPromise: pendingInit.promise,
    }),
  });
  native.runner.invalidate("previous Pi context");
  clock.mockReturnValue(2_000);
  starting.resolve(undefined);
  await expect(
    Promise.race([discovery, delay(250, "waited for initialization", { ref: false })]),
  ).resolves.toBeUndefined();
});
