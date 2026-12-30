import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import {
  applyConnectionMetadata,
  collectMetadataCacheUpdate,
  flushMetadataCache,
  getMetadataCacheUpdates,
  loadLiveMetadataCache,
  updateMetadataCache,
  updateServerMetadata,
} from "../../init-metadata.ts";
import { bootstrapDirectTools, connectStartupServers } from "../../init-startup.ts";
import { lazyConnect } from "../../init-status.ts";
import { discoverServerSkills, type VerifiedSkillBundle } from "../../mcp-skills.ts";
import {
  getServerSkillsDir,
  getSkillsRootDir,
  materializeVerifiedSkills,
} from "../../mcp-skills-fs.ts";
import {
  completeSessionShutdownReloadSkills,
  takeSessionStartReloadSkills,
} from "../../mcp-skills-reload.ts";
import {
  clearReloadSkillsMap,
  consumeReloadSkillsMap,
  stashReloadSkillsMap,
} from "../../mcp-skills-stash.ts";
import {
  getActiveSkillPaths,
  HostSkillsTracker,
  syncAllStateSkills,
} from "../../mcp-skills-store.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  isServerCacheUsable,
  loadMetadataCache,
  saveMetadataCache,
  saveMetadataCacheAsync,
} from "../../metadata-cache.ts";
import { freezeMetadata, isFrozenMetadata } from "../../metadata-freeze.ts";
import { computePriorDiscoveryKey } from "../../prior-discovery.ts";
import type { ServerCacheEntry, ServerEntry } from "../../types.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";

const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
const definition: ServerEntry = { command: "synthetic-mcp" };
const cacheEntry = (server: ServerEntry, name = "ping"): ServerCacheEntry => ({
  configHash: computeServerHash(server),
  cachedAt: Date.now(),
  tools: [tool(name)],
  resources: [],
});
const skillText = (name: string) => `---\nname: ${name}\ndescription: Test skill.\n---\nBody.\n`;
const bundle = (name: string): VerifiedSkillBundle => ({
  dirName: name,
  metadata: { name, description: "Test skill.", uri: `skill://${name}/SKILL.md` },
  files: [{ relativeSegments: ["SKILL.md"], content: Buffer.from(skillText(name)) }],
});

let host: Awaited<ReturnType<typeof createActivationFixture>>;
beforeEach(async () => {
  host = await createActivationFixture();
});
afterEach(async () => {
  await host.dispose();
});

