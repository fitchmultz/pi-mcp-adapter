import assert from "node:assert/strict";
import { InsufficientScopeError } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { openMcpAuthPanel } from "../commands.ts";
import { createMcpAdapter } from "../index.ts";
import { getOAuthRequest, hasPendingAuth, removeAuth, shutdownOAuth } from "../mcp-auth-flow.ts";
import { executeAuthComplete } from "../proxy-modes.ts";
import { McpServerManager } from "../server-manager.ts";
import type { ServerEntry } from "../types.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import { settled } from "./fixtures/oauth-recovery.ts";
import { createPanelHost } from "./fixtures/panel-host.ts";
import { useRecoveryHarness, type RecoveryFixture } from "./oauth-recovery-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<(_url: string) => Promise<void>>() }));
vi.mock("open", () => ({ default: browser.open }));
const harness = useRecoveryHarness(browser.open);

async function startAcceptedEffect() {
  const f = await harness.fixture();
  f.definition.auth = "oauth";
  await f.seed("basic");
  f.controls.holdEffect = true;
  f.signIn();
  f.settings.autoAuth = true;
  f.state.ui = f.ui;
  const nativeFetch = globalThis.fetch;
  const accepted = Promise.withResolvers<undefined>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    const response = await nativeFetch(...args);
    if (response.headers.has("x-accepted-effect")) {
      accepted.resolve(undefined);
    }
    return response;
  });
  const old = await f.connect();
  const close = vi.spyOn(old.client, "close");
  const effect = f.call("effect");
  await accepted.promise;
  return { f, old, close, effect };
}

async function openAuthPanel(f: RecoveryFixture, input: string) {
  const old = f.manager.getConnection(f.name);
  const host = await createPanelHost();
  harness.addCleanup(host.dispose);
  const flow = openMcpAuthPanel(f.state, host.context);
  await expect.poll(host.component).toBeDefined();
  host.input(input);
  await expect.poll(() => f.manager.getConnection(f.name)).not.toBe(old);
  await expect.poll(() => f.manager.getConnection(f.name)?.status).toBe("connected");
  return { host, flow };
}

