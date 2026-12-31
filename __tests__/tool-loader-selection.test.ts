import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { removedToolsOnBranch } from "../tool-branch.ts";
import type { McpConfig } from "../types.ts";
import { loaderFixtureTool } from "./fixtures/loader-host.ts";
import {
  cache,
  config,
  definition,
  host,
  loaderFor,
  requireEntry,
  tool,
  unpinned,
} from "./tool-loader-fixture.ts";

describe("MCP tool selection and replay", () => {
  it("reports no pins when the host excludes them", async () => {
    const h = await host((ref) => ["mcp", "read"].includes(ref.name));
    const loader = loaderFor(h);
    expect(loader.sync(config, cache())).toEqual([]);
  });

  it("omits a removed server's still-registered tool from gateway pins", async () => {
    const h = await host();
    const loader = loaderFor(h);
    const other = { command: "unused", directTools: ["search"] };
    const cached = cache();
    const removed = "mcp__demo__pinned";
    const retained = "mcp__other__search";
    const initial = loader.sync({ mcpServers: { ...config.mcpServers, other } }, cached);
    expect(initial.map((spec) => spec.prefixedName)).toEqual([removed, retained]);

    const gatewayPins: string[][] = [];
    const pins = loader.sync({ mcpServers: { other } }, cached, undefined, (registeredPins) => {
      gatewayPins.push([...registeredPins.keys()]);
    });
    expect(definition(h, removed).exposure).toBe("hidden");
    expect(h.api.getAllTools().map((entry) => entry.name)).toContain(removed);
    expect(h.active()).not.toContainEqual({ name: removed });
    expect(h.active()).toContainEqual({ name: retained });
    expect(pins.map((spec) => spec.prefixedName)).toEqual([retained]);
    expect(gatewayPins).toEqual([["other"]]);
  });
  it("keeps tool_search off on resume while activating codemode", async () => {
    const h = await host();
    h.api.registerTool({
      ...loaderFixtureTool("tool_search"),
      defaultActive: false,
      reachesTools: () => "all",
    });
    h.api.registerTool({
      ...loaderFixtureTool("codemode"),
      defaultActive: false,
      reachesTools: () => "all",
    });
    expect(h.api.getActiveTools()).not.toContain("tool_search");
    expect(h.api.getActiveTools()).not.toContain("codemode");
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: "tool_search" }],
      timestamp: 1,
    });
    const loader = loaderFor(h);
    const demoDef = {
      command: "unused",
      directTools: false as const,
      toolExposure: { code_only: "codemode" as const },
    };
    const mixedConfig: McpConfig = {
      mcpServers: { demo: demoDef },
    };
    loader.sync(
      mixedConfig,
      cache(mixedConfig, () => [tool("deferred_tool"), tool("code_only")]),
    );

    loader.activateDiscoverers(manager);

    expect(h.api.getActiveTools()).not.toContain("tool_search");
    expect(h.api.getActiveTools()).toContain("codemode");
  });

  it("replays tool additions and removals in transcript order", () => {
    const manager = SessionManager.inMemory();
    const removedOnce = "mcp__demo__removed_once";
    const removedThenAdded = "mcp__demo__removed_then_added";
    const addedThenRemoved = "mcp__demo__added_then_removed";
    const sameEntryAddedWins = "mcp__demo__same_entry_added_wins";
    const addedTool = (name: string) => ({
      name,
      description: name,
      parameters: Type.Object({}),
    });
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: removedOnce }, { name: removedThenAdded }],
      toolsAdded: [addedTool(addedThenRemoved)],
      timestamp: 1,
    });
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "ignored non-system entry" }],
      timestamp: 2,
    });
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: addedThenRemoved }, { name: sameEntryAddedWins }],
      toolsAdded: [addedTool(removedThenAdded), addedTool(sameEntryAddedWins)],
      timestamp: 3,
    });

    const removed = removedToolsOnBranch(manager);
    expect(removed).toEqual(new Set([removedOnce, addedThenRemoved]));
  });

  it("keeps individually removed pins off on resume and after catalog changes", async () => {
    const h = await host();
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "system",
      content: "",
      toolsRemoved: [{ name: "mcp__demo__pin_b" }, { name: "mcp__demo__pin_d" }],
      timestamp: 1,
    });
    const loader = loaderFor(h, {
      removedToolsOnBranch: () => removedToolsOnBranch(manager),
    });
    const multiPinDef = { command: "unused", directTools: ["pin_a", "pin_b", "pin_c", "pin_d"] };
    const multiPinConfig: McpConfig = {
      mcpServers: { demo: multiPinDef },
    };
    loader.sync(
      multiPinConfig,
      cache(multiPinConfig, () => [tool("pin_a"), tool("pin_b"), tool("pin_c"), tool("pin_d")]),
    );
    expect(h.active()).toEqual([
      { name: "mcp" },
      { name: "read" },
      { name: "mcp__demo__pin_a" },
      { name: "mcp__demo__pin_c" },
    ]);

    // Withdraw two pins while keeping two active, then settlePins across both withdrawn and live pins.
    const partialDef = { command: "unused", directTools: ["pin_a", "pin_b"] };
    const partialConfig: McpConfig = {
      mcpServers: { demo: partialDef },
    };
    loader.sync(
      partialConfig,
      cache(partialConfig, () => [tool("pin_a"), tool("pin_b")]),
    );

    loader.settlePins();
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }, { name: "mcp__demo__pin_a" }]);
  });

  it("keeps a live pin deselection on refresh and a recorded removal on resume", async () => {
    const h = await host();
    let recorded = false;
    const loader = loaderFor(h, {
      removedToolsOnBranch: () => (recorded ? new Set(["mcp__demo__pinned"]) : new Set()),
    });
    loader.sync(config, cache());
    h.api.setActiveTools(["mcp", "read"]);
    const refreshed = cache();
    refreshed.servers["demo"] = { ...requireEntry(refreshed, "demo"), instructions: "Changed" };
    loader.sync(config, refreshed);
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    recorded = true;
    loader.settlePins();
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
  });

  it("decides a withdrawn pin's return from the branch reached while it was away", async () => {
    const h = await host();
    let recorded = false;
    const loader = loaderFor(h, {
      removedToolsOnBranch: () => (recorded ? new Set(["mcp__demo__pinned"]) : new Set()),
    });
    loader.sync(config, cache());
    loader.sync({ mcpServers: {} }, null);
    h.api.setActiveTools(["mcp", "read"]);
    recorded = true;
    loader.settlePins();
    loader.sync(config, cache());
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    loader.sync({ mcpServers: {} }, null);
    recorded = false;
    loader.settlePins();
    // A prompt sent while the pin is withdrawn records it removed; that is not a deselection.
    recorded = true;
    loader.sync(config, cache());
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
  });

  it("re-activates a deferred tool that returns pinned after leaving the catalog", async () => {
    const h = await host();
    const loader = loaderFor(h, {
      removedToolsOnBranch: () => new Set(["mcp__demo__pinned"]),
    });
    loader.sync(unpinned, cache());
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("deferred");
    expect(loader.codemodeNamespaces()).toContain("mcp_demo");
    loader.sync({ mcpServers: {} }, null);
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("hidden");
    expect(loader.codemodeNamespaces().size).toBe(0);
    // It never had a pin to lose, so its return is a gain even with a recorded removal.
    loader.sync(config, cache());
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
  });

  it("withdraws tools that leave the catalog and restores them when they return", async () => {
    const h = await host();
    let recorded = false;
    const loader = loaderFor(h, {
      removedToolsOnBranch: () => (recorded ? new Set(["mcp__demo__pinned"]) : new Set()),
    });
    loader.sync(config, cache());
    const shrunk = cache();
    shrunk.servers["demo"] = { ...requireEntry(shrunk, "demo"), tools: [tool("pinned")] };
    loader.sync(config, shrunk);
    expect(definition(h, "mcp__demo__search").exposure).toBe("hidden");
    expect(definition(h, "mcp__demo__pinned")).not.toHaveProperty("exposure");
    loader.sync(config, cache());
    expect(definition(h, "mcp__demo__search").exposure).toBe("deferred");
    loader.sync({ mcpServers: {} }, null);
    expect(definition(h, "mcp__demo__pinned").exposure).toBe("hidden");
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    // The next prompt records the withdrawn pin as removed, which is not a user deselection.
    recorded = true;
    loader.sync(config, cache());
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
    // A pin the user deselected stays off when it leaves and returns.
    h.api.setActiveTools(["mcp", "read"]);
    loader.sync({ mcpServers: {} }, null);
    loader.sync(config, cache());
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
    loader.settlePins();
    expect(h.active()).toEqual([{ name: "mcp" }, { name: "read" }]);
  });
});
