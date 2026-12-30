import assert from "node:assert/strict";
import { once } from "node:events";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  InsufficientScopeError,
  validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ensureCallbackServer, waitForCallback } from "../mcp-callback-server.ts";
import { openMcpAuthPanel } from "../commands.ts";
import { getAuthEntryAccount } from "../credential-payloads.ts";
import { createMcpAdapter } from "../index.ts";
import { getAuthSecretStore } from "../keyring-store.ts";
import {
  startAuth,
  createOAuthRuntime,
  completeAuthFromInput,
  authenticate,
  hasPendingAuth,
  shutdownOAuth,
  getOAuthRequest,
  recordOAuthChallenge,
  removeAuth,
} from "../mcp-auth-flow.ts";
import { recordOAuthDiscovery } from "../mcp-oauth-runtime.ts";
import { McpServerManager } from "../server-manager.ts";
import { getOAuthCallbackPort } from "../mcp-oauth-provider.ts";
import { executeAuthStart, executeAuthComplete } from "../proxy-modes.ts";
import type { ServerEntry } from "../types.ts";
import { createLifecycleHost, requireValue } from "./fixtures/extension-lifecycle.ts";
import { createPanelHost } from "./fixtures/panel-host.ts";
import {
  createOAuthRecoveryFixture,
  scopes,
  settled,
  resultText,
  denialCallback,
  type RecoveryEra,
} from "./fixtures/oauth-recovery.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<(_url: string) => Promise<void>>() }));
vi.mock("open", () => ({ default: browser.open }));
const cleanups: Array<() => Promise<void>> = [];
beforeAll(() => {
  initTheme();
});
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) {
    await cleanup();
  }
  cleanups.length = 0;
  vi.restoreAllMocks();
  browser.open.mockReset().mockResolvedValue();
});
browser.open.mockResolvedValue();

async function fixture(era: RecoveryEra = "legacy", name = `recovery-${crypto.randomUUID()}`) {
  const f = await createOAuthRecoveryFixture(era, name);
  cleanups.push(f.dispose);
  return {
    ...f,
    signIn: () =>
      browser.open.mockImplementation(async (url: string) => {
        const response = await fetch(await f.authorize(url));
        expect(response.status).toBe(200);
      }),
  };
}

const invalidCallbacks = [
  "wrong-state",
  "missing-state",
  "wrong-issuer",
  "missing-issuer",
  "trailing-slash",
  "unexpected-issuer",
] as const;

function invalidErrorCallback(
  authorizationUrl: string,
  origin: string,
  invalid: (typeof invalidCallbacks)[number],
): URL {
  const callback = denialCallback(authorizationUrl, origin, "UNTRUSTED_ERROR_MARKER");
  switch (invalid) {
    case "wrong-state":
      callback.searchParams.set("state", "wrong");
      break;
    case "missing-state":
      callback.searchParams.delete("state");
      break;
    case "missing-issuer":
      callback.searchParams.delete("iss");
      break;
    case "wrong-issuer":
    case "unexpected-issuer":
      callback.searchParams.set("iss", "http://wrong.invalid/UNTRUSTED_ISSUER");
      break;
    case "trailing-slash":
      callback.searchParams.set("iss", `${origin}/`);
      break;
  }
  return callback;
}

async function startAcceptedEffect() {
  const f = await fixture();
  f.definition.auth = "oauth";
  await f.seed("basic");
  f.controls.holdEffect = true;
  f.signIn();
  f.settings.autoAuth = true;
  f.state.ui = f.ui;
  const nativeFetch = globalThis.fetch;
  const accepted = new Promise<void>((resolve) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const response = await nativeFetch(...args);
      if (response.headers.has("x-accepted-effect")) {
        resolve();
      }
      return response;
    });
  });
  const old = await f.connect();
  const close = vi.spyOn(old.client, "close");
  const effect = f.call("effect");
  await accepted;
  return { f, old, close, effect };
}

async function openAuthPanel(f: Awaited<ReturnType<typeof fixture>>, input: string) {
  const old = f.manager.getConnection(f.name);
  const host = await createPanelHost();
  cleanups.push(host.dispose);
  const flow = openMcpAuthPanel(f.state, host.context);
  await expect.poll(host.component).toBeDefined();
  host.input(input);
  await expect.poll(() => f.manager.getConnection(f.name)).not.toBe(old);
  await expect.poll(() => f.manager.getConnection(f.name)?.status).toBe("connected");
  return { host, flow };
}

