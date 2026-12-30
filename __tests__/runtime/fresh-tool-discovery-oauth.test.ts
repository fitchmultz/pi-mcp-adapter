import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostSession } from "../../host-session.ts";
import { reconcileSessionState } from "../../host-reconcile.ts";
import * as authStore from "../../mcp-auth.ts";
import { startAuth } from "../../mcp-auth-flow.ts";
import {
  createOAuthRuntime,
  hasPendingAuth,
  shutdownOAuth,
  type OAuthExternalCallbackRegistration,
} from "../../mcp-oauth-runtime.ts";
import * as proxyAuth from "../../proxy-auth.ts";
import { clearTokens } from "../../mcp-auth.ts";
import { loadMetadataCache, saveMetadataCache } from "../../metadata-cache.ts";
import { executeCall } from "../../proxy-call.ts";
import { catalogAuthHash, verifiedCatalogEntry } from "../../catalog-auth.ts";
import type { McpConfig } from "../../types.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { entry } from "./fresh-tool-discovery-harness.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.unstubAllEnvs();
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
  const cached = loadMetadataCache()?.servers["demo"];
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

it("reopens a private catalog for the same legacy access-only credential, but not another one", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const wire = await host.wire({ oauth: true });
  const identity = { serverName: wire.name, serverUrl: wire.url };
  const original = (await authStore.getAuthEntry(identity))?.tokens;
  assert.ok(original);
  await authStore.saveAuthEntry(identity, { tokens: { accessToken: original.accessToken } });
  await host.initialize({
    config: { mcpServers: { [wire.name]: { ...wire.definition, lifecycle: "eager" } } },
  });
  const cached = loadMetadataCache()?.servers[wire.name];
  assert.ok(cached);
  expect(cached.toolsCacheScope).toBe("private");
  const reopened = await host.initialize({ config: wire.config });
  expect(reopened.manager.getAllConnections().size).toBe(0);
  expect(reopened.toolMetadata.get(wire.name)?.[0]?.originalName).toBe("echo");
  await authStore.saveAuthEntry(identity, { tokens: { accessToken: "different" } });
  expect(await verifiedCatalogEntry(wire.name, wire.definition, cached)).toBeUndefined();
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
  const identity = { serverName: wire.name, serverUrl: wire.url };
  const refreshed = { issuer: wire.origin, accessToken: "renewed", refreshToken: "rotated" };
  await authStore.updateTokens(identity, refreshed, { preserveOnRefresh: true });
  expect.soft(await verifiedCatalogEntry(wire.name, definition, cached)).toBe(cached);
  await authStore.updateTokens(identity, { ...refreshed, accessToken: "new-login" });
  expect(await verifiedCatalogEntry(wire.name, definition, cached)).toBeUndefined();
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
  expect(pending?.prompts).toBeUndefined();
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

it.each(["policy", "url", "oauth", "removed"] as const)(
  "clears a pending browser OAuth flow only for removed or rebound servers: %s",
  async (change) => {
    const fixture = await createActivationFixture();
    const wire = await fixture.wire({ oauth: true });
    const name = `pending-${crypto.randomUUID()}`;
    const definition = { ...wire.definition };
    const state = fixture.state({
      config: { mcpServers: { [name]: definition }, settings: {} },
      metadataCacheEnabled: false,
    });
    cleanups.push(async () => {
      await shutdownOAuth(state.oauthRuntime);
      await fixture.dispose();
    });
    await startAuth(name, wire.url, definition, { runtime: state.oauthRuntime });
    expect(hasPendingAuth(name, state.oauthRuntime)).toBe(true);
    const changed = { ...definition };
    let nextServers: McpConfig["mcpServers"];
    if (change === "removed") {
      nextServers = {};
    } else if (change === "url") {
      nextServers = { [name]: { ...changed, url: `${wire.url}/changed` } };
    } else if (change === "oauth") {
      nextServers = {
        [name]: {
          ...changed,
          oauth: {
            ...(typeof changed.oauth === "object" ? changed.oauth : {}),
            scope: "write",
          },
        },
      };
    } else {
      nextServers = { [name]: changed };
    }
    const nextConfig: McpConfig = { mcpServers: nextServers, settings: { elicitation: false } };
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
    expect(hasPendingAuth(name, state.oauthRuntime)).toBe(change === "policy");
  },
);

it.each(["removed", "rebound"] as const)(
  "cancels a pending OAuth start before clearing its flow during reconciliation: %s",
  async (change) => {
    const fixture = await createActivationFixture();
    const wire = await fixture.wire({ oauth: true });
    const name = `starting-${crypto.randomUUID()}`;
    const definition = { ...wire.definition };
    const registration = Promise.withResolvers<OAuthExternalCallbackRegistration>();
    const registerStarted = Promise.withResolvers<undefined>();
    const dispose = vi.fn<() => void>();
    const oauthRuntime = createOAuthRuntime({
      externalCallback: {
        register: () => {
          registerStarted.resolve(undefined);
          return registration.promise;
        },
      },
    });
    const state = fixture.state({
      config: { mcpServers: { [name]: definition }, settings: {} },
      oauthRuntime,
      metadataCacheEnabled: false,
    });
    cleanups.push(async () => {
      await shutdownOAuth(oauthRuntime);
      await fixture.dispose();
    });
    const start = startAuth(name, wire.url, definition, { runtime: oauthRuntime }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    try {
      await registerStarted.promise;
      const nextServers =
        change === "removed" ? {} : { [name]: { ...definition, url: `${wire.url}/changed` } };
      await reconcileSessionState({
        state,
        ctx: fixture.context,
        previousConfig: state.config,
        nextConfig: { mcpServers: nextServers, settings: { elicitation: false } },
        cwdChanged: false,
        cwd: fixture.context.cwd,
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        owner: state.owner,
        onSurfaceChanged: vi.fn<() => void>(),
      });
      registration.resolve({
        redirectUrl: "https://receiver.example/x/pi.auth/callback",
        waitForCallback: async () => ({}),
        dispose,
      });
      expect(await start).toMatchObject({ ok: false });
      expect(hasPendingAuth(name, oauthRuntime)).toBe(false);
    } finally {
      registration.resolve({
        redirectUrl: "https://receiver.example/x/pi.auth/callback",
        waitForCallback: async () => ({}),
        dispose,
      });
    }
  },
);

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

it("verifies cached OAuth catalog entries only once across startup and restart", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const oauthWire = await host.wire({ oauth: true });
  const eagerWire = await host.wire();
  const tokens = (
    await authStore.getAuthEntry({ serverName: oauthWire.name, serverUrl: oauthWire.url })
  )?.tokens;
  assert.ok(tokens);
  const authContextHash = catalogAuthHash(oauthWire.name, oauthWire.definition, tokens);
  assert.ok(authContextHash !== undefined);
  const config: McpConfig = {
    mcpServers: {
      [oauthWire.name]: oauthWire.definition,
      [eagerWire.name]: { ...eagerWire.definition, lifecycle: "eager" },
    },
  };
  saveMetadataCache({
    version: 2,
    servers: {
      [oauthWire.name]: {
        ...entry(oauthWire.definition, "cached_oauth", Date.now()),
        authContextHash,
        toolsCacheScope: "private",
      },
    },
  });
  const inspectSpy = vi.spyOn(authStore, "inspectAuthForUrl");
  const runtime = new McpHostRuntime(host.api, { config });
  runtime.install();
  cleanups.push(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });

  await host.runner.emit({ type: "session_start", reason: "startup" });
  const firstState = await runtime.getToolState();
  assert.ok(!("content" in firstState));
  expect(firstState.toolMetadata.get(oauthWire.name)?.[2]?.originalName).toBe("cached_oauth");
  expect(inspectSpy).toHaveBeenCalledTimes(1);

  await host.runner.emit({ type: "session_start", reason: "reload" });
  const restartedState = await runtime.getToolState();
  assert.ok(!("content" in restartedState));
  expect(restartedState.toolMetadata.get(oauthWire.name)?.[2]?.originalName).toBe("cached_oauth");
  expect(inspectSpy).toHaveBeenCalledTimes(2);
});