describe("OAuth accepted-work drain, handoff retirement, and challenge containment", () => {
  it("preserves accepted work for automatic auth handoff", async () => {
    const { f, old, close, effect } = await startAcceptedEffect();
    expect((await f.call()).details["error"]).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
    expect(f.manager.inFlightCount(old)).toBe(1);
    f.controls.releaseEffect();
    expect((await effect).details["error"]).toBeUndefined();
    await expect.poll(() => close.mock.calls.length).toBe(1);
    expect(f.manager.inFlightCount(old)).toBe(0);
    expect(f.controls.effectCount).toBe(1);
    expect(f.requests.filter((r) => r.name === "effect")).toHaveLength(1);
  });

  it("preserves accepted work for panel auth handoff", async () => {
    const { f, old, close, effect } = await startAcceptedEffect();
    const { host, flow } = await openAuthPanel(f, "\u0001");
    expect(close).not.toHaveBeenCalled();
    expect(f.manager.inFlightCount(old)).toBe(1);
    f.controls.releaseEffect();
    expect((await effect).details["error"]).toBeUndefined();
    await expect.poll(() => close.mock.calls.length).toBe(1);
    expect(f.manager.inFlightCount(old)).toBe(0);
    expect(f.controls.effectCount).toBe(1);
    expect(f.requests.filter((r) => r.name === "effect")).toHaveLength(1);
    host.input("\u001b");
    await flow;
  });

  it("cancels accepted work for explicit panel reset rather than replaying it", async () => {
    const { f, close, effect } = await startAcceptedEffect();
    const { host, flow } = await openAuthPanel(f, "\u0012");
    expect((await effect).details).toMatchObject({
      error: "ambiguous_outcome",
      recovery: { action: "readback" },
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.controls.effectCount).toBe(1);
    expect(f.requests.filter((r) => r.name === "effect")).toHaveLength(1);
    host.input("\u001b");
    await flow;
  });

  it.each([true, false])(
    "registered /mcp command preserves accepted work only after auth (afterAuth=%s)",
    async (afterAuth) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      await f.seed("basic");
      f.controls.holdEffect = true;
      f.signIn();
      const host = await createLifecycleHost();
      harness.addCleanup(async () => {
        await host.dispose();
        expect(host.errors).toEqual([]);
      });
      const context = { hasUI: true, mode: "tui", isProjectTrusted: () => true, ui: f.ui } as const;
      const connecting = vi.spyOn(McpServerManager.prototype, "connect");
      createMcpAdapter({
        config: {
          mcpServers: { [f.name]: f.definition },
          settings: { sampling: false, elicitation: false },
        },
      })(host.api);
      await host.handlers.get("session_start")({}, context);
      await host.tool("mcp").execute("connect", { action: "connect", server: f.name });
      const manager = connecting.mock.contexts.find((candidate) => candidate !== f.manager);
      assert(manager instanceof McpServerManager);
      const old = requireValue(manager.getConnection(f.name));
      const close = vi.spyOn(old.client, "close");
      const accepted = Promise.withResolvers<undefined>();
      const nativeFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
        const response = await nativeFetch(...args);
        if (response.headers.has("x-accepted-effect")) {
          accepted.resolve(undefined);
        }
        return response;
      });
      const effect = host
        .tool("mcp")
        .execute("effect", { action: "call", tool: f.toolName("effect"), args: {} });
      await accepted.promise;
      await host
        .command(afterAuth ? "mcp-auth" : "mcp")
        .handler(afterAuth ? f.name : `reconnect ${f.name}`, context);
      const closedBeforeRelease = close.mock.calls.length;
      if (afterAuth) {
        f.controls.releaseEffect();
      }
      const details = z.record(z.string(), z.unknown()).parse((await effect).details);
      expect(closedBeforeRelease).toBe(afterAuth ? 0 : 1);
      expect(details["error"]).toBe(afterAuth ? undefined : "ambiguous_outcome");
      const recovery =
        details["recovery"] === undefined
          ? undefined
          : z.record(z.string(), z.unknown()).parse(details["recovery"]);
      expect(recovery?.["action"]).toBe(afterAuth ? undefined : "readback");
      await expect.poll(() => close.mock.calls.length).toBe(1);
      expect(browser.open).toHaveBeenCalledTimes(afterAuth ? 1 : 0);
      expect(f.controls.effectCount).toBe(1);
      expect(f.requests.filter((r) => r.name === "effect")).toHaveLength(1);
      expect(manager.getConnection(f.name)).not.toBe(old);
    },
  );

  it("manual completion retires only after an accepted effect body completes", async () => {
    const f = await harness.fixture();
    f.controls.holdEffect = true;
    const accepted = Promise.withResolvers<undefined>();
    const nativeFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const response = await nativeFetch(...args);
      if (response.headers.has("x-accepted-effect")) {
        accepted.resolve(undefined);
      }
      return response;
    });
    const old = await f.connect();
    const close = vi.spyOn(old.client, "close");
    const effect = f.call("effect");
    await accepted.promise;
    const { authorizationUrl } = await f.start();
    const callback = await f.authorize(authorizationUrl);
    const requestsBeforeCompletion = f.requests.length;
    expect((await executeAuthComplete(f.state, f.name, callback)).details["authenticated"]).toBe(
      true,
    );
    expect(f.requests).toHaveLength(requestsBeforeCompletion);
    expect(f.manager.getConnection(f.name)).toBe(old);
    expect(old.status).toBe("closed");
    expect(close).not.toHaveBeenCalled();
    f.controls.releaseEffect();
    expect((await effect).details["error"]).toBeUndefined();
    expect(f.controls.effectCount).toBe(1);
    expect(f.requests.filter((r) => r.name === "effect")).toHaveLength(1);
    await expect.poll(() => close.mock.calls.length).toBe(1);
  });

  it("allows a retired native operation to retain its late scope challenge until explicit shutdown", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    await f.seed("basic");
    f.controls.holdResource = true;
    const old = await f.connect();
    const close = vi.spyOn(old.client, "close");
    const resource = settled(f.manager.readResource(f.name, "test://document"));
    await expect.poll(() => f.controls.resourceHeld).toBe(true);
    const fresh = await f.manager.reconnect(f.name, f.definition, old);
    expect(close).not.toHaveBeenCalled();
    f.controls.rejectResource();
    const outcome = await resource;
    expect(outcome).toHaveProperty("status", "rejected");
    expect(outcome).toHaveProperty("reason", expect.any(InsufficientScopeError));
    expect(f.request()?.challenge?.requiredScope).toBe("write");
    expect(f.manager.getConnection(f.name)).toBe(fresh);
    expect(f.manager.inFlightCount(fresh)).toBe(0);
    await expect.poll(() => close.mock.calls.length).toBe(1);
    await shutdownOAuth(f.runtime);
    expect(f.request()).toBeUndefined();
  });

  it("logout clears only the exact server name even when another name contains its delimiter", async () => {
    const a = await harness.fixture("legacy", "a");
    const b = await harness.fixture("legacy", "a|b");
    b.manager.setOAuthRuntime(a.runtime);
    for (const f of [a, b]) {
      f.definition.auth = "oauth";
      await f.seed("basic");
      const connection = await f.connect();
      await expect(connection.client.callTool({ name: "write" })).rejects.toBeInstanceOf(
        InsufficientScopeError,
      );
    }
    expect(getOAuthRequest(b.name, b.definition.url, a.runtime)?.challenge?.requiredScope).toBe(
      "write",
    );
    await removeAuth({ serverName: a.name, serverUrl: a.definition.url }, { runtime: a.runtime });
    expect(a.request()).toBeUndefined();
    expect(getOAuthRequest(b.name, b.definition.url, a.runtime)?.challenge?.requiredScope).toBe(
      "write",
    );
  });

  it("joins auth after another caller activates the provider before a late anonymous rejection", async () => {
    const f = await harness.fixture();
    f.controls.accessScope = "basic";
    f.controls.holdAnonymous = true;
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    const browserGate = Promise.withResolvers<undefined>();
    browser.open.mockImplementation(async (url: string) => {
      await browserGate.promise;
      await fetch(await f.authorize(url));
    });
    await f.connect();
    const late = f.call();
    await expect.poll(() => f.controls.anonymousHeld).toBe(true);
    const first = f.call();
    await expect.poll(() => browser.open.mock.calls.length).toBe(1);
    f.controls.releaseAnonymous();
    await expect
      .poll(() => f.requests.filter((request) => request.method === "tools/call").length)
      .toBe(4);
    browserGate.resolve(undefined);
    expect((await late).details["error"]).toBeUndefined();
    expect((await first).details["error"]).toBeUndefined();
    expect(browser.open).toHaveBeenCalledTimes(1);
    expect(f.exchanges).toHaveLength(1);
    expect(f.requests.filter((request) => request.method === "tools/call")).toHaveLength(6);
  });

  it.each([{ oauth: false }, { auth: false }, { disabled: true }] satisfies ServerEntry[])(
    "does not retain a live challenge after OAuth is disabled: %j",
    async (options) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      await f.seed("basic");
      const connection = await f.connect();
      Object.assign(f.definition, options);
      await expect(connection.client.callTool({ name: "write" })).rejects.toBeInstanceOf(
        InsufficientScopeError,
      );
      expect(f.request()).toBeUndefined();
      expect(browser.open).not.toHaveBeenCalled();
    },
  );

  it.each(["proxy", "direct"] as const)(
    "%s stops a denied automatic permission flow without dispatching again",
    async (host) => {
      const f = await harness.fixture("modern");
      f.definition.auth = "oauth";
      await f.seed("basic");
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      browser.open.mockImplementation(async (authorizationUrl: string) => {
        const authorization = new URL(authorizationUrl);
        const callback = new URL(requireValue(authorization.searchParams.get("redirect_uri")));
        callback.search = new URLSearchParams({
          state: requireValue(authorization.searchParams.get("state")),
          iss: f.origin,
          error: "access_denied",
          error_description: "user declined",
        }).toString();
        expect((await fetch(callback)).status).toBe(200);
      });
      await f.connect();
      expect(await f.callHost(host)).toMatchObject({ ok: false, error: { code: "auth_required" } });
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(f.exchanges).toHaveLength(0);
      expect(f.requests.filter((request) => request.method === "tools/call")).toHaveLength(1);
      expect(f.request()?.challenge?.requiredScope).toBe("write");
      expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
      expect((await f.stored())?.tokens?.scope).toBe("basic");
    },
  );
});
