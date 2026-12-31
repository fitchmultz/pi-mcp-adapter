import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { InsufficientScopeError } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import * as authStorage from "../mcp-auth.ts";
import * as callbackServer from "../mcp-callback-server.ts";
import { getAuthEntryAccount } from "../credential-payloads.ts";
import { getAuthSecretStore } from "../keyring-store.ts";
import {
  authenticate,
  completeAuthFromInput,
  createOAuthRuntime,
  hasPendingAuth,
  recordOAuthChallenge,
  removeAuth,
  shutdownOAuth,
  startAuth,
} from "../mcp-auth-flow.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { recordOAuthDiscovery } from "../mcp-oauth-runtime.ts";
import { executeAuthComplete, executeAuthStart } from "../proxy-modes.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { resultText, scopes, settled } from "./fixtures/oauth-recovery.ts";
import { useRecoveryHarness } from "./oauth-recovery-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<(_url: string) => Promise<void>>() }));
vi.mock("open", () => ({ default: browser.open }));
const harness = useRecoveryHarness(browser.open);

function expectOrderedCleanupFailure(
  outcome: PromiseSettledResult<unknown>,
  primary: Error,
  cleanup: Error,
  expectedPrimaryMessage: string,
): void {
  assert(outcome.status === "rejected" && outcome.reason instanceof AggregateError);
  expect(outcome.reason.message).toContain(expectedPrimaryMessage);
  expect(outcome.reason.message).toContain(cleanup.message);
  expect(outcome.reason.errors).toEqual([primary, cleanup]);
  expect(outcome.reason.errors[0]).toBe(primary);
  expect(outcome.reason.errors[1]).toBe(cleanup);
  expect(outcome.reason.cause).toBe(cleanup);
}

