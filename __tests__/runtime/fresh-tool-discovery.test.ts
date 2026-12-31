import assert from "node:assert/strict";
import fs, { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { catalogAuthHash, verifiedCatalogEntry } from "../../catalog-auth.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostSession } from "../../host-session.ts";
import {
  getMetadataCachePath,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { executeCall } from "../../proxy-call.ts";
import { createLifecycleHost } from "../fixtures/extension-lifecycle.ts";
import {
  entry,
  installRuntime,
  openActivation,
  openSession,
} from "./fresh-tool-discovery-harness.ts";

it.each([true, false])(
  "adopts peer catalogs before and after lazy activation (frozen: %s)",
  async (frozen) => {
    const docs = {
      url: "https://docs.example.invalid/mcp",
      auth: false as const,
      directTools: ["pinned"],
    };
    const host = await openSession({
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
  const host = await openSession({ mcpServers: { docs, local, missing } });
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
  const host = await openActivation();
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
  const host = await openActivation();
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

it.each(["saved tools", "working directory change"])(
  "waits for slow discovery before running the prompt: %s",
  async (reason) => {
    const fixture = await openActivation();
    const wire = await fixture.wire();
    const host = await createLifecycleHost();
    onTestFinished(() => host.dispose());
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

it("bounds stalled discovery, keeps stale results and refreshes on the same connection next time", async () => {
  const host = await openActivation();
  const wire = await host.wire();
  const state = await host.initialize({
    config: { mcpServers: { demo: { ...wire.definition, lifecycle: "eager" } } },
  });
  const connection = state.manager.getConnection("demo");
  assert.ok(connection);
  wire.updateCatalogs("later");
  const held = wire.holdNextCatalog("tools");
  const pending = state.manager.refreshCatalogs("demo", { force: true });
  await held.started;
  try {
    await pending;
    expect(connection.tools[0]?.name).toBe("echo");
  } finally {
    held.release();
  }
  await state.manager.refreshCatalogs("demo", { force: true });
  expect(state.manager.getConnection("demo")).toBe(connection);
  expect(connection.tools[0]?.name).toBe("later");
});

it("does not consume a peer revision while initial live discovery is blocked", async () => {
  const host = await openActivation();
  const wire = await host.wire();
  const docs = { url: "https://docs.example.invalid" };
  const held = wire.holdNextCatalog("tools");
  const runtime = installRuntime(
    host,
    { mcpServers: { docs, active: { ...wire.definition, lifecycle: "eager" } } },
    held.release,
  );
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
  }
});
