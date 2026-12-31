import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { connectStartupServers } from "../../init-startup.ts";
import { loadMetadataCache, saveMetadataCache } from "../../metadata-cache.ts";
import { executeCall } from "../../proxy-call.ts";
import { McpServerManager } from "../../server-manager.ts";
import type { McpConfig } from "../../types.ts";
import { MAX_CONCURRENT_SERVER_CONNECTS } from "../../utils.ts";
import {
  entry,
  fillSlowServers,
  installRuntime,
  openActivation,
  openSession,
  trackCacheReplacements,
} from "./fresh-tool-discovery-harness.ts";

it.each([1500.5, Number.MAX_VALUE])(
  "connects an eager server with timeout %s without rejecting peer discovery",
  async (requestTimeoutMs) => {
    const host = await openActivation();
    const first = await host.wire();
    const second = await host.wire();
    const state = await host.initialize({
      config: {
        mcpServers: {
          first: { ...first.definition, lifecycle: "eager", requestTimeoutMs },
          second: { ...second.definition, lifecycle: "eager" },
        },
      },
    });
    expect(state.toolMetadata.get("first")?.[0]?.originalName).toBe("echo");
    expect(state.toolMetadata.get("second")?.[0]?.originalName).toBe("echo");
    expect(state.failureTracker.size).toBe(0);
  },
);

it("waits past the fast window for cold eager pins without waiting for cached peers", async () => {
  const fixture = await openActivation();
  const cold = await fixture.wire();
  const cached = await fixture.wire();
  cold.delay("tools/list");
  cached.delay("tools/list");
  const warm = { ...cached.definition, lifecycle: "eager" as const, directTools: ["pinned"] };
  const host = await openSession({
    mcpServers: {
      cold: { ...cold.definition, lifecycle: "eager", directTools: ["echo"] },
      warm,
    },
    settings: { freezeDirectTools: true },
  });
  saveMetadataCache({ version: 2, servers: { warm: entry(warm, "cached", Date.now()) } });
  onTestFinished(() => {
    cold.release();
    cached.release();
  });
  const start = host.start();
  await expect.poll(() => cold.started() && cached.started()).toBe(true);
  await delay(1100);
  cold.release();
  await start;
  expect(host.runtime.directToolsFrozen).toBe(true);
  expect(host.api.getActiveTools()).toContain("mcp__cold__echo");
  expect(host.api.getActiveTools()).toContain("mcp__warm__pinned");
  expect(cold.methods.filter((method) => method === "tools/list")).toHaveLength(1);
});

