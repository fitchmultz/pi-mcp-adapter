import { describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import { asObjectRecord } from "../../mcp-output-values.ts";
import {
  OUTPUT_SCHEMA_SERVER,
  findTool,
  makeToolApi,
  startHttpMcpServer,
  trackAdapter,
} from "./durable-adapter-harness.ts";

describe("Durable tool dispatch", () => {
  it("applies reordered overlapping exposure rules without reconnecting", async () => {
    const onInitialize = vi.fn<() => Promise<void>>(async () => {});
    const { url } = await startHttpMcpServer({ serverLabel: "exposure", onInitialize });
    const work = {
      url,
      auth: false as const,
      lifecycle: "eager" as const,
      toolExposure: { "who*": "direct", "*": "hidden" } as const,
    };
    const adapter = trackAdapter({ config: { mcpServers: { work } } });
    await adapter.start();
    expect(findTool(adapter.extension, "mcp__work__whoami").deferred).toBeUndefined();
    work.toolExposure = { "*": "hidden", "who*": "direct" };
    await adapter.reconcile();
    expect(adapter.extension.tools?.map((tool) => tool.name)).not.toContain("mcp__work__whoami");
    expect(onInitialize).toHaveBeenCalledOnce();
  });

  it("resolves colliding gateway aliases in registration order, including codemode-only tools", async () => {
    const { url } = await startHttpMcpServer({
      serverLabel: "collisions",
      tools: [
        { name: "who-am-i", inputSchema: { type: "object" } },
        {
          name: "who-am_i",
          inputSchema: { type: "object", properties: { "full name": { type: "string" } } },
        },
        { name: "who_am_i", inputSchema: { type: "object" } },
      ],
    });
    const adapter = trackAdapter({
      config: {
        mcpServers: {
          work: { url, auth: false, lifecycle: "eager", toolExposure: { "who-am-i": "hidden" } },
        },
      },
    });
    await adapter.start();
    const tools =
      adapter.extension.tools?.filter((tool) => tool.namespace?.name === "mcp__work") ?? [];
    expect(tools).toHaveLength(2);
    expect(tools[0]?.name).toBe("mcp__work__who_am_i");
    expect(tools[0]?.callers).toEqual(["tools"]);
    const gateway = findTool(adapter.extension, "mcp");
    const described = await Promise.all(
      tools.map((tool) =>
        gateway.execute({ action: "describe", tool: tool.name }, makeToolApi(), {}),
      ),
    );
    expect(described.map((result) => asObjectRecord(result.details)?.["name"])).toEqual([
      "who-am_i",
      "who_am_i",
    ]);
  });

  it("resolves exact registered gateway tool names without connecting unrelated lazy servers", async () => {
    let coldConnects = 0;
    let brokenHookCalls = 0;
    let abortOnBroken: AbortController | undefined;
    const workTools = [
      { name: "whoami", inputSchema: { type: "object" } },
      { name: "mcp__work__whoami", inputSchema: { type: "object" } },
      { name: "healthy", inputSchema: { type: "object" } },
    ];
    const work = await startHttpMcpServer({
      serverLabel: "work",
      tools: workTools,
    });
    const cold = await startHttpMcpServer({
      serverLabel: "cold",
      tools: [{ name: "whoami", inputSchema: { type: "object" } }],
      onInitialize: () => {
        coldConnects += 1;
        return Promise.resolve();
      },
    });
    const broken = {
      url: "http://127.0.0.1:1/unreachable",
      auth: false as const,
      lifecycle: "lazy" as const,
    };
    const adapter = trackAdapter({
      config: {
        mcpServers: {
          work: { url: work.url, auth: false, lifecycle: "eager" },
          cold: { url: cold.url, auth: false, lifecycle: "lazy" },
          broken,
        },
      },
      resolveTransportHooks: ({ serverName }) => {
        if (serverName === "broken") {
          brokenHookCalls += 1;
          abortOnBroken?.abort(new Error("cancelled"));
          return Promise.reject(new Error("broken server unavailable"));
        }
        return Promise.resolve({ fetch });
      },
    });
    await adapter.start();
    const gateway = findTool(adapter.extension, "mcp");
    const named = { action: "describe", tool: "mcp__work__whoami" };
    const described = await gateway.execute(named, makeToolApi(), {});
    expect(asObjectRecord(described.details)).toMatchObject({
      mode: "describe",
      server: "work",
      name: "whoami",
    });
    const called = await gateway.execute(
      { action: "call", tool: "mcp__work__whoami", args: {} },
      makeToolApi(),
      {},
    );
    expect(called.isError).not.toBe(true);
    expect(called.structuredOutput).toEqual({ label: "work", account: "none" });
    expect(coldConnects).toBe(0);
    expect(brokenHookCalls).toBe(0);

    const healthy = await gateway.execute(
      { action: "describe", tool: "healthy" },
      makeToolApi(),
      {},
    );
    expect(asObjectRecord(healthy.details)).toMatchObject({
      mode: "describe",
      server: "work",
      name: "healthy",
    });
    expect(coldConnects).toBe(1);
    expect(brokenHookCalls).toBe(1);
    const healthyCall = await gateway.execute(
      { action: "call", tool: "healthy", args: {} },
      makeToolApi(),
      {},
    );
    expect(healthyCall.isError).not.toBe(true);
    expect(healthyCall.structuredOutput).toEqual({ label: "work", account: "none" });
    expect(brokenHookCalls).toBe(2);

    const controller = new AbortController();
    abortOnBroken = controller;
    await expect(
      gateway.execute({ action: "describe", tool: "healthy" }, makeToolApi(), {
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow(/abort|cancel/i);
    abortOnBroken = undefined;

    const ambiguous = await gateway.execute(
      { action: "describe", tool: "whoami" },
      makeToolApi(),
      {},
    );
    expect(ambiguous.isError).toBe(true);
    expect(asObjectRecord(ambiguous.details)).toMatchObject({
      error: "ambiguous_tool",
      tool: "whoami",
      servers: ["cold", "work"],
    });
    expect(brokenHookCalls).toBe(4);

    const afterDiscovery = await gateway.execute(named, makeToolApi(), {});
    expect(asObjectRecord(afterDiscovery.details)).toMatchObject({
      mode: "describe",
      server: "work",
      name: "whoami",
    });
    expect(brokenHookCalls).toBe(4);
  });

  it("keeps colliding namespaces stable across opposite config and lazy discovery orders", async () => {
    const { url } = await startHttpMcpServer({ serverLabel: "api" });
    const run = async (names: string[]) => {
      const mcpServers = Object.fromEntries(
        names.map((name) => [name, { url, headers: { "X-Account": name } }]),
      );
      const adapter = trackAdapter({ config: { mcpServers } });
      const namespaces = adapter.extension.namespaces?.map((ns) => ns.name) ?? [];
      expect(new Set(namespaces).size).toBe(names.length);
      for (const namespace of namespaces) {
        expect(namespace).toMatch(/^mcp__[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/);
      }
      const map = new Map<string, string>();
      for (const name of names) {
        await adapter.refresh(name);
        const tools =
          adapter.extension.tools?.filter((tool) => tool.name.endsWith("__whoami")) ?? [];
        for (const tool of tools) {
          const result = await tool.execute({}, makeToolApi(), {});
          const account = String(asObjectRecord(result.structuredOutput)?.["account"]);
          expect(map.get(account) ?? tool.name).toBe(tool.name);
          map.set(account, tool.name);
        }
      }
      expect(new Set(map.keys())).toEqual(new Set(names));
      expect(map.get("a_")).not.toBe(map.get("a")?.replace("__whoami", "___whoami"));
      return map;
    };
    const servers = ["work-api", "work_api", "a", "a_", "_a", "a__b"];
    expect(await run(servers)).toEqual(await run(servers.toReversed()));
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
});
