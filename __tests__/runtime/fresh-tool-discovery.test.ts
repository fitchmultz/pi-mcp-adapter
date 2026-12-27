import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostSession } from "../../host-session.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import * as authStore from "../../mcp-auth.ts";
import * as proxyAuth from "../../proxy-auth.ts";
import { clearTokens } from "../../mcp-auth.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { executeCall } from "../../proxy-call.ts";
import { catalogAuthHash, verifiedCatalogEntry } from "../../catalog-auth.ts";
import type { McpConfig, ServerCacheEntry, ServerDefinition } from "../../types.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";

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

function entry(definition: ServerDefinition, name: string, cachedAt: number): ServerCacheEntry {
  return {
    configHash: computeServerHash(definition),
    cachedAt,
    resources: [],
    instructions: `Instructions for ${name}.`,
    tools: ["pinned", "lookup", name].map((tool) => ({
      name: tool,
      description: `${tool} for ${name}`,
      inputSchema: { type: "object" },
    })),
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
    expect(first.systemPromptOptions.sections.mcp_servers).toContain("Instructions for original.");
    expect(next.systemPromptOptions.sections.mcp_servers).toContain(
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
  const cached = loadMetadataCache()?.servers.demo;
  assert.ok(cached?.toolsFetchedAt !== undefined);
  const now = cached.toolsFetchedAt + 200;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const updated = vi.fn<() => void>();
  state.onToolMetadataUpdated = updated;
  wire.notify("notifications/tools/list_changed", {});
  await expect.poll(() => state.toolCatalogs?.get("demo")?.fetchedAt).toBe(now);
  expect(loadMetadataCache()?.servers.demo?.toolsFetchedAt).toBe(cached.toolsFetchedAt);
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
  expect(result.details.error).toBeUndefined();
  expect(wire.calls()).toBe(1);
  expect(wire.methods.filter((method) => method === "tools/list")).toHaveLength(1);
  expect(loadMetadataCache()?.servers.demo?.tools[0]?.name).toBe("echo");
});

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

it("retries the same disk snapshot when activation starts during private catalog validation", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const docs = { url: "https://docs.example.invalid", headers: { "X-Group": "sample" } };
  const config = { mcpServers: { docs } };
  const state = host.state({ config });
  const sessionState = new HostSession();
  const generation = sessionState.begin(state.owner);
  const extra = { command: process.execPath, cwd: host.context.cwd };
  sessionState.defer(
    () => sessionState.initialize(generation, Promise.resolve(state), null),
    null,
    true,
  );
  const authContextHash = catalogAuthHash("docs", docs);
  assert.ok(authContextHash !== undefined);
  saveMetadataCache({
    version: 2,
    servers: {
      docs: {
        ...entry(docs, "during", Date.now()),
        authContextHash,
        toolsCacheScope: "private",
      },
      extra: entry(extra, "added", Date.now()),
    },
  });
  const adoption = sessionState.adoptDiskCatalog(config);
  const activation = sessionState.startLive();
  expect(await adoption).toBeUndefined();
  expect(sessionState.startupCache).toBeNull();
  await activation;
  sessionState.ready(state);
  const beforeConfigChange = sessionState.adoptDiskCatalog(config);
  state.config = { mcpServers: { docs: { url: "https://replacement.example.invalid" } } };
  expect(await beforeConfigChange).toEqual({ changed: false, complete: false });
  expect(state.toolMetadata.has("docs")).toBe(false);
  state.config = config;
  const beforeAddition = sessionState.adoptDiskCatalog(config);
  state.config = { mcpServers: { docs, extra }, settings: { toolPrefix: "none" } };
  expect(await beforeAddition).toEqual({ changed: false, complete: false });
  expect(state.toolMetadata.has("docs")).toBe(false);
  expect(await sessionState.adoptDiskCatalog(config)).toEqual({ changed: true, complete: true });
  expect(state.toolMetadata.get("docs")?.[2]?.name).toBe("during");
  expect(state.toolMetadata.get("extra")?.[2]?.originalName).toBe("added");
});