it.each(["eager", "lazy"] as const)(
  "gives cold %s pins only one host startup budget even with a longer RPC timeout",
  async (lifecycle) => {
    const fixture = await openActivation();
    const cold = await fixture.wire();
    cold.delay("tools/list");
    const host = await openSession({
      mcpServers: {
        cold: { ...cold.definition, lifecycle, directTools: true, requestTimeoutMs: 60_000 },
      },
      settings: { freezeDirectTools: true },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const start = host.start();
      await expect.poll(cold.started).toBe(true);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(host.runtime.directToolsFrozen).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(host.runtime.directToolsFrozen).toBe(true);
      await start;
      for (const toolName of ["tool_search", "codemode"]) {
        await host.discover(toolName);
        const ready = await host.runtime.getToolState();
        assert.ok(!("content" in ready));
      }
      expect(cold.methods.filter((method) => method === "tools/list")).toHaveLength(1);
    } finally {
      cold.release();
      vi.useRealTimers();
    }
  },
);

it("shares one foreground startup deadline across queued lazy pins", async () => {
  const fixture = await openActivation();
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {
    ...fillSlowServers(slow.definition, {
      lifecycle: "lazy",
      directTools: true,
      requestTimeoutMs: 60_000,
    }),
    queued: { ...queued.definition, lifecycle: "lazy", directTools: true },
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const settled = vi.fn<() => void>();
  const start = fixture
    .initialize({ config: { mcpServers }, backgroundEager: false })
    .finally(settled);
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(queued.methods).not.toContain("tools/list");
  } finally {
    vi.useRealTimers();
    slow.release();
    await start;
  }
  const state = await start;
  await expect.poll(() => state.toolMetadata.get("queued")?.[0]?.originalName).toBe("echo");
});

it("records a cold lazy pin timeout without waiting for the host deadline", async () => {
  const fixture = await openActivation();
  const cold = await fixture.wire({ legacy: true });
  cold.delay("initialize");
  const host = await openSession({
    mcpServers: {
      cold: { ...cold.definition, lifecycle: "lazy", directTools: true, requestTimeoutMs: 500 },
    },
  });
  const startup = host.start();
  try {
    await expect.poll(cold.started).toBe(true);
    await expect
      .poll(() => host.runtime.state?.failureMessages.get("cold"), { timeout: 2000 })
      .toMatch(/timed out after 500 ms/);
    expect(cold.methods.filter((method) => method === "initialize")).toHaveLength(1);
  } finally {
    cold.release();
    await startup;
  }
});

it("serves healthy eager tools while a peer stalls and records only that peer's timeout", async () => {
  const host = await openActivation();
  const slow = await host.wire({ legacy: true });
  const fast = await host.wire();
  slow.delay("initialize");
  const runtime = installRuntime(
    host,
    {
      mcpServers: {
        slow: { ...slow.definition, lifecycle: "eager", requestTimeoutMs: 2000 },
        fast: { ...fast.definition, lifecycle: "eager" },
      },
    },
    slow.release,
  );
  await host.runner.emit({ type: "session_start", reason: "startup" });
  await expect.poll(slow.started).toBe(true);
  await expect
    .poll(() => host.runner.getToolDefinition("mcp__fast__echo")?.exposure, {
      timeout: 1200,
    })
    .toBe("deferred");
  await expect
    .poll(() => loadMetadataCache()?.servers["fast"]?.tools[0]?.name, { timeout: 2000 })
    .toBe("echo");
  for (const toolName of ["tool_search", "codemode"]) {
    await host.runner.emitToolCall({
      type: "tool_call",
      toolCallId: toolName,
      toolName,
      input: {},
    });
    const ready = await runtime.getToolState();
    assert.ok(!("content" in ready));
    expect(ready.failureTracker.has("slow")).toBe(false);
    const call = await executeCall(ready, { serverOverride: "fast", toolName: "echo", args: {} });
    expect(call.details["error"]).toBeUndefined();
  }
  expect(fast.calls()).toBe(2);
  await expect.poll(() => runtime.state?.failureTracker.has("slow"), { timeout: 3000 }).toBe(true);
  expect(runtime.state?.failureTracker.has("fast")).toBe(false);
  expect(slow.methods.filter((method) => method === "initialize")).toHaveLength(1);
});

it.each([
  ["omitted", undefined],
  ["false", false],
] as const)(
  "persists foreground eager catalogs when background eager is %s",
  async (_label, backgroundEager) => {
    const host = await openActivation();
    const first = await host.wire();
    const second = await host.wire();
    const config: McpConfig = {
      mcpServers: {
        first: { ...first.definition, lifecycle: "eager" },
        second: { ...second.definition, lifecycle: "eager" },
      },
    };
    const renames = trackCacheReplacements();
    const state = await host.initialize(
      backgroundEager === undefined ? { config } : { config, backgroundEager },
    );
    expect(state.toolMetadata.get("first")?.[0]?.originalName).toBe("echo");
    expect(state.toolMetadata.get("second")?.[0]?.originalName).toBe("echo");
    const stored = loadMetadataCache()?.servers;
    expect(stored?.["first"]?.tools[0]?.name).toBe("echo");
    expect(stored?.["second"]?.tools[0]?.name).toBe("echo");
    expect(renames.count()).toBe(1);
    expect(renames.syncCount()).toBe(0);
  },
);

it("persists eager metadata immediately when startup has no cache window", async () => {
  const fixture = await openActivation();
  const slow = await fixture.wire({ legacy: true });
  const fast = await fixture.wire();
  slow.delay("initialize");
  const mcpServers: McpConfig["mcpServers"] = {
    slow: { ...slow.definition, lifecycle: "eager" },
    fast: { ...fast.definition, lifecycle: "eager" },
  };
  const state = fixture.state({
    config: { mcpServers, settings: {} },
    metadataCacheEnabled: true,
  });
  const startup = connectStartupServers(state, Object.entries(mcpServers), {
    initial: undefined,
    runtime: state.owner.signal,
    isCurrent: state.owner.isActive,
  });
  try {
    await expect
      .poll(() => loadMetadataCache()?.servers["fast"]?.tools[0]?.name, { timeout: 2000 })
      .toBe("echo");
    expect(loadMetadataCache()?.servers["slow"]).toBeUndefined();
  } finally {
    slow.release();
    fast.release();
    await startup.completion.catch(() => undefined);
  }
});

it("keeps eager catalog writes batched when a peer fails inside the startup cache window", async () => {
  const fixture = await openActivation();
  const fast = await fixture.wire();
  const slow = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {
    fast: { ...fast.definition, lifecycle: "eager" },
    broken: { command: process.execPath, lifecycle: "eager" },
    slow: { ...slow.definition, lifecycle: "eager" },
  };
  const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: true });
  const failure = Promise.withResolvers<never>();
  const connect = state.manager.connect.bind(state.manager);
  vi.spyOn(state.manager, "connect").mockImplementation((name, ...args) =>
    name === "broken" ? failure.promise : connect(name, ...args),
  );
  const startup = connectStartupServers(state, Object.entries(mcpServers), {
    initial: undefined,
    runtime: state.owner.signal,
    isCurrent: state.owner.isActive,
    cacheWindow: { isExpired: () => false, expire: () => undefined },
  });
  try {
    await expect.poll(() => state.toolMetadata.has("fast")).toBe(true);
    failure.reject(new Error("eager peer failed"));
    await expect.poll(() => state.failureMessages.get("broken")).toBe("eager peer failed");
    expect(loadMetadataCache()).toBeNull();
    slow.release();
    await startup.completion;
    expect(Object.keys(loadMetadataCache()?.servers ?? {}).sort()).toEqual(["fast", "slow"]);
  } finally {
    slow.release();
    failure.reject(new Error("fixture shutting down"));
    await startup.completion;
  }
});

