import { readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { harness, resultText } from "./session-cache-fixture.ts";

async function liveCatalogHarness() {
  const h = await harness();
  const callsPath = join(h.root, "catalog-calls.txt");
  const definition = {
    command: process.execPath,
    args: [
      resolve("__tests__/fixtures/search-catalog-server.mjs"),
      join(h.root, "catalog-phase"),
      callsPath,
    ],
    lifecycle: "lazy" as const,
    directTools: true,
  };
  const configure = async (server: object) => {
    await writeFile(
      h.configPath,
      JSON.stringify({
        mcpServers: { demo: server },
        settings: { sampling: false, elicitation: false },
      }),
    );
    await h.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
  };
  await writeFile(`${h.cachePath}.replacement`, JSON.stringify({ version: 2, servers: {} }));
  await rename(`${h.cachePath}.replacement`, h.cachePath);
  await configure(definition);
  let id = 0;
  // Deferred catalog tools are declared once loaded; load them the way tool_search does.
  const run = async (name: string, params: Record<string, unknown>) => {
    if (h.session.getCallableToolNames().includes(name)) {
      h.session.setActiveToolsByName([...new Set([...h.session.getActiveToolNames(), name])]);
    }
    const tool = h.session.agent.state.tools.find((candidate) => candidate.name === name);
    if (!tool) {
      throw new Error(`Pi tool ${name} is not active`);
    }
    const output = await tool.execute(`catalog-${++id}`, params);
    return { ...output, details: z.record(z.string(), z.unknown()).parse(output.details) };
  };
  return { ...h, callsPath, definition, configure, run };
}

function matchedTools(result: { details: Record<string, unknown> }): string[] {
  return z
    .object({ matches: z.array(z.object({ tool: z.string() })) })
    .parse(result.details)
    .matches.map((match) => match.tool);
}

function resourceUris(result: { details: Record<string, unknown> }): string[] {
  return z
    .object({ items: z.array(z.object({ uri: z.string() })) })
    .parse(result.details)
    .items.map((item) => item.uri);
}

describe("live catalog through Pi and MCP stdio", () => {
  it("keeps repeated calls and searches current across list changes, reconnect and config reload", async () => {
    const h = await liveCatalogHarness();
    const search = (query: string) => h.run("mcp", { action: "search", query, server: "demo" });
    const resources = () => h.run("mcp", { action: "resources", server: "demo" });
    expect(matchedTools(await search("saffron"))).toEqual(["mcp__demo__probe"]);
    expect(matchedTools(await search("indigo"))).toEqual([]);
    expect(matchedTools(await search("advance"))).toEqual(["mcp__demo__advance"]);
    expect(resultText(await h.run("mcp__demo__probe", { value: "first" }))).toContain("probe 0");
    expect(matchedTools(await search("saffron"))).toEqual(["mcp__demo__probe"]);
    expect(
      resultText(await h.run("mcp", { action: "call", server: "demo", tool: "probe", args: {} })),
    ).toContain("probe 0");
    expect(resourceUris(await resources())).toEqual(["fixture://old"]);
    expect(
      resultText(
        await h.run("mcp", { action: "read-resource", server: "demo", uri: "fixture://old" }),
      ),
    ).toContain("resource 0");
    expect(matchedTools(await search("saffron"))).toEqual(["mcp__demo__probe"]);

    expect(
      resultText(await h.run("mcp", { action: "call", server: "demo", tool: "advance", args: {} })),
    ).toContain("catalog updated");
    await expect
      .poll(async () => matchedTools(await search("quartz")), { timeout: 10000 })
      .toEqual(["mcp__demo__probe"]);
    await expect
      .poll(async () => resourceUris(await resources()), { timeout: 10000 })
      .toEqual(["fixture://new"]);
    expect(matchedTools(await search("saffron"))).toEqual([]);
    expect(matchedTools(await search("indigo"))).toEqual(["mcp__demo__hidden"]);
    expect(
      h.session.getAllTools().find((tool) => tool.name === "mcp__demo__probe")?.parameters,
    ).toMatchObject({ properties: { value: { description: "quartz" } } });
    expect(resultText(await h.run("mcp__demo__probe", { value: "second" }))).toContain("probe 1");
    expect(
      resultText(
        await h.run("mcp", { action: "read-resource", server: "demo", uri: "fixture://new" }),
      ),
    ).toContain("resource 1");

    expect(
      (await h.run("mcp", { action: "connect", server: "demo" })).details["error"],
    ).toBeUndefined();
    expect(matchedTools(await search("quartz"))).toEqual(["mcp__demo__probe"]);
    expect(resourceUris(await resources())).toEqual(["fixture://new"]);

    const callsBeforeDenial = await readFile(h.callsPath, "utf8");
    await h.configure({
      ...h.definition,
      toolPrefix: "none",
      includeTools: ["probe", "hidden", "read_reference"],
      excludeTools: ["hidden"],
      exposeResources: false,
      approveTools: ["probe"],
    });
    expect(matchedTools(await search("quartz"))).toEqual(["probe"]);
    expect(matchedTools(await search("indigo"))).toEqual([]);
    expect(matchedTools(await search("advance"))).toEqual([]);
    expect(resourceUris(await resources())).toEqual([]);
    expect((await h.run("probe", { value: "denied" })).details["error"]).toBe("approval_required");
    expect(await readFile(h.callsPath, "utf8")).toBe(callsBeforeDenial);
    await h.shutdown();
    expect(h.errors).toEqual([]);
  }, 30000);
});
