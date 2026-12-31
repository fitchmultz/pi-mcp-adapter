import { afterEach, expect, it, vi } from "vitest";
import { auth, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { shutdownOAuth } from "../mcp-auth-flow.ts";
import { createPrivateKeyJwtHarness } from "./oauth-private-key-jwt-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<() => void>() }));
vi.mock("open", () => ({ default: browser.open }));

const harness = createPrivateKeyJwtHarness(() => {
  browser.open();
});

afterEach(async () => {
  await harness.cleanup();
  browser.open.mockReset();
});

function holdNativeSigning(
  transport: Pick<StreamableHTTPClientTransport, "send"> = StreamableHTTPClientTransport.prototype,
) {
  const events: string[] = [];
  const sends = new Set<Promise<void>>();
  let began!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const signer = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args) => {
    events.push("sign-start");
    began();
    await gate;
    const signature = await sign(...args);
    events.push("sign-finished");
    return signature;
  });
  const send = transport.send;
  const sender = vi.spyOn(transport, "send").mockImplementation(async function (
    this: StreamableHTTPClientTransport,
    ...args
  ) {
    events.push("native-send-start");
    const pending = send.apply(this, args);
    sends.add(pending);
    try {
      await pending;
    } finally {
      sends.delete(pending);
      events.push("native-send-settled");
    }
  });
  return {
    started,
    events,
    pending: () => sends.size,
    finish: async () => {
      release();
      // Public connect/call promises may reject before the detached native auth exchange finishes.
      while (sends.size > 0) {
        await Promise.allSettled(sends);
      }
    },
    restore: () => {
      sender.mockRestore();
      signer.mockRestore();
    },
  };
}

it.each(["abort", "deactivate"])(
  "stops native async signing on %s before any token request or write",
  async (stop) => {
    const f = await harness.fixture();
    const controller = new AbortController();
    const provider = f.provider(controller.signal);
    const signing = holdNativeSigning();
    try {
      const pending = auth(provider, { serverUrl: f.definition.url }).catch(
        (error: unknown) => error,
      );
      await signing.started;
      const before = await f.stored();
      if (stop === "abort") {
        controller.abort();
      } else {
        provider.deactivate();
      }
      await signing.finish();
      expect(await pending).toBeInstanceOf(Error);
      expect(f.exchanges).toHaveLength(0);
      expect(await f.stored()).toEqual(before);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(0);
    } finally {
      await signing.finish();
      signing.restore();
    }
  },
);

it.each([
  ["auto", "close"],
  ["auto", "signal"],
  ["auto", "shutdown"],
  ["legacy", "close"],
  ["legacy", "signal"],
  ["legacy", "shutdown"],
] as const)(
  "settles native %s auth after %s without late token or tool dispatch",
  async (protocolVersion, mode) => {
    const f = await harness.fixture();
    f.definition.protocolVersion = protocolVersion;
    const other = await harness.fixture();
    const sibling = await f.manager.connect(other.name, other.definition);
    const controller = new AbortController();
    const signing = holdNativeSigning();
    try {
      const pending = f.manager
        .connect(f.name, f.definition, mode === "signal" ? controller.signal : undefined)
        .then((c) => c.client.callTool({ name: "echo" }))
        .catch((cause: unknown) => cause);
      await signing.started;
      const before = structuredClone(await f.stored());
      if (mode === "close") {
        await f.manager.close(f.name);
      } else if (mode === "signal") {
        controller.abort(new Error("individual connect cancelled"));
      } else {
        await shutdownOAuth(f.runtime);
      }
      signing.events.push("cancel-returned");
      const cancellations: unknown[] = [];
      if (mode !== "shutdown") {
        cancellations.push(await pending);
      }
      expect(signing.pending()).toBeGreaterThan(0);
      await signing.finish();
      cancellations.push(await pending);
      for (const cancellation of cancellations) {
        expect(cancellation).toBeInstanceOf(Error);
      }
      expect(signing.pending()).toBe(0);
      expect(signing.events.at(-1)).toBe("native-send-settled");
      expect(f.exchanges).toHaveLength(0);
      expect(await f.stored()).toEqual(before);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(0);
      expect(f.manager.getConnection(f.name)).toBeUndefined();
      expect(f.runtime.signal.aborted).toBe(mode === "shutdown");
      const survivors = [];
      if (mode !== "shutdown") {
        other.expire();
        survivors.push({
          result: await sibling.client.callTool({ name: "echo" }),
          exchanges: other.exchanges.length,
        });
      }
      expect(survivors).toHaveLength(mode === "shutdown" ? 0 : 1);
      for (const survivor of survivors) {
        expect(survivor.result).toMatchObject({ content: [{ text: "signed tool" }] });
        expect(survivor.exchanges).toBe(2);
      }
    } finally {
      await signing.finish();
      signing.restore();
    }
  },
);

