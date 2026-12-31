import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import {
  collectMetadataCacheUpdate,
  flushMetadataCache,
  getMetadataCacheUpdates,
  loadLiveMetadataCache,
  updateMetadataCache,
} from "../../init-metadata.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  isServerCacheUsable,
  loadMetadataCache,
  saveMetadataCache,
  saveMetadataCacheAsync,
} from "../../metadata-cache.ts";
import { freezeMetadata } from "../../metadata-freeze.ts";
import { computePriorDiscoveryKey } from "../../prior-discovery.ts";
import type { ServerCacheEntry, ServerEntry } from "../../types.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { createSkillsWorkspace } from "../fixtures/skills-workspace.ts";

const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
const definition: ServerEntry = { command: "synthetic-mcp" };
const cacheEntry = (server: ServerEntry, name = "ping"): ServerCacheEntry => ({
  configHash: computeServerHash(server),
  cachedAt: Date.now(),
  tools: [tool(name)],
  resources: [],
});

async function activation() {
  const host = await createActivationFixture();
  onTestFinished(() => host.dispose());
  return host;
}

it.each(["sync", "async"] as const)(
  "%s saves only reject older timestamps within the same config and auth identity",
  async (mode) => {
    const host = await activation();
    const wire = await host.wire();
    const state = host.state({
      metadataCacheEnabled: true,
      config: { mcpServers: { current: wire.definition } },
    });
    const connection = await state.manager.connect("current", wire.definition);
    const updates = getMetadataCacheUpdates(state);
    const initial = cacheEntry(wire.definition, "newer");
    const at = Date.now() - 100;
    const external = { ...initial, toolsFetchedAt: at + 10, authContextHash: "same-auth" };
    saveMetadataCache({
      version: 2,
      servers: { current: external, "new-config": external, "new-auth": external },
    });
    connection.toolsFetchedAt = at;
    connection.authContextHash = "same-auth";
    connection.tools = [tool("older")];
    collectMetadataCacheUpdate(state, "current", updates);
    updates.entries.set("new-config", {
      ...external,
      configHash: computeServerHash(definition),
      toolsFetchedAt: at,
    });
    updates.entries.set("new-auth", {
      ...external,
      authContextHash: "changed-auth",
      toolsFetchedAt: at,
    });
    const save = () => (mode === "sync" ? updates.save(state) : updates.saveAsync(state));
    await save();
    const saved = loadMetadataCache()?.servers;
    expect.soft(saved?.["current"]?.tools[0]?.name).toBe("newer");
    expect.soft(saved?.["new-config"]?.configHash).toBe(computeServerHash(definition));
    expect.soft(saved?.["new-auth"]?.authContextHash).toBe("changed-auth");
    expect([...updates.entries.keys()]).toEqual(["current"]);
    expect(loadLiveMetadataCache(state)?.servers["current"]?.tools[0]?.name).toBe("newer");
    // A later accepted update can supersede the still-pending rejected entry.
    connection.toolsFetchedAt = at + 20;
    updateMetadataCache(state, "current");
    expect(updates.entries.size).toBe(0);
    expect(loadMetadataCache()?.servers["current"]?.tools[0]?.name).toBe("older");
  },
);

it("a rejected pending update cannot seed catalog fallback for a later save", async () => {
  const host = await activation();
  const wire = await host.wire();
  const state = host.state({
    metadataCacheEnabled: true,
    config: { mcpServers: { demo: wire.definition } },
  });
  const connection = await state.manager.connect("demo", wire.definition);
  connection.authContextHash = "same-auth";
  const catalog = (name: string) => ({
    resources: [{ name, uri: `docs://${name}/guide` }],
    resourceTemplates: [{ name, uriTemplate: `docs://${name}/{id}` }],
    prompts: [{ name }],
    skills: [{ name, description: "Test skill", uri: `skill://${name}/SKILL.md` }],
  });
  const at = Date.now() - 300;
  const disk = catalog("disk");
  const pending = catalog("pending");
  saveMetadataCache({
    version: 2,
    servers: {
      demo: {
        ...cacheEntry(wire.definition),
        ...disk,
        toolsFetchedAt: at + 200,
        authContextHash: connection.authContextHash,
      },
    },
  });

  Object.assign(connection, pending, { toolsFetchedAt: at + 100, skillDiscoveryFailed: false });
  updateMetadataCache(state, "demo");
  expect(getMetadataCacheUpdates(state).entries.get("demo")).toMatchObject(pending);
  expect(loadMetadataCache()?.servers["demo"]).toMatchObject(disk);

  // The next tool refresh succeeds while the other catalogs need their last good data.
  Object.assign(connection, {
    tools: [tool("latest")],
    toolsFetchedAt: at + 250,
    resources: [],
    resourceTemplates: [],
    prompts: [],
    promptDiscoveryFailed: true,
    skillDiscoveryFailed: true,
  });
  updateMetadataCache(state, "demo");
  expect(loadMetadataCache()?.servers["demo"]).toMatchObject({
    ...disk,
    tools: [tool("latest")],
    toolsFetchedAt: at + 250,
  });
});

