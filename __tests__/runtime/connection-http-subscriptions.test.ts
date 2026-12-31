import { setImmediate } from "node:timers/promises";
import type { Client, McpSubscription } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { ConnectionSubscriptions } from "../../connection-subscriptions.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import {
  lifecycleFor,
  listenOn,
  managedClient,
  observeRejection,
} from "./fixtures/connection-lifecycle.ts";

function recordSubscriptions(client: Client) {
  const subscriptions: McpSubscription[] = [];
  const listen = client.listen.bind(client);
  vi.spyOn(client, "listen").mockImplementation(async (...args) => {
    const subscription = await listen(...args);
    subscriptions.push(subscription);
    return subscription;
  });
  return subscriptions;
}

describe("HTTP subscription ownership", () => {
  it("detaches the prior opening signal after a real subscription acknowledgement", async () => {
    const t = await connectionTestContext();
    const fixture = await t.wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(t), fixture.url);
    const lifecycle = lifecycleFor(t, () => Promise.resolve(connection));
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    const request = new AbortController();
    const opened = recordSubscriptions(connection.client);
    await subscriptions.prepare(fixture.name, connection, {
      priorModern: true,
      requestOptions: { signal: request.signal },
    });
    const active = requireValue(opened[0]);
    request.abort(new Error("caller finished"));
    const beforeStop = await Promise.race([active.closed, setImmediate("still open")]);
    await active.close();
    expect(beforeStop).toBe("still open");
  });

  it.each(["setup", "request"])(
    "rejects when the %s signal aborts before acknowledgement",
    async (kind) => {
      const t = await connectionTestContext();
      const fixture = await t.wire({ capabilities: { tools: { listChanged: true } } });
      const connection = await listenOn(managedClient(t), fixture.url);
      const lifecycle = lifecycleFor(t, () => Promise.resolve(connection));
      const subscriptions = new ConnectionSubscriptions(
        lifecycle,
        () => undefined,
        () => undefined,
      );
      const abort = new AbortController();
      fixture.delay("subscriptions/listen");
      const opening = subscriptions.prepare(fixture.name, connection, {
        priorModern: true,
        requestOptions: { timeout: 1000, ...(kind === "request" ? { signal: abort.signal } : {}) },
        ...(kind === "setup" ? { signal: abort.signal } : {}),
      });
      const rejected = observeRejection(opening);
      await expect.poll(fixture.started).toBe(true);
      abort.abort(new Error("caller cancelled opening"));
      fixture.release();
      expect(await rejected).toMatchObject({ message: "caller cancelled opening" });
    },
  );

  it("closes an acknowledged subscription when activation loses ownership", async () => {
    const t = await connectionTestContext();
    const fixture = await t.wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(t), fixture.url);
    const lifecycle = lifecycleFor(t, () => Promise.resolve(connection));
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    lifecycle.stopped = true;
    subscriptions.activate(fixture.name, connection);
    await expect
      .poll(() => fixture.methods.filter((method) => method === "notifications/cancelled"))
      .toHaveLength(1);
    expect(connection.toolsSubscriptionActive).toBeUndefined();
  });

  it("cancels on the wire and can start a new subscription", async () => {
    const t = await connectionTestContext();
    const fixture = await t.wire({ capabilities: { tools: { listChanged: true } } });
    const connection = await listenOn(managedClient(t), fixture.url);
    const lifecycle = lifecycleFor(t, () => Promise.resolve(connection));
    await lifecycle.connect(fixture.name, connection.definition);
    const subscriptions = new ConnectionSubscriptions(
      lifecycle,
      () => undefined,
      () => undefined,
    );
    const opened = recordSubscriptions(connection.client);
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    subscriptions.activate(fixture.name, connection);
    const first = requireValue(opened[0]);
    subscriptions.stop(fixture.name);
    await expect
      .poll(() => fixture.methods.filter((method) => method === "notifications/cancelled"))
      .toHaveLength(1);
    await expect(first.closed).resolves.toBe("local");
    await subscriptions.prepare(fixture.name, connection, { priorModern: true });
    subscriptions.activate(fixture.name, connection);
    const second = requireValue(opened[1]);
    await second.close();
    expect(connection.toolsSubscriptionActive).toBe(false);
  });
});
