import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createOAuthRuntime, shutdownOAuth } from "../mcp-oauth-runtime.ts";
import { McpServerManager } from "../server-manager.ts";
import { createCallbackHttpFixture } from "./runtime/fixtures/callback-http.ts";

async function wire(oauth = false) {
  const directory = await mkdtemp(join(tmpdir(), "mcp-subscription-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  const fixture = await createCallbackHttpFixture(directory, { oauth });
  onTestFinished(fixture.close);
  const manager = new McpServerManager();
  if (oauth) {
    const runtime = createOAuthRuntime();
    manager.setOAuthRuntime(runtime);
    onTestFinished(() => shutdownOAuth(runtime));
  }
  onTestFinished(() => manager.closeAll());
  const { client } = await manager.connect(fixture.name, fixture.definition);
  return { fixture, client };
}

describe("ManagedClient subscription cancellation", () => {
  it.each([false, true])("cancels after acknowledgement (OAuth: %s)", async (oauth) => {
    const { fixture, client } = await wire(oauth);
    const controller = new AbortController();
    const subscription = await client.listen(
      { toolsListChanged: true },
      { signal: controller.signal },
    );
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort(new Error("caller cancelled after acknowledgement"));
    await expect(subscription.closed).resolves.toBe("local");
    await expect
      .poll(() => fixture.methods.filter((method) => method === "notifications/cancelled"))
      .toHaveLength(1);
    expect(fixture.unauthorized()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("releases the abort listener when the server closes the subscription stream", async () => {
    const { fixture, client } = await wire();
    const controller = new AbortController();
    const subscription = await client.listen(
      { toolsListChanged: true },
      { signal: controller.signal },
    );
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    fixture.endStream();
    await expect(subscription.closed).resolves.toBe("remote");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("releases the abort listener after a one-shot tool call", async () => {
    const { fixture, client } = await wire();
    const oneShot = new AbortController();
    fixture.delay("tools/call");
    const pending = client.callTool({ name: "echo", arguments: {} }, { signal: oneShot.signal });
    await expect.poll(fixture.started).toBe(true);
    expect(getEventListeners(oneShot.signal, "abort")).toHaveLength(1);
    fixture.release();
    await pending;
    expect(getEventListeners(oneShot.signal, "abort")).toHaveLength(0);
  });

  it("releases the abort listener on a pre-ack rejection", async () => {
    const { fixture, client } = await wire();
    fixture.delay("subscriptions/listen");
    const listening = new AbortController();
    const opening = client.listen({ toolsListChanged: true }, { signal: listening.signal });
    await expect.poll(fixture.started).toBe(true);
    expect(getEventListeners(listening.signal, "abort")).toHaveLength(1);
    listening.abort(new Error("pre-ack abort"));
    await expect(opening).rejects.toThrow("pre-ack abort");
    expect(getEventListeners(listening.signal, "abort")).toHaveLength(0);
  });
});