describe("skills, cache, and startup hardening", () => {
  it.each(["sync", "async"] as const)(
    "R18-01: %s saves only reject older timestamps within the same config and auth identity",
    async (mode) => {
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

  it("R18-01: a rejected pending update cannot seed catalog fallback for a later save", async () => {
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

  it("R18-02: treats prototype names as server names only when configured", async () => {
    const state = host.state({ ui: host.ui, metadataCacheEnabled: true });
    const connect = vi.spyOn(state.manager, "connect");
    const names = ["toString", "constructor", "__proto__"];
    for (const name of names) {
      await expect(lazyConnect(state, name)).resolves.toBe(false);
    }
    expect.soft(connect).not.toHaveBeenCalled();
    expect.soft(state.failureTracker.size).toBe(0);
    const wire = await host.wire();
    state.config.mcpServers = Object.fromEntries(names.map((name) => [name, wire.definition]));
    for (const name of names) {
      await expect(lazyConnect(state, name)).resolves.toBe(true);
    }
    const entries = loadMetadataCache()?.servers;
    assert.ok(entries);
    expect(Object.keys(entries).sort()).toEqual(names.toSorted());
    expect(Object.getPrototypeOf(entries)).toBe(Object.prototype);
  });

  it.each(["sync", "async"] as const)(
    "R18-03: %s save replaces a symlink at the existing PID staging path without following it",
    async (mode) => {
      const save = mode === "sync" ? saveMetadataCache : saveMetadataCacheAsync;
      const target = join(host.directory, "unrelated.txt");
      const path = getMetadataCachePath(host.directory);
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

  it("R18-04: validates before freezing, rejects accessors, and handles deep and cyclic graphs", () => {
    const sibling = { value: 1 };
    const invalid = { sibling, overflow: Infinity };
    expect(freezeMetadata(invalid)).toBe(false);
    expect.soft(Object.isFrozen(sibling)).toBe(false);
    expect.soft(isFrozenMetadata(sibling)).toBe(false);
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

  it("R18-05: cached usability follows nested edits, global scope, and home expansion", () => {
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
    vi.stubEnv("HOME", join(host.directory, "different-home"));
    for (const [name, server] of Object.entries({ stdio, scoped, home, socket })) {
      expect.soft(isServerCacheUsable(entries[name], server), name).toBe(false);
    }
  });

  it("R18-06: keys prior discovery on the resolved OAuth environment without executing command secrets", () => {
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

  it.each(["boot", "pin"] as const)(
    "R18-07: does not publish a %s handshake after its transport or auth is replaced",
    async (policy) => {
      const wire = await host.wire({ legacy: true });
      const before = { ...wire.definition, lifecycle: "eager" as const, directTools: true };
      const state = host.state({
        metadataCacheEnabled: true,
        config: { mcpServers: { demo: before } },
      });
      const notified = vi.fn<NonNullable<typeof state.onToolMetadataUpdated>>();
      state.onToolMetadataUpdated = notified;
      const gate = wire.holdNextCatalog("tools");
      const startup = {
        initial: undefined,
        runtime: state.owner.signal,
        isCurrent: () => state.owner.isActive(),
      };
      const done =
        policy === "boot"
          ? connectStartupServers(state, [["demo", before]], startup).completion
          : bootstrapDirectTools(state, ["demo"], startup);
      try {
        await gate.started;
        state.config.mcpServers["demo"] =
          policy === "boot"
            ? { ...before, url: `${wire.url}?replacement=1` }
            : { ...before, headers: { "x-synthetic-auth": "new" } };
      } finally {
        gate.release();
      }
      await done;
      expect.soft(notified).not.toHaveBeenCalled();
      expect.soft(state.toolMetadata.has("demo")).toBe(false);
      expect(loadMetadataCache()?.servers["demo"]).toBeUndefined();
    },
  );

  it.each(["aborted", "superseded", "needs-auth"] as const)(
    "R18-08: clears the lazy connecting footer when %s",
    async (exit) => {
      const wire = await host.wire({ legacy: true });
      const state = host.state({ ui: host.ui, config: { mcpServers: { demo: wire.definition } } });
      const gate = wire.holdNextCatalog("tools");
      const controller = new AbortController();
      if (exit === "needs-auth") {
        const connect = state.manager.connect.bind(state.manager);
        vi.spyOn(state.manager, "connect").mockImplementation(async (...args) => {
          const connected = await connect(...args);
          connected.status = "needs-auth";
          return connected;
        });
      }
      const result = lazyConnect(state, "demo", controller.signal).catch(() => false);
      try {
        await gate.started;
        expect(host.ui.setStatus).toHaveBeenLastCalledWith(
          "mcp",
          expect.stringContaining("connecting to demo"),
        );
        if (exit === "aborted") {
          controller.abort();
        }
        if (exit === "superseded") {
          delete state.config.mcpServers["demo"];
        }
      } finally {
        gate.release();
      }
      expect(await result).toBe(false);
      expect(host.ui.setStatus).toHaveBeenLastCalledWith(
        "mcp",
        exit === "superseded" ? undefined : "MCP 0/1",
      );
    },
  );

  it("R18-09: direct initialization replaces the startup footer with the settled count", async () => {
    const wire = await host.wire();
    const state = await host.initialize({
      config: { mcpServers: { demo: { ...wire.definition, lifecycle: "eager" } } },
    });
    expect(state.manager.getConnection("demo")?.status).toBe("connected");
    expect(host.ui.setStatus).toHaveBeenCalledWith(
      "mcp",
      expect.stringContaining("connecting to 1 servers"),
    );
    expect(host.ui.setStatus).toHaveBeenLastCalledWith("mcp", "MCP 1/1");
  });

  it("R18-10: an unresolved URL cannot prevent notifications, keep-alive, or a sibling cache flush", async () => {
    const wire = await host.wire();
    const state = host.state({
      metadataCacheEnabled: true,
      config: { mcpServers: { bad: wire.definition, good: wire.definition } },
    });
    const bad = await state.manager.connect("bad", wire.definition);
    await state.manager.connect("good", wire.definition);
    const changed = {
      ...wire.definition,
      url: "http://${R18_MISSING_URL}/mcp",
      lifecycle: "lazy-keep-alive" as const,
    };
    vi.stubEnv("R18_MISSING_URL", undefined);
    state.config.mcpServers["bad"] = changed;
    const notified = vi.fn<NonNullable<typeof state.onToolMetadataUpdated>>();
    state.onToolMetadataUpdated = notified;
    const keepAlive = vi.spyOn(state.lifecycle, "markKeepAlive");
    expect
      .soft(() =>
        applyConnectionMetadata(state, {
          serverName: "bad",
          connection: bad,
          definition: changed,
          reason: "test",
        }),
      )
      .not.toThrow();
    expect.soft(notified).toHaveBeenCalledWith("bad", "test");
    expect.soft(keepAlive).toHaveBeenCalledWith("bad", changed);
    expect.soft(() => flushMetadataCache(state)).not.toThrow();
    expect(loadMetadataCache()?.servers["good"]?.tools[0]?.name).toBe("echo");
  });

  it("R18-11: timestamp-only flushes persist and bundle-only changes rematerialize skills", async () => {
    const wire = await host.wire();
    const state = host.state({
      metadataCacheEnabled: true,
      config: { mcpServers: { demo: wire.definition } },
    });
    const connection = await state.manager.connect("demo", wire.definition);
    const at = Date.now() - 100;
    connection.toolsFetchedAt = at;
    connection.verifiedSkillBundles = [bundle("before")];
    updateServerMetadata(state, "demo");
    expect(getActiveSkillPaths(state).map((path) => path.split("/").at(-1))).toEqual(["before"]);
    updateMetadataCache(state, "demo");
    connection.toolsFetchedAt = at + 1;
    flushMetadataCache(state);
    expect.soft(loadMetadataCache()?.servers["demo"]?.toolsFetchedAt).toBe(at + 1);
    connection.verifiedSkillBundles = [bundle("after")];
    updateServerMetadata(state, "demo");
    expect(getActiveSkillPaths(state).map((path) => path.split("/").at(-1))).toEqual(["after"]);
  });

  it("R18-12: snapshots Pi's context before waiting and shares the startup wait budget", async () => {
    const state = host.state({
      config: { mcpServers: { demo: { ...definition, lifecycle: "eager" } } },
    });
    const tracker = new HostSkillsTracker({ startupDiscoveryWaitMs: 100 });
    const gate = Promise.withResolvers<undefined>();
    const waitForSkills = vi.spyOn(state.manager, "waitForSkills");
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    let contextValid = true;
    const ctx = {
      ...host.context,
      get cwd() {
        assert.ok(contextValid, "cwd read after first await");
        return host.directory;
      },
      isProjectTrusted() {
        assert.ok(contextValid, "trust read after first await");
        return true;
      },
    };
    const discovery = tracker.discover({
      ctx,
      readHostState: () => ({ state, startPromise: gate.promise, initPromise: null }),
    });
    contextValid = false;
    now.mockReturnValue(1_100);
    gate.resolve(undefined);
    await expect.soft(discovery).resolves.toBeUndefined();
    expect(waitForSkills).not.toHaveBeenCalled();
  });

  it("R18-12: reset discards in-flight discovery and startup waits only for skill-enabled peers", async () => {
    const wire = await host.wire();
    const eager = { ...wire.definition, lifecycle: "eager" as const };
    const state = host.state({
      config: { mcpServers: { demo: eager, hidden: { ...eager, exposeSkills: false } } },
    });
    const connection = await state.manager.connect("demo", eager);
    connection.verifiedSkillBundles = [bundle("demo-skill")];
    const tracker = new HostSkillsTracker();
    const gate = Promise.withResolvers<undefined>();
    const waitForSkills = vi.spyOn(state.manager, "waitForSkills");
    const readHostState = () => ({
      state,
      startPromise: gate.promise,
      initPromise: null,
      hasReloadSkills: true,
    });
    const discovery = tracker.discover({ ctx: host.context, readHostState });
    tracker.reset();
    gate.resolve(undefined);
    await expect.soft(discovery).resolves.toBeUndefined();
    expect.soft(waitForSkills).not.toHaveBeenCalled();
    waitForSkills.mockClear();
    await tracker.discover({ ctx: host.context, readHostState });
    expect.soft(waitForSkills).toHaveBeenCalledWith(["demo"]);
    waitForSkills.mockClear();
    state.config.settings = { exposeSkills: false };
    await tracker.discover({ ctx: host.context, readHostState });
    expect(waitForSkills).not.toHaveBeenCalled();
  });

  it("R18-13: removes live skills when connection identity is stale, then syncs the matching connection", async () => {
    const wire = await host.wire();
    const state = host.state({ config: { mcpServers: { demo: wire.definition } } });
    const connection = await state.manager.connect("demo", wire.definition);
    connection.verifiedSkillBundles = [bundle("before")];
    syncAllStateSkills(state);
    const path = getActiveSkillPaths(state)[0];
    assert.ok(path !== undefined);
    state.config.mcpServers["demo"] = { ...wire.definition, headers: { "x-test": "new" } };
    syncAllStateSkills(state);
    expect.soft(getActiveSkillPaths(state)).toEqual([]);
    expect.soft(existsSync(path)).toBe(false);
    connection.definition = state.config.mcpServers["demo"];
    connection.verifiedSkillBundles = [bundle("after")];
    syncAllStateSkills(state);
    expect(getActiveSkillPaths(state).map((dir) => dir.split("/").at(-1))).toEqual(["after"]);

    const latest = { ...wire.definition, headers: { "x-test": "latest" } };
    state.config.mcpServers["demo"] = latest;
    connection.definition = latest;
    connection.verifiedSkillBundles = [bundle("latest")];
    syncAllStateSkills(state);
    expect(getActiveSkillPaths(state).map((dir) => dir.split("/").at(-1))).toEqual(["latest"]);
  });

  it("R18-14: reloads with the same session ID remain isolated across resolved agent directories", async () => {
    const wire = await host.wire();
    const agentA = join(host.directory, "agent-a");
    const agentB = join(host.directory, "agent-b");
    const a = host.state({ agentDir: agentA, config: { mcpServers: { demo: wire.definition } } });
    const b = host.state({ agentDir: agentB, config: { mcpServers: { demo: wire.definition } } });
    const ctx = { sessionManager: { getSessionId: () => "shared-session" } };
    const id = ctx.sessionManager.getSessionId();
    const connA = await a.manager.connect("demo", wire.definition);
    const connB = await b.manager.connect("demo", wire.definition);
    connA.verifiedSkillBundles = [bundle("alpha")];
    connB.verifiedSkillBundles = [bundle("beta")];
    syncAllStateSkills(a);
    syncAllStateSkills(b);
    try {
      completeSessionShutdownReloadSkills({ reason: "reload" }, ctx, undefined, a);
      completeSessionShutdownReloadSkills({ reason: "reload" }, ctx, undefined, b);
      completeSessionShutdownReloadSkills({ reason: "quit" }, ctx, undefined, b);
      expect.soft(consumeReloadSkillsMap(id)).toBeUndefined();
      // Remove the fallback to ensure session start actually consumes the saved snapshot.
      const replacement = host.state({ agentDir: agentA });
      expect(
        takeSessionStartReloadSkills({ reason: "reload" }, ctx, replacement)?.get("demo")
          ?.bundles[0]?.dirName,
      ).toBe("alpha");
      stashReloadSkillsMap(
        id,
        new Map([["demo", { configHash: "synthetic", bundles: [bundle("alpha")] }]]),
        `${agentA}/../agent-a`,
      );
      vi.stubEnv("PI_CODING_AGENT_DIR", agentA);
      expect(consumeReloadSkillsMap(id)?.has("demo")).toBe(true);
    } finally {
      clearReloadSkillsMap(id, agentA);
      clearReloadSkillsMap(id, agentB);
    }
  });

  it("R18-15: does not chmod or write through a symlinked skills root", () => {
    const outside = join(host.directory, "outside");
    mkdirSync(outside, { mode: 0o755 });
    chmodSync(outside, 0o755);
    symlinkSync(outside, getSkillsRootDir(host.directory), "dir");
    expect
      .soft(() =>
        materializeVerifiedSkills({
          agentDir: host.directory,
          runtimeId: "runtime",
          serverName: "demo",
          bundles: [bundle("alpha")],
        }),
      )
      .toThrow();
    expect.soft(statSync(outside).mode & 0o777).toBe(0o755);
    expect(existsSync(join(outside, "runtime"))).toBe(false);
  });

  it("R18-15: a permission failure before publication leaves the prior skill directory intact", () => {
    const input = { agentDir: host.directory, runtimeId: "runtime", serverName: "demo" };
    const live = getServerSkillsDir(input.runtimeId, input.serverName, input.agentDir);
    materializeVerifiedSkills({ ...input, bundles: [bundle("alpha")] });
    const chmod = fs.chmodSync;
    let stage: string | undefined;
    const failPromotion = vi.spyOn(fs, "chmodSync").mockImplementation((path, mode) => {
      if (path === live || path === stage) {
        throw new Error("cannot make published directory private");
      }
      if (
        typeof path === "string" &&
        path.startsWith(join(dirname(live), ".stage-")) &&
        dirname(path) === dirname(live)
      ) {
        stage = path;
      }
      chmod(path, mode);
    });
    syncBuiltinESMExports();
    try {
      expect(() => materializeVerifiedSkills({ ...input, bundles: [bundle("beta")] })).toThrow(
        "cannot make published directory private",
      );
    } finally {
      failPromotion.mockRestore();
      syncBuiltinESMExports();
    }
    expect(existsSync(join(live, "alpha", "SKILL.md"))).toBe(true);
    expect(existsSync(join(live, "beta"))).toBe(false);
  });

  it.each([1, 2_000])("R18-16: rejects file/directory collisions at depth %i", async (depth) => {
    const parent = "d/".repeat(depth - 1);
    // The SDK sorts resource URIs, so use casing to exercise both orders.
    const files: ReadonlyArray<readonly [string, Record<string, string>]> = [
      [
        "file-first",
        { [`${parent}References`]: "file", [`${parent}references/guide.md`]: "nested" },
      ],
      [
        "dir-first",
        { [`${parent}References/guide.md`]: "nested", [`${parent}references`]: "file" },
      ],
      ["main-is-file", { "skill.md/nested": "nested" }],
      ["good", { "refs/one.md": "one", "refs/two.md": "two" }],
    ];
    const rows = await Promise.all(
      files.map(async ([name, resources]) => {
        const main = skillText(name);
        const skill = await skillEntry(name, { "SKILL.md": main, ...resources });
        return {
          skill,
          texts: new Map([
            [skill.uri, main],
            ...Object.entries(resources).map(([key, value]): [string, string] => [
              `${skill.uri.slice(0, -"SKILL.md".length)}${key}`,
              value,
            ]),
          ]),
        };
      }),
    );
    const filesByUri = new Map(rows.flatMap(({ texts }) => [...texts]));
    const skills = new SkillsExtension({
      source: {
        list: async () => ({ skills: rows.map(({ skill }) => skill) }),
        get: async (uri) => rows.find(({ skill }) => skill.uri === uri)?.skill,
        read: async (uri) => {
          const text = filesByUri.get(uri);
          return text === undefined ? undefined : { text, mimeType: "text/markdown" };
        },
      },
    });
    const server = new McpServer({ name: "skill-paths", version: "1" }, { extensions: [skills] });
    const client = new Client({ name: "skill-client", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await discoverServerSkills({ serverName: "demo", client, exposeSkills: true });
      expect.soft(result.rejectedCount).toBe(3);
      expect(result.skills.map(({ dirName }) => dirName)).toEqual(["good"]);
      const live = materializeVerifiedSkills({
        agentDir: host.directory,
        runtimeId: "runtime",
        serverName: "demo",
        bundles: result.skills,
      });
      const path = live.paths[0];
      assert.ok(path !== undefined);
      expect(readFileSync(join(path, "refs", "two.md"), "utf8")).toBe("two");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