it("shares a private HTTP list across matching static headers without an OAuth grant", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire();
  const definition = {
    url: wire.url,
    headers: { "X-Group": "example" },
    lifecycle: "eager" as const,
  };
  await host.initialize({ config: { mcpServers: { demo: definition } } });
  const cached = loadMetadataCache()?.servers.demo;
  assert.ok(cached);
  expect(cached.authContextHash).toMatch(/^[a-f0-9]{64}$/);
  expect(await verifiedCatalogEntry("demo", definition, cached)).toBe(cached);
  expect(
    await verifiedCatalogEntry("demo", definition, entry(definition, "legacy", Date.now())),
  ).toBeUndefined();
  expect(
    await verifiedCatalogEntry("demo", { ...definition, headers: { "X-Group": "other" } }, cached),
  ).toBeUndefined();
});

it("binds private OAuth catalogs to the signed-in identity and stops sharing after sign-out", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({ oauth: true });
  const definition = { ...wire.definition, lifecycle: "eager" as const };
  await host.initialize({ config: { mcpServers: { [wire.name]: definition } } });
  const cached = loadMetadataCache()?.servers[wire.name];
  assert.ok(cached);
  expect(cached.authContextHash).toMatch(/^[a-f0-9]{64}$/);
  expect(await verifiedCatalogEntry(wire.name, definition, cached)).toBe(cached);
  const implicit = { url: wire.url };
  const legacy = entry(implicit, "legacy", Date.now());
  expect(await verifiedCatalogEntry(wire.name, implicit, legacy)).toBeUndefined();
  await clearTokens({ serverName: wire.name, serverUrl: wire.url });
  expect(await verifiedCatalogEntry(wire.name, definition, cached)).toBeUndefined();
  expect(await verifiedCatalogEntry(wire.name, implicit, legacy)).toBeUndefined();
  expect(await verifiedCatalogEntry(wire.name, definition, legacy)).toBeUndefined();
});

it("rejects unmarked pre-upgrade catalogs after sign-out and can reuse a new anonymous discovery", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire();
  const identity = { serverName: wire.name, serverUrl: wire.url };
  const implicit = { url: wire.url };
  const config = { mcpServers: { [wire.name]: implicit } };
  await authStore.updateTokens(identity, { accessToken: "synthetic-grant" });
  saveMetadataCache({
    version: 2,
    servers: { [wire.name]: entry(implicit, "private_tool", Date.now() - 1000) },
  });
  await clearTokens(identity);
  const signedOut = await host.initialize({ config });
  expect.soft(signedOut.toolMetadata.has(wire.name)).toBe(false);
  expect.soft(signedOut.serverInstructions.has(wire.name)).toBe(false);
  await host.initialize({
    config: { mcpServers: { [wire.name]: { ...implicit, lifecycle: "eager" } } },
  });
  const anonymous = loadMetadataCache()?.servers[wire.name];
  expect(anonymous?.authContextHash).toMatch(/^[a-f0-9]{64}$/);
  const reopened = await host.initialize({ config });
  expect(reopened.toolMetadata.get(wire.name)?.[0]?.originalName).toBe("echo");
  expect(reopened.manager.getAllConnections().size).toBe(0);
});

it("shares only public tools across OAuth grants at startup and during peer adoption", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({ oauth: true });
  const { name, definition, config } = wire;
  const identity = { serverName: name, serverUrl: wire.url };
  const current = (await authStore.getAuthEntry(identity))?.tokens;
  assert.ok(current);
  const prior = await authStore.updateTokens(identity, { accessToken: "synthetic-prior" });
  const authContextHash = catalogAuthHash(name, definition, prior);
  assert.ok(authContextHash !== undefined);
  const publish = (tool: string, cachedAt: number) =>
    saveMetadataCache({
      version: 2,
      servers: {
        [name]: {
          ...entry(definition, tool, cachedAt),
          authContextHash,
          toolsCacheScope: "public",
          prompts: [{ name: "private_prompt", description: "Private prompt" }],
          resources: [{ name: "private_resource", uri: "file:///private" }],
          resourceTemplates: [{ name: "private_template", uriTemplate: "file:///private/{id}" }],
        },
      },
    });
  const now = Date.now() - 1000;
  publish("shared", now);
  const matching = await host.initialize({ config });
  expect(matching.promptMetadata.get(name)).toHaveLength(1);
  expect(matching.resourceCounts.get(name)).toBe(1);
  expect(matching.resourceTemplates.get(name)).toHaveLength(1);
  expect(matching.serverInstructions.get(name)).toBe("Instructions for shared.");

  await authStore.updateTokens(identity, current);
  const state = await host.initialize({ config });
  const sessionState = new HostSession();
  const generation = sessionState.begin(state.owner);
  sessionState.initialize(generation, Promise.resolve(state), null);
  const pending = sessionState.surfaceCache(config, true)?.servers[name];
  expect(pending?.tools[2]?.name).toBe("shared");
  expect(pending?.instructions).toBeUndefined();
  expect(pending?.prompts).toEqual([]);
  expect(pending?.resources).toEqual([]);
  sessionState.ready(state);
  const expectToolsOnly = (tool: string) => {
    expect(state.toolMetadata.get(name)?.[2]?.originalName).toBe(tool);
    expect.soft(state.promptMetadata.has(name)).toBe(false);
    expect.soft(state.resourceCounts.get(name)).toBe(0);
    expect.soft(state.resourceTemplates.get(name)).toEqual([]);
    expect.soft(state.serverInstructions.has(name)).toBe(false);
  };
  expectToolsOnly("shared");
  publish("updated", now + 1);
  await sessionState.adoptDiskCatalog(config);
  expectToolsOnly("updated");
  await executeCall(state, { serverOverride: name, toolName: "echo", args: {} });
  const refreshed = loadMetadataCache()?.servers[name];
  expect(refreshed?.tools[0]?.name).toBe("echo");
  expect(refreshed?.resources).toEqual([]);
  expect(refreshed?.resourceTemplates).toEqual([]);
});

