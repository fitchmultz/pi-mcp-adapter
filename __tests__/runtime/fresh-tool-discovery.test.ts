import assert from "node:assert/strict";
import fs, { writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { McpHostRuntime } from "../../host-runtime.ts";
import * as metadataCache from "../../metadata-cache.ts";
import { bootstrapDirectTools, connectStartupServers } from "../../init-startup.ts";
import { MAX_CONCURRENT_SERVER_CONNECTS } from "../../utils.ts";
import { HostSession } from "../../host-session.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import {
  getMetadataCachePath,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { executeCall } from "../../proxy-call.ts";
import { catalogAuthHash, verifiedCatalogEntry } from "../../catalog-auth.ts";
import { McpServerManager } from "../../server-manager.ts";
import type { McpConfig } from "../../types.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { createLifecycleHost } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { entry } from "./fresh-tool-discovery-harness.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.unstubAllEnvs();
});

async function session(config: McpConfig) {
  const host = await createTestExtensionContext("builtin");
  vi.stubEnv("PI_CODING_AGENT_DIR", host.context.cwd);
  cleanups.push(() => host.dispose());
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  cleanups.push(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  return {
    ...host,
    runtime,
    start: () => host.runner.emit({ type: "session_start", reason: "startup" }),
    turn: () =>
      host.runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "test" },
        { cwd: host.context.cwd },
      ),
    discover: () =>
      host.runner.emitToolCall({
        type: "tool_call",
        toolCallId: "discover",
        toolName: "tool_search",
        input: {},
      }),
  };
}

it.each([true, false])(
  "adopts peer catalogs before and after lazy activation (frozen: %s)",
  async (frozen) => {
    const docs = {
      url: "https://docs.example.invalid/mcp",
      auth: false as const,
      directTools: ["pinned"],
    };
    const host = await session({
      mcpServers: { docs },
      settings: { freezeDirectTools: frozen, toolPrefix: "none" },
    });
    const start = Date.now() - 10_000;
    const publish = (name: string, index: number) =>
      saveMetadataCache({
        version: 2,
        servers: { docs: entry(docs, name, start + index) },
      });
    publish("original", 1);
    await host.start();
    const first = await host.turn();
    const active = host.api.getActiveTools();
    expect(active).toContain("pinned");
    const lookup = host.runner.getToolDefinition("lookup");
    assert.ok(lookup);
    const original = lookup.namespace?.description;
    expect(original).toBe("Instructions for original.");
    publish("second", 2);
    const next = await host.turn();
    expect(host.runtime.state).toBeNull();
    expect(host.runner.getToolDefinition("second")?.exposure).toBe("deferred");
    const ready = await host.runtime.getToolState();
    assert.ok(!("content" in ready));
    expect(ready.toolMetadata.get("docs")?.[2]?.originalName).toBe("second");
    publish("third", 3);
    await host.discover();
    expect(ready.toolMetadata.get("docs")?.[2]?.originalName).toBe("third");
    expect(ready.manager.getAllConnections().size).toBe(0);
    expect(host.runner.getToolDefinition("third")?.namespace).toMatchObject({
      description: frozen ? original : "Instructions for third.",
      instructions: "Instructions for third.",
    });
    expect(host.runner.getToolDefinition("lookup")?.description).toBe("lookup for third");
    expect(host.runner.getToolDefinition("pinned")?.description).toBe(
      frozen ? "pinned for original" : "pinned for third",
    );
    expect(host.api.getActiveTools()).toEqual(active);
    expect(first.systemPromptOptions.sections["mcp_servers"]).toContain(
      "Instructions for original.",
    );
    expect(next.systemPromptOptions.sections["mcp_servers"]).toContain(
      frozen ? "Instructions for original." : "Instructions for second.",
    );
    writeFileSync(
      getMetadataCachePath(),
      JSON.stringify({
        version: 2,
        servers: {
          docs: { ...entry(docs, "older", start + 4), toolsFetchedAt: start + 2 },
        },
      }),
    );
    await host.discover();
    expect(ready.toolMetadata.get("docs")?.[2]?.originalName).toBe("third");
  },
);

