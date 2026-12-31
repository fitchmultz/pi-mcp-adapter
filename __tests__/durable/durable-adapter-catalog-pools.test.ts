import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { namespacesOf } from "@earendil-works/pi-durable/codemode";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import { hasAdapterSpecificServerConfig, type DurableToolRegistration } from "../../durable.ts";
import { loadMetadataCache } from "../../metadata-cache.ts";
import { McpServerManager } from "../../server-manager.ts";
import { Coexistence } from "../../roam/coexistence.ts";
import {
  findTool,
  isolateHome,
  makeToolApi,
  resetDurableTestGlobals,
  startHttpMcpServer,
  textOf,
  trackAdapter,
} from "./durable-adapter-harness.ts";

afterEach(resetDurableTestGlobals);

describe("Durable host integration", () => {
  it("does not replay an accepted MCP call after a Durable Harness crash and reopen", async () => {
    const dir = await makeTempDir("durable-replay-");
    let sideEffectCalls = 0;
    const accepted = Promise.withResolvers<undefined>();
    const holdServer = Promise.withResolvers<undefined>();

    const srv = await startHttpMcpServer({
      serverLabel: "sidefx",
      onToolCall: async (response) => {
        sideEffectCalls += 1;
        accepted.resolve(undefined);
        await Promise.race([
          holdServer.promise,
          new Promise<void>((resolveClose) => {
            response.once("close", resolveClose);
          }),
        ]);
      },
    });

    const durableStorage = new MemoryStorage();
    const closeStorage = vi.spyOn(durableStorage, "close").mockResolvedValue();
    const open = async (resume: boolean) => {
      const faux = fauxProvider();
      const call = fauxAssistantMessage([fauxToolCall("mcp__sidefx__whoami", {})], {
        stopReason: "toolUse",
      });
      const reply = fauxAssistantMessage("recovered");
      faux.setResponses(resume ? [reply] : [call, reply]);
      const models = createModels();
      models.setProvider(faux.provider);
      const registry = createRegistry();
      const adapter = trackAdapter({
        cwd: dir,
        registry,
        config: {
          mcpServers: {
            sidefx: { url: srv.url, auth: false, lifecycle: "eager", directTools: true },
          },
        },
      });
      await adapter.start();
      const harness = await Harness.open(durableStorage, { registry, models }, BACKGROUND_CONTEXT);
      return { adapter, harness, faux };
    };
    const { adapter: adapter1, harness: harness1, faux: faux1 } = await open(false);

    const root1 = await harness1.root(BACKGROUND_CONTEXT, {
      agent: {
        model: { provider: faux1.provider.id, modelId: faux1.getModel().id },
      },
    });
    await root1.submit({ type: "input", content: "run side effect" }, BACKGROUND_CONTEXT);

    await accepted.promise;
    expect(sideEffectCalls).toBe(1);

    const commit = vi
      .spyOn(durableStorage, "commit")
      .mockRejectedValue(new Error("simulated process crash"));
    const closingHarness1 = harness1.close(BACKGROUND_CONTEXT).catch(() => undefined);
    holdServer.resolve(undefined);
    await closingHarness1;
    await adapter1.close();

    commit.mockRestore();
    const { harness: harness2 } = await open(true);
    harness2.resume();
    await harness2.waitForIdle(BACKGROUND_CONTEXT);
    await harness2.close(BACKGROUND_CONTEXT);
    closeStorage.mockRestore();
    await durableStorage.close(BACKGROUND_CONTEXT);

    expect(sideEffectCalls).toBe(1);
  });

  it("integrates with a real Durable Registry and Codemode, publishing the catalog and hiding excluded tools", async () => {
    const srv = await startHttpMcpServer({ serverLabel: "alpha" });
    const dir = await makeTempDir("durable-basic-");
    const registry = createRegistry();

    const busyEvents: number[] = [];
    const adapter = trackAdapter({
      cwd: dir,
      registry,

      onBusyChange: (count) => busyEvents.push(count),
      config: {
        mcpServers: {
          alpha: {
            url: srv.url,
            auth: false,
            description: "Alpha service",
            lifecycle: "eager",
            excludeTools: ["secret_admin"],
          },
        },
      },
    });

    const initialExt = registry.snapshot().extension("fitch-mcp-adapter");
    const initialNs = initialExt?.namespaces?.find((ns) => ns.name === "mcp__alpha");
    expect(initialNs?.pending).toBe(true);
    expect(adapter.serverInfo("alpha")).toEqual({
      name: "alpha",
      supportsAuth: false,
      description: "Alpha service",
      authTarget: srv.url,
    });

    await adapter.start();

    const settledExt = registry.snapshot().extension("fitch-mcp-adapter");
    const settledNs = settledExt?.namespaces?.find((ns) => ns.name === "mcp__alpha");
    expect(settledNs?.pending).toBeUndefined();
    const toolNsMap = namespacesOf(registry.snapshot().installed());
    expect(toolNsMap.get("mcp__alpha__whoami")?.name).toBe("mcp__alpha");
    const whoamiTool = findTool(adapter.extension, "mcp__alpha__whoami");
    expect(whoamiTool.replay).toBe("unsafe");
    expect(adapter.extension.tools?.some((t) => t.name === "mcp__alpha__secret_admin")).toBe(false);

    const callRes = await whoamiTool.execute({}, makeToolApi(), {});
    expect(callRes.isError).not.toBe(true);
    expect(textOf(callRes)).toContain("alpha:none");
    expect(callRes.structuredOutput).toEqual({ label: "alpha", account: "none" });

    const gateway = findTool(adapter.extension, "mcp");
    expect(gateway.replay).toBe("unsafe");
    const run = (action: string, args = {}) =>
      gateway.execute({ action, server: "alpha", ...args }, makeToolApi(), {});
    const searchRes = await run("search", { query: "secret" });
    expect(textOf(searchRes)).toContain("No tools matching");
    expect(searchRes.structuredOutput).toMatchObject({
      count: 0,
      hasMore: false,
      nextOffset: null,
    });
    const hidden = { tool: "secret_admin" };
    expect((await run("describe", hidden)).isError).toBe(true);
    const callExcluded = await run("call", { ...hidden, args: {} });
    expect(callExcluded.isError).toBe(true);
    expect(textOf(callExcluded)).toContain("excluded or hidden");
    const first = await run("list-resources", { limit: 1 });
    expect(textOf(first)).toContain("mem://alpha/doc");
    expect(first.details).toMatchObject({
      resources: [{ uri: "mem://alpha/doc" }],
      resourceTemplates: [],
      nextOffset: 1,
    });
    const second = await run("list-resources", { offset: 1 });
    expect(second.details).toMatchObject({
      resources: [],
      resourceTemplates: [{ uriTemplate: "mem://alpha/{id}" }],
      nextOffset: null,
    });
    const templates = await findTool(adapter.extension, "mcp_list_resource_templates").execute(
      { server: "alpha" },
      makeToolApi(),
      {},
    );
    expect(templates.details).toMatchObject({
      total: 1,
      resourceTemplates: [{ uriTemplate: "mem://alpha/{id}" }],
    });
    expect(templates.details).not.toHaveProperty("resources");
    const readRes = await run("read-resource", { uri: "mem://alpha/doc" });
    expect(textOf(readRes)).toContain("resource:alpha:mem://alpha/doc");
    expect(textOf(await run("list-prompts"))).toContain("summary");
    const promptGet = await run("get-prompt", { prompt: "summary" });
    expect(textOf(promptGet)).toContain("prompt:alpha:summary");

    expect(busyEvents.some((count) => count > 0)).toBe(true);
    expect(busyEvents.at(-1)).toBe(0);
  });

  it("honors exposeResources: false across Durable tools, gateway, scoped configs, and cached metadata", async () => {
    const { agentDir } = await isolateHome();
    let hiddenConnects = 0;
    const hidden = await startHttpMcpServer({
      serverLabel: "hidden",
      onInitialize: async () => {
        hiddenConnects += 1;
      },
    });
    const open = await startHttpMcpServer({ serverLabel: "open" });
    const dir = await makeTempDir("durable-resource-");
    const scopedDir = await makeTempDir("durable-resource-scoped-");
    const baseConfig = {
      mcpServers: {
        hidden: {
          url: hidden.url,
          auth: false as const,
          lifecycle: "lazy" as const,
          exposeResources: false,
        },
        open: { url: open.url, auth: false as const, lifecycle: "eager" as const },
      },
    };
    await writeFile(join(dir, ".mcp.json"), JSON.stringify(baseConfig));
    await writeFile(
      join(scopedDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          open: { url: open.url, auth: false, lifecycle: "lazy", exposeResources: false },
        },
      }),
    );
    const adapter = trackAdapter({
      cwd: dir,
      projectTrusted: true,
      includeNativePi: false,
    });
    await adapter.start();
    const api = makeToolApi({ id: "local", cwd: dir });
    const tool = (name: string) => findTool(adapter.extension, name);
    const gateway = tool("mcp");
    const list = tool("mcp_list_resources");
    const templates = tool("mcp_list_resource_templates");
    const read = tool("mcp_read_resource");
    const assertHiddenEmpty = async (apiForEnv = api) => {
      const directList = await list.execute({}, apiForEnv, {});
      expect(textOf(directList)).toContain("mem://open/doc");
      expect(textOf(directList)).not.toContain("mem://hidden/");
      const directTemplates = await templates.execute({}, apiForEnv, {});
      expect(textOf(directTemplates)).toContain("mem://open/{id}");
      expect(textOf(directTemplates)).not.toContain("mem://hidden/");
      expect((await list.execute({ server: "hidden" }, apiForEnv, {})).details).toMatchObject({
        total: 0,
        resources: [],
        resourceTemplates: [],
      });
      expect((await templates.execute({ server: "hidden" }, apiForEnv, {})).details).toMatchObject({
        total: 0,
        resourceTemplates: [],
      });
      expect(
        (await gateway.execute({ action: "list-resources", server: "hidden" }, apiForEnv, {}))
          .details,
      ).toMatchObject({
        total: 0,
        resources: [],
        resourceTemplates: [],
      });
      expect(
        (await read.execute({ server: "hidden", uri: "mem://hidden/doc" }, apiForEnv, {})).details,
      ).toMatchObject({ error: "resources_disabled", server: "hidden" });
      expect(
        (
          await gateway.execute(
            { action: "read-resource", server: "hidden", uri: "mem://hidden/doc" },
            apiForEnv,
            {},
          )
        ).details,
      ).toMatchObject({ error: "resources_disabled", server: "hidden" });
    };

    await assertHiddenEmpty();
    expect(hiddenConnects).toBe(0);

    const dynamicRead = await gateway.execute(
      { action: "read-resource", server: "open", uri: "mem://open/dynamic/item" },
      api,
      {},
    );
    expect(dynamicRead.isError).not.toBe(true);
    expect(textOf(dynamicRead)).toContain("resource:open:mem://open/dynamic/item");

    await adapter.refresh("hidden");
    expect(hiddenConnects).toBe(1);
    expect(adapter.status().servers.find(({ name }) => name === "hidden")?.resourceCount).toBe(0);
    const connectOutcome = await gateway.execute({ action: "connect", server: "hidden" }, api, {});
    expect(connectOutcome.isError).not.toBe(true);
    expect(textOf(connectOutcome)).toContain("0 resources");

    const scopedApi = makeToolApi({ id: "local", cwd: scopedDir });
    const scopedList = await gateway.execute(
      { action: "list-resources", server: "open" },
      scopedApi,
      {},
    );
    expect(scopedList.details).toMatchObject({
      total: 0,
      resources: [],
      resourceTemplates: [],
    });
    expect(
      (
        await gateway.execute(
          { action: "read-resource", server: "open", uri: "mem://open/doc" },
          scopedApi,
          {},
        )
      ).details,
    ).toMatchObject({ error: "resources_disabled", server: "open" });

    await adapter.close();

    // Seed a real, populated catalog without a competing best-effort cache writer.
    const cacheWriter = trackAdapter({
      cwd: dir,
      metadataCache: true,
      config: {
        mcpServers: { hidden: { ...baseConfig.mcpServers.hidden, lifecycle: "eager" } },
      },
    });
    await cacheWriter.start();
    await vi.waitFor(() => {
      expect(loadMetadataCache(true, undefined, agentDir)?.servers["hidden"]).toMatchObject({
        resources: [{ uri: "mem://hidden/doc" }],
        resourceTemplates: [{ uriTemplate: "mem://hidden/{id}" }],
      });
    });
    await cacheWriter.close();
    expect(hiddenConnects).toBe(2);

    const cachedAdapter = trackAdapter({
      cwd: dir,
      projectTrusted: true,
      includeNativePi: false,
      metadataCache: true,
    });
    expect(cachedAdapter.extension.tools?.map(({ name }) => name)).toContain("mcp__hidden__whoami");
    await cachedAdapter.start();
    expect(
      cachedAdapter.status().servers.find(({ name }) => name === "hidden")?.resourceCount,
    ).toBe(0);
    const cachedApi = makeToolApi({ id: "local", cwd: dir });
    const cachedGateway = findTool(cachedAdapter.extension, "mcp");
    const cachedList = findTool(cachedAdapter.extension, "mcp_list_resources");
    const cachedTemplates = findTool(cachedAdapter.extension, "mcp_list_resource_templates");
    for (const result of [
      await cachedList.execute({}, cachedApi, {}),
      await cachedGateway.execute({ action: "list-resources" }, cachedApi, {}),
    ]) {
      expect(textOf(result)).toContain("mem://open/doc");
      expect(textOf(result)).not.toContain("mem://hidden/");
    }
    expect(textOf(await cachedTemplates.execute({}, cachedApi, {}))).not.toContain("mem://hidden/");
    expect((await cachedList.execute({ server: "hidden" }, cachedApi, {})).details).toMatchObject({
      total: 0,
      resources: [],
      resourceTemplates: [],
    });
    expect(hiddenConnects).toBe(2);
  });

  it("keeps both owners' resource tools callable in one partial-coexistence registry", async () => {
    const native = await startHttpMcpServer({ serverLabel: "native" });
    const custom = await startHttpMcpServer({ serverLabel: "custom" });
    const ownership = new Coexistence(hasAdapterSpecificServerConfig);
    ownership.ownership = {
      active: true,
      machineFile: false,
      projectFile: false,
      servers: [
        { thing: "docs", name: "native", alias: "native", transport: { kind: "http", ...native } },
      ],
    };
    const registry = createRegistry<DurableToolRegistration>();
    const adapter = trackAdapter({
      registry,
      shouldManageServer: ownership.shouldManageServer,
      config: { mcpServers: { native, custom: { ...custom, lifecycle: "eager", auth: false } } },
    });
    await adapter.start();
    expect(adapter.status().servers.map(({ name }) => name)).toEqual(["custom"]);

    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const { client } = await manager.connect("native", native);
    const result = (value: unknown) => ({
      output: [{ type: "text" as const, text: JSON.stringify(value) }],
    });
    registry.install({
      name: "pi.mcp",
      tools: [
        {
          name: "list_mcp_resources",
          description: "List native resources",
          parameters: { type: "object" },
          execute: async () => result(await client.listResources()),
        },
        {
          name: "read_mcp_resource",
          description: "Read a native resource",
          parameters: { type: "object", properties: { uri: { type: "string" } } },
          execute: async (args) =>
            result(await client.readResource(z.object({ uri: z.string() }).parse(args))),
        },
      ],
    });
    const tools = registry
      .snapshot()
      .tools()
      .map(({ tool }) => tool);
    expect(new Set(tools.map(({ name }) => name)).size).toBe(tools.length);
    const run = async (name: string, args = {}) => {
      const tool = findTool({ name: "registry", tools }, name);
      return textOf(await tool.execute(args, makeToolApi(), BACKGROUND_CONTEXT));
    };
    expect(await run("list_mcp_resources")).toContain("mem://native/doc");
    expect(await run("read_mcp_resource", { uri: "mem://native/doc" })).toContain(
      "resource:native:mem://native/doc",
    );
    const read = { server: "custom", uri: "mem://custom/doc" };
    expect(await run("mcp_list_resources")).toContain(read.uri);
    expect(await run("mcp_list_resource_templates")).toContain("mem://custom/{id}");
    expect(await run("mcp_read_resource", read)).toContain("resource:custom:mem://custom/doc");
    expect(await run("mcp", { action: "list-resources" })).toContain(read.uri);
    expect(await run("mcp", { action: "read-resource", ...read })).toContain(
      "resource:custom:mem://custom/doc",
    );
  });
});
