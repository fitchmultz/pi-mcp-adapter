import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { flushMetadataCache, updateMetadataCache } from "../../init-metadata.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  isServerCacheUsable,
  isServerCacheValid,
  loadMetadataCache,
  saveMetadataCache,
  saveMetadataCacheAsync,
} from "../../metadata-cache.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { createCacheWorkspace, definition, entry, week } from "./metadata-cache-fixture.ts";

describe("metadata cache persistence", () => {
  it.each(["", " \t", null])("reuses command-only entries with inactive URL %j", (url) => {
    expect(isServerCacheValid(entry(), { ...definition, url })).toBe(true);
  });

  it("preserves other projects' expired lazy metadata and excludes future records from valid hits", () => {
    createCacheWorkspace();
    const stale = entry(Date.now() - week - 1000);
    const future = entry(Date.now() + week);
    const unknown = { futureFormat: true, cachedAt: future.cachedAt };
    writeFileSync(
      getMetadataCachePath(),
      JSON.stringify({
        version: 2,
        servers: {
          "recovery-old": stale,
          old: stale,
          selected: stale,
          recent: entry(),
          unknown,
          "recovery-future": future,
          "selected-future": future,
        },
      }),
    );
    saveMetadataCache(
      { version: 2, servers: { current: entry(), "incoming-future": future } },
      true,
      ["selected", "selected-future"],
    );
    const stored = z
      .object({ servers: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(readFileSync(getMetadataCachePath(), "utf8")));
    expect(Object.keys(stored.servers).sort()).toEqual([
      "current",
      "incoming-future",
      "old",
      "recent",
      "recovery-old",
      "selected",
      "selected-future",
      "unknown",
    ]);
    expect(stored.servers["incoming-future"]).toEqual(future);
    expect(stored.servers["selected-future"]).toEqual(future);
    expect(stored.servers["selected"]).toEqual(stale);
    expect(isServerCacheUsable(loadMetadataCache()?.servers["old"], definition)).toBe(true);
    expect(stored.servers["unknown"]).toEqual(unknown);
    expect(isServerCacheValid(stored.servers["selected"], definition)).toBe(false);
  });

  it("rereads another process's merge rather than overwriting it with a retained snapshot", () => {
    createCacheWorkspace();
    saveMetadataCache({ version: 2, servers: { first: entry() } });
    expect(loadMetadataCache()?.servers["first"]?.tools[0]?.name).toBe("search");
    const child = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../fixtures/metadata-cache-writer.ts", import.meta.url)),
        JSON.stringify({ version: 2, servers: { external: entry() } }),
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(child.status, child.stderr).toBe(0);
    saveMetadataCache({ version: 2, servers: { last: entry() } });
    const loaded = loadMetadataCache();
    assert.ok(loaded);
    expect(Object.keys(loaded.servers).sort()).toEqual(["external", "first", "last"]);
    const stored = z
      .object({
        servers: z.object({
          external: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        }),
      })
      .parse(JSON.parse(readFileSync(getMetadataCachePath(), "utf8")));
    expect(stored.servers.external.tools[0]?.name).toBe("search");
  });

  it.each([
    { mode: "sync", save: saveMetadataCache },
    { mode: "async", save: saveMetadataCacheAsync },
  ])(
    "$mode preserves an obstruction and removes the temporary file when promotion fails",
    async ({ save }) => {
      const { path } = createCacheWorkspace();
      mkdirSync(path);
      await expect(
        Promise.try(() => save({ version: 2, servers: { demo: entry() } })),
      ).rejects.toMatchObject({
        syscall: "rename",
      });
      expect(statSync(path).isDirectory()).toBe(true);
      expect(readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
  );

  it.each(["sync", "async"])("cleans up after a failed %s staging write", async (mode) => {
    const { path } = createCacheWorkspace();
    const flags = constants.O_CREAT | constants.O_RDONLY;
    const { openSync } = fs;
    const { open } = fsPromises;
    const spy =
      mode === "sync"
        ? vi
            .spyOn(fs, "openSync")
            .mockImplementation((name, openMode, permissions) =>
              String(name).endsWith(".tmp")
                ? openSync(name, flags)
                : openSync(name, openMode, permissions),
            )
        : vi.spyOn(fsPromises, "open").mockImplementationOnce((name) => open(name, flags));
    syncBuiltinESMExports();
    try {
      const save = mode === "sync" ? saveMetadataCache : saveMetadataCacheAsync;
      await expect(
        Promise.try(() => save({ version: 2, servers: { demo: entry() } })),
      ).rejects.toMatchObject({ code: "EBADF", syscall: "write" });
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.each([
    { mode: "sync", save: saveMetadataCache },
    { mode: "async", save: saveMetadataCacheAsync },
  ])(
    "$mode skips rewriting a fresh unchanged catalog and refreshes an older one",
    async ({ save }) => {
      const { path } = createCacheWorkspace();
      const fresh = entry(Date.now() - 1_000);
      const stale = entry(Date.now() - week / 2 - 1_000);
      const initial = JSON.stringify({ version: 2, servers: { fresh, stale } });
      writeFileSync(path, initial);
      const initialInode = statSync(path, { bigint: true }).ino;
      const updated = entry();
      expect(await save({ version: 2, servers: { fresh: updated } })).toBe("saved");
      expect(statSync(path, { bigint: true }).ino).toBe(initialInode);
      expect(readFileSync(path, "utf8")).toBe(initial);
      expect(loadMetadataCache()?.servers).toEqual({ fresh, stale });
      expect(await save({ version: 2, servers: { stale: updated } })).toBe("saved");
      expect(statSync(path, { bigint: true }).ino).not.toBe(initialInode);
      expect(loadMetadataCache()?.servers).toEqual({ fresh, stale: updated });
      expect(Object.isFrozen(updated)).toBe(false);
    },
  );

  it("observes atomic replacement even with an unchanged size and mtime, deletion, repair, and disabled reads", () => {
    createCacheWorkspace();
    const path = getMetadataCachePath();
    const first = JSON.stringify({ version: 2, servers: { one: entry() } });
    const second = first.replace('"one"', '"two"');
    const timestamp = new Date("2026-01-01T00:00:00Z");
    writeFileSync(path, first);
    utimesSync(path, timestamp, timestamp);
    expect(loadMetadataCache()?.servers["one"]).toBeDefined();
    writeFileSync(`${path}.replacement`, second);
    utimesSync(`${path}.replacement`, timestamp, timestamp);
    renameSync(`${path}.replacement`, path);
    expect(loadMetadataCache()?.servers["one"]).toBeUndefined();
    expect(loadMetadataCache()?.servers["two"]).toBeDefined();
    expect(loadMetadataCache(false)).toBeNull();
    unlinkSync(path);
    expect(loadMetadataCache()).toBeNull();
    writeFileSync(path, "invalid json");
    expect(loadMetadataCache()).toBeNull();
    writeFileSync(path, second);
    expect(loadMetadataCache()?.servers["two"]).toBeDefined();
  });

  it("does not share snapshots across agent directories", () => {
    const { root } = createCacheWorkspace();
    saveMetadataCache({ version: 2, servers: { original: entry() } });
    expect(loadMetadataCache()?.servers["original"]).toBeDefined();
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "other"));
    saveMetadataCache({ version: 2, servers: { other: entry() } });
    const other = loadMetadataCache();
    assert.ok(other);
    expect(Object.keys(other.servers)).toEqual(["other"]);
    vi.stubEnv("PI_CODING_AGENT_DIR", root);
    const original = loadMetadataCache();
    assert.ok(original);
    expect(Object.keys(original.servers)).toEqual(["original"]);
  });

  it("projects matching enabled identities without losing the other raw catalogs on save", async () => {
    createCacheWorkspace();
    const other = { url: "https://other.example.test/mcp" };
    const servers = {
      current: entry(),
      disabled: entry(),
      stale: { ...entry(), configHash: computeServerHash(other) },
      invalid: { ...entry(), tools: "not an array" },
      unknown: { futureFormat: true },
    };
    writeFileSync(getMetadataCachePath(), JSON.stringify({ version: 2, servers }));
    const selected = loadMetadataCache(true, {
      mcpServers: {
        current: definition,
        disabled: { ...definition, disabled: true },
        stale: definition,
        invalid: definition,
      },
    });
    assert.ok(selected?.servers["current"]);
    expect(Object.keys(selected.servers)).toEqual(["current"]);
    expect(Object.isFrozen(selected.servers["current"].tools)).toBe(true);
    const next = { ...selected.servers["current"], instructions: "changed" };
    chmodSync(getMetadataCachePath(), 0o644);
    saveMetadataCache({ version: 2, servers: { current: next } });
    expect(statSync(getMetadataCachePath()).mode & 0o777).toBe(0o600);
    chmodSync(getMetadataCachePath(), 0o644);
    await saveMetadataCacheAsync({
      version: 2,
      servers: { current: { ...next, instructions: "again" } },
    });
    expect(statSync(getMetadataCachePath()).mode & 0o777).toBe(0o600);
    const persisted: unknown = JSON.parse(readFileSync(getMetadataCachePath(), "utf8"));
    expect(persisted).toEqual({
      version: 2,
      servers: { ...servers, current: { ...next, instructions: "again" } },
    });
    const switched = loadMetadataCache(true, { mcpServers: { stale: other } });
    expect(switched?.servers).toEqual({ stale: servers.stale });
    expect(loadMetadataCache()?.servers["disabled"]).toEqual(servers.disabled);
  });

  it("flushes the live catalog after a partial cache save merges an external update", async () => {
    const host = await createActivationFixture();
    onTestFinished(() => host.dispose());
    const [alpha, beta] = await Promise.all([host.wire(), host.wire()]);
    const state = host.state({
      config: { mcpServers: { alpha: alpha.definition, beta: beta.definition } },
      metadataCacheEnabled: true,
    });
    await Promise.all([
      state.manager.connect("alpha", alpha.definition),
      state.manager.connect("beta", beta.definition),
    ]);
    updateMetadataCache(state, "alpha");
    const prior = loadMetadataCache()?.servers["alpha"];
    assert.ok(prior);
    saveMetadataCache({
      version: 2,
      servers: {
        alpha: { ...prior, tools: [{ name: "external", inputSchema: { type: "object" } }] },
      },
    });

    updateMetadataCache(state, "beta");
    expect(loadMetadataCache()?.servers["alpha"]?.tools[0]?.name).toBe("external");
    flushMetadataCache(state);
    expect(loadMetadataCache()?.servers).toMatchObject({
      alpha: { tools: [{ name: "echo" }] },
      beta: { tools: [{ name: "echo" }] },
    });
  });
});