it("ignores a mismatched private identity, invalid configuration and unresolved URL without blocking other servers", async () => {
  const docs = { url: "https://docs.example.invalid", headers: { "X-Group": "sample" } };
  const missing = { url: "https://${MCP_FIXTURE_UNSET_HOST}/mcp" };
  const local = { command: process.execPath, args: ["--version"], cwd: process.cwd() };
  const host = await session({ mcpServers: { docs, local, missing } });
  vi.stubEnv("MCP_FIXTURE_UNSET_HOST", undefined);
  await host.start();
  const ready = await host.runtime.getToolState();
  assert.ok(!("content" in ready));
  const now = Date.now() - 500;
  const privateEntry = {
    ...entry(docs, "private", now),
    toolsCacheScope: "private" as const,
    authContextHash: "different",
  };
  expect(await verifiedCatalogEntry("missing", missing, privateEntry)).toBeUndefined();
  saveMetadataCache({
    version: 2,
    servers: {
      docs: privateEntry,
      local: entry(local, "available", now),
      missing: privateEntry,
    },
  });
  await host.discover();
  expect(ready.toolMetadata.has("docs")).toBe(false);
  expect(ready.toolMetadata.has("missing")).toBe(false);
  expect(ready.toolMetadata.get("local")?.[2]?.originalName).toBe("available");
  const authContextHash = catalogAuthHash("docs", docs);
  assert.ok(authContextHash !== undefined);
  expect(authContextHash).toMatch(/^[a-f0-9]{64}$/);
  saveMetadataCache({
    version: 2,
    servers: {
      docs: { ...privateEntry, authContextHash },
      local: entry(docs, "wrong_config", now + 1),
    },
  });
  await host.discover();
  expect(ready.toolMetadata.get("docs")?.[2]?.originalName).toBe("private");
  expect(ready.toolMetadata.get("local")?.[2]?.originalName).toBe("available");
  saveMetadataCache({
    version: 2,
    servers: {
      docs: {
        ...entry(docs, "shared", now + 2),
        toolsCacheScope: "public",
        authContextHash: "different",
      },
    },
  });
  await host.discover();
  expect(ready.toolMetadata.get("docs")?.[2]?.originalName).toBe("shared");
});

it("retains the latest unchanged push time across idle disconnect without writing or publishing", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({ capabilities: { tools: { listChanged: true } } });
  const config = { mcpServers: { demo: wire.definition } };
  const state = await host.initialize({ config });
  await executeCall(state, { serverOverride: "demo", toolName: "echo", args: {} });
  const sessionState = new HostSession();
  sessionState.begin(state.owner);
  sessionState.ready(state);
  const cached = loadMetadataCache()?.servers["demo"];
  assert.ok(cached?.toolsFetchedAt !== undefined);
  const now = cached.toolsFetchedAt + 200;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const updated = vi.fn<() => void>();
  state.onToolMetadataUpdated = updated;
  wire.notify("notifications/tools/list_changed", {});
  await expect.poll(() => state.toolCatalogs?.get("demo")?.fetchedAt).toBe(now);
  expect(loadMetadataCache()?.servers["demo"]?.toolsFetchedAt).toBe(cached.toolsFetchedAt);
  expect(updated).not.toHaveBeenCalled();
  await state.manager.close("demo");
  saveMetadataCache({
    version: 2,
    servers: {
      demo: { ...entry(wire.definition, "older", now), toolsFetchedAt: now - 100 },
    },
  });
  expect(await sessionState.adoptDiskCatalog(config)).toEqual({ changed: false, complete: true });
  expect(state.toolMetadata.get("demo")?.[0]?.originalName).toBe("echo");
});

