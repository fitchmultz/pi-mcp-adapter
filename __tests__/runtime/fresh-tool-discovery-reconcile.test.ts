import { expect, it } from "vitest";
import { bootstrapDirectTools, connectStartupServers } from "../../init-startup.ts";
import type { McpConfig, ServerDefinition } from "../../types.ts";
import { MAX_CONCURRENT_SERVER_CONNECTS } from "../../utils.ts";
import {
  fillSlowServers,
  openActivation,
  reconcileConfig,
} from "./fresh-tool-discovery-harness.ts";

it.each(["remove", "disable", "reconfigure"] as const)(
  "skips queued lazy pins superseded by reconciliation: %s",
  async (scenario) => {
    const fixture = await openActivation();
    const slow = await fixture.wire();
    const queued = await fixture.wire();
    const replacement = await fixture.wire();
    slow.delay("tools/list");
    const mcpServers: McpConfig["mcpServers"] = {
      ...fillSlowServers(slow.definition, { lifecycle: "lazy", directTools: true }),
      queued: { ...queued.definition, lifecycle: "lazy", directTools: true },
    };
    const state = fixture.state({ config: { mcpServers }, metadataCacheEnabled: false });
    const pending = bootstrapDirectTools(state, Object.keys(mcpServers), {
      runtime: state.owner.signal,
      initial: undefined,
      isCurrent: state.owner.isActive,
    });
    let reconcile: ReturnType<typeof reconcileConfig> | undefined;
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
      reconcile = reconcileConfig({ state, ctx: fixture.context, nextConfig });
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

it("does not apply an in-flight lazy pin after reconciliation supersedes it", async () => {
  const fixture = await openActivation();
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
    const reconcile = reconcileConfig({
      state,
      ctx: fixture.context,
      nextConfig: {
        mcpServers: { pin: { ...wire.definition, lifecycle: "lazy", directTools: false } },
        settings: {},
      },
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
  const fixture = await openActivation();
  const slow = await fixture.wire();
  const inFlight = await fixture.wire();
  const queued = await fixture.wire();
  slow.delay("tools/list");
  inFlight.delay("tools/list");
  const inFlightDefinition = { ...inFlight.definition, lifecycle: "eager" as const };
  const queuedDefinition = { ...queued.definition, lifecycle: "eager" as const };
  const mcpServers: McpConfig["mcpServers"] = {
    ...fillSlowServers(slow.definition, { lifecycle: "eager" }, MAX_CONCURRENT_SERVER_CONNECTS - 1),
    inflight: inFlightDefinition,
    queued: queuedDefinition,
  };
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
    await reconcileConfig({
      state,
      ctx: fixture.context,
      nextConfig: {
        mcpServers: {
          ...mcpServers,
          inflight: { ...inFlightDefinition, includeTools: ["echo"] },
          queued: { ...queuedDefinition, includeTools: ["echo"] },
        },
        settings: {},
      },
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

it.each([
  { label: "in-place lazy change", globalPin: false },
  { label: "global direct-tool pin removed", globalPin: true },
])(
  "skips a queued eager server when reconciliation removes eligibility: $label",
  async ({ globalPin }) => {
    const fixture = await openActivation();
    const slow = await fixture.wire();
    const queued = await fixture.wire();
    slow.delay("tools/list");
    const mcpServers: McpConfig["mcpServers"] = {
      ...fillSlowServers(slow.definition, { lifecycle: "eager" }),
      queued: { ...queued.definition, lifecycle: "eager" },
    };
    const state = fixture.state({
      config: { mcpServers, ...(globalPin ? { settings: { directTools: true } } : {}) },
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
      await reconcileConfig({
        state,
        ctx: fixture.context,
        nextConfig: {
          mcpServers: { ...mcpServers, queued: { ...queued.definition, lifecycle: "lazy" } },
          settings: {},
        },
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
  },
);

it.each(["startup", "reconcile"] as const)(
  "cancels a queued %s lazy pin when live reconciliation removes the global direct-tool pin",
  async (origin) => {
    const fixture = await openActivation();
    const slow = await fixture.wire();
    const queued = await fixture.wire();
    slow.delay("tools/list");
    const mcpServers: McpConfig["mcpServers"] = {
      ...fillSlowServers(slow.definition, { lifecycle: "lazy" }),
      queued: { ...queued.definition, lifecycle: "lazy" },
    };
    const state = fixture.state({
      config: {
        mcpServers: origin === "startup" ? mcpServers : {},
        settings: { directTools: true },
      },
      metadataCacheEnabled: false,
    });
    const pending: Promise<unknown> =
      origin === "startup"
        ? bootstrapDirectTools(state, Object.keys(mcpServers), {
            runtime: state.owner.signal,
            initial: undefined,
            isCurrent: state.owner.isActive,
          })
        : reconcileConfig({
            state,
            ctx: fixture.context,
            nextConfig: { mcpServers, settings: { directTools: true } },
          });
    let reconcile: ReturnType<typeof reconcileConfig> | undefined;
    try {
      await expect
        .poll(() => slow.methods.filter((method) => method === "tools/list").length)
        .toBe(MAX_CONCURRENT_SERVER_CONNECTS);
      expect(queued.methods).toEqual([]);
      reconcile = reconcileConfig({
        state,
        ctx: fixture.context,
        nextConfig: { mcpServers, settings: {} },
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
  },
);

it.each([
  {
    label: "enabling direct pins on lazy transition",
    initialPinned: false,
    next: (base: ServerDefinition): ServerDefinition => ({
      ...base,
      lifecycle: "lazy",
      directTools: true,
    }),
  },
  {
    label: "changing cold pin lifecycle to lazy",
    initialPinned: true,
    next: (base: ServerDefinition): ServerDefinition => ({
      ...base,
      lifecycle: "lazy",
      directTools: true,
    }),
  },
  {
    label: "updating cold pin metadata",
    initialPinned: true,
    next: (base: ServerDefinition): ServerDefinition => ({
      ...base,
      lifecycle: "eager",
      directTools: true,
      includeTools: ["echo"],
    }),
  },
])(
  "discovers a queued eager server when reconciliation preserves eligibility: $label",
  async ({ initialPinned, next }) => {
    const fixture = await openActivation();
    const slow = await fixture.wire();
    const queued = await fixture.wire();
    slow.delay("tools/list");
    const initialOverrides: Partial<ServerDefinition> = initialPinned
      ? { lifecycle: "eager", directTools: true }
      : { lifecycle: "eager" };
    const mcpServers: McpConfig["mcpServers"] = {
      ...fillSlowServers(slow.definition, initialOverrides),
      queued: { ...queued.definition, ...initialOverrides },
    };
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
      const nextQueued = next(queued.definition);
      await reconcileConfig({
        state,
        ctx: fixture.context,
        nextConfig: { mcpServers: { ...mcpServers, queued: nextQueued }, settings: {} },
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
