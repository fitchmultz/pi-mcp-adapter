import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionContext, ExtensionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { RESOLVE_EXECUTION_CWD_EVENT } from "../../host-contract.ts";
import { runLiveSessionReconcile } from "../../host-live-toggle.ts";
import { PrintDeferredController } from "../../host-print-bootstrap.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { HostReconcileCoordinator, HostSession } from "../../host-session.ts";
import type { McpAdapterOptions } from "../../host-types.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { createMcpRuntimeOwner } from "../../runtime-owner.ts";
import type { McpConfig } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

async function openHost(options: McpAdapterOptions = { config: { mcpServers: {} } }) {
  const host = await createTestExtensionContext("builtin");
  const runtime = new McpHostRuntime(host.api, options);
  runtime.install();
  const callbacks = (type: ExtensionEvent["type"]) =>
    host.resourceLoader.getExtensions().extensions.flatMap((ext) => ext.handlers.get(type) ?? []);
  const emit = (event: ExtensionEvent, ctx = host.context) =>
    requireValue(callbacks(event.type)[0])(event, ctx);
  const start = (ctx = host.context) => emit({ type: "session_start", reason: "startup" }, ctx);
  const tree = (ctx: ExtensionContext) =>
    emit({ type: "session_tree", newLeafId: null, oldLeafId: null }, ctx);
  onTestFinished(async () => {
    try {
      await emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      await host.dispose();
    }
  });
  return { ...host, runtime, emit, callbacks, start, tree };
}

it("does not let an obsolete reconcile clear the current session's retry or refresh its surface", async () => {
  const coordinator = new HostReconcileCoordinator();
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const refresh = vi.fn<() => void>();
  let current = true;
  const stale = coordinator.execute(
    async (hooks) => {
      entered.resolve(undefined);
      await release.promise;
      hooks.onSurfaceChanged();
    },
    refresh,
    () => current,
  );
  await entered.promise;
  current = false;
  const retryError = new Error("replacement needs retry");
  await expect(
    coordinator.execute(
      () => Promise.reject(retryError),
      refresh,
      () => true,
    ),
  ).rejects.toBe(retryError);
  release.resolve(undefined);
  await stale;
  expect(coordinator.retryPending).toBe(true);
  expect(refresh).not.toHaveBeenCalled();
});

it("ignores stale onReconcileInterrupted callbacks after a session ceases to be current", async () => {
  const coordinator = new HostReconcileCoordinator();
  let current = true;
  await coordinator.execute(
    async (hooks) => {
      current = false;
      hooks.onReconcileInterrupted("stale-server", true);
    },
    () => undefined,
    () => current,
  );

  let observed = new Map<string, boolean>();
  await coordinator.execute(
    async (hooks) => {
      observed = new Map(hooks.interruptedServers);
    },
    () => undefined,
    () => true,
  );
  expect(observed.size).toBe(0);
});

it("does not commit replaced config when Pi switches the session at the apply boundary", async () => {
  const host = await createTestExtensionContext();
  const session = new HostSession();
  const reconcile = new HostReconcileCoordinator();
  const owner = createMcpRuntimeOwner();
  const replacement = createMcpRuntimeOwner();
  const config: McpConfig = { mcpServers: { demo: { url: "https://example.test/mcp" } } };
  const state = createTestState({ owner, config, configPath: "original" });
  session.begin(owner);
  session.ready(state);
  const commit = vi.fn<() => void>();
  const refreshSurface = vi.fn<() => void>();
  const close = vi.spyOn(state.manager, "close");
  try {
    await runLiveSessionReconcile({
      pi: host.api,
      ctx: {
        ...host.context,
        isProjectTrusted: () => {
          if (close.mock.calls.length > 0) {
            session.begin(replacement);
          }
          return true;
        },
      },
      cwdChanged: true,
      options: { config: { mcpServers: {} } },
      sessionConfig: { mcpServers: {} },
      session,
      reconcile,
      envRaw: undefined,
      envDirectToolOverride: undefined,
      getSnapshot: () => ({
        config,
        configPath: "original",
        runtimeCwd: host.context.cwd,
        runtimeCacheEnabled: false,
        directToolsFrozen: false,
      }),
      refreshSurface,
      commit,
    });
    expect(session.currentOwner).toBe(replacement);
    expect(state.configPath).toBe("original");
    expect(commit).not.toHaveBeenCalled();
    expect(refreshSurface).not.toHaveBeenCalled();
  } finally {
    await Promise.all([owner.stop(), replacement.stop(), host.dispose()]);
  }
});