it("rechecks a disk-only miss on one connection before dispatching", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire();
  saveMetadataCache({
    version: 2,
    servers: { demo: entry(wire.definition, "old", Date.now() - 500) },
  });
  const state = await host.initialize({ config: { mcpServers: { demo: wire.definition } } });
  expect(state.manager.getAllConnections().size).toBe(0);
  const result = await executeCall(state, { serverOverride: "demo", toolName: "echo", args: {} });
  expect(result.details["error"]).toBeUndefined();
  expect(wire.calls()).toBe(1);
  expect(wire.methods.filter((method) => method === "tools/list")).toHaveLength(1);
  expect(loadMetadataCache()?.servers["demo"]?.tools[0]?.name).toBe("echo");
});

it.each([1500.5, Number.MAX_VALUE])(
  "connects an eager server with timeout %s without rejecting peer discovery",
  async (requestTimeoutMs) => {
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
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

it.each(["saved tools", "working directory change"])(
  "waits for slow discovery before running the prompt: %s",
  async (reason) => {
    const fixture = await createActivationFixture();
    cleanups.push(() => fixture.dispose());
    const wire = await fixture.wire();
    const host = await createLifecycleHost();
    cleanups.push(() => host.dispose());
    const next = fs.mkdtempSync(`${fixture.directory}/project-`);
    const runtime = new McpHostRuntime(host.api, {
      config: { mcpServers: { saved: wire.definition } },
      transformConfig: (config, ctx) =>
        ctx.cwd === next
          ? { mcpServers: { saved: { ...wire.definition, directTools: true } } }
          : config,
    });
    runtime.install();
    const tool = "mcp__saved__echo";
    await host.handlers.get("session_start")({}, { cwd: fixture.directory });
    const context =
      reason === "saved tools"
        ? { cwd: fixture.directory, getPendingTools: () => [tool] }
        : { cwd: next };
    wire.delay("tools/list");
    try {
      const turn = host.handlers
        .emitBeforeAgentStart(context)
        .then(() => host.api.getAllTools().map(({ name }) => name));
      await expect.poll(wire.started).toBe(true);
      await delay(1100);
      wire.release();
      expect(await turn).toContain(tool);
    } finally {
      wire.release();
    }
  },
);

it("waits past the fast window for cold eager pins without waiting for cached peers", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const cold = await fixture.wire();
  const cached = await fixture.wire();
  cold.delay("tools/list");
  cached.delay("tools/list");
  const warm = { ...cached.definition, lifecycle: "eager" as const, directTools: ["pinned"] };
  const host = await session({
    mcpServers: {
      cold: { ...cold.definition, lifecycle: "eager", directTools: ["echo"] },
      warm,
    },
    settings: { freezeDirectTools: true },
  });
  saveMetadataCache({ version: 2, servers: { warm: entry(warm, "cached", Date.now()) } });
  cleanups.push(async () => {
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
    const fixture = await createActivationFixture();
    cleanups.push(() => fixture.dispose());
    const cold = await fixture.wire();
    cold.delay("tools/list");
    const host = await session({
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
        await host.runner.emitToolCall({
          type: "tool_call",
          toolCallId: toolName,
          toolName,
          input: {},
        });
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
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let i = 0; i < MAX_CONCURRENT_SERVER_CONNECTS; i++) {
    mcpServers[`slow${i}`] = {
      ...slow.definition,
      lifecycle: "lazy",
      directTools: true,
      requestTimeoutMs: 60_000,
    };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "lazy", directTools: true };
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

it.each(["remove", "disable", "reconfigure"] as const)(
  "skips queued lazy pins superseded by reconciliation: %s",
  async (scenario) => {
    const fixture = await createActivationFixture();
    cleanups.push(() => fixture.dispose());
    const slow = await fixture.wire();
    const queued = await fixture.wire();
    const replacement = await fixture.wire();
    slow.delay("tools/list");
    const mcpServers: McpConfig["mcpServers"] = {};
    for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
      mcpServers[`slow${index}`] = {
        ...slow.definition,
        lifecycle: "lazy",
        directTools: true,
      };
    }
    mcpServers["queued"] = { ...queued.definition, lifecycle: "lazy", directTools: true };
    const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: false });
    const pending = bootstrapDirectTools(state, Object.keys(mcpServers), {
      runtime: state.owner.signal,
      initial: undefined,
      isCurrent: state.owner.isActive,
    });
    let reconcile: ReturnType<typeof reconcileSessionState> | undefined;
    try {
      await expect
        .poll(() => slow.methods.filter((method) => method === "tools/list").length)
        .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
      expect(queued.methods).toEqual([]);
      const nextServers = { ...mcpServers };
      if (scenario === "remove") {
        delete nextServers["queued"];
      } else if (scenario === "disable") {
        nextServers["queued"] = {
          ...queued.definition,
          lifecycle: "lazy",
          directTools: true,
          disabled: true,
        };
      } else {
        nextServers["queued"] = {
          ...replacement.definition,
          lifecycle: "lazy",
          directTools: false,
        };
      }
      const nextConfig: McpConfig = { mcpServers: nextServers, settings: {} };
      reconcile = reconcileSessionState({
        state,
        ctx: fixture.context,
        previousConfig: state.config,
        nextConfig,
        cwdChanged: false,
        cwd: fixture.context.cwd,
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        owner: state.owner,
        onSurfaceChanged: vi.fn<() => void>(),
      });
      await expect.poll(() => state.config === nextConfig).toBe(true);
      slow.release();
      queued.release();
      replacement.release();
      await Promise.all([pending, reconcile]);
      expect(queued.methods).not.toContain("initialize");
      expect(queued.methods).not.toContain("tools/list");
      expect(replacement.methods).not.toContain("initialize");
      expect(replacement.methods).not.toContain("tools/list");
      expect(state.manager.getConnection("queued")).toBeUndefined();
      expect(state.failureMessages.has("queued")).toBe(false);
      expect(state.failureTracker.has("queued")).toBe(false);
      expect(state.toolMetadata.has("queued")).toBe(false);
    } finally {
      slow.release();
      queued.release();
      replacement.release();
      await Promise.allSettled(reconcile === undefined ? [pending] : [pending, reconcile]);
    }
  },
);

it("retries a pinned server with only the connection-time eligibility scan", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const wire = await fixture.wire();
  const state = fixture.state({
    config: { mcpServers: { pin: { ...wire.definition, lifecycle: "lazy", directTools: true } } },
  });
  const scan = vi.spyOn(metadataCache, "getMissingConfiguredDirectToolServers");
  const results = await bootstrapDirectTools(
    state,
    ["pin"],
    { runtime: state.owner.signal, initial: undefined, isCurrent: state.owner.isActive },
    "retry",
  );
  expect(state.toolMetadata.get("pin")?.[0]?.originalName).toBe("echo");
  expect(results.map(({ name }) => name)).toEqual(["pin"]);
  expect(scan).toHaveBeenCalledExactlyOnceWith(state.config, null, undefined);
});

it("does not apply an in-flight lazy pin after reconciliation supersedes it", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const wire = await fixture.wire({ legacy: true });
  wire.delay("initialize");
  const state = fixture.state({
    config: {
      mcpServers: { pin: { ...wire.definition, lifecycle: "lazy", directTools: true } },
    },
    metadataCacheEnabled: false,
  });
  const pending = bootstrapDirectTools(state, ["pin"], {
    runtime: state.owner.signal,
    initial: undefined,
    isCurrent: state.owner.isActive,
  });
  try {
    await expect.poll(wire.started).toBe(true);
    const nextConfig: McpConfig = {
      mcpServers: {
        pin: { ...wire.definition, lifecycle: "lazy", directTools: false },
      },
      settings: {},
    };
    const reconcile = reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig,
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    await reconcile;
    wire.release();
    await Promise.all([pending, reconcile]);
    expect(state.failureMessages.has("pin")).toBe(false);
    expect(state.failureTracker.has("pin")).toBe(false);
    expect(state.toolMetadata.has("pin")).toBe(false);
    expect(state.toolCatalogs?.has("pin") ?? false).toBe(false);
    expect(state.serverInstructions.has("pin")).toBe(false);
  } finally {
    wire.release();
    await Promise.allSettled([pending]);
  }
});

it("keeps queued and in-flight eager discovery across metadata-only reconciliation", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const inFlight = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  inFlight.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS - 1; index++) {
    mcpServers[`slow${index}`] = { ...slow.definition, lifecycle: "eager" };
  }
  const inFlightDefinition = { ...inFlight.definition, lifecycle: "eager" as const };
  const queuedDefinition = { ...queued.definition, lifecycle: "eager" as const };
  mcpServers["inflight"] = inFlightDefinition;
  mcpServers["queued"] = queuedDefinition;
  const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: false });
  const startup = connectStartupServers(state, Object.entries(mcpServers), {
    runtime: state.owner.signal,
    initial: undefined,
    isCurrent: state.owner.isActive,
  });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS - 1);
    await expect.poll(() => inFlight.methods).toContain("tools/list");
    expect(queued.methods).toEqual([]);
    const nextConfig: McpConfig = {
      mcpServers: {
        ...mcpServers,
        inflight: { ...inFlightDefinition, includeTools: ["echo"] },
        queued: { ...queuedDefinition, includeTools: ["echo"] },
      },
      settings: {},
    };
    await reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig,
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    slow.release();
    inFlight.release();
    await startup.completion;
    for (const [name, wire] of [
      ["inflight", inFlight],
      ["queued", queued],
    ] as const) {
      expect(wire.methods.filter((method) => method === "tools/list")).toHaveLength(1);
      expect(state.toolMetadata.get(name)?.[0]?.originalName).toBe("echo");
      expect(state.manager.getConnection(name)?.definition.includeTools).toEqual(["echo"]);
    }
  } finally {
    slow.release();
    inFlight.release();
    queued.release();
    await startup.completion.catch(() => undefined);
  }
});

