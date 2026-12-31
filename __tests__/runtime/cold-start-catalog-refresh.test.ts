import assert from "node:assert/strict";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHostRuntime } from "../../host-runtime.ts";
import { flushMetadataCache } from "../../init-metadata.ts";
import { registerServers } from "../../init-startup.ts";
import { logger } from "../../logger.ts";
import {
  computeServerHash,
  getMetadataCacheDiskRevision,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { computePriorDiscoveryKey, PRIOR_DISCOVERY_LEGACY_TTL_MS } from "../../prior-discovery.ts";
import { executeCall } from "../../proxy-call.ts";
import type { McpConfig } from "../../types.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { openHttpHarness, openManagedHarness } from "./cold-start-http-harness.ts";

async function openActivation() {
  const host = await createActivationFixture();
  onTestFinished(() => host.dispose());
  return host;
}

async function startRuntime(config: McpConfig) {
  const host = await openActivation();
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  onTestFinished(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  await host.runner.emit({ type: "session_start", reason: "startup" });
  return { host, runtime };
}

describe("cold-start catalog refresh, negative recovery, and PriorDiscovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retains cache hints, coalesces overlapping refreshes only and skips unchanged writes", async () => {
    const catalog = { version: "stable", scope: "public" };
    const harness = await openHttpHarness({ catalog, ttlMs: 0, capabilities: { tools: {} } });
    const host = await openActivation();
    const state = await host.initialize({
      config: { mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } } },
    });
    const connection = state.manager.getConnection("demo");
    assert.ok(connection);
    const original = connection.tools;
    expect(loadMetadataCache()?.servers["demo"]).toMatchObject({
      toolsTtlMs: 0,
      toolsCacheScope: "public",
      toolsFetchedAt: connection.toolsFetchedAt,
    });
    const revision = getMetadataCacheDiskRevision();
    const updated = vi.fn<() => void>();
    state.onToolMetadataUpdated = updated;
    const verifiedAt = Date.now() + 100;
    const clock = vi.spyOn(Date, "now").mockReturnValue(verifiedAt);
    await Promise.all([
      state.manager.refreshCatalogs("demo"),
      state.manager.refreshCatalogs("demo"),
    ]);
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(2);
    expect(connection.tools).toBe(original);
    expect(state.toolCatalogs?.get("demo")?.fetchedAt).toBe(verifiedAt);
    clock.mockReturnValue(verifiedAt - 1);
    await state.manager.refreshCatalogs("demo");
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(3);
    clock.mockReturnValue(verifiedAt + 1);
    expect(updated).not.toHaveBeenCalled();
    expect(getMetadataCacheDiskRevision()).toBe(revision);
    catalog.scope = "private";
    await state.manager.refreshCatalogs("demo");
    expect(connection.tools).toBe(original);
    expect(loadMetadataCache()?.servers["demo"]?.toolsCacheScope).toBe("private");
    expect(updated).toHaveBeenCalledTimes(1);
    updated.mockClear();
    harness.toolNames = ["added"];
    await state.manager.refreshCatalogs("demo");
    expect(updated).toHaveBeenCalledTimes(1);
    expect(state.manager.getConnection("demo")).toBe(connection);
    expect(loadMetadataCache()?.servers["demo"]?.tools[0]?.name).toBe("added");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
  });

  it.each([
    { mode: "legacy" as const, listChanged: false, lifetime: 300_000 },
    { mode: "legacy" as const, listChanged: true, lifetime: 900_000 },
    { mode: "modern" as const, listChanged: true, lifetime: 86_400_000 },
    { mode: "modern" as const, listChanged: false, lifetime: 3_000 },
  ])(
    "expires $mode discovery after $lifetime ms (listChanged: $listChanged)",
    async ({ mode, listChanged, lifetime }) => {
      const { harness, manager } = await openManagedHarness({
        capabilities: { tools: { listChanged } },
        ttlMs: listChanged ? 172_800_000 : lifetime,
      });
      harness.mode = mode;
      const connection = await manager.connect("demo", { url: harness.url, auth: false });
      const fetchedAt = connection.toolsFetchedAt;
      assert.ok(fetchedAt !== undefined);
      const now = vi.spyOn(Date, "now").mockReturnValue(fetchedAt + lifetime - 1);
      harness.toolNames = ["after_expiry"];
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("initial_tool");
      now.mockReturnValue(fetchedAt + lifetime);
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("after_expiry");
      now.mockReturnValue(fetchedAt - 1);
      harness.toolNames = ["after_clock_step"];
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("after_clock_step");
    },
  );

  it("expires a live list after five elapsed minutes despite a partial wall-clock rollback", async () => {
    const { harness, manager } = await openManagedHarness({
      ttlMs: 300_000,
      capabilities: { tools: {} },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      const connection = await manager.connect("demo", { url: harness.url, auth: false });
      const start = Date.now();
      harness.toolNames = ["after_expiry"];
      vi.advanceTimersByTime(240_000);
      vi.setSystemTime(Date.now() - 180_000);
      vi.advanceTimersByTime(59_999);
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("initial_tool");
      vi.advanceTimersByTime(1);
      expect(Date.now() - start).toBe(120_000);
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("after_expiry");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["", "   "])(
    "treats server %j like an omitted server during search and negative recovery",
    async (server) => {
      const harness = await openHttpHarness({ ttlMs: 0, capabilities: { tools: {} } });
      const { host, runtime } = await startRuntime({
        mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } },
      });
      const ready = await runtime.getToolState();
      assert.ok(!("content" in ready));
      const gateway = host.runner.getToolDefinition("mcp");
      assert.ok(gateway);
      harness.toolNames = ["fresh"];
      const result = await gateway.execute(
        "search",
        { action: "search", server, query: "fresh" },
        undefined,
        undefined,
        host.runner.createToolContext("search", undefined),
      );
      expect(JSON.stringify(result.details)).toContain("fresh");
      expect(ready.toolMetadata.get("demo")?.[0]?.originalName).toBe("fresh");
      harness.toolNames = ["after_search"];
      await ready.manager.refreshStaleCatalogs(undefined, server);
      expect(ready.toolMetadata.get("demo")?.[0]?.originalName).toBe("after_search");
      harness.toolNames = ["new_tool"];
      const call = await executeCall(ready, {
        toolName: "mcp__demo__new_tool",
        serverOverride: server,
        args: {},
      });
      expect(call.details["error"]).toBeUndefined();
      expect(harness.methods.filter((method) => method === "tools/call")).toHaveLength(1);
    },
  );

  it("refreshes silent servers through native discovery hooks and gateway, falling back on errors", async () => {
    const catalog = { version: "v1", fail: false };
    const harness = await openHttpHarness({ catalog, ttlMs: 0, capabilities: { tools: {} } });
    const { host, runtime } = await startRuntime({
      mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } },
      settings: { toolPrefix: "none" },
    });
    await runtime.getToolState();
    for (const toolName of ["tool_search", "codemode"]) {
      const name = `after_${toolName}`;
      harness.toolNames = [name];
      await host.runner.emitToolCall({
        type: "tool_call",
        toolName,
        toolCallId: "discovery",
        input: {},
      });
      expect(host.runner.getToolDefinition(name)?.exposure).toBe("deferred");
    }
    const gateway = host.runner.getToolDefinition("mcp");
    assert.ok(gateway);
    for (const action of ["list", "search", "describe", "instructions"]) {
      const name = `after_${action}`;
      harness.toolNames = [name];
      const params = {
        action,
        server: "demo",
        ...(action === "search" ? { query: name } : {}),
        ...(action === "describe" ? { tool: name } : {}),
      };
      await gateway.execute(
        action,
        params,
        undefined,
        undefined,
        host.runner.createToolContext(action, undefined),
      );
      expect(runtime.state?.toolMetadata.get("demo")?.[0]?.originalName).toBe(name);
    }
    catalog.fail = true;
    const stale = await gateway.execute(
      "fallback",
      { action: "list", server: "demo" },
      undefined,
      undefined,
      host.runner.createToolContext("fallback", undefined),
    );
    expect(JSON.stringify(stale)).toContain("after_instructions");
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(8);
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
  });

  it.each(["initial_tool", "new_tool"])(
    "rechecks %s if live preparation first exposes an outdated list",
    async (toolName) => {
      const catalog = { required: "old" };
      const harness = await openHttpHarness({ catalog, capabilities: { tools: {} } });
      const host = await openActivation();
      const definition = { url: harness.url, auth: false as const };
      const state = await host.initialize({ config: { mcpServers: { demo: definition } } });
      const connection = await state.manager.connect("demo", definition);
      expect(state.toolMetadata.has("demo")).toBe(false);
      harness.toolNames = [toolName];
      catalog.required = "new";
      const result = await executeCall(state, {
        serverOverride: "demo",
        toolName,
        args: { new: "value" },
      });
      expect(result.details["error"]).toBeUndefined();
      expect(state.manager.getConnection("demo")).toBe(connection);
      expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(2);
      expect(harness.methods.filter((method) => method === "tools/call")).toHaveLength(1);
    },
  );

  it("rechecks missing names and rejected arguments before a single dispatch, and protects newer disk tools at shutdown", async () => {
    const catalog = { version: "v1", required: "old" };
    const harness = await openHttpHarness({ catalog, capabilities: { tools: {} } });
    const host = await openActivation();
    const state = await host.initialize({
      config: { mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } } },
    });
    harness.toolNames = ["new_tool"];
    const call = (key: string) =>
      executeCall(state, {
        serverOverride: "demo",
        toolName: "new_tool",
        args: { [key]: "value" },
      });
    expect((await call("old")).details["error"]).toBeUndefined();
    catalog.required = "new";
    expect((await call("new")).details["error"]).toBeUndefined();
    expect(harness.methods.filter((method) => method === "tools/call")).toHaveLength(2);
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(3);
    const entry = loadMetadataCache()?.servers["demo"];
    assert.ok(entry?.toolsFetchedAt !== undefined);
    const now = entry.toolsFetchedAt + 100;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    saveMetadataCache({
      version: 2,
      servers: {
        demo: {
          ...entry,
          cachedAt: now,
          toolsFetchedAt: now,
          tools: [{ name: "peer", inputSchema: { type: "object" } }],
        },
      },
    });
    const revision = getMetadataCacheDiskRevision();
    clock.mockReturnValue(now - 200);
    flushMetadataCache(state);
    expect(loadMetadataCache()?.servers["demo"]?.tools[0]?.name).toBe("peer");
    expect(getMetadataCacheDiskRevision()).toBe(revision);
  });

  it("seeds prior discovery only for fresh cached servers while retaining stale tools", async () => {
    const fixture = await openActivation();
    const wire = await fixture.wire();
    const definition = wire.definition;
    const state = fixture.state({
      config: { mcpServers: { fresh: definition, stale: definition } },
    });
    const priorDiscovery = { kind: "legacy" as const, cachedAt: Date.now() };
    const fresh = {
      configHash: computeServerHash(definition),
      cachedAt: Date.now(),
      tools: [],
      resources: [],
      priorDiscovery,
    };
    const stale = { ...fresh, cachedAt: fresh.cachedAt - 8 * 24 * 60 * 60 * 1000 };
    const seed = vi.spyOn(state.manager, "seedPriorDiscovery");
    registerServers(state, Object.entries(state.config.mcpServers), {
      version: 2,
      servers: { fresh, stale },
    });
    expect(seed).toHaveBeenCalledExactlyOnceWith("fresh", definition, priorDiscovery);
    expect(state.toolMetadata.has("stale")).toBe(true);
    expect(state.staleCachedServers?.has("stale")).toBe(true);
  });

  it("keys prior discovery canonically across header and nested OAuth reordering", () => {
    const url = "https://mcp.example.test/";
    const first = {
      url,
      headers: { "x-a": "one", "x-Z": "two" },
      oauth: { scope: "read", clientId: "client", authorizationParams: { b: "two", a: "one" } },
    };
    const reordered = {
      url,
      headers: { "x-Z": "two", "x-a": "one" },
      oauth: { authorizationParams: { a: "one", b: "two" }, clientId: "client", scope: "read" },
    };
    const key = computePriorDiscoveryKey(first);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(computePriorDiscoveryKey(reordered)).toBe(key);
    expect(
      computePriorDiscoveryKey({ ...first, oauth: { ...first.oauth, scope: "write" } }),
    ).not.toBe(key);
  });

  it("skips redundant server/discover RTT across reconnects and sessions while retaining list_changed", async () => {
    const { harness, manager } = await openManagedHarness();
    const definition = { url: harness.url, auth: false as const };

    const first = await manager.connect("modern-srv", definition);
    expect(first.status).toBe("connected");
    expect(first.priorDiscovery?.kind).toBe("modern");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
    await expect.poll(harness.subscriptionCount).toBe(1);

    await manager.close("modern-srv");
    const second = await manager.connect("modern-srv", definition);
    expect(second.status).toBe("connected");
    expect(second.priorDiscovery?.kind).toBe("modern");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
    await expect.poll(harness.subscriptionCount).toBe(2);

    harness.toolNames = ["post_prior_tool"];
    harness.notifyToolsListChanged();
    await expect.poll(() => second.tools.map((tool) => tool.name)).toEqual(["post_prior_tool"]);

    const host = await openActivation();
    const config = {
      mcpServers: {
        cachedSrv: { url: harness.url, auth: false as const, lifecycle: "eager" as const },
      },
      settings: {},
    };
    const session1 = await host.initialize({ config });
    expect(session1.manager.getConnection("cachedSrv")?.priorDiscovery?.kind).toBe("modern");
    expect(loadMetadataCache()?.servers["cachedSrv"]?.priorDiscovery?.kind).toBe("modern");
    const discoverAfterSession1 = harness.methods.filter(
      (method) => method === "server/discover",
    ).length;
    await session1.owner.stop("session 1 done");

    const session2 = await host.initialize({ config });
    expect(session2.manager.getConnection("cachedSrv")?.status).toBe("connected");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(
      discoverAfterSession1,
    );
  });

  it("recovers from stale PriorDiscovery on downgrade, caches legacy, and re-probes after legacy TTL expiry", async () => {
    const { harness, manager } = await openManagedHarness({ capabilities: { tools: {} } });
    const definition = { url: harness.url, auth: false as const };

    const modern = await manager.connect("evolving", definition);
    expect(modern.priorDiscovery?.kind).toBe("modern");
    await manager.close("evolving");

    harness.mode = "legacy";
    const downgraded = await manager.connect("evolving", definition);
    expect(downgraded.status).toBe("connected");
    expect(downgraded.priorDiscovery?.kind).toBe("legacy");
    const discoversAfterDowngrade = harness.methods.filter(
      (method) => method === "server/discover",
    ).length;
    expect(discoversAfterDowngrade).toBe(2);
    expect(harness.methods.filter((method) => method === "initialize")).toHaveLength(1);

    await manager.close("evolving");
    const cachedLegacy = await manager.connect("evolving", definition);
    expect(cachedLegacy.status).toBe("connected");
    expect(cachedLegacy.priorDiscovery?.kind).toBe("legacy");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(
      discoversAfterDowngrade,
    );
    expect(harness.methods.filter((method) => method === "initialize")).toHaveLength(2);

    await manager.close("evolving");
    harness.mode = "modern";
    manager.invalidatePriorDiscovery("evolving");
    manager.seedPriorDiscovery("evolving", definition, {
      kind: "legacy",
      cachedAt: Date.now() - PRIOR_DISCOVERY_LEGACY_TTL_MS - 1_000,
    });
    const upgraded = await manager.connect("evolving", definition);
    expect(upgraded.priorDiscovery?.kind).toBe("modern");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(
      discoversAfterDowngrade + 1,
    );
  });

  it("bootstraps uncached directTools servers concurrently without waiting on slow eager servers", async () => {
    const host = await openActivation();
    const slowEager = await host.wire();
    const fastDirect = await host.wire();
    slowEager.delay("tools/list");

    const initialization = host.initialize({
      config: {
        mcpServers: {
          slowEager: { ...slowEager.definition, lifecycle: "eager" },
          fastDirect: { ...fastDirect.definition, lifecycle: "lazy", directTools: true },
        },
        settings: {},
      },
    });

    await expect.poll(slowEager.started).toBe(true);
    await expect
      .poll(() =>
        host.ui.notify.mock.calls.some(
          ([message]) =>
            typeof message === "string" && message.includes("tools discovered for fastDirect"),
        ),
      )
      .toBe(true);
    expect(fastDirect.methods).toContain("tools/list");

    slowEager.release();
    const state = await initialization;
    expect(state.toolMetadata.get("fastDirect")).toEqual([
      expect.objectContaining({ originalName: "echo" }),
    ]);
    expect(state.toolMetadata.get("slowEager")).toEqual([
      expect.objectContaining({ originalName: "echo" }),
    ]);
  });

  it("logs non-abort resources/list errors via logger.debug while keeping the server connected", async () => {
    const debugSpy = vi.spyOn(logger, "debug");
    const { harness, manager } = await openManagedHarness({
      capabilities: { tools: {}, resources: {} },
      failResourcesList: true,
    });

    const connection = await manager.connect("res-fail", { url: harness.url, auth: false });
    expect(connection.status).toBe("connected");
    expect(connection.tools.map((tool) => tool.name)).toEqual(["initial_tool"]);
    expect(connection.resources).toEqual([]);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(/resources\/list failed:.*resources temporarily unavailable/),
    );
  });
});