it("shares a print controller for overlapping starts and only attempts the current start", async () => {
  const host = await openHost();
  const tryStart = vi.spyOn(PrintDeferredController.prototype, "tryStart");
  const ctx = { ...host.context, mode: "print" as const };
  await Promise.all([host.start(ctx), host.start(ctx)]);
  expect(host.callbacks("input")).toHaveLength(1);
  expect(tryStart).toHaveBeenCalledOnce();
});

it("keeps awaiting the replacement bootstrap when an earlier print start returns late", async () => {
  const host = await openHost();
  const delayed = Promise.withResolvers<undefined>();
  const attemptingPrint = Promise.withResolvers<undefined>();
  const old = vi
    .spyOn(PrintDeferredController.prototype, "tryStart")
    .mockImplementationOnce(async () => {
      attemptingPrint.resolve(undefined);
      await delayed.promise;
      return { config: { mcpServers: {} }, configPath: undefined };
    });
  const first = host.start({ ...host.context, mode: "print" });
  await attemptingPrint.promise;
  const second = host.start();
  delayed.resolve(undefined);
  await first;
  await expect(host.runtime.getToolState()).resolves.toHaveProperty("config", { mcpServers: {} });
  await second;
  expect(old).toHaveBeenCalledOnce();
});

it("resolves the execution cwd once per deferred print prompt", async () => {
  const host = await openHost();
  await host.start({ ...host.context, mode: "print" });
  const resolveCwd = vi.fn<(payload: unknown) => void>();
  host.api.events.on(RESOLVE_EXECUTION_CWD_EVENT, resolveCwd);
  await host.runner.emitBeforeAgentStart(
    { messageType: "user", prompt: "hello" },
    { cwd: host.context.cwd },
  );
  expect(resolveCwd).toHaveBeenCalledOnce();
});

it("does not apply a toggle queued for the previous session to its replacement", async () => {
  const host = await openHost({});
  const { cwd } = host.context;
  const previousCwd = join(cwd, "previous");
  const replacementCwd = join(cwd, "replacement");
  const server = { url: "https://example.test/mcp" };
  for (const path of [previousCwd, replacementCwd]) {
    await mkdir(path);
    await writeFile(join(path, ".mcp.json"), JSON.stringify({ mcpServers: { demo: server } }));
  }
  const previous = { ...host.context, cwd: previousCwd, isProjectTrusted: () => true };
  const replacement = { ...previous, cwd: replacementCwd };
  await host.start(previous);
  await host.runtime.getToolState();
  await writeFile(
    join(previousCwd, ".mcp.json"),
    JSON.stringify({ mcpServers: { demo: { ...server, disabled: true } } }),
  );

  const release = Promise.withResolvers<undefined>();
  const queued = Promise.withResolvers<undefined>();
  vi.spyOn(HostReconcileCoordinator.prototype, "enqueue").mockImplementationOnce(async function (
    this: HostReconcileCoordinator,
    task,
  ) {
    const blocked = this.enqueue(() => release.promise);
    const result = this.enqueue(task);
    queued.resolve(undefined);
    await Promise.all([blocked, result]);
  });
  const toggle = host.runtime.setServerDisabled("demo", true, previous);
  await queued.promise;
  try {
    await host.start(replacement);
    await host.runtime.getToolState();
  } finally {
    release.resolve(undefined);
  }
  await expect(toggle).resolves.toEqual({ applied: false });
  expect(host.runtime.config.mcpServers["demo"]?.disabled).not.toBe(true);
});