it("skips a queued eager server changed in place to lazy during reconciliation", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = { ...slow.definition, lifecycle: "eager" };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "eager" };
  const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: false });
  const startup = connectStartupServers(state, Object.entries(mcpServers), {
    runtime: state.owner.signal,
    initial: undefined,
    isCurrent: state.owner.isActive,
  });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    expect(queued.methods).toEqual([]);
    const nextConfig: McpConfig = {
      mcpServers: {
        ...mcpServers,
        queued: { ...queued.definition, lifecycle: "lazy" },
      },
      settings: {},
    };
    await reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig,
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    slow.release();
    queued.release();
    await startup.completion;
    expect(queued.methods).toEqual([]);
    expect(state.manager.getConnection("queued")).toBeUndefined();
    expect(state.toolMetadata.has("queued")).toBe(false);
    expect(state.failureMessages.has("queued")).toBe(false);
  } finally {
    slow.release();
    queued.release();
    await startup.completion.catch(() => undefined);
  }
});

it("discovers a queued eager server changed to lazy while enabling direct pins", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = { ...slow.definition, lifecycle: "eager" };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "eager" };
  const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: false });
  const startup = connectStartupServers(state, Object.entries(mcpServers), {
    runtime: state.owner.signal,
    initial: undefined,
    isCurrent: state.owner.isActive,
  });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    expect(queued.methods).toEqual([]);
    const nextQueued = { ...queued.definition, lifecycle: "lazy" as const, directTools: true };
    const nextConfig: McpConfig = {
      mcpServers: { ...mcpServers, queued: nextQueued },
      settings: {},
    };
    await reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig,
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    slow.release();
    queued.release();
    await startup.completion;
    expect(queued.methods.filter((method) => method === "tools/list")).toHaveLength(1);
    expect(state.toolMetadata.get("queued")?.[0]?.originalName).toBe("echo");
    expect(state.manager.getConnection("queued")?.definition).toEqual(nextQueued);
    expect(state.failureMessages.has("queued")).toBe(false);
  } finally {
    slow.release();
    queued.release();
    await startup.completion.catch(() => undefined);
  }
});

