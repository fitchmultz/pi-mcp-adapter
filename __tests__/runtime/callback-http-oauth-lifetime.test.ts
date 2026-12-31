import assert from "node:assert/strict";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { getAuthForUrl, updateTokens } from "../../mcp-auth.ts";
import { McpOAuthProvider } from "../../mcp-oauth-provider.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { callbackRuntime } from "./fixtures/callback-lifetime.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";

it("joins refresh persistence and reconstructs a new client without replaying calls", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ oauth: true });
  const state = await callbackRuntime(t, f.config);
  await f.expire();
  f.delay("token");
  const pending = requireValue(state.manager.getConnection(f.name)).client.callTool({
    name: "echo",
    arguments: {},
  });
  await expect.poll(f.started).toBe(true);
  f.release();
  await pending;
  expect(
    (await getAuthForUrl({ serverName: f.name, serverUrl: f.url }))?.tokens?.refreshToken,
  ).toBe("SYNTHETIC-REFRESH-UPDATED");
  await state.owner.stop();
  const before = f.calls();
  const restored = await callbackRuntime(t, f.config);
  expect(f.calls()).toBe(before);
  expect(f.refreshes()).toBe(1);
  await requireValue(restored.manager.getConnection(f.name)).client.callTool({
    name: "echo",
    arguments: {},
  });
  expect(f.calls()).toBe(before + 1);
  expect(f.refreshes()).toBe(1);
});

it("owns initial detached GET token reads beyond connect through final shutdown", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ oauth: true, inbound: true });
  const gate: PromiseWithResolvers<void> = Promise.withResolvers();
  let entered = false;
  const tokens = vi.spyOn(McpOAuthProvider.prototype, "tokens");
  tokens.mockImplementationOnce(async function delayInitialGetTokens(
    this: McpOAuthProvider,
    ...args
  ) {
    // Native initialized send launches GET synchronously before returning to discovery.
    if (f.methods.includes("notifications/initialized")) {
      entered = true;
      await gate.promise;
      return this.tokens(...args);
    }
    // The one-shot is consumed before invocation, so this call uses the real provider method.
    const result = this.tokens(...args);
    tokens.mockImplementationOnce(delayInitialGetTokens);
    return result;
  });
  const state = await callbackRuntime(t, f.config);
  t.defer(async () => gate.resolve());
  expect(entered).toBe(true);
  expect(f.gets()).toBe(0);
  await state.manager.close(f.name);
  const stopped = vi.fn<() => void>();
  const stopping = state.manager.closeAll().then(stopped);
  await nextImmediate();
  expect(stopped).not.toHaveBeenCalled();
  gate.resolve();
  await stopping;
});

it.each([false, true])(
  "joins reconnect auth and post-401 persistence (client_credentials=%s)",
  async (noninteractive) => {
    const t = await connectionTestContext();
    const f = await t.wire({ oauth: true, inbound: true });
    if (noninteractive) {
      const oauth = requireValue(f.definition.oauth);
      assert.ok(oauth !== false);
      oauth.grantType = "client_credentials";
    }
    const state = await callbackRuntime(t, f.config);
    await expect.poll(f.streamReady).toBe(true);
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    let entered = false;
    t.defer(async () => gate.resolve());
    vi.spyOn(McpOAuthProvider.prototype, "saveTokens").mockImplementationOnce(async function (
      this: McpOAuthProvider,
      ...args
    ) {
      entered = true;
      await gate.promise;
      return this.saveTokens(...args);
    });
    f.rejectNextGet();
    f.endStream();
    await expect.poll(() => entered).toBe(true);
    expect(f.refreshes()).toBe(1);
    await state.manager.close(f.name);
    const stopped = vi.fn<() => void>();
    const stopping = state.manager.closeAll().then(stopped);
    await nextImmediate();
    expect(stopped).not.toHaveBeenCalled();
    gate.resolve();
    await stopping;
    expect(
      (await getAuthForUrl({ serverName: f.name, serverUrl: f.url }))?.tokens?.refreshToken,
    ).toBe("SYNTHETIC-REFRESH");
  },
);

it("owns a background auth response body after fetch headers have arrived", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ oauth: true, inbound: true });
  const state = await callbackRuntime(t, f.config);
  await expect.poll(f.streamReady).toBe(true);
  const fetchResponse = globalThis.fetch.bind(globalThis);
  const gate: PromiseWithResolvers<void> = Promise.withResolvers();
  let entered = false;
  t.defer(async () => gate.resolve());
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    const response = await fetchResponse(...args);
    if (response.url === f.origin + "/token") {
      const readJson = response.json.bind(response);
      response.json = async (): Promise<unknown> => {
        entered = true;
        await gate.promise;
        const body: unknown = await readJson();
        return body;
      };
    }
    return response;
  });
  f.rejectNextGet();
  f.endStream();
  await expect.poll(() => entered).toBe(true);
  await state.manager.close(f.name);
  const stopped = vi.fn<() => void>();
  const stopping = state.manager.closeAll().then(stopped);
  await nextImmediate();
  expect(stopped).not.toHaveBeenCalled();
  gate.resolve();
  await stopping;
});

it("reconstructs implicit OAuth challenge caches on a fresh runtime without replay", async () => {
  const t = await connectionTestContext();
  const f = await t.wire({ oauth: true });
  delete f.definition.auth;
  const saved = requireValue(
    requireValue(await getAuthForUrl({ serverName: f.name, serverUrl: f.url })).tokens,
  );
  await updateTokens(
    { serverName: f.name, serverUrl: f.url },
    { ...saved, scope: "synthetic.read" },
  );
  const state = await callbackRuntime(t, f.config);
  expect(f.unauthorized()).toBe(1);
  await state.owner.stop();
  await callbackRuntime(t, f.config);
  expect(f.unauthorized()).toBe(2);
  expect(f.calls()).toBe(0);
  expect(f.refreshes()).toBe(0);
  expect((await getAuthForUrl({ serverName: f.name, serverUrl: f.url }))?.tokens).toMatchObject({
    issuer: f.origin,
    scope: "synthetic.read",
  });
});
