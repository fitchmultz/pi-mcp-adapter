import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import type { DurableExtension } from "../../durable.ts";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { asObjectRecord } from "../../mcp-output-values.ts";
import {
  OUTPUT_SCHEMA_SERVER,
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

const env = { id: "ssh:machine", cwd: "/workspace" };

describe("Durable connection lifecycle", () => {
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

  it("keeps healthy connections usable when refreshing retained hooks fails", async () => {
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
    config.settings.outputGuard.maxBytes = 120;
    usedHookVersions.clear();
    failBad = true;

    await expect(adapter.reconcile()).rejects.toBe(hookError);
    const gateway = findTool(adapter.extension, "mcp");
    const result = await gateway.execute(
      { action: "call", server: "good", tool: "whoami", args: {} },
      makeToolApi({ id: "local", cwd: dir }),
      {},
    );
    expect(result.structuredOutput).toMatchObject({ label: "resume" });
    failBad = false;
    await adapter.refresh("bad");
    expect(adapter.status().servers.find((server) => server.name === "bad")?.status).toBe(
      "connected",
    );
    expect([...usedHookVersions]).toEqual([2]);
  });

  it("reconnects with new output settings after a scoped hook refresh fails", async () => {
    const initialize = vi.fn<() => Promise<void>>(async () => {});
    const { url } = await startHttpMcpServer({
      serverLabel: "recovered",
      onInitialize: initialize,
    });
    const cwd = await makeTempDir("durable-hook-refresh-");
    const hookError = new Error("revised hook unavailable");
    let fail = false;
    const settings = { outputGuard: { maxBytes: 4096 } };
    const adapter = trackAdapter({
      cwd,
      config: { settings, mcpServers: { work: { url, auth: false, lifecycle: "lazy" } } },
      resolveTransportHooks: () => {
        if (fail) {
          throw hookError;
        }
        return { fetch };
      },
    });
    const api = makeToolApi({ id: "local", cwd });
    const call = () =>
      findTool(adapter.extension, "mcp").execute(
        { action: "call", server: "work", tool: "whoami", args: { pad: 400 } },
        api,
        {},
      );
    await adapter.start();
    await adapter.refresh("work");
    expect(textOf(await call())).toContain("x".repeat(400));
    expect(initialize).toHaveBeenCalledOnce();

    settings.outputGuard.maxBytes = 120;
    fail = true;
    await expect(adapter.reconcile()).rejects.toBe(hookError);
    fail = false;
    await adapter.refresh("work");
    const result = await call();
    expect(result.structuredOutput).toMatchObject({ label: "recovered" });
    expect(asObjectRecord(result.details)?.["resultRef"]).toBeTypeOf("string");
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it("aborts a pending handshake and queues refresh across reconcile teardown", async () => {
    const started = Promise.withResolvers<undefined>();
    const disconnected = Promise.withResolvers<undefined>();
    let oldRequests = 0;
    const old = await startHttpMcpServer({
      serverLabel: "old",
      onInitialize: (response) => {
        oldRequests++;
        response.once("close", () => disconnected.resolve(undefined));
        started.resolve(undefined);
        return disconnected.promise;
      },
    });
    const nextInitialize = vi.fn<() => Promise<void>>(async () => {});
    const next = await startHttpMcpServer({ serverLabel: "new", onInitialize: nextInitialize });
    const shared = { url: old.url, auth: false as const, lifecycle: "lazy" as const };
    const adapter = trackAdapter({ config: { mcpServers: { shared } } });
    const closing = Promise.withResolvers<undefined>();
    const drain = Promise.withResolvers<undefined>();
    onTestFinished(() => drain.resolve(undefined));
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
    await disconnected.promise;
    const queued = adapter.refresh("shared");
    await setImmediate();
    const initializedDuringDrain = nextInitialize.mock.calls.length;
    drain.resolve(undefined);
    await Promise.all([pending, commit, queued]);
    expect(initializedDuringDrain).toBe(0);
    expect(nextInitialize).toHaveBeenCalledOnce();
    expect(oldRequests).toBe(1);
    const tool = findTool(adapter.extension, "mcp__shared__whoami");
    expect((await tool.execute({}, makeToolApi(), {})).structuredOutput).toMatchObject({
      label: "new",
    });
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
      changing = true;
      const options = { env, signal: abort.signal };
      const [result] = await Promise.allSettled([adapter.reconcile(options)]);
      expect(result.status).toBe(stage === "load" ? "rejected" : "fulfilled");
      expect(adapter.serverInfo("old")?.name).toBe(stage === "load" ? "old" : undefined);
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
    const status = await findTool(adapter.extension, "mcp").execute(
      { action: "status" },
      makeToolApi(env),
      {},
    );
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

  it("propagates caller abort from refresh() instead of resolving silently", async () => {
    let holdInitialize = false;
    const started = Promise.withResolvers<undefined>();
    const disconnected = Promise.withResolvers<undefined>();
    const srv = await startHttpMcpServer({
      serverLabel: "slow-refresh",
      onInitialize: async (response) => {
        if (!holdInitialize) {
          return;
        }
        response.once("close", () => disconnected.resolve(undefined));
        started.resolve(undefined);
        await disconnected.promise;
      },
    });
    const adapter = trackAdapter({
      config: { mcpServers: { slow: { url: srv.url, auth: false, lifecycle: "eager" } } },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    holdInitialize = true;
    const controller = new AbortController();
    const reason = new Error("caller aborted refresh");
    const refreshPromise = adapter.refresh("slow", { abortSignal: controller.signal });
    await started.promise;
    controller.abort(reason);

    await expect(refreshPromise).rejects.toBe(reason);
    await disconnected.promise;
  });

  it("honors context.abortSignal in resolveListingScope when explicit signal is undefined (connectBootServers)", async () => {
    await isolateHome();
    const srv = await startHttpMcpServer({ serverLabel: "boot-abort" });
    const hooksBlocked = Promise.withResolvers<undefined>();
    const releaseHooks = Promise.withResolvers<undefined>();
    const files = new Map<string, string>([
      [
        "/srv/workspace/.mcp.json",
        JSON.stringify({
          mcpServers: { bootSrv: { url: srv.url, auth: false, lifecycle: "lazy" } },
        }),
      ],
    ]);
    const adapter = trackAdapter({
      env: makeRemoteEnv(files),
      projectTrusted: true,
      resolveTransportHooks: async () => {
        hooksBlocked.resolve(undefined);
        await releaseHooks.promise;
        return { fetch };
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    // Switch to eager server on reconcile so connectBootServers(gen, undefined, context) runs.
    files.set(
      "/srv/workspace/.mcp.json",
      JSON.stringify({
        mcpServers: { bootSrv: { url: srv.url, auth: false, lifecycle: "eager" } },
      }),
    );
    const ctxController = new AbortController();
    const reconcilePromise = adapter.reconcile({
      context: withAbortSignal(ctxController.signal, BACKGROUND_CONTEXT),
    });
    await hooksBlocked.promise;
    const abortReason = new Error("boot context aborted");
    ctxController.abort(abortReason);
    // connectBootServers must observe the abort promptly even while resolveTransportHooks is still blocked.
    await expect(reconcilePromise).resolves.toBeUndefined();
    expect(adapter.status().connectedCount).toBe(0);
    releaseHooks.resolve(undefined);
  });
});