it("cancels a queued reconcile pin when live reconciliation removes the global direct-tool pin", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = { ...slow.definition, lifecycle: "lazy" };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "lazy" };
  const state = fixture.state({
    config: { mcpServers: {}, settings: { directTools: true } },
    metadataCacheEnabled: false,
  });
  const first = reconcileSessionState({
    state,
    ctx: fixture.context,
    previousConfig: state.config,
    nextConfig: { mcpServers, settings: { directTools: true } },
    cwdChanged: false,
    cwd: fixture.context.cwd,
    cacheEnabled: false,
    envRaw: undefined,
    envDirectToolOverride: undefined,
    owner: state.owner,
    onSurfaceChanged: vi.fn<() => void>(),
  });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    expect(queued.methods).toEqual([]);
    await reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig: { mcpServers, settings: {} },
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    slow.release();
    queued.release();
    await first;
    expect(queued.methods).toEqual([]);
    expect(state.manager.getConnection("queued")).toBeUndefined();
    expect(state.toolMetadata.has("queued")).toBe(false);
    expect(state.failureMessages.has("queued")).toBe(false);
  } finally {
    slow.release();
    queued.release();
    await first.catch(() => undefined);
  }
});

it("cancels a queued eager cold pin when live reconciliation removes the global direct-tool pin", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = { ...slow.definition, lifecycle: "eager" };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "eager" };
  const state = fixture.state({
    config: { mcpServers, settings: { directTools: true } },
    metadataCacheEnabled: false,
  });
  const startup = connectStartupServers(state, Object.entries(mcpServers), {
    runtime: state.owner.signal,
    initial: undefined,
    isCurrent: state.owner.isActive,
  });
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    expect(queued.methods).toEqual([]);
    const nextConfig: McpConfig = {
      mcpServers: {
        ...mcpServers,
        queued: { ...queued.definition, lifecycle: "lazy" },
      },
      settings: {},
    };
    await reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig,
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    slow.release();
    queued.release();
    await startup.completion;
    expect(queued.methods).toEqual([]);
    expect(state.manager.getConnection("queued")).toBeUndefined();
    expect(state.toolMetadata.has("queued")).toBe(false);
    expect(state.failureMessages.has("queued")).toBe(false);
  } finally {
    slow.release();
    queued.release();
    await startup.completion.catch(() => undefined);
  }
});

