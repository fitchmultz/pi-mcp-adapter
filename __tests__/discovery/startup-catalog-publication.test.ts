import assert from "node:assert/strict";
import { expect, it, onTestFinished, vi } from "vitest";
import { applyConnectionMetadata, flushMetadataCache } from "../../init-metadata.ts";
import { bootstrapDirectTools, connectStartupServers } from "../../init-startup.ts";
import { lazyConnect } from "../../init-status.ts";
import { loadMetadataCache } from "../../metadata-cache.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";

async function activation() {
  const host = await createActivationFixture();
  onTestFinished(() => host.dispose());
  return host;
}

it("treats prototype names as server names only when configured", async () => {
  const host = await activation();
  const state = host.state({ ui: host.ui, metadataCacheEnabled: true });
  const names = ["toString", "constructor", "__proto__"];
  for (const name of names) {
    await expect(lazyConnect(state, name)).resolves.toBe(false);
  }
  expect(state.manager.getAllConnections().size).toBe(0);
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

it.each(["boot", "pin"] as const)(
  "does not publish a %s handshake after its transport or auth is replaced",
  async (policy) => {
    const host = await activation();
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

it.each(["aborted", "superseded"] as const)(
  "clears the lazy connecting footer when %s",
  async (exit) => {
    const host = await activation();
    const wire = await host.wire({ legacy: true });
    const state = host.state({ ui: host.ui, config: { mcpServers: { demo: wire.definition } } });
    const gate = wire.holdNextCatalog("tools");
    const controller = new AbortController();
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

it("direct initialization replaces the startup footer with the settled count", async () => {
  const host = await activation();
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

it("an unresolved URL cannot prevent notifications or a sibling cache flush", async () => {
  const host = await activation();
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
  expect.soft(() => flushMetadataCache(state)).not.toThrow();
  expect(loadMetadataCache()?.servers["good"]?.tools[0]?.name).toBe("echo");
});