it("coalesces a background eager cohort and persists late catalogs", async () => {
  const host = await openActivation();
  const fastA = await host.wire();
  const fastB = await host.wire();
  const fastC = await host.wire();
  const late = await host.wire();
  const stalled = await host.wire({ legacy: true });
  late.delay("tools/list");
  stalled.delay("initialize");
  installRuntime(
    host,
    {
      mcpServers: {
        fastA: { ...fastA.definition, lifecycle: "eager" },
        fastB: { ...fastB.definition, lifecycle: "eager" },
        fastC: { ...fastC.definition, lifecycle: "eager" },
        late: { ...late.definition, lifecycle: "eager" },
        stalled: { ...stalled.definition, lifecycle: "eager", requestTimeoutMs: 60_000 },
      },
    },
    () => {
      stalled.release();
      late.release();
    },
  );
  const renames = trackCacheReplacements();
  await host.runner.emit({ type: "session_start", reason: "startup" });
  await expect.poll(stalled.started).toBe(true);
  await expect
    .poll(
      () => {
        const servers = loadMetadataCache()?.servers;
        return ["fastA", "fastB", "fastC"].map((name) => servers?.[name]?.tools[0]?.name);
      },
      { timeout: 2000 },
    )
    .toEqual(["echo", "echo", "echo"]);
  expect(loadMetadataCache()?.servers["late"]).toBeUndefined();
  expect(renames.count()).toBe(1);
  late.release();
  await expect
    .poll(() => loadMetadataCache()?.servers["late"]?.tools[0]?.name, { timeout: 2000 })
    .toBe("echo");
  expect(renames.count()).toBe(2);
  expect(loadMetadataCache()?.servers["stalled"]).toBeUndefined();
  expect(loadMetadataCache()?.servers["fastA"]?.tools[0]?.name).toBe("echo");
});

it("bounds eager launches until an occupied slot is released", async () => {
  const host = await openActivation();
  const slow = await host.wire({ legacy: true });
  slow.delay("initialize");
  const queued = await host.wire({ legacy: true });
  const mcpServers: McpConfig["mcpServers"] = {
    ...fillSlowServers(slow.definition, { lifecycle: "eager", requestTimeoutMs: 60_000 }),
    queued: { ...queued.definition, lifecycle: "eager" },
  };
  const initialization = host.initialize({ config: { mcpServers } });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "initialize").length, {
        timeout: 10_000,
      })
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    await delay(50);
    expect(queued.methods).not.toContain("initialize");
    expect(queued.methods).not.toContain("tools/list");
    slow.release();
    const state = await initialization;
    expect(queued.methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(queued.methods).toContain("tools/list");
    expect(state.toolMetadata.get("queued")?.[0]?.originalName).toBe("echo");
    expect(state.failureTracker.size).toBe(0);
  } finally {
    slow.release();
    await initialization.catch(() => undefined);
  }
}, 20_000);