it("cancels a queued startup lazy pin when live reconciliation removes the global direct-tool pin", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const slow = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = { ...slow.definition, lifecycle: "lazy" };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "lazy" };
  const state = fixture.state({
    config: { mcpServers, settings: { directTools: true } },
    metadataCacheEnabled: false,
  });
  const pending = bootstrapDirectTools(state, Object.keys(mcpServers), {
    runtime: state.owner.signal,
    initial: undefined,
    isCurrent: state.owner.isActive,
  });
  let reconcile: ReturnType<typeof reconcileSessionState> | undefined;
  try {
    await expect
      .poll(() => slow.methods.filter((method) => method === "tools/list").length)
      .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
    expect(queued.methods).toEqual([]);
    reconcile = reconcileSessionState({
      state,
      ctx: fixture.context,
      previousConfig: state.config,
      nextConfig: { mcpServers, settings: {} },
      cwdChanged: false,
      cwd: fixture.context.cwd,
      cacheEnabled: false,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      owner: state.owner,
      onSurfaceChanged: vi.fn<() => void>(),
    });
    await expect.poll(() => state.config.settings?.directTools).toBeUndefined();
    slow.release();
    queued.release();
    await Promise.all([pending, reconcile]);
    expect(queued.methods).toEqual([]);
    expect(state.manager.getConnection("queued")).toBeUndefined();
    expect(state.toolMetadata.has("queued")).toBe(false);
    expect(state.failureMessages.has("queued")).toBe(false);
  } finally {
    slow.release();
    queued.release();
    await Promise.allSettled(reconcile === undefined ? [pending] : [pending, reconcile]);
  }
});