describe("OAuth permission recovery through native HTTP and production hosts", () => {
  it("manual auth-start keeps its five-minute flow after the originating tool ends", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const result = await executeAuthStart(f.state, f.name, controller.signal);
    controller.abort(new Error("tool finished"));
    expect(hasPendingAuth(f.name, f.runtime)).toBe(true);
    const url = result.details["authorizationUrl"];
    assert(typeof url === "string");
    const callback = await f.authorize(url);
    expect((await executeAuthComplete(f.state, f.name, callback)).details["authenticated"]).toBe(
      true,
    );
    expect(f.exchanges).toHaveLength(1);
  });

  it("completes a captured manual callback only on explicit auth-complete without exposing callback secrets", async () => {
    const f = await fixture();
    const started = await executeAuthStart(f.state, f.name);
    const authorizationUrl = started.details["authorizationUrl"];
    assert(typeof authorizationUrl === "string");
    const early = await executeAuthComplete(f.state, f.name);
    expect(early.details["error"]).toBe("auth_complete_failed");
    expect(resultText(early)).toContain("No OAuth callback received yet");
    expect(resultText(early)).toContain("redirectUrl");
    expect(hasPendingAuth(f.name, f.runtime)).toBe(true);
    expect((await f.start()).authorizationUrl).toBe(authorizationUrl);

    const callback = new URL(await f.authorize(authorizationUrl));
    const response = await fetch(callback);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("auth-complete");
    expect(html).not.toContain(requireValue(callback.searchParams.get("code")));
    expect(f.exchanges).toHaveLength(0);
    expect((await f.stored())?.tokens).toBeUndefined();

    const cancelled = new AbortController();
    cancelled.abort(new Error("completion cancelled"));
    await expect(executeAuthComplete(f.state, f.name, undefined, cancelled.signal)).rejects.toThrow(
      "completion cancelled",
    );
    const completed = await executeAuthComplete(f.state, f.name);
    expect(completed.details["authenticated"]).toBe(true);
    expect(f.exchanges).toHaveLength(1);
    expect(requireValue(f.exchanges[0]).get("code")).toBe(callback.searchParams.get("code"));
    expect((await f.stored())?.tokens?.issuer).toBe(f.origin);
    for (const secret of [
      callback.href,
      requireValue(callback.searchParams.get("code")),
      requireValue(callback.searchParams.get("state")),
    ]) {
      expect(JSON.stringify(completed)).not.toContain(secret);
    }
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect((await executeAuthComplete(f.state, f.name)).details["error"]).toBe(
      "auth_complete_failed",
    );
    expect((await fetch(callback)).status).toBe(400);
    expect(f.exchanges).toHaveLength(1);
    expect(browser.open).not.toHaveBeenCalled();
  });

  it.each(["state", "issuer", "missing-issuer", "code", "path"])(
    "does not capture a manual callback with invalid %s",
    async (invalid) => {
      const f = await fixture();
      const { authorizationUrl } = await f.start();
      const callback = new URL(await f.authorize(authorizationUrl));
      const bad = new URL(callback);
      if (invalid === "state") {
        bad.searchParams.set("state", "wrong-state");
      }
      if (invalid === "issuer") {
        bad.searchParams.set("iss", "https://wrong.invalid");
      }
      if (invalid === "missing-issuer") {
        bad.searchParams.delete("iss");
      }
      if (invalid === "code") {
        bad.searchParams.delete("code");
      }
      if (invalid === "path") {
        bad.pathname = "/wrong";
      }
      expect((await fetch(bad)).status).toBe(invalid === "path" ? 404 : 400);
      await expect(
        completeAuthFromInput(f.name, undefined, { runtime: f.runtime }),
      ).rejects.toThrow("No OAuth callback received yet");
      expect(f.exchanges).toHaveLength(0);
      expect(hasPendingAuth(f.name, f.runtime)).toBe(true);
      expect((await fetch(callback)).status).toBe(200);
      expect(await completeAuthFromInput(f.name, undefined, { runtime: f.runtime })).toBe(
        "authenticated",
      );
    },
  );

  it("reports a captured denial without callback payloads and allows consent to be retried", async () => {
    const f = await fixture();
    const { authorizationUrl } = await f.start();
    const callback = new URL(await f.authorize(authorizationUrl));
    const denied = new URL(callback);
    denied.searchParams.set("error", "access_denied");
    denied.searchParams.set("error_description", `denied ${callback.href}`);
    const response = await fetch(denied);
    expect(await response.text()).toContain("Authorization Failed");
    const result = await executeAuthComplete(f.state, f.name);
    expect(result.details["error"]).toBe("auth_complete_failed");
    expect(result.details["authenticated"]).toBeUndefined();
    expect(resultText(result)).toContain("denied or failed");
    expect(JSON.stringify(result)).not.toContain(callback.href);
    expect(JSON.stringify(result)).not.toContain(requireValue(callback.searchParams.get("code")));
    expect(f.exchanges).toHaveLength(0);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(true);
    expect((await fetch(callback)).status).toBe(200);
    expect((await executeAuthComplete(f.state, f.name)).details["authenticated"]).toBe(true);
  });

  it("lets pasted completion finish authentication already waiting for the browser", async () => {
    const f = await fixture();
    const shown = Promise.withResolvers<string>();
    const handedOff = Promise.withResolvers<null>();
    const authenticating = settled(
      authenticate(f.name, f.definition.url, f.definition, {
        runtime: f.runtime,
        onAuthorizationUrl: async (url) => {
          shown.resolve(url);
          await handedOff.promise;
        },
      }),
    );
    const callback = await f.authorize(await shown.promise);
    try {
      expect(await completeAuthFromInput(f.name, callback, { runtime: f.runtime })).toBe(
        "authenticated",
      );
    } finally {
      handedOff.resolve(null);
    }
    expect(await authenticating).toEqual({ status: "fulfilled", value: "authenticated" });
    expect(f.exchanges).toHaveLength(1);
  });

  it("shares concurrent starts before a pending browser flow is published", async () => {
    const f = await fixture();
    const [first, second] = await Promise.all([f.start(), f.start()]);
    expect(first.authorizationUrl).toBe(second.authorizationUrl);
    const callback = await f.authorize(first.authorizationUrl);
    expect((await fetch(callback)).status).toBe(200);
    expect(await completeAuthFromInput(f.name, undefined, { runtime: f.runtime })).toBe(
      "authenticated",
    );
    expect(f.exchanges).toHaveLength(1);
  });

  it("replaces an in-flight same-URL start when OAuth configuration changes", async () => {
    const f = await fixture();
    const definition = (scope: string) => ({
      ...f.definition,
      auth: "oauth" as const,
      oauth: { scope },
    });
    f.controls.holdRegistration = true;
    const first = settled(
      startAuth(f.name, f.definition.url, definition("read"), { runtime: f.runtime }),
    );
    await expect.poll(() => f.controls.registrationHeld).toBe(true);
    f.controls.holdRegistration = false;
    const replacement = await startAuth(f.name, f.definition.url, definition("read write"), {
      runtime: f.runtime,
    });
    expect(scopes(new URL(replacement.authorizationUrl).searchParams.get("scope"))).toEqual([
      "read",
      "write",
    ]);
    expect(await first).toHaveProperty("status", "rejected");
    f.controls.releaseRegistration();
    const callback = await f.authorize(replacement.authorizationUrl);
    expect((await fetch(callback)).status).toBe(200);
    expect(await completeAuthFromInput(f.name, undefined, { runtime: f.runtime })).toBe(
      "authenticated",
    );
    expect(f.exchanges).toHaveLength(1);
  });

  it("replaces an in-flight same-URL start when the discovered scope widens", async () => {
    const f = await fixture();
    const binding = { serverName: f.name, serverUrl: f.definition.url, runtime: f.runtime };
    recordOAuthDiscovery(binding, { scope: "read" });
    f.controls.holdRegistration = true;
    const first = settled(f.start());
    await expect.poll(() => f.controls.registrationHeld).toBe(true);
    recordOAuthDiscovery(binding, { scope: "read write" });
    f.controls.holdRegistration = false;
    const replacement = await f.start();
    expect(scopes(new URL(replacement.authorizationUrl).searchParams.get("scope"))).toEqual([
      "read",
      "write",
    ]);
    expect(await first).toHaveProperty("status", "rejected");
    f.controls.releaseRegistration();
  });

  it("keeps requested scope when an in-flight wider challenge replaces the start", async () => {
    const f = await fixture();
    const definition = (scope: string) => ({
      ...f.definition,
      auth: "oauth" as const,
      oauth: { scope },
    });
    recordOAuthChallenge(
      { serverName: f.name, serverUrl: f.definition.url, runtime: f.runtime },
      new InsufficientScopeError({ requiredScope: "write" }),
    );
    const initial = await startAuth(f.name, f.definition.url, definition("read"), {
      runtime: f.runtime,
    });
    expect(scopes(new URL(initial.authorizationUrl).searchParams.get("scope"))).toEqual([
      "read",
      "write",
    ]);
    f.controls.holdRegistration = true;
    const inFlight = settled(
      startAuth(f.name, f.definition.url, definition("read write"), { runtime: f.runtime }),
    );
    await expect.poll(() => f.controls.registrationHeld).toBe(true);
    f.controls.holdRegistration = false;
    recordOAuthChallenge(
      { serverName: f.name, serverUrl: f.definition.url, runtime: f.runtime },
      new InsufficientScopeError({ requiredScope: "admin" }),
    );
    const replacement = await startAuth(f.name, f.definition.url, definition("read write"), {
      runtime: f.runtime,
    });
    expect(scopes(new URL(replacement.authorizationUrl).searchParams.get("scope"))).toEqual([
      "admin",
      "read",
      "write",
    ]);
    expect(await inFlight).toHaveProperty("status", "rejected");
    f.controls.releaseRegistration();
  });

  it.each(["captured", "pasted"] as const)(
    "shares concurrent %s completion without replaying the authorization code",
    async (mode) => {
      const f = await fixture();
      const callback = await f.authorize((await f.start()).authorizationUrl);
      expect((await fetch(callback)).status).toBe(200);
      f.controls.holdToken = true;
      const first = settled(
        completeAuthFromInput(f.name, mode === "pasted" ? callback : undefined, {
          runtime: f.runtime,
        }),
      );
      await expect.poll(() => f.exchanges.length).toBe(1);
      const second = settled(
        completeAuthFromInput(f.name, mode === "pasted" ? callback : undefined, {
          runtime: f.runtime,
        }),
      );
      f.controls.releaseToken();
      expect(await first).toEqual({ status: "fulfilled", value: "authenticated" });
      expect(await second).toEqual({ status: "fulfilled", value: "authenticated" });
      expect(f.exchanges).toHaveLength(1);
    },
  );

  it("does not accept a different callback while a code exchange is in flight", async () => {
    const f = await fixture();
    const callback = await f.authorize((await f.start()).authorizationUrl);
    f.controls.holdToken = true;
    const completing = settled(completeAuthFromInput(f.name, callback, { runtime: f.runtime }));
    await expect.poll(() => f.exchanges.length).toBe(1);
    const different = new URL(callback);
    different.searchParams.set("code", "different-code");
    const result = await settled(
      completeAuthFromInput(f.name, different.href, { runtime: f.runtime }),
    );
    f.controls.releaseToken();
    expect(result).toHaveProperty("status", "rejected");
    expect(await completing).toEqual({ status: "fulfilled", value: "authenticated" });
    expect(f.exchanges).toHaveLength(1);
  });

  it.each(["default", "custom"] as const)(
    "cancels the native token HTTP request when %s code exchange is aborted",
    async (mode) => {
      const f = await fixture();
      const tokenSignals: AbortSignal[] = [];
      const nativeFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        const signal = init?.signal;
        if (signal && new URL(input instanceof Request ? input.url : input).pathname === "/token") {
          tokenSignals.push(signal);
        }
        return nativeFetch(input, init);
      });
      const customTokenSignals: AbortSignal[] = [];
      const runtime =
        mode === "default"
          ? createOAuthRuntime()
          : createOAuthRuntime({
              fetch: (input, init) => {
                const signal = init?.signal;
                if (
                  signal &&
                  new URL(input instanceof Request ? input.url : input).pathname === "/token"
                ) {
                  customTokenSignals.push(signal);
                }
                return fetch(input, init);
              },
            });
      cleanups.push(() => shutdownOAuth(runtime));
      const { authorizationUrl } = await startAuth(f.name, f.definition.url, f.definition, {
        runtime,
      });
      const callback = await f.authorize(authorizationUrl);
      f.controls.holdToken = true;
      const controller = new AbortController();
      const reason = new Error("completion cancelled");
      const completion = settled(
        completeAuthFromInput(f.name, callback, {
          runtime,
          signal: controller.signal,
        }),
      );
      await expect.poll(() => f.exchanges.length).toBe(1);
      controller.abort(reason);
      const outcome = await completion;
      assert(outcome.status === "rejected");
      expect(outcome.reason).toBe(reason);
      await expect.poll(() => f.controls.tokenRequestAborted).toBe(true);
      expect(tokenSignals).toHaveLength(1);
      expect(tokenSignals[0]?.aborted).toBe(true);
      expect(customTokenSignals).toHaveLength(mode === "custom" ? 1 : 0);
      expect(customTokenSignals.every((signal) => signal.aborted)).toBe(true);
      f.controls.releaseToken();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(f.exchanges).toHaveLength(1);
      expect((await f.stored())?.tokens).toBeUndefined();
      expect(hasPendingAuth(f.name, runtime)).toBe(false);
    },
  );

  it("logs out and releases the pending callback even when the credential record is damaged", async () => {
    const f = await fixture();
    const callback = await f.authorize((await f.start()).authorizationUrl);
    const identity = { serverName: f.name, serverUrl: f.definition.url };
    const store = await getAuthSecretStore("fitch-mcp-adapter.oauth");
    const account = getAuthEntryAccount(identity);
    await store.write(account, JSON.stringify({ tokens: null }));
    await expect(f.stored()).rejects.toThrow("Invalid OAuth credential record");

    await removeAuth(identity, { runtime: f.runtime });
    expect(await store.read(account)).toBeUndefined();
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect((await fetch(callback)).status).toBe(400);
  });

  it("cancels an unpublished start before logout removes its credentials", async () => {
    const f = await fixture();
    f.controls.holdRegistration = true;
    const starting = settled(f.start());
    try {
      await expect.poll(() => f.controls.registrationHeld).toBe(true);
      await removeAuth({ serverName: f.name, serverUrl: f.definition.url }, { runtime: f.runtime });
    } finally {
      f.controls.releaseRegistration();
    }
    expect(await starting).toHaveProperty("status", "rejected");
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(await f.stored()).toBeUndefined();
  });

  it("replaces an unpublished start without letting it replace the newer flow", async () => {
    const older = await fixture();
    const newer = await fixture("modern", older.name);
    older.controls.holdRegistration = true;
    const starting = settled(older.start());
    await expect.poll(() => older.controls.registrationHeld).toBe(true);
    const replacement = await startAuth(newer.name, newer.definition.url, newer.definition, {
      runtime: older.runtime,
    });
    older.controls.releaseRegistration();
    expect(await starting).toHaveProperty("status", "rejected");
    const callback = await newer.authorize(replacement.authorizationUrl);
    expect((await fetch(callback)).status).toBe(200);
    expect(await completeAuthFromInput(older.name, undefined, { runtime: older.runtime })).toBe(
      "authenticated",
    );
    expect(newer.exchanges).toHaveLength(1);
    expect(await older.stored()).toBeUndefined();
  });

  it("cancels a joining start caller without cancelling the shared start", async () => {
    const f = await fixture();
    f.controls.holdRegistration = true;
    const starting = f.start();
    await expect.poll(() => f.controls.registrationHeld).toBe(true);
    const controller = new AbortController();
    const joining = settled(
      startAuth(f.name, f.definition.url, f.definition, {
        runtime: f.runtime,
        signal: controller.signal,
      }),
    );
    controller.abort(new Error("joining caller cancelled"));
    expect(await joining).toHaveProperty("reason.message", "joining caller cancelled");
    f.controls.releaseRegistration();
    const callback = await f.authorize((await starting).authorizationUrl);
    expect((await fetch(callback)).status).toBe(200);
    expect(await completeAuthFromInput(f.name, undefined, { runtime: f.runtime })).toBe(
      "authenticated",
    );
    expect(f.exchanges).toHaveLength(1);
  });

  it("keeps a newer captured flow when an older code exchange settles", async () => {
    const a = await fixture();
    const b = await fixture("legacy", a.name);
    const callbackA = await a.authorize((await a.start()).authorizationUrl);
    expect((await fetch(callbackA)).status).toBe(200);
    a.controls.holdToken = true;
    const older = settled(completeAuthFromInput(a.name, undefined, { runtime: a.runtime }));
    await expect.poll(() => a.exchanges.length).toBe(1);
    const newer = await startAuth(a.name, b.definition.url, b.definition, { runtime: a.runtime });
    expect((await fetch(await b.authorize(newer.authorizationUrl))).status).toBe(200);
    a.controls.releaseToken();
    expect((await older).status).toBe("rejected");
    expect(hasPendingAuth(a.name, a.runtime)).toBe(true);
    expect(await completeAuthFromInput(a.name, undefined, { runtime: a.runtime })).toBe(
      "authenticated",
    );
    expect(b.exchanges).toHaveLength(1);
  });

  it("reports the authorization deadline to an external callback waiter", async () => {
    const f = await fixture();
    const waiting = Promise.withResolvers<AbortSignal>();
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: async () => ({
          redirectUrl: `${f.origin}/callback`,
          waitForCallback: async (signal) => {
            assert.ok(signal);
            waiting.resolve(signal);
            await once(signal, "abort");
            signal.throwIfAborted();
            return {};
          },
          dispose: vi.fn<() => void>(),
        }),
      },
    });
    cleanups.push(() => shutdownOAuth(runtime));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      await startAuth(f.name, f.definition.url, f.definition, { runtime });
      const completion = settled(completeAuthFromInput(f.name, undefined, { runtime }));
      const signal = await waiting.promise;
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(() => signal.throwIfAborted()).toThrow("OAuth authorization expired");
      const outcome = await completion;
      assert.equal(outcome.status, "rejected");
      expect(outcome.reason).toBe(signal.reason);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["logout", "shutdown", "timeout"])(
    "discards captured callbacks on %s without clearing another runtime",
    async (cleanup) => {
      const a = await fixture();
      const b = await fixture();
      const callbackB = await b.authorize((await b.start()).authorizationUrl);
      expect((await fetch(callbackB)).status).toBe(200);
      let callbackA: string;
      // Keep native HTTP progressing while installing the real auth expiry timer.
      // Node 24.20's fetch uses setTimeout for idle-socket validation; freezing it
      // deadlocks startAuth before this test can advance the five-minute clock.
      if (cleanup === "timeout") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      }
      try {
        callbackA = await a.authorize((await a.start()).authorizationUrl);
        expect((await fetch(callbackA)).status).toBe(200);
        if (cleanup === "logout") {
          await removeAuth(
            { serverName: a.name, serverUrl: a.definition.url },
            { runtime: a.runtime },
          );
        }
        if (cleanup === "shutdown") {
          await shutdownOAuth(a.runtime);
        }
        if (cleanup === "timeout") {
          await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        }
      } finally {
        vi.useRealTimers();
      }
      expect(hasPendingAuth(a.name, a.runtime)).toBe(false);
      expect((await fetch(callbackA)).status).toBe(400);
      expect((await executeAuthComplete(a.state, a.name)).details["authenticated"]).toBeUndefined();
      expect((await executeAuthComplete(b.state, b.name)).details["authenticated"]).toBe(true);
      expect(a.exchanges).toHaveLength(0);
      expect(b.exchanges).toHaveLength(1);
    },
  );

  for (const path of ["url", "query", "fragment"] as const) {
    it.each(invalidCallbacks)(
      `${path} validates callback errors before presentation: %s`,
      async (invalid) => {
        const f = await fixture();
        f.controls.issuerRequired = invalid !== "unexpected-issuer";
        const callback = invalidErrorCallback(
          (await f.start()).authorizationUrl,
          f.origin,
          invalid,
        );
        const input = {
          url: callback.href,
          query: callback.search,
          fragment: `${callback.origin}${callback.pathname}#${callback.search.slice(1)}`,
        }[path];
        const result = await settled(completeAuthFromInput(f.name, input, { runtime: f.runtime }));
        expect(result).toHaveProperty("status", "rejected");
        expect(result).toHaveProperty(
          "reason.message",
          expect.not.stringContaining("UNTRUSTED_ERROR_MARKER"),
        );
        assert(result.status === "rejected");
        const reason: unknown = result.reason;
        expect(String(reason)).not.toContain("UNTRUSTED_ISSUER");
        expect(hasPendingAuth(f.name, f.runtime)).toBe(
          invalid.includes("state") || invalid === "missing-issuer",
        );
        expect(f.exchanges).toHaveLength(0);
      },
    );
  }

  it.each(invalidCallbacks)(
    "http validates callback errors before presentation: %s",
    async (invalid) => {
      const f = await fixture();
      f.controls.issuerRequired = invalid !== "unexpected-issuer";
      const callback = invalidErrorCallback((await f.start()).authorizationUrl, f.origin, invalid);
      const response = await fetch(callback);
      expect(response.status).toBe(400);
      const html = await response.text();
      expect(html).not.toContain("UNTRUSTED_ERROR_MARKER");
      expect(html).not.toContain("UNTRUSTED_ISSUER");
      expect(hasPendingAuth(f.name, f.runtime)).toBe(true);
      expect(f.exchanges).toHaveLength(0);
    },
  );

  it.each(invalidCallbacks)(
    "automatic validates callback errors before presentation: %s",
    async (invalid) => {
      const f = await fixture();
      f.controls.issuerRequired = invalid !== "unexpected-issuer";
      const controller = new AbortController();
      browser.open.mockImplementation(async (url: string) => {
        const response = await fetch(invalidErrorCallback(url, f.origin, invalid));
        expect(response.status).toBe(400);
        const html = await response.text();
        expect(html).not.toContain("UNTRUSTED_ERROR_MARKER");
        expect(html).not.toContain("UNTRUSTED_ISSUER");
        if (invalid.includes("state")) {
          controller.abort(new Error("wrong state did not settle the waiter"));
        }
      });
      const result = await settled(
        authenticate(f.name, f.definition.url, f.definition, {
          runtime: f.runtime,
          signal: controller.signal,
        }),
      );
      expect(result).toHaveProperty("status", "rejected");
      expect(result).toHaveProperty(
        "reason.message",
        expect.not.stringContaining("UNTRUSTED_ERROR_MARKER"),
      );
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
      expect(f.exchanges).toHaveLength(0);
    },
  );

  it("presents only a verified manual provider denial and preserves the existing retry policy", async () => {
    const f = await fixture();
    const description = "<script>legitimate denial</script>";
    const { authorizationUrl } = await f.start();
    const callback = denialCallback(authorizationUrl, f.origin, description);
    const response = await fetch(callback);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("&lt;script&gt;legitimate denial&lt;/script&gt;");
    expect(html).not.toContain(description);
    await expect(
      completeAuthFromInput(f.name, callback.href, { runtime: f.runtime }),
    ).rejects.toThrow(description);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(true);
    expect(
      await completeAuthFromInput(f.name, await f.authorize(authorizationUrl), {
        runtime: f.runtime,
      }),
    ).toBe("authenticated");
    expect(f.exchanges).toHaveLength(1);
  });

  it("presents only a verified automatic provider denial and preserves the existing retry policy", async () => {
    const f = await fixture();
    const description = "<script>legitimate denial</script>";
    f.definition.auth = "oauth";
    await f.seed("basic");
    await f.connect();
    await f.call();
    browser.open.mockImplementation(async (url: string) => {
      const response = await fetch(denialCallback(url, f.origin, description));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("&lt;script&gt;legitimate denial&lt;/script&gt;");
    });
    await expect(
      authenticate(f.name, f.definition.url, f.definition, { runtime: f.runtime }),
    ).rejects.toThrow(description);
    expect(browser.open).toHaveBeenCalledTimes(1);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(f.request()?.challenge?.requiredScope).toBe("write");
    expect(f.exchanges).toHaveLength(0);
  });

  it("isolates concurrent callback states and issuers and rejects wrong endpoints and late callbacks", async () => {
    const a = await fixture();
    const b = await fixture();
    const first = await a.start();
    const second = await b.start();
    const callbackA = new URL(await a.authorize(first.authorizationUrl));
    const callbackB = new URL(await b.authorize(second.authorizationUrl));
    const wrongEndpoint = new URL(callbackA);
    wrongEndpoint.pathname = "/wrong";
    expect((await fetch(wrongEndpoint)).status).toBe(404);
    const mixed = new URL(callbackA);
    mixed.searchParams.set("iss", b.origin);
    mixed.searchParams.set("error", "MARKER");
    mixed.searchParams.delete("code");
    const rejected = await fetch(mixed);
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain("MARKER");
    expect(hasPendingAuth(a.name, a.runtime)).toBe(true);
    expect(hasPendingAuth(b.name, b.runtime)).toBe(true);
    expect((await fetch(callbackB)).status).toBe(200);
    expect(await completeAuthFromInput(b.name, callbackB.href, { runtime: b.runtime })).toBe(
      "authenticated",
    );
    expect(await completeAuthFromInput(a.name, callbackA.href, { runtime: a.runtime })).toBe(
      "authenticated",
    );
    expect((await a.stored())?.tokens?.issuer).toBe(a.origin);
    expect((await b.stored())?.tokens?.issuer).toBe(b.origin);
    expect((await fetch(callbackA)).status).toBe(400);
    expect((await fetch(callbackB)).status).toBe(400);
    expect(a.exchanges).toHaveLength(1);
    expect(b.exchanges).toHaveLength(1);
  });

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
      const f = await fixture();
      f.definition.auth = "oauth";
      await f.seed("basic");
      f.controls.holdEffect = true;
      f.signIn();
      const host = await createLifecycleHost();
      cleanups.push(async () => {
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
      let received!: () => void;
      const headers = new Promise<void>((resolve) => {
        received = resolve;
      });
      const nativeFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
        const response = await nativeFetch(...args);
        if (response.headers.has("x-accepted-effect")) {
          received();
        }
        return response;
      });
      const effect = host
        .tool("mcp")
        .execute("effect", { action: "call", tool: f.toolName("effect"), args: {} });
      await headers;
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

  it("carries native offline_access additions through the frozen step-up code exchange", async () => {
    const f = await fixture();
    f.definition.auth = "oauth";
    f.definition.oauth = { scope: "basic" };
    f.controls.offlineAccess = true;
    await f.seed("basic");
    await f.connect();
    await f.call();
    const authorizationUrl = await f.manual();
    const requested = scopes(new URL(authorizationUrl).searchParams.get("scope"));
    expect(requested).toEqual(["basic", "offline_access", "write"]);
    expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual(requested);
    expect(scopes(f.request()?.requestedScope)).toEqual(requested);
    expect((await f.call()).details["error"]).toBeUndefined();
  });

  for (const era of ["legacy", "modern"] as const) {
    it.each(["handshake", "tools/list", "prompts/list", "resources/list"])(
      `${era} activates a fresh runtime's stored token at %s without consent`,
      async (phase) => {
        const f = await fixture(era);
        await f.seed("basic write");
        const handshake = era === "legacy" ? "initialize" : "server/discover";
        const method = phase === "handshake" ? handshake : phase;
        f.controls.protectedMethod = method;
        expect((await f.connect()).status).toBe("connected");
        expect(f.requests.filter((r) => r.method === method)).toHaveLength(2);
        expect(f.exchanges).toHaveLength(0);
        expect(browser.open).not.toHaveBeenCalled();
        f.controls.protectedMethod = "";
        await f.manager.reconnect(
          f.name,
          f.definition,
          requireValue(f.manager.getConnection(f.name)),
        );
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(1);
      },
    );
    it.each([401, 403])(
      `${era} manual first-tool %s handoff needs no extra sign-in to use the saved token`,
      async (status) => {
        const f = await fixture(era);
        f.controls.challengeStatus = status;
        if (status === 401) {
          f.controls.accessScope = "basic";
        }
        await f.connect();
        expect((await f.call()).details["error"]).toBe("auth_required");
        const { authorizationUrl } = await f.start();
        const callback = await f.authorize(authorizationUrl);
        expect(
          (await executeAuthComplete(f.state, f.name, callback)).details["authenticated"],
        ).toBe(true);
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
        expect(f.authorizations).toHaveLength(1);
        expect(f.exchanges).toHaveLength(1);
        expect(browser.open).not.toHaveBeenCalled();
        await f.manager.reconnect(
          f.name,
          f.definition,
          requireValue(f.manager.getConnection(f.name)),
        );
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.authorizations).toHaveLength(1);
        expect(f.exchanges).toHaveLength(1);
      },
    );
  }

  it.each(["tools/list", "prompts/list", "resources/list"])(
    "completes modern implicit manual auth after a protected %s catalog",
    async (method) => {
      const f = await fixture("modern");
      f.controls.protectedMethod = method;
      expect((await f.connect()).status).toBe("needs-auth");
      await f.manual();
      expect((await f.connect()).status).toBe("connected");
      expect(f.exchanges).toHaveLength(1);
      expect(browser.open).not.toHaveBeenCalled();
    },
  );

  for (const status of [404, 405]) {
    it(`does not use SSE fallback for mandatory tools/list catalog HTTP${status}`, async () => {
      const f = await fixture("modern");
      f.controls.catalogFailure = { method: "tools/list", status };
      await expect(f.connect()).rejects.toMatchObject({ status });
      expect(
        f.http.filter((request) => request.method === "GET" && request.path === "/mcp"),
      ).toHaveLength(0);
      expect(f.requests.filter((request) => request.method === "server/discover")).toHaveLength(1);
      expect(f.request()).toBeUndefined();
    });
    it.each(["prompts/list", "resources/list"])(
      `does not use SSE fallback for optional %s catalog HTTP${status}`,
      async (method) => {
        const f = await fixture("modern");
        f.controls.catalogFailure = { method, status };
        expect((await f.connect()).status).toBe("connected");
        expect(
          f.http.filter((request) => request.method === "GET" && request.path === "/mcp"),
        ).toHaveLength(0);
        expect(f.requests.filter((request) => request.method === "server/discover")).toHaveLength(
          1,
        );
        expect(f.request()).toBeUndefined();
      },
    );
  }

  it("allows a retired native operation to retain its late scope challenge until explicit shutdown", async () => {
    const f = await fixture();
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
    const a = await fixture("legacy", "a");
    const b = await fixture("legacy", "a|b");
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

  it("does not mask a mandatory catalog failure with an optional catalog auth challenge", async () => {
    const f = await fixture("modern");
    f.controls.catalogFailure = { method: "tools/list", status: 405 };
    f.controls.protectedMethod = "prompts/list";
    await expect(f.connect()).rejects.toMatchObject({ status: 405 });
    expect(f.requests.filter((request) => request.method === "tools/list")).toHaveLength(1);
    expect(f.requests.filter((request) => request.method === "server/discover")).toHaveLength(1);
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.exchanges).toHaveLength(0);
  });

  it("joins auth after another caller activates the provider before a late anonymous rejection", async () => {
    const f = await fixture();
    f.controls.accessScope = "basic";
    f.controls.holdAnonymous = true;
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    let releaseBrowser!: () => void;
    const browserGate = new Promise<void>((resolve) => {
      releaseBrowser = resolve;
    });
    browser.open.mockImplementation(async (url: string) => {
      await browserGate;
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
    releaseBrowser();
    expect((await late).details["error"]).toBeUndefined();
    expect((await first).details["error"]).toBeUndefined();
    expect(browser.open).toHaveBeenCalledTimes(1);
    expect(f.exchanges).toHaveLength(1);
    expect(f.requests.filter((request) => request.method === "tools/call")).toHaveLength(6);
  });

  it.each([{ oauth: false }, { auth: false }, { disabled: true }] satisfies ServerEntry[])(
    "does not retain a live challenge after OAuth is disabled: %j",
    async (options) => {
      const f = await fixture();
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

  it("unions explicit configured, granted, and challenged scopes without adding unrelated advertised permissions", async () => {
    const f = await fixture();
    f.definition.auth = "oauth";
    f.definition.oauth = { scope: "configured" };
    await f.seed("basic");
    f.controls.advertisedScopes.push("unrelated");
    await f.connect();
    await f.call();
    const authorizationUrl = await f.manual();
    expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toEqual([
      "basic",
      "configured",
      "write",
    ]);
    expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual([
      "basic",
      "configured",
      "write",
    ]);
    expect(f.definition.oauth.scope).toBe("configured");
    expect((await f.call()).details["error"]).toBeUndefined();
  });

  it.each(["proxy", "direct"] as const)(
    "%s stops a denied automatic permission flow without dispatching again",
    async (host) => {
      const f = await fixture("modern");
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

  it("removes the HTTP waiter's issuer context at its callback timeout", async () => {
    await fixture(); // Own callback-server cleanup without replacing the production listener.
    await ensureCallbackServer({
      reserveState: true,
      oauthState: "timeout-state",
      validate: ({ iss }) =>
        validateAuthorizationResponseIssuer({
          iss,
          expectedIssuer: "https://auth.example.com",
          issParameterSupported: true,
        }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcome = settled(waitForCallback("timeout-state"));
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      const result = await outcome;
      expect(result).toHaveProperty("status", "rejected");
      expect(result).toHaveProperty("reason.message", expect.stringContaining("expired"));
    } finally {
      vi.useRealTimers();
    }
    const response = await fetch(
      `http://localhost:${getOAuthCallbackPort()}/callback?state=timeout-state&iss=https%3A%2F%2Fauth.example.com&error=access_denied&error_description=LATE_MARKER`,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("LATE_MARKER");
  });

  it("manual completion retires only after an accepted effect body completes", async () => {
    const f = await fixture();
    f.controls.holdEffect = true;
    let accepted!: () => void;
    const headers = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    const nativeFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const response = await nativeFetch(...args);
      if (response.headers.has("x-accepted-effect")) {
        accepted();
      }
      return response;
    });
    const old = await f.connect();
    const close = vi.spyOn(old.client, "close");
    const effect = f.call("effect");
    await headers;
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
});
