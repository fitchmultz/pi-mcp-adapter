import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { shutdownOAuth } from "../mcp-auth-flow.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { withSessionRecovery, type SessionRecoveryDeps } from "../session-recovery.ts";
import { createCrossAppHarness, type CrossAppStage } from "./oauth-cross-app-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<() => void>() }));
vi.mock("open", () => ({ default: browser.open }));

const harness = createCrossAppHarness(() => {
  browser.open();
});

afterEach(async () => {
  await harness.cleanup();
  browser.open.mockReset();
});

function trackNativeSends() {
  const spy = vi.spyOn(StreamableHTTPClientTransport.prototype, "send");
  const count = (): number =>
    spy.mock.settledResults.filter((result) => result.type === "incomplete").length;
  return {
    finish: async (): Promise<void> => {
      while (count() > 0) {
        await Promise.allSettled(
          spy.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
        );
      }
    },
    restore: (): void => {
      spy.mockRestore();
    },
    count,
  };
}

async function runCancelledToolCall(
  protocolVersion: "auto" | "legacy",
  mode: "abort" | "timeout",
  stage: CrossAppStage,
) {
  const sends = trackNativeSends();
  const f = await harness.fixture();
  f.definition.protocolVersion = protocolVersion;
  const connection = await f.connect();
  f.expire();
  const hold = f.hold(stage);
  const controller = new AbortController();
  try {
    const pending = connection.client
      .callTool(
        { name: "echo" },
        mode === "abort" ? { signal: controller.signal } : { timeout: 100 },
      )
      .catch((error: unknown) => error);
    await hold.started;
    const before = structuredClone(await f.stored());
    if (mode === "abort") {
      controller.abort();
    }
    const rejected = await pending;
    await Promise.race([
      hold.aborted,
      new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      }),
    ]);
    hold.release();
    await sends.finish();
    const outcome = {
      networkAborted: hold.wasAborted(),
      storageChanged: JSON.stringify(await f.stored()) !== JSON.stringify(before),
      tokenPosts: f.exchanges.length,
      pendingNativeSends: sends.count(),
    };
    return { f, connection, rejected, outcome };
  } finally {
    hold.release();
    await sends.finish();
    sends.restore();
  }
}

it.each(["idp-discovery", "idp-token", "mcp-token"] as const)(
  "actually aborts %s HTTP during explicit startAuth, not just its outward promise",
  async (stage) => {
    const f = await harness.fixture();
    const hold = f.hold(stage);
    const controller = new AbortController();
    const pending = f.start(controller.signal).catch((error: unknown) => error);
    await hold.started;
    const before = structuredClone(await f.stored());
    controller.abort();
    await hold.aborted;
    expect(await pending).toBeInstanceOf(Error);
    hold.release();
    expect(hold.wasAborted()).toBe(true);
    expect(await f.stored()).toEqual(before);
    expect(f.exchanges).toHaveLength(stage === "mcp-token" ? 1 : 0);
    expect(f.runtime.signal.aborted).toBe(false);
  },
);

it.each(["auto", "legacy"] as const)(
  "cancels actual %s IdP exchange on individual close while sibling runtime work survives",
  async (protocolVersion) => {
    const f = await harness.fixture();
    f.definition.protocolVersion = protocolVersion;
    const sibling = await harness.fixture();
    const connected = await f.manager.connect(sibling.name, sibling.definition);
    const hold = f.hold("idp-token");
    const sends = trackNativeSends();
    try {
      const pending = f.connect().catch((error: unknown) => error);
      await hold.started;
      const before = structuredClone(await f.stored());
      await f.manager.close(f.name);
      await hold.aborted;
      hold.release();
      await sends.finish();
      expect(await pending).toBeInstanceOf(Error);
      expect(sends.count()).toBe(0);
      expect(f.exchanges).toHaveLength(0);
      expect(await f.stored()).toEqual(before);
      sibling.expire();
      expect(await connected.client.callTool({ name: "echo" })).toMatchObject({
        content: [{ text: "enterprise tool" }],
      });
      expect(f.runtime.signal.aborted).toBe(false);
    } finally {
      hold.release();
      await sends.finish();
      sends.restore();
    }
  },
);