it.each(["lifecycle", "metadata"] as const)(
  "keeps a queued eager cold pin when reconciliation changes %s",
  async (change) => {
    const fixture = await createActivationFixture();
    cleanups.push(() => fixture.dispose());
    const slow = await fixture.wire();
    const queued = await fixture.wire();
    slow.delay("tools/list");
    const mcpServers: McpConfig["mcpServers"] = {};
    for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
      mcpServers[`slow${index}`] = {
        ...slow.definition,
        lifecycle: "eager",
        directTools: true,
      };
    }
    mcpServers["queued"] = { ...queued.definition, lifecycle: "eager", directTools: true };
    const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: false });
    const startup = connectStartupServers(state, Object.entries(mcpServers), {
      runtime: state.owner.signal,
      initial: undefined,
      isCurrent: state.owner.isActive,
    });
    try {
      await expect
        .poll(() => slow.methods.filter((method) => method === "tools/list").length)
        .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
      expect(queued.methods).toEqual([]);
      const nextQueued =
        change === "lifecycle"
          ? { ...queued.definition, lifecycle: "lazy" as const, directTools: true }
          : {
              ...queued.definition,
              lifecycle: "eager" as const,
              directTools: true,
              includeTools: ["echo"],
            };
      const nextConfig: McpConfig = {
        mcpServers: { ...mcpServers, queued: nextQueued },
        settings: {},
      };
      await reconcileSessionState({
        state,
        ctx: fixture.context,
        previousConfig: state.config,
        nextConfig,
        cwdChanged: false,
        cwd: fixture.context.cwd,
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        owner: state.owner,
        onSurfaceChanged: vi.fn<() => void>(),
      });
      slow.release();
      queued.release();
      await startup.completion;
      expect(queued.methods.filter((method) => method === "tools/list")).toHaveLength(1);
      expect(state.toolMetadata.get("queued")?.[0]?.originalName).toBe("echo");
      expect(state.manager.getConnection("queued")?.definition).toEqual(nextQueued);
      expect(state.failureMessages.has("queued")).toBe(false);
    } finally {
      slow.release();
      queued.release();
      await startup.completion.catch(() => undefined);
    }
  },
);

