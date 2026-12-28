import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { protocolClientOptions } from "../config-protocol.ts";
import { createOAuthRuntime, shutdownOAuth } from "../mcp-oauth-runtime.ts";
import { McpServerManager } from "../server-manager.ts";
import { createCallbackHttpFixture } from "./runtime/fixtures/callback-http.ts";

const cleanups: Array<() => Promise<unknown>> = [];
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mcp-subscription-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function wire(options: Parameters<typeof createCallbackHttpFixture>[1] = {}) {
  const fixture = await createCallbackHttpFixture(directory, options);
  cleanups.push(fixture.close);
  return fixture;
}

async function connectManaged(
  fixture: Awaited<ReturnType<typeof wire>>,
  oauth = false,
): Promise<McpServerManager> {
  const manager = new McpServerManager();
  if (oauth) {
    const runtime = createOAuthRuntime();
    manager.setOAuthRuntime(runtime);
    cleanups.push(() => shutdownOAuth(runtime));
  }
  cleanups.push(() => manager.closeAll());
  await manager.connect(fixture.name, fixture.definition);
  return manager;
}

function cancellations(fixture: Awaited<ReturnType<typeof wire>>): string[] {
  return fixture.methods.filter((method) => method === "notifications/cancelled");
}

describe("ManagedClient subscription cancellation", () => {
  it("matches native subscription lifetime when the caller aborts after acknowledgement", async () => {
    const nativeFixture = await wire();
    const native = new Client(
      { name: "native-subscription", version: "1" },
      protocolClientOptions("2026-07-28"),
    );
    cleanups.push(() => native.close());
    await native.connect(new StreamableHTTPClientTransport(new URL(nativeFixture.url)));
    const nativeController = new AbortController();
    const nativeSubscription = await native.listen(
      { toolsListChanged: true },
      { signal: nativeController.signal },
    );
    expect(getEventListeners(nativeController.signal, "abort")).toHaveLength(1);
    nativeController.abort(new Error("native post-ack"));
    await expect(nativeSubscription.closed).resolves.toBe("local");
    await expect.poll(() => cancellations(nativeFixture)).toHaveLength(1);
    expect(getEventListeners(nativeController.signal, "abort")).toHaveLength(0);

    const managedFixture = await wire();
    const manager = await connectManaged(managedFixture);
    const connection = manager.getConnection(managedFixture.name);
    assert(connection !== undefined);
    const managedController = new AbortController();
    const managedSubscription = await connection.client.listen(
      { toolsListChanged: true },
      { signal: managedController.signal },
    );
    expect(getEventListeners(managedController.signal, "abort")).toHaveLength(1);
    managedController.abort(new Error("managed post-ack"));
    await expect(managedSubscription.closed).resolves.toBe("local");
    await expect.poll(() => cancellations(managedFixture)).toHaveLength(1);
    expect(getEventListeners(managedController.signal, "abort")).toHaveLength(0);
  });

  it("sends post-ack subscription cancellation with OAuth context", async () => {
    const fixture = await wire({ oauth: true });
    const manager = await connectManaged(fixture, true);
    const connection = manager.getConnection(fixture.name);
    assert(connection !== undefined);
    const controller = new AbortController();
    const subscription = await connection.client.listen(
      { toolsListChanged: true },
      { signal: controller.signal },
    );
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort(new Error("oauth post-ack"));
    await expect(subscription.closed).resolves.toBe("local");
    await expect.poll(() => cancellations(fixture)).toHaveLength(1);
    expect(fixture.unauthorized()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("releases the abort listener when the server closes the subscription stream", async () => {
    const fixture = await wire();
    const manager = await connectManaged(fixture);
    const connection = manager.getConnection(fixture.name);
    assert(connection !== undefined);
    const controller = new AbortController();
    const subscription = await connection.client.listen(
      { toolsListChanged: true },
      { signal: controller.signal },
    );
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    fixture.endStream();
    await expect(subscription.closed).resolves.toBe("remote");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("keeps one-shot cleanup and pre-ack rejection cleanup intact", async () => {
    const fixture = await wire();
    const manager = await connectManaged(fixture);
    const connection = manager.getConnection(fixture.name);
    assert(connection !== undefined);
    const oneShot = new AbortController();
    fixture.delay("tools/call");
    const pending = connection.client.callTool(
      { name: "echo", arguments: {} },
      { signal: oneShot.signal },
    );
    await expect.poll(fixture.started).toBe(true);
    expect(getEventListeners(oneShot.signal, "abort")).toHaveLength(1);
    fixture.release();
    await pending;
    expect(getEventListeners(oneShot.signal, "abort")).toHaveLength(0);

    const stalledFixture = await wire();
    const stalledManager = await connectManaged(stalledFixture);
    const stalledConnection = stalledManager.getConnection(stalledFixture.name);
    assert(stalledConnection !== undefined);
    stalledFixture.delay("subscriptions/listen");
    const listening = new AbortController();
    const opening = stalledConnection.client.listen(
      { toolsListChanged: true },
      { signal: listening.signal },
    );
    await expect.poll(stalledFixture.started).toBe(true);
    expect(getEventListeners(listening.signal, "abort")).toHaveLength(1);
    listening.abort(new Error("pre-ack abort"));
    await expect(opening).rejects.toThrow("pre-ack abort");
    expect(getEventListeners(listening.signal, "abort")).toHaveLength(0);
  });
});
