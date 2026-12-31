import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import type { DurableExecutionEnv } from "../../durable.ts";
import { asObjectRecord } from "../../mcp-output-values.ts";
import {
  findTool,
  isolateHome,
  makeToolApi,
  resetDurableTestGlobals,
  startHttpMcpServer,
  textOf,
  trackAdapter,
} from "./durable-adapter-harness.ts";
import { makeRemoteEnv } from "./durable-remote-fixture.ts";

afterEach(resetDurableTestGlobals);

describe("Durable workspace connection pools", () => {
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
    const initializeB = vi.fn<() => Promise<void>>(async () => {});
    const srvB = await startHttpMcpServer({
      serverLabel: "proj-b",
      onInitialize: initializeB,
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
    expect(initializeB).toHaveBeenCalledOnce();
    expect(hookCalls).toContain(`${dirB}:shared`);

    const resB = await run("list-resources");
    expect(textOf(resB)).toContain("mem://b/readme");
    expect(textOf(resB)).not.toContain("mem://a/readme");
    const promptsB = await run("list-prompts");
    expect(textOf(promptsB)).toContain("prompt-b");
    expect(textOf(promptsB)).not.toContain("prompt-a");
    await writeProject(srvB2.url);
    await adapter.reconcile();
    expect((await run("call")).structuredOutput).toEqual({ label: "proj-b-v2", account: "none" });
    await adapter.reconcile({ cwd: dirB });
    expect(adapter.serverInfo("shared")?.authTarget).toBe(srvB2.url);
    expect((await run("call")).structuredOutput).toEqual({ label: "proj-b-v2", account: "none" });
    srvB2Tool.name = "renamed";
    await adapter.refresh("shared");
    expect(adapter.extension.tools?.map((tool) => tool.name)).toContain("mcp__shared__renamed");
  });

  it("finishes a workspace tool call across an unchanged reconcile after a status lookup", async () => {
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
    const call = gateway
      .execute({ action: "call", server: "work", tool: "whoami", args: {} }, api, {})
      .then(
        (result) => result,
        (error: unknown) => error,
      );
    await started.promise;
    await adapter.reconcile();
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

  it("prevents reusing base local connection for a global cwd-insensitive server when readEnvTextFile or remote activeEnv is active", async () => {
    const { agentDir } = await isolateHome();
    const srv = await startHttpMcpServer({ serverLabel: "remote-guard" });
    const baseDir = await makeTempDir("durable-base-");
    const otherDir = await makeTempDir("durable-other-");
    // Global HTTP server: isGlobalServerDefinition === true && isServerCwdSensitive === false.
    await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
    await writeFile(
      join(agentDir, "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({
        mcpServers: { shared: { url: srv.url, auth: false, lifecycle: "lazy" } },
      }),
      "utf8",
    );

    // (a) readEnvTextFile set with id: "local": getScopeConnection must pass scope env so isRemoteEnv sees it.
    const adapter = trackAdapter({
      cwd: baseDir,
      env: { id: "local", cwd: baseDir },
      projectTrusted: false,
      readEnvTextFile: async ({ path }) => {
        try {
          return await readFile(path, "utf8");
        } catch {
          return;
        }
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    const mcp = findTool(adapter.extension, "mcp");
    await mcp.execute(
      { action: "connect", server: "shared" },
      makeToolApi({ id: "local", cwd: baseDir }),
      BACKGROUND_CONTEXT,
    );

    const baseStatus = await mcp.execute(
      { action: "status" },
      makeToolApi({ id: "local", cwd: baseDir }),
      BACKGROUND_CONTEXT,
    );
    expect(baseStatus.output?.[0]?.type === "text" ? baseStatus.output[0].text : "").toContain(
      "shared: connected",
    );

    const otherStatus = await mcp.execute(
      { action: "status" },
      makeToolApi({ id: "local", cwd: otherDir }),
      BACKGROUND_CONTEXT,
    );
    expect(otherStatus.output?.[0]?.type === "text" ? otherStatus.output[0].text : "").toContain(
      "shared: not-connected",
    );

    // (b) Remote activeEnv (ssh:remote-box) + local scope env: canReuseBaseLocal must check activeEnv too.
    const remoteEnv = makeRemoteEnv(new Map(), { id: "ssh:remote-box", cwd: "/srv/base" });
    const remoteAdapter = trackAdapter({ env: remoteEnv, projectTrusted: false });
    await remoteAdapter.start(BACKGROUND_CONTEXT);
    const remoteMcp = findTool(remoteAdapter.extension, "mcp");
    await remoteMcp.execute(
      { action: "connect", server: "shared" },
      makeToolApi(remoteEnv),
      BACKGROUND_CONTEXT,
    );
    const localScopeStatus = await remoteMcp.execute(
      { action: "status" },
      makeToolApi({ id: "local", cwd: otherDir }),
      BACKGROUND_CONTEXT,
    );
    expect(
      localScopeStatus.output?.[0]?.type === "text" ? localScopeStatus.output[0].text : "",
    ).toContain("shared: not-connected");
  });

  it("decouples shared scoped pool creation from Caller A abort while cancelling when all waiters abort", async () => {
    await isolateHome();
    const otherFiles = new Map<string, string>([
      [
        "/srv/other/.mcp.json",
        JSON.stringify({ mcpServers: { scopedSrv: { url: "https://scoped.example/mcp" } } }),
      ],
    ]);
    const readStarted = Promise.withResolvers<undefined>();
    const releaseRead = Promise.withResolvers<undefined>();
    let observedFlightSignal: AbortSignal | undefined;
    let readCount = 0;

    const otherEnv = makeRemoteEnv(otherFiles, {
      id: "ssh:remote-box",
      cwd: "/srv/other",
      observeRead: async (path, ctx) => {
        if (path === "/srv/other/.mcp.json") {
          readCount += 1;
          observedFlightSignal = ctx.abortSignal;
          const onAbort = () => {
            const reason: unknown = ctx.abortSignal?.reason;
            releaseRead.reject(reason instanceof Error ? reason : new Error("aborted"));
          };
          ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
          readStarted.resolve(undefined);
          try {
            await releaseRead.promise;
          } finally {
            ctx.abortSignal?.removeEventListener("abort", onAbort);
          }
        }
      },
    });
    const baseEnv = makeRemoteEnv(new Map(), { id: "ssh:remote-box", cwd: "/srv/base" });
    const adapter = trackAdapter({ env: baseEnv, projectTrusted: true });
    await adapter.start(BACKGROUND_CONTEXT);
    const mcp = findTool(adapter.extension, "mcp");

    // Start Caller A and Caller B concurrently on the same uncached distinct scope.
    const abortA = new AbortController();
    const abortB = new AbortController();
    const callA = mcp.execute(
      { action: "status" },
      makeToolApi(otherEnv),
      withAbortSignal(abortA.signal, BACKGROUND_CONTEXT),
    );
    await readStarted.promise;
    const callB = mcp.execute(
      { action: "status" },
      makeToolApi(otherEnv),
      withAbortSignal(abortB.signal, BACKGROUND_CONTEXT),
    );

    // Caller A aborts -> Caller A fails, shared flight stays alive for Caller B!
    const reasonA = new Error("caller A aborted");
    abortA.abort(reasonA);
    await expect(callA).rejects.toThrow(/caller A aborted/);
    expect(observedFlightSignal?.aborted).toBe(false);

    // Release the shared load -> Caller B succeeds cleanly with a single load flight.
    releaseRead.resolve(undefined);
    const resB = await callB;
    expect(resB.isError).toBeUndefined();
    expect(resB.output?.[0]?.type === "text" ? resB.output[0].text : "").toContain("scopedSrv");
    expect(readCount).toBe(1);

    // Second flight on a fresh cwd: when the ONLY waiter aborts, the shared flight cancels too.
    const secondBlocked = Promise.withResolvers<undefined>();
    let secondFlightSignal: AbortSignal | undefined;
    const thirdEnv = makeRemoteEnv(new Map(), {
      id: "ssh:remote-box",
      cwd: "/srv/third",
      observeRead: async (path, ctx) => {
        if (path === "/srv/third/.mcp.json") {
          secondFlightSignal = ctx.abortSignal;
          await new Promise<void>((_resolve, reject) => {
            ctx.abortSignal?.addEventListener(
              "abort",
              () => {
                const reason: unknown = ctx.abortSignal?.reason;
                reject(reason instanceof Error ? reason : new Error("aborted"));
              },
              { once: true },
            );
            secondBlocked.resolve(undefined);
          });
        }
      },
    });
    const abortOnly = new AbortController();
    const callOnly = mcp.execute(
      { action: "status" },
      makeToolApi(thirdEnv),
      withAbortSignal(abortOnly.signal, BACKGROUND_CONTEXT),
    );
    await secondBlocked.promise;
    abortOnly.abort(new Error("only caller aborted"));
    await expect(callOnly).rejects.toThrow(/only caller aborted/);
    expect(secondFlightSignal?.aborted).toBe(true);
  });
});