it("retains the grant hash when a push evicts tools before startup publication", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({
    oauth: true,
    capabilities: { tools: { listChanged: true }, resources: {} },
  });
  const definition = { ...wire.definition, lifecycle: "eager" as const };
  const resources = wire.holdNextCatalog("resources");
  const initializing = host.initialize({ config: { mcpServers: { [wire.name]: definition } } });
  await resources.started;
  await expect.poll(() => wire.methods).toContain("tools/list");
  const next = wire.holdNextCatalog("tools");
  try {
    wire.notify("notifications/tools/list_changed", {});
    await next.started;
    wire.updateCatalogs("after_startup");
    resources.release();
    const state = await initializing;
    const cached = loadMetadataCache()?.servers[wire.name];
    assert.ok(cached);
    expect(cached.authContextHash).toMatch(/^[a-f0-9]{64}$/);
    expect(state.manager.getConnection(wire.name)?.authContextHash).toBe(cached.authContextHash);
    expect(await verifiedCatalogEntry(wire.name, definition, cached)).toBe(cached);
    await expect
      .poll(() => state.toolMetadata.get(wire.name)?.[0]?.originalName)
      .toBe("after_startup");
  } finally {
    resources.release();
    next.release();
  }
});

it("never publishes the prior OAuth grant's private tools at startup or reconciliation", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({ oauth: true });
  const config = {
    mcpServers: { [wire.name]: wire.definition },
    settings: { toolPrefix: "none" as const },
  };
  const seeded = await host.initialize({
    config: { mcpServers: { [wire.name]: { ...wire.definition, lifecycle: "eager" } } },
  });
  const prior = loadMetadataCache()?.servers[wire.name];
  assert.ok(prior);
  expect(prior.tools[0]?.name).toBe("echo");
  saveMetadataCache({
    version: 2,
    servers: {
      [wire.name]: {
        ...prior,
        prompts: [{ name: "private_prompt", description: "Private prompt" }],
      },
    },
  });
  await seeded.owner.stop("end first session");
  await clearTokens({ serverName: wire.name, serverUrl: wire.url });
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  cleanups.push(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  const registrations = vi.spyOn(host.api, "registerTool");
  const commands = vi.spyOn(host.api, "registerCommand");
  await host.runner.emit({ type: "session_start", reason: "startup" });
  expect.soft(registrations.mock.calls.map(([tool]) => tool.name)).not.toContain("echo");
  await runtime.getToolState();
  expect(commands.mock.calls.map(([name]) => name).join(" ")).not.toContain("private_prompt");
  const state = await host.initialize({ config });
  expect.soft(state.toolMetadata.has(wire.name)).toBe(false);
  const empty = await host.initialize({ config: { mcpServers: {} } });
  await reconcileSessionState({
    state: empty,
    ctx: host.context,
    previousConfig: empty.config,
    nextConfig: config,
    cwd: host.context.cwd,
    cwdChanged: false,
    cacheEnabled: true,
    envRaw: undefined,
    envDirectToolOverride: undefined,
    owner: empty.owner,
    onSurfaceChanged: vi.fn<() => void>(),
  });
  expect(empty.toolMetadata.has(wire.name)).toBe(false);
});

