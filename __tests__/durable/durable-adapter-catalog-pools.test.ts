import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  MemoryStorage,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import { namespacesOf } from "@earendil-works/pi-durable/codemode";
import { asObjectRecord } from "../../mcp-output-values.ts";
import * as metadataCache from "../../metadata-cache.ts";
import { McpServerManager } from "../../server-manager.ts";
import { Coexistence } from "../../roam/coexistence.ts";
import { z } from "zod";
import {
  hasAdapterSpecificServerConfig,
  type DurableContext,
  type DurableExecutionEnv,
  type DurableExtension,
  type DurableToolRegistration,
} from "../../durable.ts";
import {
  OUTPUT_SCHEMA_SERVER,
  cleanupDurableHarness,
  findTool,
  makeTempDir,
  makeToolApi,
  startHttpMcpServer,
  textOf,
  trackAdapter,
} from "./durable-adapter-harness.ts";

afterEach(cleanupDurableHarness);

describe("@fitchmultz/pi-mcp-adapter/durable catalog and pools", () => {
  const env = { id: "ssh:machine", cwd: "/workspace" };

  it("integrates with real pi-durable Registry, Codemode, and Harness, reactive pending->settled, and excludeTools", async () => {
    const srv = await startHttpMcpServer({ serverLabel: "alpha" });
    const dir = await makeTempDir("durable-basic-");
    const registry: Registry = createRegistry();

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

    const asDurableExtension: Extension = adapter.extension;
    expect(asDurableExtension.name).toBe("fitch-mcp-adapter");

    const harness = await Harness.open(
      new MemoryStorage(),
      { registry, models: createModels() },
      BACKGROUND_CONTEXT,
    );
    await harness.close(BACKGROUND_CONTEXT);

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
    expect(searchRes.structuredOutput).toEqual({
      text: textOf(searchRes),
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
    vi.stubEnv("PI_CODING_AGENT_DIR", await makeTempDir("durable-resource-cache-"));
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
    const save = vi.spyOn(metadataCache, "saveMetadataCacheAsync");
    const adapter = trackAdapter({
      cwd: dir,
      projectTrusted: true,
      includeNativePi: false,
      metadataCache: true,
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
    expect(adapter.manager.getConnection("hidden")?.status).toBe("connected");
    expect(adapter.status().servers.find(({ name }) => name === "hidden")?.resourceCount).toBe(0);
    const connectOutcome = await gateway.execute({ action: "connect", server: "hidden" }, api, {});
    expect(connectOutcome.isError).not.toBe(true);
    expect(textOf(connectOutcome)).toContain("0 resources");
    await assertHiddenEmpty();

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

    await Promise.all(
      save.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
    );
    await adapter.close();

    const cachedAdapter = trackAdapter({
      cwd: dir,
      projectTrusted: true,
      includeNativePi: false,
      metadataCache: true,
    });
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
    expect(hiddenConnects).toBe(1);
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

  it("supports real stdio MCP servers with structuredOutput validation and resolveServerNamespace", async () => {
    const dir = await makeTempDir("durable-stdio-");
    const adapter = trackAdapter({
      cwd: dir,

      resolveServerNamespace: (name) => (name === "schema_srv" ? "custom_ns" : undefined),
      config: {
        mcpServers: {
          schema_srv: {
            command: process.execPath,
            args: [OUTPUT_SCHEMA_SERVER],
            lifecycle: "eager",
          },
        },
      },
    });

    await adapter.start();
    const ns = adapter.extension.namespaces?.find((item) => item.name === "mcp__custom_ns");
    expect(ns).toBeDefined();

    const validTool = findTool(adapter.extension, "mcp__custom_ns__draft07_valid");
    const res = await validTool.execute({}, makeToolApi(), {});
    expect(res.isError).not.toBe(true);
    expect(res.structuredOutput).toEqual({ values: ["ok", 1] });
    expect(adapter.status().servers[0]?.name).toBe("schema_srv");
  });

  it("isolates two accounts targeting the exact same HTTP MCP URL with distinct headers", async () => {
    const seenHeaders: string[] = [];
    const srv = await startHttpMcpServer({
      serverLabel: "shared-endpoint",
      onHeader: (header, method) => {
        if (method === "tools/call" && header !== undefined) {
          seenHeaders.push(header);
        }
      },
    });
    const account = (token: string) => ({
      url: srv.url,
      auth: false as const,
      headers: { "X-Account": token },
      lifecycle: "eager" as const,
    });
    const adapter = trackAdapter({
      config: { mcpServers: { acct_a: account("alpha-token"), acct_b: account("beta-token") } },
    });

    await adapter.start();
    const call = (name: string) =>
      findTool(adapter.extension, `mcp__${name}__whoami`).execute({}, makeToolApi(), {});
    const resA = await call("acct_a");
    const resB = await call("acct_b");
    expect(resA.structuredOutput).toEqual({ label: "shared-endpoint", account: "alpha-token" });
    expect(resB.structuredOutput).toEqual({ label: "shared-endpoint", account: "beta-token" });
    expect(seenHeaders).toEqual(["alpha-token", "beta-token"]);
  });

  it("cancels in-flight MCP tool calls via native context.abortSignal", async () => {
    const srv = await startHttpMcpServer({ serverLabel: "slow", delayToolMs: 2500 });
    const dir = await makeTempDir("durable-abort-");
    const adapter = trackAdapter({
      cwd: dir,
      config: {
        mcpServers: {
          slow: { url: srv.url, auth: false, lifecycle: "eager" },
        },
      },
    });

    await adapter.start();
    const tool = findTool(adapter.extension, "mcp__slow__whoami");
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = tool.execute({}, makeToolApi(), {
      abortSignal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("user cancelled")), 60);

    await expect(pending).rejects.toThrow(/abort|cancel/i);
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it("persists spilled output across adapter close and recreation via outputDirectory read-result", async () => {
    const srv = await startHttpMcpServer({ serverLabel: "spiller" });
    const dir = await makeTempDir("durable-output-");
    const outputDir = join(dir, "saved-outputs");
    const config = {
      settings: {
        outputGuard: { maxBytes: 120, maxLines: 5 },
      },
      mcpServers: {
        spiller: { url: srv.url, auth: false as const, lifecycle: "eager" as const },
      },
    };

    const adapter1 = trackAdapter({
      cwd: dir,
      outputDirectory: outputDir,

      config,
    });
    await adapter1.start();
    const bigRes = await findTool(adapter1.extension, "mcp__spiller__whoami").execute(
      { pad: 400 },
      makeToolApi(),
      {},
    );
    const details = asObjectRecord(bigRes.details);
    const guard = asObjectRecord(details?.["outputGuard"]);
    const savedRef = details?.["resultRef"] ?? guard?.["outputPath"];
    expect(savedRef).toBeTypeOf("string");
    await adapter1.close();

    const adapter2 = trackAdapter({
      cwd: dir,
      outputDirectory: outputDir,
      config: {
        mcpServers: {
          spiller: { url: srv.url, auth: false, lifecycle: "lazy" },
        },
      },
    });
    const gateway = findTool(adapter2.extension, "mcp");
    const readBack = await gateway.execute(
      { action: "read-result", ref: savedRef, offset: 0, limit: 200 },
      makeToolApi(),
      {},
    );
    expect(readBack.isError).not.toBe(true);
    expect(textOf(readBack)).toContain("spiller:none:");
  });

  it.each(["connect", "read-resource"])(
    "shows the connection error and retry after %s fails only in the affected workspace",
    async (action) => {
      const { url } = await startHttpMcpServer({ serverLabel: "shared" });
      const cwd = await makeTempDir("durable-scope-");
      const other = { id: "local", cwd: await makeTempDir("durable-other-") };
      let offline = true;
      const adapter = trackAdapter({
        cwd,
        config: { mcpServers: { shared: { url, auth: false, lifecycle: "lazy" } } },
        resolveTransportHooks: () => ({
          fetch: (input, init) =>
            offline ? Promise.reject(new Error("Machine unavailable")) : fetch(input, init),
        }),
      });
      await adapter.start();
      const gateway = findTool(adapter.extension, "mcp");
      const run = (args: object) => gateway.execute(args, makeToolApi(other), {});
      const failure = await run({ action, server: "shared", uri: "mem://shared/doc" });
      expect(failure.isError).toBe(true);
      const status = textOf(await run({ action: "status" }));
      expect(status).toContain("shared: failed");
      expect(status).toContain("Machine unavailable");
      expect(status).toContain('mcp({ action: "connect", server: "shared" })');
      expect(adapter.status().servers[0]?.status).toBe("not-connected");
      expect(adapter.serverInfo("shared")?.error).toBeUndefined();
      const separate = await gateway.execute({ action: "status" }, makeToolApi(), {});
      expect(textOf(separate)).toContain("shared: not-connected");
      offline = false;
      expect((await run({ action: "connect", server: "shared" })).isError).not.toBe(true);
      expect(textOf(await run({ action: "status" }))).toContain("shared: connected");
    },
  );

  it("isolates per-cwd scoped pools, deduplicates concurrent pool creation, reloads on reconcile, and supports resolveTransportHooks", async () => {
    const srvA = await startHttpMcpServer({
      serverLabel: "proj-a",
      resources: [{ uri: "mem://a/readme", name: "a-readme" }],
      prompts: [{ name: "prompt-a", description: "Prompt A" }],
    });
    const srvB = await startHttpMcpServer({
      serverLabel: "proj-b",
      resources: [{ uri: "mem://b/readme", name: "b-readme" }],
      prompts: [{ name: "prompt-b", description: "Prompt B" }],
    });
    const srvB2Tool = { name: "whoami", inputSchema: { type: "object" } };
    const srvB2 = await startHttpMcpServer({
      serverLabel: "proj-b-v2",
      tools: [srvB2Tool],
    });

    const dirA = await makeTempDir("durable-proj-a-");
    const dirB = await makeTempDir("durable-proj-b-");
    const writeProject = (url: string) =>
      writeFile(
        join(dirB, ".mcp.json"),
        JSON.stringify({ mcpServers: { shared: { url, auth: false, lifecycle: "lazy" } } }),
      );
    const a = { url: srvA.url, auth: false };
    await writeFile(
      join(dirA, ".mcp.json"),
      JSON.stringify({
        mcpServers: { shared: { ...a, lifecycle: "eager" }, only_a: { ...a, lifecycle: "lazy" } },
      }),
    );
    await writeProject(srvB.url);

    const hookCalls: string[] = [];
    const adapter = trackAdapter({
      cwd: dirA,
      projectTrusted: true,
      includeNativePi: false,
      resolveTransportHooks: ({ cwd, serverName }) => {
        hookCalls.push(`${cwd}:${serverName}`);
        return { fetch };
      },
    });

    await adapter.start();

    const envB: DurableExecutionEnv = { id: "local", cwd: dirB };
    const gateway = findTool(adapter.extension, "mcp");

    const run = (action: string, server = "shared") =>
      gateway.execute({ action, server, tool: "whoami", args: {} }, makeToolApi(envB), {});
    const forbidden = await run("call", "only_a");
    expect(forbidden.isError).toBe(true);
    expect(textOf(forbidden)).toContain("not configured or is disabled");
    const [b1, b2] = await Promise.all([run("call"), run("call")]);
    expect(b1.structuredOutput).toEqual({ label: "proj-b", account: "none" });
    expect(b2.structuredOutput).toEqual({ label: "proj-b", account: "none" });
    expect(hookCalls.some((entry) => entry === `${dirB}:shared`)).toBe(true);

    const resB = await run("list-resources");
    expect(textOf(resB)).toContain("mem://b/readme");
    expect(textOf(resB)).not.toContain("mem://a/readme");
    const promptsB = await run("list-prompts");
    expect(textOf(promptsB)).toContain("prompt-b");
    expect(textOf(promptsB)).not.toContain("prompt-a");
    await writeProject(srvB2.url);
    await adapter.reconcile();
    expect((await run("call")).structuredOutput).toEqual({ label: "proj-b-v2", account: "none" });
    let queued: Promise<void> | undefined;
    const close = adapter.manager.close.bind(adapter.manager);
    vi.spyOn(adapter.manager, "close").mockImplementationOnce((name) => {
      queued = adapter.reconcile();
      return close(name);
    });
    await adapter.reconcile({ cwd: dirB });
    await queued;
    expect(adapter.serverInfo("shared")?.authTarget).toBe(srvB2.url);
    expect((await run("call")).structuredOutput).toEqual({ label: "proj-b-v2", account: "none" });
    srvB2Tool.name = "renamed";
    await adapter.refresh("shared");
    expect(adapter.extension.tools?.map((tool) => tool.name)).toContain("mcp__shared__renamed");
  });

  it("discovers ~/.config/pi/mcp.json locally and reads remote ExecutionEnv project configs via readTextFile", async () => {
    const srvRemote = await startHttpMcpServer({ serverLabel: "remote-box" });
    const srvRoamHome = await startHttpMcpServer({ serverLabel: "roam-home" });
    const fakeHome = await makeTempDir("durable-home-");
    const localWorkdir = await makeTempDir("durable-local-");
    await mkdir(join(fakeHome, ".config", "pi"), { recursive: true });
    await writeFile(
      join(fakeHome, ".config", "pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          roam_global: { url: srvRoamHome.url, auth: false, lifecycle: "lazy" },
        },
      }),
    );

    vi.stubEnv("HOME", fakeHome);
    const seenSources: Array<{ readonly name: string; readonly source: string | undefined }> = [];
    const localAdapter = trackAdapter({
      cwd: localWorkdir,

      shouldManageServer: (name, _def, sourcePath) => {
        seenSources.push({ name, source: sourcePath });
        return true;
      },
    });
    expect(
      seenSources.some(
        (s) => s.name === "roam_global" && (s.source?.endsWith(".config/pi/mcp.json") ?? false),
      ),
    ).toBe(true);
    expect(localAdapter.serverInfo("roam_global")?.supportsAuth).toBe(false);
    vi.unstubAllEnvs();

    const observedContexts: DurableContext[] = [];
    const remoteConfig = JSON.stringify({
      mcpServers: { remote_only: { url: srvRemote.url, auth: false, lifecycle: "eager" } },
    });
    const remoteEnv = {
      id: "ssh:devbox",
      cwd: "/srv/remote-repo",
      joinPath: (parts: string[]) => Promise.resolve({ ok: true, value: parts.join("/") }),
      absolutePath: (target: string) =>
        Promise.resolve({
          ok: true,
          value: target.startsWith("~/") ? `/home/remote/${target.slice(2)}` : target,
        }),
      readTextFile: (path: string, ctx: DurableContext) => {
        observedContexts.push(ctx);
        const content = path === "/srv/remote-repo/.mcp.json" ? remoteConfig : undefined;
        return Promise.resolve(
          content !== undefined
            ? { ok: true, value: content }
            : { ok: false, error: { code: "not_found", message: "ENOENT" } },
        );
      },
    };
    const remoteAdapter = trackAdapter({
      env: remoteEnv,
      projectTrusted: true,
    });

    await remoteAdapter.start(BACKGROUND_CONTEXT);
    const signal = observedContexts[0]?.abortSignal;
    expect(signal?.aborted).toBe(false);
    const remoteTool = findTool(remoteAdapter.extension, "mcp__remote_only__whoami");
    const remoteRes = await remoteTool.execute({}, makeToolApi(remoteEnv), BACKGROUND_CONTEXT);
    expect(remoteRes.structuredOutput).toEqual({ label: "remote-box", account: "none" });
    await remoteAdapter.close();
    expect(signal?.aborted).toBe(true);
  });

  it("attributes machine config transport conflicts to the concrete config file layer", async () => {
    const fakeHome = await makeTempDir("durable-machine-conflict-");
    const localWorkdir = await makeTempDir("durable-local-");
    const machinePath = join(fakeHome, ".config", "pi", "mcp.json");
    const projectPath = join(localWorkdir, ".mcp.json");
    await mkdir(join(fakeHome, ".config", "pi"), { recursive: true });
    await writeFile(
      machinePath,
      JSON.stringify({
        mcpServers: {
          mixed: { url: "https://mixed.example/mcp", command: "node", lifecycle: "lazy" },
          overridden: { url: "https://overridden.example/mcp", lifecycle: "lazy" },
        },
      }),
    );
    await writeFile(
      projectPath,
      JSON.stringify({
        mcpServers: {
          mixed: { lifecycle: "eager" },
          overridden: {
            url: "https://overridden.example/mcp",
            command: "node",
            lifecycle: "lazy",
          },
        },
      }),
    );

    vi.stubEnv("HOME", fakeHome);
    const adapter = trackAdapter({ cwd: localWorkdir });
    const diagnostics = adapter.configDiagnostics();
    expect(diagnostics).toContain(
      `${machinePath}: Server "mixed" configures multiple transports ("command" and "url"); set only one of "command", "url", or "socket"`,
    );
    expect(diagnostics).toContain(
      `${projectPath}: Server "overridden" configures multiple transports ("command" and "url"); set only one of "command", "url", or "socket"`,
    );
    expect(diagnostics.some((line) => line.startsWith("baseConfig:"))).toBe(false);
  });

  it("enforces generation fencing on close and exposes redacted failure errors on serverInfo", async () => {
    const dir = await makeTempDir("durable-fence-");
    const installs: DurableExtension[] = [];
    const registry = {
      install: (ext: DurableExtension) => installs.push(ext),
      uninstall: vi.fn<() => void>(),
    };

    const broken = {
      url: "http://127.0.0.1:1/unreachable",
      auth: false,
      lifecycle: "eager",
    } as const;
    const adapter = trackAdapter({ cwd: dir, registry, config: { mcpServers: { broken } } });

    await adapter.start();
    const info = adapter.serverInfo("broken");
    expect(info?.name).toBe("broken");
    expect(typeof info?.error).toBe("string");
    expect((info?.error ?? "").length).toBeGreaterThan(0);

    const installsBeforeClose = installs.length;
    await adapter.close();
    expect(adapter.phase).toBe("closed");

    const detach = adapter.attach(registry);
    detach();
    await adapter.refresh();
    expect(installs.length).toBe(installsBeforeClose);

    const gateway = findTool(adapter.extension, "mcp");
    const res = await gateway.execute({ action: "status" }, makeToolApi(), {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("closed");
  });

  it("discovers cold lazy servers on unqualified gateway describe and enforces replay: unsafe across real Durable Harness crash/reopen", async () => {
    const dir = await makeTempDir("durable-replay-");
    let sideEffectCalls = 0;
    const accepted = Promise.withResolvers<undefined>();
    const holdServer = Promise.withResolvers<undefined>();

    const srv = await startHttpMcpServer({
      serverLabel: "sidefx",
      onToolCall: async (req) => {
        sideEffectCalls += 1;
        accepted.resolve(undefined);
        await Promise.race([
          holdServer.promise,
          new Promise<void>((resolveClose) => {
            req.once("close", resolveClose);
          }),
        ]);
      },
    });

    const lazyAdapter = trackAdapter({
      cwd: dir,
      config: {
        mcpServers: {
          sidefx: { url: srv.url, auth: false, lifecycle: "lazy" },
        },
      },
    });
    const described = await findTool(lazyAdapter.extension, "mcp").execute(
      { action: "describe", tool: "whoami" },
      makeToolApi(),
      {},
    );
    expect(described.isError).not.toBe(true);
    expect(textOf(described)).toContain("whoami");
    await lazyAdapter.close();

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

  it("saves each eager connection once and keeps routed catalogs out of the local cache", async () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", await makeTempDir("durable-cache-scope-"));
    const { url } = await startHttpMcpServer({ serverLabel: "local" });
    const server = { url, auth: false, lifecycle: "eager" } as const;
    const config = { mcpServers: { one: server, two: server } };
    const save = vi.spyOn(metadataCache, "saveMetadataCacheAsync");
    const local = trackAdapter({ config, metadataCache: true });
    await local.start();
    await Promise.all(
      save.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
    );
    expect(local.status().connectedCount).toBe(2);
    expect(save.mock.calls.flatMap(([cache]) => Object.keys(cache.servers)).sort()).toEqual([
      "one",
      "two",
    ]);
    save.mockClear();
    const cached = trackAdapter({ config, metadataCache: true });
    expect(cached.extension.tools?.some((tool) => tool.namespace !== undefined)).toBe(true);
    for (const options of [{ env }, { resolveTransportHooks: () => ({ fetch }) }]) {
      const routed = trackAdapter({ ...options, config, metadataCache: true });
      expect(routed.extension.tools?.filter((tool) => tool.namespace)).toEqual([]);
      await routed.start();
      expect(routed.status().connectedCount).toBe(2);
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("hydrates lazy tools from metadata cache at turn zero without contacting the server until first call", async () => {
    let httpRequests = 0;
    const srv = await startHttpMcpServer({
      serverLabel: "cached-srv",
      onHeader: () => {
        httpRequests += 1;
      },
    });
    const dir = await makeTempDir("durable-cache-");
    const agentDir = await makeTempDir("durable-agent-dir-");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const create = (lifecycle: "eager" | "lazy") =>
      trackAdapter({
        cwd: dir,
        metadataCache: true,
        config: { mcpServers: { cached: { url: srv.url, auth: false, lifecycle } } },
      });
    const adapter1 = create("eager");
    await adapter1.start();
    expect(httpRequests).toBeGreaterThan(0);
    await adapter1.close();

    await vi.waitFor(() => {
      expect(
        metadataCache.loadMetadataCache(true, undefined, agentDir)?.servers["cached"],
      ).toBeDefined();
    });
    httpRequests = 0;

    const adapter2 = create("lazy");
    const cachedTool = findTool(adapter2.extension, "mcp__cached__whoami");
    expect(httpRequests).toBe(0);

    const res = await cachedTool.execute({}, makeToolApi(), {});
    expect(res.isError).not.toBe(true);
    expect(res.structuredOutput).toEqual({ label: "cached-srv", account: "none" });
    expect(httpRequests).toBeGreaterThan(0);
  });

  it("keeps generation on an unchanged reconcile after a catalog lookup creates a workspace pool shell", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const { url } = await startHttpMcpServer({
      serverLabel: "shell",
      onToolCall: async () => {
        started.resolve(undefined);
        await release.promise;
      },
    });
    const remoteEnv: DurableExecutionEnv = { id: "ssh:machine", cwd: "/workspace" };
    const adapter = trackAdapter({
      env: remoteEnv,
      config: { mcpServers: { work: { url, auth: false, lifecycle: "lazy" } } },
      resolveTransportHooks: () => ({ fetch }),
    });
    await adapter.start();
    const gateway = findTool(adapter.extension, "mcp");
    const api = makeToolApi(remoteEnv);
    await gateway.execute({ action: "status" }, api, {});
    const generation = adapter.generation;
    const call = gateway
      .execute({ action: "call", server: "work", tool: "whoami", args: {} }, api, {})
      .then(
        (result) => result,
        (error: unknown) => error,
      );
    await started.promise;
    await adapter.reconcile();
    expect(adapter.generation).toBe(generation);
    release.resolve(undefined);
    const result = await call;
    expect(result).not.toBeInstanceOf(Error);
    expect(asObjectRecord(result)?.["structuredOutput"]).toEqual({
      label: "shell",
      account: "none",
    });
  });

  it("ignores reuseBase scoped pools when deciding whether an unchanged reconcile must drain", async () => {
    const home = await makeTempDir("durable-reuse-home-");
    const dirA = await makeTempDir("durable-reuse-a-");
    const dirB = await makeTempDir("durable-reuse-b-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    await mkdir(join(home, ".config", "pi"), { recursive: true });
    await writeFile(
      join(home, ".config", "pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          work: { url: "https://reuse.example/mcp", auth: false, exposeResources: false },
        },
      }),
    );
    const adapter = trackAdapter({
      cwd: dirA,
      includeNativePi: true,
      projectTrusted: false,
    });
    await adapter.start();
    const gateway = findTool(adapter.extension, "mcp");
    const envB: DurableExecutionEnv = { id: "local", cwd: dirB };
    const listed = await gateway.execute(
      { action: "list-resources", server: "work" },
      makeToolApi(envB),
      {},
    );
    expect(listed.isError).not.toBe(true);
    const generation = adapter.generation;
    await adapter.reconcile();
    expect(adapter.generation).toBe(generation);
  });

  it("reuses a promoted local scoped pool instead of opening a duplicate base connection", async () => {
    const onInitialize = vi.fn<() => Promise<void>>(async () => {});
    const { url } = await startHttpMcpServer({ serverLabel: "promoted", onInitialize });
    const dirA = await makeTempDir("durable-promoted-a-");
    const dirB = await makeTempDir("durable-promoted-b-");
    await writeFile(
      join(dirB, ".mcp.json"),
      JSON.stringify({
        mcpServers: { shared: { url, auth: false, lifecycle: "lazy" } },
      }),
    );
    const adapter = trackAdapter({
      cwd: dirA,
      projectTrusted: true,
      includeNativePi: false,
    });
    await adapter.start();
    const gateway = findTool(adapter.extension, "mcp");
    const api = makeToolApi({ id: "local", cwd: dirB });
    const call = () =>
      gateway.execute({ action: "call", server: "shared", tool: "whoami", args: {} }, api, {});
    expect((await call()).structuredOutput).toEqual({ label: "promoted", account: "none" });
    expect(onInitialize).toHaveBeenCalledTimes(1);
    expect(adapter.manager.getConnection("shared")).toBeUndefined();
    await adapter.reconcile({ cwd: dirB });
    expect((await call()).structuredOutput).toEqual({ label: "promoted", account: "none" });
    expect(onInitialize).toHaveBeenCalledTimes(1);
    expect(adapter.manager.getConnection("shared")).toBeUndefined();
  });

  it("cancels an in-flight secondary pool call as stale on an unchanged reconcile", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const { url } = await startHttpMcpServer({
      serverLabel: "slow-secondary",
      onToolCall: async () => {
        started.resolve(undefined);
        await release.promise;
      },
    });
    const dirA = await makeTempDir("durable-temp-a-");
    const dirB = await makeTempDir("durable-temp-b-");
    await writeFile(
      join(dirB, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { url, auth: false, lifecycle: "lazy" } } }),
    );
    const adapter = trackAdapter({
      cwd: dirA,
      projectTrusted: true,
      includeNativePi: false,
    });
    await adapter.start();
    const envB: DurableExecutionEnv = { id: "local", cwd: dirB };
    const outcome = findTool(adapter.extension, "mcp")
      .execute(
        { action: "call", server: "shared", tool: "whoami", args: {} },
        makeToolApi(envB),
        {},
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await started.promise;
    const reconcile = adapter.reconcile();
    const error = await outcome;
    release.resolve(undefined);
    await reconcile;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("MCP adapter reconciled or closed");
  });
});