it.each([false, true])(
  "always shuts down when the reload context throws (cleanup fails: %s)",
  async (cleanupFails) => {
    const host = await openHost();
    await host.start();
    const state = requireValue(
      await host.runtime.ensureCommandState(host.runtime.owner, host.context),
    );
    const managerError = new Error("session manager is unavailable during shutdown");
    const cleanupError = new Error("owner cleanup failed");
    const cleanup = vi.fn<() => void>(() => {
      if (cleanupFails) {
        throw cleanupError;
      }
    });
    state.owner.addCleanup(cleanup);
    const ctx = {
      ...host.context,
      get sessionManager(): ExtensionContext["sessionManager"] {
        throw managerError;
      },
    };
    const shutdown = host.emit({ type: "session_shutdown", reason: "reload" }, ctx);
    const nestedCleanup: unknown = expect.objectContaining({
      message: "MCP session shutdown persistence/cleanup failed",
    });
    const aggregate: unknown = expect.objectContaining({ errors: [managerError, nestedCleanup] });
    await expect(shutdown).rejects.toEqual(cleanupFails ? aggregate : managerError);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(state.owner.isActive()).toBe(false);
  },
);

it("retains a verified startup cache when the disk cache disappears", async () => {
  const host = await createTestExtensionContext();
  onTestFinished(host.dispose);
  const owner = createMcpRuntimeOwner();
  const session = new HostSession();
  const demo = { url: "https://example.test/mcp" };
  const config: McpConfig = { mcpServers: { demo } };
  const cachePath = getMetadataCachePath();
  saveMetadataCache({
    version: 2,
    servers: {
      demo: { configHash: computeServerHash(demo), cachedAt: Date.now(), resources: [], tools: [] },
    },
  });
  const cache = requireValue(loadMetadataCache(true, config));
  session.begin(owner);
  session.defer(() => undefined, cache, true);
  await rm(cachePath);
  try {
    expect(loadMetadataCache(true, config)).toBeNull();
    expect(session.surfaceCache(config, true)).toEqual(cache);
  } finally {
    await owner.stop();
  }
});

it("rechecks the target branch after refreshing a deferred print context", async () => {
  const host = await openHost();
  const ctx = { ...host.context, mode: "print" as const };
  await host.start(ctx);
  expect(host.runtime.owner).toBeNull();
  const to = join(ctx.cwd, "branch");
  await mkdir(to);
  let pending: string[] = [];
  const branch = { ...ctx, cwd: to, getPendingTools: () => pending };
  const switching = host.tree(branch);
  pending = ["pending_mcp_tool"];
  await switching;
  expect(host.runtime.owner?.isActive()).toBe(true);
});

it("restores the target branch after waiting for already-running print hydration", async () => {
  const host = await openHost();
  const ctx = { ...host.context, mode: "print" as const };
  await host.start(ctx);
  const getToolState = host.runtime.getToolState();
  const to = join(ctx.cwd, "branch");
  const getPendingTools = vi.fn<() => string[]>(() => []);
  const branch = { ...ctx, cwd: to, getPendingTools };
  const switching = host.tree(branch);
  await Promise.all([switching, getToolState]);
  expect(getPendingTools).toHaveBeenCalledOnce();
});

it("does not re-adopt a newer disk revision after an older overlapping adoption finishes", async () => {
  const host = await openHost();
  await host.start();
  const state = requireValue(
    await host.runtime.ensureCommandState(host.runtime.owner, host.context),
  );
  const cachePath = getMetadataCachePath(state.agentDir);
  const adopted = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const adoption = vi
    .spyOn(HostSession.prototype, "adoptDiskCatalog")
    .mockImplementationOnce(async function (this: HostSession, config) {
      const result = await this.adoptDiskCatalog(config);
      adopted.resolve(undefined);
      await release.promise;
      return result;
    });
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(cachePath, '{"version":2,"servers":{}}');
  const first = host.runtime.getToolState();
  await adopted.promise;
  try {
    await writeFile(cachePath, '{"version":2,"servers":{}}\n');
    await host.runtime.getToolState();
  } finally {
    release.resolve(undefined);
  }
  await first;
  await host.runtime.getToolState();
  expect(adoption).toHaveBeenCalledTimes(3);
});
