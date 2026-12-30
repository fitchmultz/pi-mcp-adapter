import { expect, it, vi } from "vitest";
import { RESOLVE_EXECUTION_CWD_EVENT, type McpAdapterHost } from "../../host-contract.ts";
import { executeGateway } from "../../host-gateway.ts";
import type { McpRuntimeOwner } from "../../runtime-owner.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";

type ToolStateResult = Awaited<ReturnType<McpAdapterHost["getToolState"]>>;

const INIT_FAILURE: ToolStateResult = {
  content: [{ type: "text", text: "MCP initialization failed: init boom" }],
  details: { error: "init_failed", message: "init boom" },
  isError: true,
};

function testOwner() {
  let active = true;
  const controller = new AbortController();
  const owner: McpRuntimeOwner = {
    signal: controller.signal,
    isActive: () => active,
    addCleanup: () => undefined,
    track: () => undefined,
    stop: async (reason?: string) => {
      if (!active) {
        return;
      }
      active = false;
      controller.abort(new Error(reason ?? "MCP runtime stopped"));
    },
    throwIfInactive: () => {
      if (!active) {
        controller.signal.throwIfAborted();
      }
    },
    runCallback: async <T>(_kind: "beforeExecute" | "onToolCall", run: () => Promise<T>) => run(),
  };
  return {
    owner,
    fail(reason: string) {
      active = false;
      controller.abort(new Error(reason));
    },
  };
}

function initFailureHost(
  owner: McpRuntimeOwner,
  overrides: Partial<McpAdapterHost> = {},
): McpAdapterHost {
  return {
    state: null,
    owner,
    initPromise: null,
    config: { mcpServers: {} },
    configPath: undefined,
    programmaticConfig: true,
    directToolsFrozen: false,
    syncToolSurface: () => undefined,
    applyDirectToolConfigChanges: () => undefined,
    setServerDisabled: async () => ({ applied: false }),
    syncWorkingDirectory: async (ctx) => ctx,
    ensureCommandState: async () => null,
    getToolState: async () => INIT_FAILURE,
    ...overrides,
  };
}

function invokeGateway(
  host: Awaited<ReturnType<typeof createTestExtensionContext>>,
  adapterHost: McpAdapterHost,
  options: Parameters<typeof executeGateway>[2],
  signal?: AbortSignal,
) {
  return executeGateway(host.api, adapterHost, options, [
    "init-failure",
    { action: "status" },
    signal,
    undefined,
    host.runner.createToolContext("init-failure", signal),
  ]);
}

it.each(["beforeExecute", "syncWorkingDirectory"] as const)(
  "returns the stored initialization failure when initialization fails during %s",
  async (stage) => {
    const host = await createTestExtensionContext();
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const test = testOwner();
    const beforeExecute = async () => {
      started.resolve(undefined);
      await gate.promise;
    };
    const adapterHost = initFailureHost(test.owner, {
      syncWorkingDirectory:
        stage === "syncWorkingDirectory"
          ? async () => {
              started.resolve(undefined);
              await gate.promise;
              return host.context;
            }
          : async () => host.context,
    });
    try {
      const call = invokeGateway(
        host,
        adapterHost,
        stage === "beforeExecute" ? { beforeExecute } : {},
      );
      await started.promise;
      test.fail("MCP initialization failed");
      const result = await call;
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ error: "init_failed", message: "init boom" });
    } finally {
      gate.resolve(undefined);
      await host.dispose();
    }
  },
);

it("returns the stored initialization failure when initialization fails while waiting for state", async () => {
  const host = await createTestExtensionContext();
  const started = Promise.withResolvers<undefined>();
  const test = testOwner();
  let failed = false;
  const getToolState = vi.fn<(signal?: AbortSignal) => Promise<ToolStateResult>>(
    (signal?: AbortSignal) => {
      if (failed) {
        return Promise.resolve(INIT_FAILURE);
      }
      started.resolve(undefined);
      return new Promise<ToolStateResult>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("MCP initialization failed")), {
          once: true,
        });
      });
    },
  );
  const adapterHost = initFailureHost(test.owner, {
    syncWorkingDirectory: async () => host.context,
    getToolState,
  });
  try {
    const call = invokeGateway(host, adapterHost, {});
    await started.promise;
    failed = true;
    test.fail("MCP initialization failed");
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ error: "init_failed", message: "init boom" });
  } finally {
    await host.dispose();
  }
});

it("rethrows caller aborts while beforeExecute is pending", async () => {
  const host = await createTestExtensionContext();
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const test = testOwner();
  const caller = new AbortController();
  const beforeExecute = async () => {
    started.resolve(undefined);
    await gate.promise;
  };
  const adapterHost = initFailureHost(test.owner, {
    syncWorkingDirectory: async () => host.context,
  });
  try {
    const call = invokeGateway(host, adapterHost, { beforeExecute }, caller.signal);
    await started.promise;
    caller.abort(new Error("caller cancelled"));
    await expect(call).rejects.toThrow("caller cancelled");
  } finally {
    gate.resolve(undefined);
    await host.dispose();
  }
});

it.each(["before entry", "during cwd resolution"])(
  "does not invoke beforeExecute when cancelled %s",
  async (when) => {
    const host = await createTestExtensionContext();
    const caller = new AbortController();
    const failure = new Error("caller cancelled");
    const resolveCwd = vi.fn<() => void>(() => caller.abort(failure));
    host.api.events.on(RESOLVE_EXECUTION_CWD_EVENT, resolveCwd);
    const beforeExecute =
      vi.fn<NonNullable<Parameters<typeof executeGateway>[2]["beforeExecute"]>>();
    if (when === "before entry") {
      caller.abort(failure);
    }
    try {
      await expect(
        invokeGateway(host, initFailureHost(testOwner().owner), { beforeExecute }, caller.signal),
      ).rejects.toBe(failure);
      expect(resolveCwd).toHaveBeenCalledTimes(when === "before entry" ? 0 : 1);
      expect(beforeExecute.mock.calls).toHaveLength(0);
    } finally {
      await host.dispose();
    }
  },
);