it("re-verifies deferred startupCache on live activation when OAuth credentials are cleared", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const oauthWire = await host.wire({ oauth: true });
  const tokens = (
    await authStore.getAuthEntry({ serverName: oauthWire.name, serverUrl: oauthWire.url })
  )?.tokens;
  assert.ok(tokens);
  const authContextHash = catalogAuthHash(oauthWire.name, oauthWire.definition, tokens);
  assert.ok(authContextHash !== undefined);
  saveMetadataCache({
    version: 2,
    servers: {
      [oauthWire.name]: {
        ...entry(oauthWire.definition, "private_first_grant", Date.now()),
        authContextHash,
        toolsCacheScope: "private",
      },
    },
  });
  const inspectSpy = vi.spyOn(authStore, "inspectAuthForUrl");
  const runtime = new McpHostRuntime(host.api, { config: oauthWire.config });
  runtime.install();
  cleanups.push(async () => {
    await host.runner.emit({ type: "session_shutdown", reason: "quit" });
  });

  await host.runner.emit({ type: "session_start", reason: "startup" });
  expect(inspectSpy).toHaveBeenCalledTimes(1);
  expect(runtime.state).toBeNull();

  inspectSpy.mockClear();
  await clearTokens({ serverName: oauthWire.name, serverUrl: oauthWire.url });

  const state = await runtime.getToolState();
  assert.ok(!("content" in state));
  expect(inspectSpy).toHaveBeenCalled();
  expect(state.toolMetadata.has(oauthWire.name)).toBe(false);
});

it("still verifies an unverified catalogCache passed directly to initializeMcp", async () => {
  const host = await createActivationFixture();
  cleanups.push(() => host.dispose());
  const oauthWire = await host.wire({ oauth: true });
  const inspectSpy = vi.spyOn(authStore, "inspectAuthForUrl");
  const state = await host.initialize({
    config: oauthWire.config,
    catalogCache: {
      version: 2,
      servers: {
        [oauthWire.name]: {
          ...entry(oauthWire.definition, "wrong_grant", Date.now()),
          authContextHash: "mismatched-hash",
          toolsCacheScope: "private",
        },
      },
    },
  });
  expect(inspectSpy).toHaveBeenCalledTimes(1);
  expect(state.toolMetadata.has(oauthWire.name)).toBe(false);
});