it.each(["idp-discovery", "idp-token", "mcp-token"] as const)(
  "cancels a modern tool's %s network work without stopping subsequent calls",
  async (stage) => {
    const { f, connection, rejected, outcome } = await runCancelledToolCall("auto", "abort", stage);
    expect(rejected).toBeInstanceOf(Error);
    expect(outcome).toEqual({
      networkAborted: true,
      storageChanged: false,
      tokenPosts: stage === "mcp-token" ? 2 : 1,
      pendingNativeSends: 0,
    });
    expect(f.runtime.signal.aborted).toBe(false);
    expect(await connection.client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "enterprise tool" }],
    });
  },
);

it.each([
  ["idp-discovery", "abort"],
  ["idp-token", "abort"],
  ["mcp-token", "abort"],
  ["idp-discovery", "timeout"],
  ["idp-token", "timeout"],
  ["mcp-token", "timeout"],
] as const)(
  "cancels established legacy %s work on native %s without late grants or writes",
  async (stage, mode) => {
    const { rejected, outcome } = await runCancelledToolCall("legacy", mode, stage);
    expect(rejected).toBeInstanceOf(Error);
    expect(outcome).toEqual({
      networkAborted: true,
      storageChanged: false,
      tokenPosts: stage === "mcp-token" ? 2 : 1,
      pendingNativeSends: 0,
    });
  },
);

it.each(["auto", "legacy"] as const)(
  "keeps an already-running %s same-provider sibling exchange alive when the other caller cancels",
  async (protocolVersion) => {
    const sends = trackNativeSends();
    const f = await harness.fixture();
    f.definition.protocolVersion = protocolVersion;
    const connection = await f.connect();
    f.expire();
    const hold = f.hold("idp-token");
    const controller = new AbortController();
    try {
      const first = connection.client
        .callTool({ name: "echo" }, { signal: controller.signal })
        .catch((error: unknown) => error);
      await hold.started;
      const second = connection.client.callTool({ name: "echo" });
      await vi.waitFor(() =>
        expect(f.idpRequests.filter((r) => r.form !== undefined)).toHaveLength(3),
      );
      expect(sends.count()).toBe(2);
      controller.abort();
      expect(await first).toBeInstanceOf(Error);
      await Promise.race([
        hold.aborted,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 100);
        }),
      ]);
      expect(sends.count()).toBeGreaterThan(0);
      hold.release();
      await sends.finish();
      expect(await second).toMatchObject({ content: [{ text: "enterprise tool" }] });
      expect(hold.wasAborted()).toBe(true);
      expect(f.exchanges).toHaveLength(2);
      expect(sends.count()).toBe(0);
      expect(f.runtime.signal.aborted).toBe(false);
    } finally {
      hold.release();
      await sends.finish();
      sends.restore();
    }
  },
);

it.each([
  ["connect-signal", "idp-discovery"],
  ["connect-signal", "idp-token"],
  ["connect-signal", "mcp-token"],
  ["shutdown", "idp-discovery"],
  ["shutdown", "idp-token"],
  ["shutdown", "mcp-token"],
  ["established-close", "idp-discovery"],
  ["established-close", "idp-token"],
  ["established-close", "mcp-token"],
] as const)("aborts %s during %s without late writes", async (mode, stage) => {
  const sends = trackNativeSends();
  const f = await harness.fixture();
  const controller = new AbortController();
  const connection = mode === "established-close" ? await f.connect() : undefined;
  if (connection) {
    f.expire();
  }
  const hold = f.hold(stage);
  try {
    const pending = (
      connection ? connection.client.callTool({ name: "echo" }) : f.connect(controller.signal)
    ).catch((error: unknown) => error);
    await hold.started;
    const before = structuredClone(await f.stored());
    const count = f.exchanges.length;
    if (mode === "shutdown") {
      await shutdownOAuth(f.runtime);
    } else if (mode === "established-close") {
      await f.manager.close(f.name);
    } else {
      controller.abort();
    }
    await hold.aborted;
    hold.release();
    await sends.finish();
    expect(await pending).toBeInstanceOf(Error);
    expect(sends.count()).toBe(0);
    expect(f.exchanges).toHaveLength(count);
    expect(await f.stored()).toEqual(before);
  } finally {
    hold.release();
    await sends.finish();
    sends.restore();
  }
});

it("delivers legacy cancellation notifications so the server stops accepted work", async () => {
  const f = await harness.fixture();
  f.definition.protocolVersion = "legacy";
  const connection = await f.connect();
  const hold = f.holdTool();
  const controller = new AbortController();
  const pending = connection.client
    .callTool({ name: "echo" }, { signal: controller.signal })
    .catch((error: unknown) => error);
  await hold.started;
  controller.abort();
  expect(await pending).toBeInstanceOf(Error);
  await vi.waitFor(() => expect(f.state.cancelledWork).toBe(true));
  expect(f.requests.filter((r) => r.method === "notifications/cancelled")).toHaveLength(1);
  expect(f.exchanges).toHaveLength(1);
  expect(f.runtime.signal.aborted).toBe(false);
});