describe("OAuth manual handoff, pending flow concurrency, and cleanup failures", () => {
  it("manual auth-start keeps its five-minute flow after the originating tool ends", async () => {
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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

  it.each(["state", "issuer", "missing-issuer", "code", "path"] as const)(
    "does not capture a manual callback with invalid %s",
    async (invalid) => {
      const f = await harness.fixture();
      const { authorizationUrl } = await f.start();
      const callback = new URL(await f.authorize(authorizationUrl));
      const bad = new URL(callback);
      if (invalid === "state") {
        bad.searchParams.set("state", "wrong-state");
      } else if (invalid === "issuer") {
        bad.searchParams.set("iss", "https://wrong.invalid");
      } else if (invalid === "missing-issuer") {
        bad.searchParams.delete("iss");
      } else if (invalid === "code") {
        bad.searchParams.delete("code");
      } else {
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
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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

  it("replaces a narrower pending authorization URL when a 401 records a wider discovered scope", async () => {
    const f = await harness.fixture();
    const binding = { serverName: f.name, serverUrl: f.definition.url, runtime: f.runtime };
    recordOAuthDiscovery(binding, {
      resourceMetadataUrl: new URL(`${f.origin}/.well-known/oauth-protected-resource`),
      scope: "read",
    });
    const first = await f.start();
    expect(scopes(new URL(first.authorizationUrl).searchParams.get("scope"))).toEqual(["read"]);
    recordOAuthDiscovery(binding, { scope: "write" });
    const second = await f.start();
    expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
    expect(scopes(new URL(second.authorizationUrl).searchParams.get("scope"))).toEqual(["write"]);
  });

  it("keeps requested scope when an in-flight wider challenge replaces the start", async () => {
    const f = await harness.fixture();
    const definition = (scope: string) => ({
      ...f.definition,
      auth: "oauth" as const,
      oauth: { scope },
    });
    const binding = { serverName: f.name, serverUrl: f.definition.url, runtime: f.runtime };
    recordOAuthChallenge(binding, new InsufficientScopeError({ requiredScope: "write" }));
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
    recordOAuthChallenge(binding, new InsufficientScopeError({ requiredScope: "admin" }));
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

  it("replaces a stale pending URL and verifier when a wider challenge arrives", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    f.definition.oauth = { scope: "basic" };
    await f.seed("basic");
    await f.connect();
    await f.call();
    const first = await f.start();
    expect(scopes(new URL(first.authorizationUrl).searchParams.get("scope"))).toEqual([
      "basic",
      "write",
    ]);
    f.controls.requiredScope = "admin";
    await f.call();
    const replaced = await f.start();
    expect(scopes(new URL(replaced.authorizationUrl).searchParams.get("scope"))).toEqual([
      "admin",
      "basic",
      "write",
    ]);
    expect(new URL(replaced.authorizationUrl).searchParams.get("state")).not.toBe(
      new URL(first.authorizationUrl).searchParams.get("state"),
    );
    expect(new URL(replaced.authorizationUrl).searchParams.get("code_challenge")).not.toBe(
      new URL(first.authorizationUrl).searchParams.get("code_challenge"),
    );
    const staleCallback = await f.authorize(first.authorizationUrl);
    expect((await fetch(staleCallback)).status).toBe(400);
    const callback = await f.authorize(replaced.authorizationUrl);
    expect(await completeAuthFromInput(f.name, callback, { runtime: f.runtime })).toBe(
      "authenticated",
    );
    expect(scopes((await f.stored())?.tokens?.scope)).toEqual(["admin", "basic", "write"]);
    expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual(["admin", "basic", "write"]);
    expect(f.request()?.challenge).toBeUndefined();
    expect((await f.call()).details["error"]).toBeUndefined();
  });

  it.each(["captured", "pasted"] as const)(
    "shares concurrent %s completion without replaying the authorization code",
    async (mode) => {
      const f = await harness.fixture();
      const callback = await f.authorize((await f.start()).authorizationUrl);
      expect((await fetch(callback)).status).toBe(200);
      f.controls.holdToken = true;
      const input = mode === "pasted" ? callback : undefined;
      const first = settled(completeAuthFromInput(f.name, input, { runtime: f.runtime }));
      await expect.poll(() => f.exchanges.length).toBe(1);
      const second = settled(completeAuthFromInput(f.name, input, { runtime: f.runtime }));
      f.controls.releaseToken();
      expect(await first).toEqual({ status: "fulfilled", value: "authenticated" });
      expect(await second).toEqual({ status: "fulfilled", value: "authenticated" });
      expect(f.exchanges).toHaveLength(1);
    },
  );

  it("does not accept a different callback while a code exchange is in flight", async () => {
    const f = await harness.fixture();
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
      const f = await harness.fixture();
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
      harness.addCleanup(() => shutdownOAuth(runtime));
      const { authorizationUrl } = await startAuth(f.name, f.definition.url, f.definition, {
        runtime,
      });
      const callback = await f.authorize(authorizationUrl);
      f.controls.holdToken = true;
      const controller = new AbortController();
      const reason = new Error("completion cancelled");
      const completion = settled(
        completeAuthFromInput(f.name, callback, { runtime, signal: controller.signal }),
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
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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
    const older = await harness.fixture();
    const newer = await harness.fixture("modern", older.name);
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
    const f = await harness.fixture();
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

  it("honors a second caller's abort on deduped authenticate without cancelling the first", async () => {
    const f = await harness.fixture();
    const shown = Promise.withResolvers<string>();
    const releaseBrowser = Promise.withResolvers<boolean>();
    browser.open.mockImplementationOnce(async (url: string) => {
      shown.resolve(url);
      await releaseBrowser.promise;
      expect((await fetch(await f.authorize(url))).status).toBe(200);
    });
    const first = authenticate(f.name, f.definition.url, f.definition, { runtime: f.runtime });
    await shown.promise;
    const secondController = new AbortController();
    const second = settled(
      authenticate(f.name, f.definition.url, f.definition, {
        runtime: f.runtime,
        signal: secondController.signal,
      }),
    );
    secondController.abort(new Error("second caller cancelled"));
    expect(await second).toHaveProperty("reason.message", "second caller cancelled");
    releaseBrowser.resolve(true);
    expect(await first).toBe("authenticated");
    expect(f.exchanges).toHaveLength(1);
  });

  it("keeps a newer captured flow when an older code exchange settles", async () => {
    const a = await harness.fixture();
    const b = await harness.fixture("legacy", a.name);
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
    const f = await harness.fixture();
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
    harness.addCleanup(() => shutdownOAuth(runtime));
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

  it.each(["logout", "shutdown", "timeout"] as const)(
    "discards captured callbacks on %s without clearing another runtime",
    async (cleanup) => {
      const a = await harness.fixture();
      const b = await harness.fixture();
      const callbackB = await b.authorize((await b.start()).authorizationUrl);
      expect((await fetch(callbackB)).status).toBe(200);
      let callbackA: string;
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
        } else if (cleanup === "shutdown") {
          await shutdownOAuth(a.runtime);
        } else {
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

  it("reports credential store guidance when auth-start lookup and cleanup both fail", async () => {
    const f = await harness.fixture();
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "unavailable");
    try {
      const result = await executeAuthStart(f.state, f.name);
      expect(result.details["error"]).toBe("auth_start_failed");
      expect(result.details["message"]).toContain("Configure or unlock the OS credential store");
      expect(resultText(result)).toContain("Configure or unlock the OS credential store");
      expect(resultText(result)).toContain("OAuth startup cleanup failed");
      expect(JSON.stringify(result)).not.toContain("simulated secure credential store unavailable");
      expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retains ordered errors and the cleanup cause when callback binding and startup cleanup fail", async () => {
    const f = await harness.fixture();
    const occupied = createServer();
    await new Promise<void>((resolve) => {
      occupied.listen(0, "127.0.0.1", resolve);
    });
    harness.addCleanup(
      () =>
        new Promise<void>((resolve) => {
          occupied.close(() => resolve());
        }),
    );
    const address = occupied.address();
    assert(address !== null && typeof address !== "string");
    f.definition.oauth = { redirectUri: `http://127.0.0.1:${address.port}/callback` };
    const binding = vi.spyOn(callbackServer, "ensureCallbackServer");
    const cleanup = new Error("state cleanup unavailable");
    vi.spyOn(authStorage, "clearOAuthState").mockRejectedValueOnce(cleanup);

    const outcome = await settled(f.start());
    const recorded = binding.mock.settledResults[0];
    assert(recorded?.type === "rejected" && recorded.value instanceof Error);
    expect(recorded.value).toHaveProperty("cause.code", "EADDRINUSE");
    expectOrderedCleanupFailure(outcome, recorded.value, cleanup, "already in use");
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(f.exchanges).toHaveLength(0);
  });

  it.each(["client-lookup", "token-persistence", "cancellation"] as const)(
    "retains ordered errors and the cleanup cause when %s and cleanup fail",
    async (failure) => {
      const f = await harness.fixture();
      const cleanup = new Error("state cleanup unavailable");
      let primary: Error;
      let outcome: PromiseSettledResult<unknown>;
      let callback: string | undefined;

      if (failure === "client-lookup") {
        primary = new Error("client credentials unavailable");
        vi.spyOn(McpOAuthProvider.prototype, "clientInformation").mockRejectedValueOnce(primary);
        vi.spyOn(authStorage, "clearOAuthStateIfMatching").mockRejectedValueOnce(cleanup);
        outcome = await settled(f.start());
      } else if (failure === "token-persistence") {
        const { authorizationUrl } = await f.start();
        callback = await f.authorize(authorizationUrl);
        primary = new Error("token persistence unavailable");
        vi.spyOn(McpOAuthProvider.prototype, "saveTokens").mockRejectedValueOnce(primary);
        vi.spyOn(authStorage, "clearOAuthStateIfMatching").mockRejectedValueOnce(cleanup);
        outcome = await settled(completeAuthFromInput(f.name, callback, { runtime: f.runtime }));
      } else {
        const controller = new AbortController();
        primary = new Error("consent cancelled");
        outcome = await settled(
          authenticate(f.name, f.definition.url, f.definition, {
            runtime: f.runtime,
            signal: controller.signal,
            onAuthorizationUrl: () => {
              vi.spyOn(authStorage, "clearOAuthStateIfMatching").mockRejectedValueOnce(cleanup);
              controller.abort(primary);
            },
          }),
        );
      }

      expectOrderedCleanupFailure(outcome, primary, cleanup, primary.message);
      expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
      expect(f.exchanges).toHaveLength(failure === "token-persistence" ? 1 : 0);
      expect((await f.stored())?.tokens).toBeUndefined();
      expect(browser.open).not.toHaveBeenCalled();
      expect(
        callback !== undefined
          ? (await fetch(callback)).status
          : f.http.some((request) => request.path.startsWith("/.well-known/")),
      ).toBe(failure === "token-persistence" ? 400 : true);
    },
  );
});