it("keeps public tools usable through a credential outage spanning cold start and activation", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const { name, url, definition, config } = await host.wire({ oauth: true });
  const tokens = (await authStore.getAuthEntry({ serverName: name, serverUrl: url }))?.tokens;
  assert.ok(tokens);
  const authContextHash = catalogAuthHash(name, definition, tokens);
  assert.ok(authContextHash !== undefined);
  saveMetadataCache({
    version: 2,
    servers: {
      [name]: {
        ...entry(definition, "shared", Date.now()),
        authContextHash,
        toolsCacheScope: "public",
      },
    },
  });
  const offline = vi.spyOn(authStore, "inspectAuthForUrl").mockResolvedValue({
    status: "unavailable",
    message: "offline",
  });
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  cleanups.push(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  await host.runner.emit({ type: "session_start", reason: "startup" });
  expect(host.runner.getToolDefinition("shared")?.exposure).toBe("deferred");
  const state = await runtime.getToolState();
  assert.ok(!("content" in state));
  expect(state.toolMetadata.get(name)?.[2]?.originalName).toBe("shared");
  expect(state.serverInstructions.has(name)).toBe(false);
  offline.mockRestore();
  await runtime.getToolState();
  expect(state.serverInstructions.get(name)).toBe("Instructions for shared.");
  expect(state.manager.getAllConnections().size).toBe(0);
});

it.each(["connected", "auth unavailable", "public tools during auth outage"])(
  "revisits the same peer revision after %s",
  async (reason) => {
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const wire = await host.wire({ oauth: true });
    const runtime = new McpHostRuntime(host.api, { config: wire.config });
    runtime.install();
    cleanups.push(async () => {
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    });
    await host.runner.emit({ type: "session_start", reason: "startup" });
    const ready = await runtime.getToolState();
    assert.ok(!("content" in ready));
    await executeCall(ready, { serverOverride: wire.name, toolName: "echo", args: {} });
    const initial = loadMetadataCache()?.servers[wire.name];
    assert.ok(initial?.toolsFetchedAt !== undefined);
    const isPublic = reason === "public tools during auth outage";
    const now = initial.toolsFetchedAt + 500;
    vi.spyOn(Date, "now").mockReturnValue(now);
    saveMetadataCache({
      version: 2,
      servers: {
        [wire.name]: {
          ...initial,
          cachedAt: now,
          toolsFetchedAt: now,
          toolsCacheScope: isPublic ? "public" : "private",
          instructions: "Grant-specific instructions",
          tools: [{ name: "peer", inputSchema: { type: "object" } }],
        },
      },
    });
    if (reason !== "connected") {
      await ready.manager.close(wire.name);
      vi.spyOn(authStore, "inspectAuthForUrl").mockResolvedValueOnce({
        status: "unavailable",
        message: "offline",
      });
    }
    await runtime.getToolState();
    expect(ready.toolMetadata.get(wire.name)?.[0]?.originalName).toBe(isPublic ? "peer" : "echo");
    expect(ready.serverInstructions.has(wire.name)).toBe(false);
    await ready.manager.close(wire.name);
    await runtime.getToolState();
    expect(ready.toolMetadata.get(wire.name)?.[0]?.originalName).toBe("peer");
    expect(ready.serverInstructions.get(wire.name)).toBe("Grant-specific instructions");
  },
);

it("returns an authentication challenge on targeted discovery without starting interactive OAuth", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({ oauth: true });
  const interactive = vi
    .spyOn(proxyAuth, "attemptAutoAuth")
    .mockResolvedValue({ status: "skipped" });
  const runtime = new McpHostRuntime(host.api, {
    config: { mcpServers: { signedOut: wire.definition } },
  });
  runtime.install();
  cleanups.push(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });
  await host.runner.emit({ type: "session_start", reason: "startup" });
  const gateway = host.runner.getToolDefinition("mcp");
  assert.ok(gateway);
  const result = await gateway.execute(
    "list",
    { action: "list", server: "signedOut" },
    undefined,
    undefined,
    host.runner.createToolContext("list", undefined),
  );
  expect(result.details).toMatchObject({ error: "auth_required" });
  expect(interactive).not.toHaveBeenCalled();
});

it("bounds stalled discovery, keeps stale results and refreshes on the same connection next time", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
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
