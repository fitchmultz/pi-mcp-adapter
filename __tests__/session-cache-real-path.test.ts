import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computeServerHash } from "../metadata-cache.ts";
import { harness, resultText } from "./session-cache-fixture.ts";

const cachedNames = z.array(
  z.looseObject({ name: z.string(), description: z.string().optional() }),
);
const storedCacheSchema = z.object({
  version: z.number(),
  servers: z.record(
    z.string(),
    z.looseObject({
      tools: cachedNames.optional(),
      prompts: cachedNames.optional(),
      resources: z.array(z.unknown()).optional(),
    }),
  ),
});

async function readStoredCache(path: string) {
  return storedCacheSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

function liveServers(lifecycle: "eager" | "lazy") {
  const server = (fixture: string) => ({
    command: process.execPath,
    args: [resolve("__tests__/fixtures", fixture)],
    lifecycle,
  });
  return {
    first: server("delayed-mcp-server.mjs"),
    second: server("prompts-server.mjs"),
    third: server("output-server.mjs"),
  };
}

describe("cached tool surface through Pi SessionManager", () => {
  it("marks connection backoff as an error for direct, plain gateway, and structured calls", async () => {
    const h = await harness();
    const tools = h.session.agent.state.tools;
    const gateway = tools.find((candidate) => candidate.name === "mcp");
    const direct = tools.find((candidate) => candidate.name === "mcp__demo__pinned");
    assert.ok(gateway && direct);
    const connect = await gateway.execute("failed-connect", {
      action: "connect",
      server: "demo",
    });
    expect(connect.details).toMatchObject({ error: "connect_failed" });

    const args = { action: "call", server: "demo", tool: "pinned" };
    const typed = await direct.execute("direct-backoff", {});
    const plain = await gateway.execute("gateway-backoff", args);
    const structured = await gateway.execute("structured-backoff", {
      ...args,
      format: "structured",
    });
    for (const result of [typed, plain, structured]) {
      expect(result).toMatchObject({
        isError: true,
        details: { error: "server_backoff", dispatched: false, server: "demo", tool: "pinned" },
      });
      expect(resultText(result)).toContain("No call was dispatched.");
    }
    expect(structured.structuredContent).toMatchObject({
      isError: true,
      mcpAdapter: { omitted: true, error: "server_backoff" },
    });
  }, 15_000);

  it("marks gateway resource listing as an error during uncached connection backoff", async () => {
    const uncached = await harness(Date.now(), resolve("index.ts"), {
      uncached: { command: "synthetic-never-started", args: [], lifecycle: "lazy" },
    });
    const tools = uncached.session.agent.state.tools;
    const gateway = tools.find((candidate) => candidate.name === "mcp");
    assert.ok(gateway);
    const connect = await gateway.execute("failed-connect-uncached", {
      action: "connect",
      server: "uncached",
    });
    expect(connect.details).toMatchObject({ error: "connect_failed" });
    const resources = await gateway.execute("resources-backoff", {
      action: "resources",
      server: "uncached",
    });
    expect(resources).toMatchObject({
      isError: true,
      details: { error: "server_backoff", dispatched: false, server: "uncached" },
    });
    expect(resultText(resources)).toContain("No call was dispatched.");
  }, 15000);

  it("keeps a connection hint when another session caches a catalog after startup", async () => {
    const demo = { command: "unused", args: [], lifecycle: "lazy" as const };
    const h = await harness(Date.now(), undefined, { demo }, async ({ root, cachePath }) => {
      await rm(cachePath);
      return root;
    });
    const miss = () =>
      h.session.extensionRunner.emitToolResult({
        type: "tool_result",
        toolCallId: "search-miss",
        toolName: "tool_search",
        input: { query: "+demo search" },
        content: [
          { type: "text", text: "No tool or server in this session has demo in its name." },
        ],
        details: { loaded: [], unavailable: ["demo"] },
        isError: false,
      });
    const before = await miss();
    assert.ok(before?.content);
    expect(resultText({ content: before.content })).toContain(
      'mcp({ action: "connect", server: "demo" })',
    );
    const cache = h.cache("updated");
    cache.servers.demo.configHash = computeServerHash(demo, h.root);
    await writeFile(h.cachePath, JSON.stringify(cache));
    expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__search");
    expect((await miss())?.content).toEqual(before.content);

    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    expect(h.session.getCallableToolNames()).toContain("mcp__demo__search");
    expect(await miss()).toBeUndefined();
  });

  it("registers the cached catalog and observes changed metadata and config on session_start", async () => {
    const h = await harness();
    const active = () => h.session.getActiveToolNames().sort();
    const search = () => h.session.getAllTools().find((tool) => tool.name === "mcp__demo__search");
    expect(active()).toEqual(["mcp", "mcp__demo__pinned"]);
    expect(search()?.exposure).toBe("deferred");
    expect(h.session.getCallableToolNames()).toContain("mcp__demo__search");
    await writeFile(`${h.cachePath}.replacement`, JSON.stringify(h.cache("updated")));
    await rename(`${h.cachePath}.replacement`, h.cachePath);
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    await setImmediate();
    expect(active()).toEqual(["mcp", "mcp__demo__pinned"]);
    expect(search()?.description).toBe("updated");
    expect(search()?.parameters).toMatchObject({
      properties: { query: { description: "updated" } },
    });
    await writeFile(
      h.configPath,
      JSON.stringify({ mcpServers: { demo: { ...h.definition, disabled: true } } }),
    );
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    await setImmediate();
    expect(active()).toEqual(["mcp"]);
    expect(search()?.exposure).toBe("hidden");
    expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__search");
    expect(h.errors).toEqual([]);
    await h.shutdown();
    expect((await readStoredCache(h.cachePath)).servers["demo"]?.tools?.[1]?.description).toBe(
      "updated",
    );
  });

  it("preserves other projects’ stale schemas when live discovery saves metadata", async () => {
    const h = await harness();
    const live = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/delayed-mcp-server.mjs")],
      lifecycle: "lazy" as const,
    };
    const protectedDefinition = { command: "synthetic-never-started", lifecycle: "lazy" as const };
    const stale = {
      ...h.cache("protected").servers.demo,
      configHash: computeServerHash(protectedDefinition, h.root),
      cachedAt: Date.now() - 8 * 86400000,
    };
    const otherProject = {
      ...stale,
      configHash: computeServerHash(protectedDefinition, join(h.root, "other-project")),
    };
    const unknown = { futureFormat: true, cachedAt: Date.now() + 86400000 };
    await writeFile(
      h.configPath,
      JSON.stringify({
        mcpServers: { demo: live, protected: protectedDefinition },
        settings: { sampling: false, elicitation: false },
      }),
    );
    await writeFile(
      h.cachePath,
      JSON.stringify({
        version: 2,
        servers: {
          demo: { ...h.cache("demo").servers.demo, configHash: computeServerHash(live, h.root) },
          protected: stale,
          "other-project-only": otherProject,
          "recovery-future": { ...stale, cachedAt: Date.now() + 86400000 },
          unknown,
        },
      }),
    );
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    await setImmediate();
    const proxy = h.session.agent.state.tools.find((tool) => tool.name === "mcp");
    assert(proxy !== undefined);
    await proxy.execute("connect-for-cache-save", { action: "connect", server: "demo" });
    const stored = await readStoredCache(h.cachePath);
    expect(stored.servers["demo"]?.tools?.map((tool) => tool.name)).toEqual(["reload_identity"]);
    expect(stored.servers["protected"]).toEqual(stale);
    expect(stored.servers["unknown"]).toEqual(unknown);
    expect(stored.servers["other-project-only"]).toEqual(otherProject);
    expect(stored.servers["recovery-future"]).toBeUndefined();
    expect(h.errors).toEqual([]);
  });

  it("persists tools, prompts, and resources discovered at eager startup", async () => {
    const servers = liveServers("eager");
    const h = await harness(Date.now(), resolve("dist/index.js"), servers);
    await expect
      .poll(
        async () => {
          const stored = await readStoredCache(h.cachePath);
          return Object.keys(servers).map((name) => stored.servers[name]?.tools?.[0]?.name);
        },
        { timeout: 15_000 },
      )
      .toEqual(["reload_identity", "noop", "echo"]);
    const stored = await readStoredCache(h.cachePath);
    expect(stored.servers["second"]?.prompts?.map((prompt) => prompt.name)).toEqual([
      "brief",
      "haiku",
    ]);
    expect(stored.servers["third"]?.resources).toMatchObject([
      { name: "large", uri: "test://large" },
    ]);
    expect(h.errors).toEqual([]);
  }, 30_000);

  it("persists all connected server metadata at shutdown", async () => {
    const h = await harness(Date.now(), resolve("dist/index.js"));
    const servers = liveServers("lazy");
    const expectedTools = { first: "reload_identity", second: "noop", third: "echo" };
    const names = Object.keys(servers);
    await writeFile(
      h.configPath,
      JSON.stringify({
        mcpServers: servers,
        settings: { sampling: false, elicitation: false },
      }),
    );
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    await setImmediate();
    const proxy = h.session.agent.state.tools.find((tool) => tool.name === "mcp");
    expect(proxy).toBeDefined();
    assert(proxy !== undefined);
    for (const name of names) {
      const result = await proxy.execute(`connect-${name}`, { action: "connect", server: name });
      expect(z.record(z.string(), z.unknown()).parse(result.details)["error"]).toBeUndefined();
    }

    const cache = await readStoredCache(h.cachePath);
    for (const name of names) {
      const entry = cache.servers[name];
      assert(entry !== undefined);
      entry.tools = [{ name: "stale" }];
    }
    assert(cache.servers["second"] !== undefined);
    assert(cache.servers["third"] !== undefined);
    cache.servers["second"].prompts = [{ name: "stale" }];
    cache.servers["third"].resources = [{ name: "stale", uri: "test://stale" }];
    cache.servers["external"] = { futureFormat: true };
    await writeFile(`${h.cachePath}.replacement`, JSON.stringify(cache));
    await rename(`${h.cachePath}.replacement`, h.cachePath);

    await h.shutdown();
    const stored = await readStoredCache(h.cachePath);
    for (const [name, expectedTool] of Object.entries(expectedTools)) {
      expect(stored.servers[name]?.tools?.map((tool) => tool.name)).toEqual([expectedTool]);
    }
    expect(stored.servers["second"]?.prompts?.map((prompt) => prompt.name)).toEqual([
      "brief",
      "haiku",
    ]);
    expect(stored.servers["third"]?.resources).toMatchObject([
      { name: "large", uri: "test://large" },
    ]);
    expect(stored.servers["external"]).toEqual({ futureFormat: true });
    expect(h.errors).toEqual([]);
  }, 30_000);

  it("does not advertise future-dated metadata as a known capability", async () => {
    const h = await harness(Date.now() + 86400000);
    expect(h.session.getCallableToolNames()).not.toContain("mcp__demo__search");
    expect(h.session.getActiveToolNames()).toEqual(["mcp"]);
    expect(h.errors).toEqual([]);
  });
});
