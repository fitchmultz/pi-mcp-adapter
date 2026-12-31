import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { executeCall, executeDescribe, executeSearch } from "../proxy-modes.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import type { McpConfig } from "../types.ts";
import { loaderFixtureTool } from "./fixtures/loader-host.ts";
import { firstText, proxyRuntimeConnection } from "./fixtures/proxy-runtime.ts";
import { createTestState } from "./test-state.ts";
import { cache, config, definition, host, loaderFor, schema, tool } from "./tool-loader-fixture.ts";

describe("MCP public tool names", () => {
  it("uses unique public names with hash disambiguation without touching foreign tools", async () => {
    const h = await host();
    h.api.registerTool(loaderFixtureTool("search", { name: "outside" }));
    const loader = loaderFor(h);
    loader.sync({ ...config, settings: { toolPrefix: "none" } }, cache());
    expect(definition(h, "search").namespace).toEqual({ name: "outside" });
    expect(h.definitions.has("pinned")).toBe(true);
    const disambiguated = [...h.definitions.keys()]
      .filter((name) => name.startsWith("search_"))
      .sort();
    expect(disambiguated).toHaveLength(2);
    expect(
      disambiguated
        .map((name) => definition(h, name).namespace?.name ?? "")
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(["mcp_demo", "mcp_other"]);
    loader.sync(config, cache());
    expect([...h.definitions.keys()].sort()).toEqual([
      "mcp__demo__pinned",
      "mcp__demo__search",
      "mcp__other__search",
      "pinned",
      "search",
      ...disambiguated,
    ]);
    expect(h.active()).toContainEqual({ name: "search" });
    expect(h.active()).toContainEqual({ name: "mcp__demo__pinned" });
  });
  it("hides and deactivates previous public names on collision rename and restores cleanly when collision clears", async () => {
    const h = await host();
    const loader = loaderFor(h);
    const alphaOnly: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: { alpha: { command: "unused", directTools: ["search"] } },
    };
    const colliding: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        alpha: { command: "unused", directTools: ["search"] },
        beta: { command: "unused", directTools: ["search"] },
      },
    };
    loader.sync(alphaOnly, cache(alphaOnly));
    expect(h.active()).toContainEqual({ name: "search" });
    expect(loader.serverForTool("search")).toBe("alpha");

    loader.sync(colliding, cache(colliding));
    const hashed = [...h.definitions.keys()].filter((name) => name.startsWith("search_")).sort();
    expect(hashed).toHaveLength(2);
    expect(definition(h, "search").exposure).toBe("hidden");
    expect(h.active().map((entry) => entry.name)).not.toContain("search");
    expect(h.active().map((entry) => entry.name)).toEqual(expect.arrayContaining(hashed));
    expect(loader.serverForTool("search")).toBeUndefined();

    // Removing the colliding server restores the natural unhashed name and hides the hashed ones.
    loader.sync(alphaOnly, cache(alphaOnly));
    expect(definition(h, "search")).not.toHaveProperty("exposure");
    expect(h.active().map((entry) => entry.name)).toContain("search");
    for (const oldName of hashed) {
      expect(definition(h, oldName).exposure).toBe("hidden");
      expect(h.active().map((entry) => entry.name)).not.toContain(oldName);
    }
    expect(loader.serverForTool("search")).toBe("alpha");
  });

  it("keeps a new owner active when a demoted tool is renamed off its old name", async () => {
    const h = await host();
    const loader = loaderFor(h);
    const initial: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: { alpha: { command: "unused", directTools: ["search"] } },
    };
    const updated: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        alpha: { command: "unused", directTools: ["search"], toolPrefix: "short" },
        beta: { command: "unused" },
      },
    };
    loader.sync(initial, cache(initial));
    expect(h.active().map((entry) => entry.name)).toContain("search");

    loader.sync(
      updated,
      cache(updated, (server) => [
        server === "alpha"
          ? {
              ...tool("search"),
              inputSchema: {
                ...schema,
                properties: { ...schema.properties, $invalid: { type: "string" } },
              },
            }
          : tool("search"),
      ]),
    );
    expect(definition(h, "alpha_search").exposure).toBe("codemode");
    expect(definition(h, "search").exposure).toBe("deferred");
    expect(loader.serverForTool("search")).toBe("beta");
    expect(h.active().map((entry) => entry.name)).toContain("search");
  });

  it("propagates disambiguated catalog names into state.toolMetadata for gateway search, describe, and call", async () => {
    const h = await host();
    const collidingConfig: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        alpha: { command: "unused" },
        beta: { command: "unused" },
      },
    };
    const alphaDef = collidingConfig.mcpServers["alpha"];
    const betaDef = collidingConfig.mcpServers["beta"];
    assert.ok(alphaDef && betaDef);
    const state = createTestState({
      config: collidingConfig,
      toolMetadata: new Map([
        [
          "alpha",
          buildToolMetadata({
            tools: [tool("search")],
            resources: [],
            definition: alphaDef,
            serverName: "alpha",
            prefix: "none",
          }).metadata,
        ],
        [
          "beta",
          buildToolMetadata({
            tools: [tool("search")],
            resources: [],
            definition: betaDef,
            serverName: "beta",
            prefix: "none",
          }).metadata,
        ],
      ]),
    });

    const loader = loaderFor(h, {
      getState: () => state,
    });
    loader.sync(collidingConfig, null);

    const alphaName = state.toolMetadata.get("alpha")?.[0]?.name;
    const betaName = state.toolMetadata.get("beta")?.[0]?.name;
    assert.ok(alphaName !== undefined && betaName !== undefined);
    expect(alphaName).toMatch(/^search_[a-f0-9]{8}$/);
    expect(betaName).toMatch(/^search_[a-f0-9]{8}$/);
    expect(alphaName).not.toBe(betaName);

    const searched = executeSearch(state, { query: "search" });
    const searchText = searched.content[0]?.type === "text" ? searched.content[0].text : "";
    expect(searchText).toContain(`- ${alphaName} - search`);
    expect(searchText).toContain(`- ${betaName} - search`);
    expect(searchText).not.toContain("\n- search -");

    const described = executeDescribe(state, alphaName);
    expect(described.details).toMatchObject({ server: "alpha" });
    expect(described.details["error"]).toBeUndefined();

    const ambiguous = await executeCall(state, { toolName: "search" });
    expect(ambiguous.details).toMatchObject({ error: "ambiguous_tool" });

    // Calling the exact hashed public name against a live connected server survives refreshCallMetadata
    // and dispatches end-to-end without reverting state.toolMetadata back to the colliding name.
    const alphaConnection = await proxyRuntimeConnection(alphaDef, "search");
    vi.spyOn(state.manager, "getConnection").mockImplementation((server) =>
      server === "alpha" ? alphaConnection : undefined,
    );
    const targeted = await executeCall(state, { toolName: alphaName, args: {} });
    expect(targeted.details["error"]).toBeUndefined();
    expect(targeted.isError).not.toBe(true);
    expect(targeted.details["server"]).toBe("alpha");
    expect(firstText(targeted)).toBe("demo result");
    expect(state.toolMetadata.get("alpha")?.[0]?.name).toBe(alphaName);

    // Removing the colliding server restores the natural unhashed name in state.toolMetadata.
    const alphaOnlyConfig: McpConfig = {
      settings: { toolPrefix: "none" },
      mcpServers: { alpha: alphaDef },
    };
    state.config = alphaOnlyConfig;
    state.toolMetadata.delete("beta");
    loader.sync(alphaOnlyConfig, null);
    expect(state.toolMetadata.get("alpha")?.[0]?.name).toBe("search");
  });
});