it("records a cold lazy pin timeout without waiting for the host deadline", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
  const cold = await fixture.wire({ legacy: true });
  cold.delay("initialize");
  const host = await session({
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
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const slow = await host.wire({ legacy: true });
  const fast = await host.wire();
  slow.delay("initialize");
  const runtime = new McpHostRuntime(host.api, {
    config: {
      mcpServers: {
        slow: { ...slow.definition, lifecycle: "eager", requestTimeoutMs: 2000 },
        fast: { ...fast.definition, lifecycle: "eager" },
      },
    },
  });
  runtime.install();
  cleanups.push(async () => {
    slow.release();
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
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
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const first = await host.wire();
    const second = await host.wire();
    const config: McpConfig = {
      mcpServers: {
        first: { ...first.definition, lifecycle: "eager" },
        second: { ...second.definition, lifecycle: "eager" },
      },
    };
    const cachePath = getMetadataCachePath();
    const originalRename = fsPromises.rename;
    const syncRename = vi.spyOn(fs, "renameSync");
    let tracking = true;
    let replacements = 0;
    fsPromises.rename = (from, to) => {
      if (tracking && String(to) === cachePath) {
        replacements++;
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try {
      const state = await host.initialize(
        backgroundEager === undefined ? { config } : { config, backgroundEager },
      );
      expect(state.toolMetadata.get("first")?.[0]?.originalName).toBe("echo");
      expect(state.toolMetadata.get("second")?.[0]?.originalName).toBe("echo");
      const stored = loadMetadataCache()?.servers;
      expect(stored?.["first"]?.tools[0]?.name).toBe("echo");
      expect(stored?.["second"]?.tools[0]?.name).toBe("echo");
      expect(replacements).toBe(1);
      expect(syncRename.mock.calls.some(([, to]) => String(to) === cachePath)).toBe(false);
    } finally {
      tracking = false;
      fsPromises.rename = originalRename;
      syncRename.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

it("persists eager metadata immediately when startup has no cache window", async () => {
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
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
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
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
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const fastA = await host.wire();
  const fastB = await host.wire();
  const fastC = await host.wire();
  const late = await host.wire();
  const stalled = await host.wire({ legacy: true });
  late.delay("tools/list");
  stalled.delay("initialize");
  const runtime = new McpHostRuntime(host.api, {
    config: {
      mcpServers: {
        fastA: { ...fastA.definition, lifecycle: "eager" },
        fastB: { ...fastB.definition, lifecycle: "eager" },
        fastC: { ...fastC.definition, lifecycle: "eager" },
        late: { ...late.definition, lifecycle: "eager" },
        stalled: { ...stalled.definition, lifecycle: "eager", requestTimeoutMs: 60_000 },
      },
    },
  });
  runtime.install();
  cleanups.push(async () => {
    stalled.release();
    late.release();
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  const cachePath = getMetadataCachePath();
  const originalRename = fsPromises.rename;
  let tracking = true;
  let replacements = 0;
  fsPromises.rename = (from, to) => {
    if (tracking && String(to) === cachePath) {
      replacements++;
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  try {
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
    expect(replacements).toBe(1);
    late.release();
    await expect
      .poll(() => loadMetadataCache()?.servers["late"]?.tools[0]?.name, { timeout: 2000 })
      .toBe("echo");
    expect(replacements).toBe(2);
    expect(loadMetadataCache()?.servers["stalled"]).toBeUndefined();
    expect(loadMetadataCache()?.servers["fastA"]?.tools[0]?.name).toBe("echo");
  } finally {
    tracking = false;
    fsPromises.rename = originalRename;
    syncBuiltinESMExports();
  }
});

it("bounds eager launches until an occupied slot is released", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const slow = await host.wire({ legacy: true });
  slow.delay("initialize");
  const queued = await host.wire({ legacy: true });
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = {
      ...slow.definition,
      lifecycle: "eager",
      requestTimeoutMs: 60_000,
    };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "eager" };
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
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const slow = await host.wire({ legacy: true });
  slow.delay("initialize");
  const queued = await host.wire({ legacy: true });
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`slow${index}`] = {
      ...slow.definition,
      lifecycle: "eager",
      requestTimeoutMs: 60_000,
    };
  }
  mcpServers["queued"] = { ...queued.definition, lifecycle: "eager" };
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
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const slow = await host.wire({ legacy: true });
  slow.delay("initialize");
  const cold = await host.wire();
  cold.delay("tools/list");
  const mcpServers: McpConfig["mcpServers"] = {};
  for (let index = 0; index < MAX_CONCURRENT_SERVER_CONNECTS; index++) {
    mcpServers[`warm${index}`] = {
      ...slow.definition,
      lifecycle: "eager",
      requestTimeoutMs: 60_000,
    };
  }
  mcpServers["cold"] = {
    ...cold.definition,
    lifecycle: "eager",
    directTools: ["echo"],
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
  const fixture = await createActivationFixture();
  cleanups.push(() => fixture.dispose());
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
  const host = await session({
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

it("does not consume a peer revision while initial live discovery is blocked", async () => {
  const host = await createActivationFixture();
  const wire = await host.wire();
  const docs = { url: "https://docs.example.invalid" };
  const runtime = new McpHostRuntime(host.api, {
    config: {
      mcpServers: { docs, active: { ...wire.definition, lifecycle: "eager" } },
    },
  });
  runtime.install();
  const held = wire.holdNextCatalog("tools");
  try {
    const started = host.runner.emit({ type: "session_start", reason: "startup" });
    await held.started;
    const authContextHash = catalogAuthHash("docs", docs);
    assert.ok(authContextHash !== undefined);
    saveMetadataCache({
      version: 2,
      servers: { docs: { ...entry(docs, "during", Date.now()), authContextHash } },
    });
    const discover = () =>
      host.runner.emitToolCall({
        type: "tool_call",
        toolCallId: "discover",
        toolName: "codemode",
        input: {},
      });
    await discover();
    held.release();
    await started;
    await runtime.getToolState();
    await discover();
    expect(runtime.state?.toolMetadata.get("docs")?.[2]?.originalName).toBe("during");
  } finally {
    held.release();
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    await host.dispose();
  }
});