it("returns a rejected send Promise instead of throwing synchronously after close", async () => {
  const f = await harness.fixture();
  const connection = await f.connect();
  await f.manager.close(f.name);
  let pending: Promise<void> | undefined;
  expect(() => {
    pending = connection.transport.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    });
  }).not.toThrow();
  await expect(pending).rejects.toThrow(/no longer active/);
});

it("keeps legacy cancellation sends promise-based after OAuth runtime shutdown", () => {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/oauth-cross-app-shutdown.ts", import.meta.url))],
    { encoding: "utf8", timeout: 5000 },
  );
  expect(
    { status: child.status, error: child.error?.message, stdout: child.stdout.trim() },
    child.stderr,
  ).toEqual({ status: 0, error: undefined, stdout: '{"uncaught":0}' });
});

it("aborts the provider signal on deactivation and rejects late runWithSignal calls", () => {
  const provider = new McpOAuthProvider({
    serverName: `caa-deactivate-${crypto.randomUUID()}`,
    serverUrl: "https://caa.example/mcp",
    config: {},
    callbacks: {
      onRedirect: () => {
        browser.open();
      },
    },
  });
  const caller = new AbortController();
  provider.runWithSignal(caller.signal, () => {
    expect(provider.signal.aborted).toBe(false);
  });
  provider.deactivate();
  const late = vi.fn<() => void>();
  expect(() => provider.runWithSignal(caller.signal, late)).toThrow(/no longer active/);
  expect(late).not.toHaveBeenCalled();
  expect(provider.signal.aborted).toBe(true);
});

it("ignores aborted connect signals after connect and keeps shared reconnect alive", async () => {
  const f = await harness.fixture();
  const controller = new AbortController();
  const stale = await f.connect(controller.signal);
  controller.abort();
  f.expire();
  expect(await stale.client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "enterprise tool" }],
  });
  f.expire();
  const hold = f.hold("idp-token");
  const waiter = new AbortController();
  const first = f.manager
    .reconnect(f.name, f.definition, stale, waiter.signal)
    .catch((error: unknown) => error);
  await hold.started;
  waiter.abort();
  expect(await first).toBeInstanceOf(Error);
  expect(hold.wasAborted()).toBe(false);
  const second = f.manager.reconnect(f.name, f.definition, stale);
  hold.release();
  expect(await (await second).client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "enterprise tool" }],
  });
});

it("drains accepted authentication before retirement without cancelling IdP exchange", async () => {
  const f = await harness.fixture();
  const stale = await f.connect();
  f.expire();
  const hold = f.hold("idp-token");
  const accepted = stale.client.callTool({ name: "echo" });
  await hold.started;
  f.manager.retire(f.name, stale);
  expect(hold.wasAborted()).toBe(false);
  hold.release();
  expect(await accepted).toMatchObject({ content: [{ text: "enterprise tool" }] });
  const fresh = await f.connect();
  expect(fresh).not.toBe(stale);
  expect(await fresh.client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "enterprise tool" }],
  });
});

it("keeps the native noninteractive scope retry bound and transport-failure tracking", async () => {
  const f = await harness.fixture();
  f.definition.retryOnTransportFailure = true;
  await f.connect();
  const deps = {
    manager: f.manager,
    config: { mcpServers: { [f.name]: f.definition } },
    retryOnTransportFailure: true,
    onNeedsAuth: vi
      .fn<NonNullable<SessionRecoveryDeps["onNeedsAuth"]>>()
      .mockImplementation(async () => {
        throw new Error("Unexpected interactive authentication");
      }),
  };
  expect(
    await withSessionRecovery(deps, f.name, (c) => c.client.callTool({ name: "echo" })),
  ).toMatchObject({ content: [{ text: "enterprise tool" }] });
  expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
  f.state.forbidden = true;
  await expect(
    withSessionRecovery(deps, f.name, (c) => c.client.callTool({ name: "echo" })),
  ).rejects.toThrow(/retry limit/);
  expect(f.exchanges).toHaveLength(2);
  expect(deps.onNeedsAuth).not.toHaveBeenCalled();
});