it("stops detached refresh after closing a connection without replacing tokens", async () => {
  const f = await harness.fixture();
  const connection = await f.connect();
  f.expire();
  const signing = holdNativeSigning(connection.transport);
  try {
    const pending = connection.client.callTool({ name: "echo" }).catch((cause: unknown) => cause);
    await signing.started;
    const before = structuredClone(await f.stored());
    const requests = f.requests.length;
    await f.manager.close(f.name);
    expect(await pending).toBeInstanceOf(Error);
    expect(signing.pending()).toBeGreaterThan(0);
    let stopped = false;
    const stopping = f.manager.closeAll().finally(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(stopped).toBe(false);
    await signing.finish();
    await stopping;
    expect(f.exchanges).toHaveLength(1);
    expect(await f.stored()).toEqual(before);
    expect(f.requests).toHaveLength(requests);
    expect(f.runtime.signal.aborted).toBe(false);
  } finally {
    await signing.finish();
    signing.restore();
  }
});

it("does not bind a completed connect caller's signal to the provider lifetime", async () => {
  const f = await harness.fixture();
  const controller = new AbortController();
  const connection = await f.manager.connect(f.name, f.definition, controller.signal);
  controller.abort();
  f.expire();
  expect(await connection.client.callTool({ name: "echo" })).toMatchObject({
    content: [{ text: "signed tool" }],
  });
  expect(f.exchanges).toHaveLength(2);
  expect(f.runtime.signal.aborted).toBe(false);
});

it("keeps native auth alive for the surviving shared reconnect caller", async () => {
  const f = await harness.fixture();
  const stale = await f.connect();
  f.expire();
  const controller = new AbortController();
  const signing = holdNativeSigning();
  try {
    const first = f.manager
      .reconnect(f.name, f.definition, stale, controller.signal)
      .catch((cause: unknown) => cause);
    await signing.started;
    controller.abort(new Error("stop waiting"));
    expect(await first).toBeInstanceOf(Error);
    expect(signing.pending()).toBeGreaterThan(0);
    const second = f.manager.reconnect(f.name, f.definition, stale);
    await signing.finish();
    const fresh = await second;
    expect(fresh).not.toBe(stale);
    expect(f.manager.getConnection(f.name)).toBe(fresh);
    f.expire();
    expect(await fresh.client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "signed tool" }],
    });
    expect(f.exchanges).toHaveLength(3);
    expect(f.runtime.signal.aborted).toBe(false);
  } finally {
    await signing.finish();
    signing.restore();
  }
});

it("drains accepted auth before retiring its transport and leaves replacement usable", async () => {
  const f = await harness.fixture();
  const stale = await f.connect();
  f.expire();
  const signing = holdNativeSigning();
  const closeTransport = stale.transport.close.bind(stale.transport);
  let closed!: () => void;
  const didClose = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const closing = vi.spyOn(stale.transport, "close").mockImplementation(async () => {
    await closeTransport();
    closed();
  });
  try {
    const accepted = stale.client.callTool({ name: "echo" });
    await signing.started;
    f.manager.retire(f.name, stale);
    expect(closing).not.toHaveBeenCalled();
    await signing.finish();
    expect(await accepted).toMatchObject({ content: [{ text: "signed tool" }] });
    await didClose;
    expect(closing).toHaveBeenCalledTimes(1);
    const fresh = await f.connect();
    expect(fresh).not.toBe(stale);
    f.expire();
    expect(await fresh.client.callTool({ name: "echo" })).toMatchObject({
      content: [{ text: "signed tool" }],
    });
    expect(f.exchanges).toHaveLength(3);
    expect(f.runtime.signal.aborted).toBe(false);
  } finally {
    await signing.finish();
    signing.restore();
    closing.mockRestore();
  }
});
