import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { OAuthRecoveryHttp } from "../fixtures/oauth-recovery-http.ts";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { asObjectRecord } from "../../mcp-output-values.ts";
import { loadMcpConfig } from "../../config.ts";
import { shouldCloseOnReconcile } from "../../durable-prompt.ts";
import { DurableScopedPoolStore, isReusableBaseLocalServer } from "../../durable-pools.ts";
import { McpLifecycleManager } from "../../lifecycle.ts";
import { McpServerManager } from "../../server-manager.ts";
import type { DurableExecutionEnv, DurableOAuthReturnResult } from "../../durable.ts";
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

describe("@fitchmultz/pi-mcp-adapter/durable", () => {
  const env = { id: "ssh:machine", cwd: "/workspace" };

  it("retries an aborted remote startup with a live connection scope", async () => {
    const abort = new AbortController();
    const { url } = await startHttpMcpServer({
      serverLabel: "retry",
      onInitialize: async () => abort.abort(),
    });
    const adapter = trackAdapter({
      env,
      config: { mcpServers: { work: { url, auth: false, lifecycle: "eager" } } },
      resolveTransportHooks: () => ({ fetch }),
    });
    await expect(adapter.start({ abortSignal: abort.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    await adapter.start();
    expect(adapter.status().connectedCount).toBe(1);
    const tool = findTool(adapter.extension, "mcp__work__whoami");
    expect((await tool.execute({}, makeToolApi(env), {})).structuredOutput).toMatchObject({
      label: "retry",
    });
  });

  it("applies new output settings to an existing remote connection on reconcile", async () => {
    const onInitialize = vi.fn<() => Promise<void>>(async () => {});
    const { url } = await startHttpMcpServer({ serverLabel: "retained", onInitialize });
    const settings = { outputGuard: { maxBytes: 4096 } };
    const adapter = trackAdapter({
      env,
      outputDirectory: await makeTempDir("durable-reconcile-"),
      config: {
        settings,
        mcpServers: { work: { url, auth: false, lifecycle: "eager" } },
      },
      resolveTransportHooks: () => ({ fetch }),
    });
    await adapter.start();
    const call = () =>
      findTool(adapter.extension, "mcp__work__whoami").execute({ pad: 400 }, makeToolApi(env), {});
    expect(textOf(await call())).toContain("x".repeat(400));
    settings.outputGuard = { maxBytes: 120 };
    await adapter.reconcile();
    const result = await call();
    expect(textOf(result)).not.toContain("x".repeat(400));
    expect(asObjectRecord(result.details)?.["resultRef"]).toBeTypeOf("string");
    expect(onInitialize).toHaveBeenCalledOnce();
  });

  it("shares a pending transport pool across an unchanged reconcile", async () => {
    const onInitialize = vi.fn<() => Promise<void>>(async () => {});
    const { url } = await startHttpMcpServer({ serverLabel: "shared", onInitialize });
    const creating = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const adapter = trackAdapter({
      env,
      config: { mcpServers: { work: { url, auth: false } } },
      resolveTransportHooks: async () => {
        creating.resolve(undefined);
        await release.promise;
        return { fetch };
      },
    });
    const first = adapter.refresh("work");
    await creating.promise;
    await adapter.reconcile();
    const second = adapter.refresh("work");
    release.resolve(undefined);
    await Promise.all([first, second]);
    expect(adapter.status().connectedCount).toBe(1);
    expect(onInitialize).toHaveBeenCalledOnce();
  });

  it("resumes healthy scoped pools and base health checks when a retained hook refresh fails", async () => {
    const { url } = await startHttpMcpServer({ serverLabel: "resume" });
    const dir = await makeTempDir("durable-resume-");
    const hookError = new Error("hook refresh failed");
    let failBad = false;
    let hookVersion = 0;
    const usedHookVersions = new Set<number>();
    const config = {
      settings: { outputGuard: { maxBytes: 4096 } },
      mcpServers: {
        bad: { url, auth: false as const, lifecycle: "lazy" as const },
        good: { url, auth: false as const, lifecycle: "lazy" as const },
      },
    };
    const adapter = trackAdapter({
      cwd: dir,
      config,
      resolveTransportHooks: ({ serverName }) => {
        if (serverName === "bad" && failBad) {
          throw hookError;
        }
        if (serverName !== "bad") {
          return { fetch };
        }
        const version = ++hookVersion;
        return {
          fetch: (input, init) => {
            usedHookVersions.add(version);
            return fetch(input, init);
          },
        };
      },
    });
    await adapter.start();
    await adapter.refresh("bad");
    await adapter.refresh("good");
    const startHealthChecks = vi.spyOn(McpLifecycleManager.prototype, "startHealthChecks");
    const gracefulShutdown = vi.spyOn(McpLifecycleManager.prototype, "gracefulShutdown");
    startHealthChecks.mockClear();
    gracefulShutdown.mockClear();
    config.settings.outputGuard.maxBytes = 120;
    usedHookVersions.clear();
    failBad = true;

    await expect(adapter.reconcile()).rejects.toBe(hookError);
    expect(startHealthChecks).toHaveBeenCalledTimes(2);
    expect(gracefulShutdown).toHaveBeenCalledTimes(1);
    expect(usedHookVersions.size).toBe(0);
    await adapter.refresh("good");
    expect(adapter.status().servers.find((server) => server.name === "good")?.status).toBe(
      "connected",
    );
    failBad = false;
    await adapter.refresh("bad");
    expect(adapter.status().servers.find((server) => server.name === "bad")?.status).toBe(
      "connected",
    );
    expect([...usedHookVersions]).toEqual([2]);
  });

  it("evicts a scoped pool when changed reconcile hook resolution fails and recreates it with updated settings", async () => {
    const { url } = await startHttpMcpServer({ serverLabel: "evicted" });
    const dir = await makeTempDir("durable-evicted-");
    const hookError = new Error("changed hook failed");
    let fail = false;
    let hookVersion = 0;
    const usedHookVersions = new Set<number>();
    const config = {
      settings: { outputGuard: { maxBytes: 4096 } },
      mcpServers: { work: { url, auth: false as const, lifecycle: "lazy" as const } },
    };
    const adapter = trackAdapter({
      cwd: dir,
      config,
      resolveTransportHooks: () => {
        if (fail) {
          throw hookError;
        }
        const version = ++hookVersion;
        return {
          fetch: (input, init) => {
            usedHookVersions.add(version);
            return fetch(input, init);
          },
        };
      },
    });
    await adapter.start();
    await adapter.refresh("work");
    const api = makeToolApi({ id: "local", cwd: dir });
    const tool = () => findTool(adapter.extension, "mcp__work__whoami");
    expect((await tool().execute({}, api, {})).structuredOutput).toEqual({
      label: "evicted",
      account: "none",
    });
    expect(hookVersion).toBeGreaterThan(0);
    const initialHookVersion = hookVersion;
    const gracefulShutdown = vi.spyOn(McpLifecycleManager.prototype, "gracefulShutdown");
    const closeAll = vi.spyOn(McpServerManager.prototype, "closeAll");
    const startHealthChecks = vi.spyOn(McpLifecycleManager.prototype, "startHealthChecks");
    gracefulShutdown.mockClear();
    closeAll.mockClear();
    startHealthChecks.mockClear();
    config.settings.outputGuard.maxBytes = 120;
    usedHookVersions.clear();
    fail = true;

    await expect(adapter.reconcile()).rejects.toBe(hookError);
    expect(gracefulShutdown).toHaveBeenCalledTimes(1);
    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(usedHookVersions.size).toBe(0);
    fail = false;
    await adapter.refresh("work");
    expect(hookVersion).toBeGreaterThan(initialHookVersion);
    expect(startHealthChecks).toHaveBeenCalledTimes(2);
    const result = await tool().execute({ pad: 400 }, api, {});
    expect(result.isError).not.toBe(true);
    expect(asObjectRecord(result.details)?.["resultRef"]).toBeTypeOf("string");
    expect([...usedHookVersions].every((version) => version > initialHookVersion)).toBe(true);
  });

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

  it("aborts a pending handshake and queues refresh across reconcile teardown", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let oldRequests = 0;
    const old = await startHttpMcpServer({
      serverLabel: "old",
      onInitialize: () => {
        oldRequests++;
        started.resolve(undefined);
        return release.promise;
      },
    });
    const next = await startHttpMcpServer({ serverLabel: "new" });
    const shared = { url: old.url, auth: false as const, lifecycle: "lazy" as const };
    const adapter = trackAdapter({ config: { mcpServers: { shared } } });
    const connect = vi.spyOn(adapter.manager, "connect");
    const closing = Promise.withResolvers<undefined>();
    const drain = Promise.withResolvers<undefined>();
    const close = adapter.manager.close.bind(adapter.manager);
    vi.spyOn(adapter.manager, "close").mockImplementationOnce(async (name) => {
      await close(name);
      closing.resolve(undefined);
      await drain.promise;
    });
    const pending = adapter.refresh("shared");
    await started.promise;
    shared.url = next.url;
    const commit = adapter.reconcile();
    await closing.promise;
    const aborted = connect.mock.calls[0]?.[2]?.aborted;
    release.resolve(undefined);
    const queued = adapter.refresh("shared");
    await setImmediate();
    const callsDuringDrain = connect.mock.calls.length;
    drain.resolve(undefined);
    await Promise.all([pending, commit, queued]);
    expect(aborted).toBe(true);
    expect(callsDuringDrain).toBe(1);
    expect(oldRequests).toBe(1);
    const tool = findTool(adapter.extension, "mcp__shared__whoami");
    expect((await tool.execute({}, makeToolApi(), {})).structuredOutput).toMatchObject({
      label: "new",
    });
  });

  it("reconciles a change to only a native portless OAuth callback URL", async () => {
    const home = await makeTempDir("durable-native-oauth-home-");
    const dir = await makeTempDir("durable-native-oauth-");
    await mkdir(join(dir, ".pi"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    const writeNative = (callbackPath: string) =>
      writeFile(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            work: {
              url: "https://mcp.example/mcp",
              oauth: { callbackUrl: `http://127.0.0.1${callbackPath}` },
            },
          },
        }),
      );
    await writeNative("/old");
    const adapter = trackAdapter({
      cwd: dir,
      projectTrusted: true,
      includeNativePi: true,
    });
    await adapter.start();
    expect(adapter.status().servers.map(({ name }) => name)).toEqual(["work"]);
    const generation = adapter.generation;
    const close = vi.spyOn(adapter.manager, "close");
    await writeNative("/new");
    await adapter.reconcile();
    expect(adapter.generation).toBe(generation + 1);
    expect(close).toHaveBeenCalledWith("work");
  });

  it("compares native OAuth callback identity for reconcile and base-local reuse", async () => {
    const home = await makeTempDir("durable-native-oauth-home-");
    const oldDir = await makeTempDir("durable-native-old-");
    const newDir = await makeTempDir("durable-native-new-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    await mkdir(join(oldDir, ".pi"), { recursive: true });
    await mkdir(join(newDir, ".pi"), { recursive: true });
    const write = (dir: string, callbackPath: string) =>
      writeFile(
        join(dir, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            work: {
              url: "https://mcp.example/mcp",
              oauth: { callbackUrl: `http://127.0.0.1${callbackPath}` },
            },
          },
        }),
      );
    await write(oldDir, "/old");
    await write(newDir, "/new");
    const oldConfig = loadMcpConfig(undefined, oldDir, { includeNativePi: true });
    const newConfig = loadMcpConfig(undefined, newDir, { includeNativePi: true });
    const oldDef = oldConfig.mcpServers["work"];
    const newDef = newConfig.mcpServers["work"];
    assert(oldDef !== undefined);
    assert(newDef !== undefined);
    expect(oldDef).toEqual(newDef);
    expect(shouldCloseOnReconcile(oldDef, newDef, false, () => false)).toBe(true);
    expect(
      isReusableBaseLocalServer({
        serverName: "work",
        baseServers: oldConfig.mcpServers,
        definition: newDef,
        hasTransportHooks: false,
        isRemote: false,
        isCwdSensitive: () => false,
      }),
    ).toBe(false);
  });

  it("drains a scoped pool when only its native OAuth callback URL changes", async () => {
    const home = await makeTempDir("durable-scoped-oauth-home-");
    const dirA = await makeTempDir("durable-scoped-oauth-a-");
    const dirB = await makeTempDir("durable-scoped-oauth-b-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    await mkdir(join(dirB, ".pi", "fitch-mcp-adapter"), { recursive: true });
    const writeNative = (callbackPath: string) =>
      writeFile(
        join(dirB, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            work: {
              url: "https://mcp.example/mcp",
              oauth: { callbackUrl: `http://127.0.0.1${callbackPath}` },
            },
          },
        }),
      );
    await writeNative("/old");
    await writeFile(
      join(dirB, ".pi", "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({ mcpServers: { work: { exposeResources: false } } }),
    );
    const adapter = trackAdapter({
      cwd: dirA,
      projectTrusted: true,
      includeNativePi: true,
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
    const closeAll = vi.spyOn(McpServerManager.prototype, "closeAll");
    closeAll.mockClear();
    await writeNative("/new");
    await adapter.reconcile({ cwd: dirB });
    expect(closeAll).toHaveBeenCalledTimes(1);
  });

  it.each(["load", "teardown"])(
    "honors cancellation until destructive teardown begins: abort during %s",
    async (stage) => {
      const abort = new AbortController();
      const { url } = await startHttpMcpServer({ serverLabel: "after" });
      let changing = false;
      const next = { url, lifecycle: "eager" as const, auth: false as const };
      const publish = vi.fn<() => void>();
      const adapter = trackAdapter({
        config: { mcpServers: { old: { url, lifecycle: "lazy" }, next } },
        onExtensionChange: publish,
        shouldManageServer: (name) => {
          if (stage === "load" && changing) {
            abort.abort(new Error("cancelled"));
          }
          return changing ? name === "next" : name === "old";
        },
      });
      await adapter.start();
      const close = adapter.manager.close.bind(adapter.manager);
      vi.spyOn(adapter.manager, "close").mockImplementationOnce(async (name) => {
        await close(name);
        abort.abort(new Error("cancelled"));
      });
      const gen = adapter.generation;
      changing = true;
      const options = { env, signal: abort.signal };
      const [result] = await Promise.allSettled([adapter.reconcile(options)]);
      expect(result.status).toBe(stage === "load" ? "rejected" : "fulfilled");
      expect(adapter.serverInfo("old")?.name).toBe(stage === "load" ? "old" : undefined);
      expect(adapter.generation).toBe(stage === "load" ? gen : gen + 1);
      expect(publish.mock.calls.length > 0).toBe(stage === "teardown");
      expect(adapter.status().connectedCount).toBe(stage === "load" ? 0 : 1);
    },
  );

  it("retries remote keep-alives only through the owning server hook after a status listing", async () => {
    const { url } = await startHttpMcpServer({ serverLabel: "machine" });
    const nativeFetch = globalThis.fetch;
    const local = vi.spyOn(globalThis, "fetch");
    let offline = true;
    const routes = new Set<string>();
    const server = (name: string) => ({
      url: `${url}/${name}`,
      lifecycle: "keep-alive" as const,
      auth: false as const,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const adapter = trackAdapter({
      env,
      config: { mcpServers: { one: server("one"), two: server("two") } },
      resolveTransportHooks: ({ serverName }) => ({
        fetch: (input, init) => {
          routes.add(
            `${serverName}:${new URL(input instanceof Request ? input.url : input).pathname}`,
          );
          return offline
            ? Promise.resolve(new Response(null, { status: 503 }))
            : nativeFetch(input, init);
        },
      }),
    });
    await adapter.start();
    const resolveScope = vi.spyOn(DurableScopedPoolStore.prototype, "resolveScope");
    const status = await findTool(adapter.extension, "mcp").execute(
      { action: "status" },
      makeToolApi(env),
      {},
    );
    expect(resolveScope).toHaveBeenCalledOnce();
    for (const name of ["one", "two"]) {
      const error = adapter.serverInfo(name)?.error;
      assert.isDefined(error);
      expect(textOf(status)).toContain(`${name}: failed (0 tools) — ${error}`);
    }
    expect(adapter.status().connectedCount).toBe(0);
    offline = false;
    routes.clear();
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(() => expect(adapter.status().connectedCount).toBe(2));
    await adapter.close();
    expect(local).not.toHaveBeenCalled();
    expect(routes).toEqual(new Set(["one:/mcp/one", "two:/mcp/two"]));
  });

  it("keeps a browser callback alive while an unrelated server changes", async () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", await makeTempDir("durable-browser-"));
    const wire = new OAuthRecoveryHttp("legacy");
    await wire.listen();
    onTestFinished(() => wire.close());
    const waiting = Promise.withResolvers<undefined>();
    const callback = Promise.withResolvers<DurableOAuthReturnResult>();
    const other = { url: `${wire.origin}/other` };
    const adapter = trackAdapter({
      env,
      config: { mcpServers: { auth: { url: `${wire.origin}/mcp` }, other } },
      resolveTransportHooks: () => ({ fetch }),
      oauthCallbackHandler: {
        register: async () => ({
          redirectUrl: `${wire.origin}/callback`,
          waitForCallback: () => {
            waiting.resolve(undefined);
            return callback.promise;
          },
          dispose: vi.fn<() => void>(),
        }),
      },
    });
    const run = (action: string) =>
      findTool(adapter.extension, "mcp").execute(
        { action, server: "auth", args: { waitForCallback: true } },
        makeToolApi(env),
        {},
      );
    const start = await run("auth-start");
    expect(start.isError, textOf(start)).not.toBe(true);
    const completion = Promise.allSettled([run("auth-complete")]);
    await waiting.promise;
    other.url = `${wire.origin}/new`;
    await adapter.reconcile();
    const browser = await fetch(String(asObjectRecord(start.details)?.["authorizationUrl"]), {
      redirect: "manual",
    });
    callback.resolve(
      Object.fromEntries(new URL(browser.headers.get("location") ?? "").searchParams),
    );
    expect(await completion).toMatchObject([
      { status: "fulfilled", value: { details: { status: "authenticated" } } },
    ]);
    expect(wire.exchanges).toHaveLength(1);
  });

  it.each(["complete", "remove", "replace"])(
    "keeps OAuth scoped after status: %s",
    async (mode) => {
      vi.stubEnv("PI_CODING_AGENT_DIR", await makeTempDir("durable-oauth-"));
      const wire = new OAuthRecoveryHttp("legacy");
      await wire.listen();
      try {
        const routes: string[] = [];
        const config: { mcpServers: Record<string, { url: string }> } = {
          mcpServers: { auth: { url: `${wire.origin}/mcp` } },
        };
        const remote = mode === "complete";
        const adapter = trackAdapter({
          config,
          ...(remote
            ? {
                env,
                resolveTransportHooks: ({ env: machine }) => ({
                  fetch: (input, init) => {
                    const path = new URL(input instanceof Request ? input.url : input).pathname;
                    routes.push(machine === env ? path : `fresh:${path}`);
                    return fetch(input, init);
                  },
                }),
              }
            : {}),
        });
        const run = (action: string, redirectUrl?: string, machine = env) =>
          findTool(adapter.extension, "mcp").execute(
            { action, server: "auth", redirectUrl },
            makeToolApi(remote ? machine : undefined),
            {},
          );
        const started = await run("auth-start");
        expect(started.isError, textOf(started)).not.toBe(true);
        const browser = await fetch(String(asObjectRecord(started.details)?.["authorizationUrl"]), {
          redirect: "manual",
        });
        const redirect = browser.headers.get("location") ?? "";
        expect(redirect).not.toBe("");
        await run("status");
        if (remote) {
          await adapter.reconcile();
          config.mcpServers["other"] = { url: `${wire.origin}/other` };
        } else {
          config.mcpServers = mode === "remove" ? {} : { auth: { url: `${wire.origin}/new` } };
        }
        await adapter.reconcile();
        const result = await run("auth-complete", redirect, { ...env });
        expect(result.isError ?? false, textOf(result)).toBe(!remote);
        expect(wire.exchanges).toHaveLength(remote ? 1 : 0);
        expect(routes.includes("/register")).toBe(remote);
        expect(routes.includes("fresh:/token")).toBe(remote);
        expect(routes.some((path) => path.startsWith("/.well-known/"))).toBe(remote);
      } finally {
        await wire.close();
      }
    },
  );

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
    const abortOnBroken = { controller: undefined as AbortController | undefined };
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
          abortOnBroken.controller?.abort(new Error("cancelled"));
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
    abortOnBroken.controller = controller;
    await expect(
      gateway.execute({ action: "describe", tool: "healthy" }, makeToolApi(), {
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow(/abort|cancel/i);
    abortOnBroken.controller = undefined;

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
          expect(tool.name).toBe(`${tool.namespace?.name ?? ""}__whoami`);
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

  it("bulk refresh reconnects scoped lazy servers that are already live", async () => {
    let count = 0;
    const { url } = await startHttpMcpServer({
      serverLabel: "lazy",
      onHeader: (_, method) => {
        if (method === "tools/list") {
          count++;
        }
      },
    });
    const adapter = trackAdapter({
      env,
      config: { mcpServers: { lazy: { url, lifecycle: "lazy", auth: false } } },
      resolveTransportHooks: () => ({ fetch }),
    });
    await adapter.refresh("lazy");
    expect(count).toBe(1);
    await adapter.refresh();
    expect(count).toBe(2);
  });

  it("reconnects a lazy-keep-alive stdio server after discovery connects it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const dir = await makeTempDir("durable-lazy-keepalive-");
    const adapter = trackAdapter({
      cwd: dir,
      config: {
        mcpServers: {
          srv: {
            command: process.execPath,
            args: [OUTPUT_SCHEMA_SERVER],
            lifecycle: "lazy-keep-alive",
          },
        },
      },
    });
    await adapter.start();
    const api = makeToolApi({ id: "local", cwd: dir });
    const described = await findTool(adapter.extension, "mcp").execute(
      { action: "describe", tool: "draft2020-valid" },
      api,
      {},
    );
    expect(described.isError).not.toBe(true);
    const first = adapter.manager.getConnection("srv");
    assert.ok(first, "expected discovery connection");
    assert.ok(first.transport instanceof StdioClientTransport, "expected a stdio server");
    const pid = first.transport.pid;
    assert.ok(pid !== null, "expected a spawned server process");

    process.kill(pid, "SIGTERM");
    await vi.waitFor(() => expect(first.status).toBe("closed"), { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(
      () => {
        const current = adapter.manager.getConnection("srv");
        expect(current?.status).toBe("connected");
        expect(current).not.toBe(first);
      },
      { timeout: 5000 },
    );
  });

  it.each(["https://${DURABLE_MISSING}/mcp", "bad url"])(
    "reports status without an auth target for %s",
    (url) => {
      vi.stubEnv("DURABLE_MISSING", undefined);
      const adapter = trackAdapter({ config: { mcpServers: { bad: { url } } } });
      expect(adapter.serverInfo("bad")).toEqual({ name: "bad", supportsAuth: false });
    },
  );
});