it("releases an occupied eager slot when a per-server deadline fires", async () => {
  const host = await openActivation();
  const slow = await host.wire({ legacy: true });
  slow.delay("initialize");
  const queued = await host.wire({ legacy: true });
  const mcpServers: McpConfig["mcpServers"] = {
    ...fillSlowServers(slow.definition, { lifecycle: "eager", requestTimeoutMs: 60_000 }),
    queued: { ...queued.definition, lifecycle: "eager" },
  };
  const deadlines = Array.from(
    { length: MAX_CONCURRENT_SERVER_CONNECTS },
    () => new AbortController(),
  );
  let deadlineIndex = 0;
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((timeoutMs) => {
    const controller = deadlines[deadlineIndex++];
    return controller?.signal ?? realTimeout(timeoutMs);
  });
  const initialization = host.initialize({ config: { mcpServers } });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "initialize").length, {
        timeout: 10_000,
      })
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    expect(queued.methods).not.toContain("initialize");
    for (const deadline of deadlines) {
      deadline.abort();
    }
    const state = await initialization;
    expect(queued.methods).toContain("initialize");
    expect(queued.methods).toContain("tools/list");
    expect(state.toolMetadata.get("queued")?.[0]?.originalName).toBe("echo");
    expect(state.failureTracker.has("queued")).toBe(false);
    for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
      expect(state.failureMessages.get(`slow${index}`)).toMatch(/timed out after 60000 ms/);
    }
  } finally {
    timeout.mockRestore();
    slow.release();
    await initialization.catch(() => undefined);
  }
}, 20_000);

it("prioritizes cold pins ahead of queued warm eager servers", async () => {
  const host = await openActivation();
  const slow = await host.wire({ legacy: true });
  slow.delay("initialize");
  const cold = await host.wire();
  cold.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {
    ...fillSlowServers(
      slow.definition,
      { lifecycle: "eager", requestTimeoutMs: 60_000 },
      MAX_CONCURRENT_SERVER_CONNECTS,
      "warm",
    ),
    cold: { ...cold.definition, lifecycle: "eager", directTools: ["echo"] },
  };
  const initialization = host.initialize({ config: { mcpServers } });
  try {
    await expect.poll(() => cold.methods, { timeout: 10_000 }).toContain("tools/list");
    await expect
      .poll(() => slow.methods.filter((method) => method === "initialize").length, {
        timeout: 10_000,
      })
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS - 1);
    cold.release();
    slow.release();
    const state = await initialization;
    expect(state.toolMetadata.get("cold")?.[0]?.originalName).toBe("echo");
  } finally {
    cold.release();
    slow.release();
    await initialization.catch(() => undefined);
  }
}, 20_000);

it("notifies once when both attempts to start an eager cold pin fail", async () => {
  const fixture = await openActivation();
  const connect = vi.spyOn(McpServerManager.prototype, "connect");
  const state = await fixture.initialize({
    config: {
      mcpServers: {
        bad: {
          command: process.execPath,
          args: ["-e", "process.exit(1)"],
          lifecycle: "eager",
          directTools: ["echo"],
        },
      },
    },
  });
  expect(connect).toHaveBeenCalledTimes(2);
  expect(state.failureMessages.has("bad")).toBe(true);
  expect(fixture.ui.notify.mock.calls.filter(([, level]) => level === "error")).toHaveLength(1);
});

it("does not immediately retry a cold pin after a typed ENOENT spawn failure", async () => {
  const connect = vi.spyOn(McpServerManager.prototype, "connect");
  const host = await openSession({
    mcpServers: {
      bad: {
        command: "/definitely/not/a/real/exe-ws4-cold-pin",
        args: [],
        lifecycle: "eager",
        directTools: ["echo"],
      },
    },
  });
  await host.start();
  expect(connect).toHaveBeenCalledTimes(1);
  const state = await host.runtime.getToolState();
  assert.ok(!("content" in state));
  expect(state.failureMessages.get("bad")).toContain("ENOENT");
}, 20_000);