it.each(["sync", "async"] as const)(
  "%s save replaces a symlink at the existing PID staging path without following it",
  async (mode) => {
    const host = createSkillsWorkspace();
    const save = mode === "sync" ? saveMetadataCache : saveMetadataCacheAsync;
    const target = join(host.agentDir, "unrelated.txt");
    const path = getMetadataCachePath(host.agentDir);
    const staging = `${path}.${process.pid}.tmp`;
    writeFileSync(target, "original", { mode: 0o644 });
    chmodSync(target, 0o644);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, staging, "file");
    expect(await save({ version: 2, servers: { demo: cacheEntry(definition) } })).toBe("saved");
    expect.soft(readFileSync(target, "utf8")).toBe("original");
    expect.soft(statSync(target).mode & 0o777).toBe(0o644);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(staging)).toBe(false);
    expect(loadMetadataCache()?.servers["demo"]?.configHash).toBe(computeServerHash(definition));
  },
);

it("validates before freezing, rejects accessors, and handles deep and cyclic graphs", () => {
  const sibling = { value: 1 };
  const invalid = { sibling, overflow: Infinity };
  expect(freezeMetadata(invalid)).toBe(false);
  expect.soft(Object.isFrozen(sibling)).toBe(false);
  const getter = vi.fn<() => boolean>(() => true);
  const accessor = Object.defineProperty({ sibling }, Symbol("hidden"), { get: getter });
  expect.soft(freezeMetadata(accessor)).toBe(false);
  expect.soft(getter).not.toHaveBeenCalled();
  expect.soft(Object.isFrozen(accessor)).toBe(false);
  let deep: object = { leaf: true };
  for (let n = 0; n < 15_000; n++) {
    deep = { child: deep };
  }
  expect(freezeMetadata(deep)).toBe(true);
  expect(Object.isFrozen(deep)).toBe(true);
  const cycle: { next?: object } = {};
  cycle.next = [cycle];
  expect(freezeMetadata(cycle)).toBe(true);
  expect(Object.isFrozen(cycle.next)).toBe(true);
});

it("cached usability follows nested edits, global scope, and home expansion", () => {
  const host = createSkillsWorkspace();
  const stdio = { command: "synthetic-mcp", args: ["original"] };
  const scoped = { ...definition };
  const home = { command: "synthetic-mcp", cwd: "~/work" };
  const socket = { socket: "~/mcp.sock" };
  setGlobalServerDefinition(scoped, true);
  saveMetadataCache({
    version: 2,
    servers: {
      stdio: cacheEntry(stdio),
      scoped: cacheEntry(scoped),
      home: cacheEntry(home),
      socket: cacheEntry(socket),
    },
  });
  const entries = loadMetadataCache()?.servers;
  assert.ok(entries);
  for (const [name, server] of Object.entries({ stdio, scoped, home, socket })) {
    expect(isServerCacheUsable(entries[name], server)).toBe(true);
  }
  stdio.args[0] = "changed";
  setGlobalServerDefinition(scoped, false);
  vi.stubEnv("HOME", join(host.root, "different-home"));
  for (const [name, server] of Object.entries({ stdio, scoped, home, socket })) {
    expect.soft(isServerCacheUsable(entries[name], server), name).toBe(false);
  }
});

it("keys prior discovery on the resolved OAuth environment without executing command secrets", () => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const oauth = { clientId: "${R18_OAUTH_CLIENT}", clientSecret: "!echo not-executed" };
  const server = { url: "https://fixture.example/mcp", oauth };
  vi.stubEnv("R18_OAUTH_CLIENT", "first-client");
  const first = computePriorDiscoveryKey(server);
  expect(first).toBe(
    computePriorDiscoveryKey({ ...server, oauth: { ...oauth, clientId: "first-client" } }),
  );
  vi.stubEnv("R18_OAUTH_CLIENT", "other-client");
  expect(computePriorDiscoveryKey(server)).not.toBe(first);
});

it("flushes a newer catalog timestamp even when the catalog is unchanged", async () => {
  const host = await activation();
  const wire = await host.wire();
  const state = host.state({
    metadataCacheEnabled: true,
    config: { mcpServers: { demo: wire.definition } },
  });
  const connection = await state.manager.connect("demo", wire.definition);
  updateMetadataCache(state, "demo");
  const fetchedAt = Date.now();
  connection.toolsFetchedAt = fetchedAt + 1;
  flushMetadataCache(state);
  expect(loadMetadataCache()?.servers["demo"]?.toolsFetchedAt).toBe(fetchedAt + 1);
});
