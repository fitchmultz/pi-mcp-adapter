import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import {
  authenticate,
  getOAuthRequest,
  hasPendingAuth,
  removeAuth,
  startAuth,
} from "../mcp-auth-flow.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { scopes } from "./fixtures/oauth-recovery.ts";
import { useRecoveryHarness } from "./oauth-recovery-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<(_url: string) => Promise<void>>() }));
vi.mock("open", () => ({ default: browser.open }));
const harness = useRecoveryHarness(browser.open);

describe("OAuth scope step-up, issuer anti-poisoning, retry bounds, and abort isolation", () => {
  it("carries native offline_access additions through the frozen step-up code exchange", async () => {
    const f = await harness.fixture();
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

  it("unions explicit configured, granted, and challenged scopes without adding unrelated advertised permissions", async () => {
    const f = await harness.fixture();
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

  it.each([false, true])(
    "carries a configured basic grant into manual write consent (refresh=%s)",
    async (refresh) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      f.definition.oauth = { scope: "basic" };
      await f.seed("basic", refresh);
      await f.connect();
      expect((await f.call()).details["error"]).toBe("auth_required");
      const url = await f.manual();
      expect(scopes(new URL(url).searchParams.get("scope"))).toEqual(["basic", "write"]);
      expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual(["basic", "write"]);
      expect(requireValue(f.exchanges[0]).get("grant_type")).toBe("authorization_code");
      expect((await f.stored())?.tokens?.scope).toBe("basic write");
      expect((await f.call()).details["error"]).toBeUndefined();
    },
  );

  it("forces consent when the stored basic token omits scope without changing it on observation", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    f.definition.oauth = { scope: "basic" };
    await f.seed(undefined, true);
    await f.connect();
    const before = await f.stored();
    expect((await f.call()).details["error"]).toBe("auth_required");
    expect(await f.stored()).toEqual(before);
    const url = await f.manual();
    expect(scopes(new URL(url).searchParams.get("scope"))).toEqual(["basic", "write"]);
    expect(requireValue(f.exchanges[0]).get("grant_type")).toBe("authorization_code");
    expect((await f.call()).details["error"]).toBeUndefined();
  });

  it.each(["runtime", "url"] as const)(
    "does not share permission intent across a different %s binding",
    async (binding) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      f.definition.oauth = { scope: "basic" };
      await f.seed("basic");
      await f.connect();
      await f.call();
      const other = await harness.fixture();
      const runtime = binding === "runtime" ? other.runtime : f.runtime;
      const url = binding === "url" ? other.definition.url : f.definition.url;
      expect(getOAuthRequest(f.name, url, runtime)).toBeUndefined();
      const { authorizationUrl } = await startAuth(
        f.name,
        url,
        { ...f.definition, url },
        { runtime },
      );
      expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toEqual(["basic"]);
      expect(f.request()?.challenge?.requiredScope).toBe("write");
    },
  );

  it("retains only scope intent after cancellation and rejects a changed known issuer", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    await f.seed("basic");
    await f.connect();
    await f.call();
    const controller = new AbortController();
    await expect(
      authenticate(f.name, f.definition.url, f.definition, {
        runtime: f.runtime,
        signal: controller.signal,
        onAuthorizationUrl: () => controller.abort(new Error("cancel consent")),
      }),
    ).rejects.toThrow("cancel consent");
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(f.request()?.issuer).toBe(f.origin);
    expect(f.request()?.challenge?.requiredScope).toBe("write");
    f.controls.issuerPath = "/changed";
    await expect(f.start()).rejects.toThrow("issuer changed");
    expect(f.exchanges).toHaveLength(0);
    expect(f.authorizations).toHaveLength(0);
    await removeAuth({ serverName: f.name, serverUrl: f.definition.url }, { runtime: f.runtime });
    expect(f.request()).toBeUndefined();
  });

  it("does not poison native M2M recovery with a rejected discovery issuer", async () => {
    const f = await harness.fixture("modern");
    f.definition.oauth = {
      grantType: "client_credentials",
      clientId: "machine",
      clientSecret: "secret",
    };
    await f.seed("basic");
    await f.connect();
    expect(f.request()).toBeUndefined();
    const before = await f.stored();
    f.controls.issuerPath = "/changed";
    expect((await f.call()).details["error"]).toBe("call_failed");
    expect(f.authorizations).toHaveLength(0);
    expect(f.exchanges).toHaveLength(0);
    expect(await f.stored()).toEqual(before);
    expect(f.requests.filter((request) => request.method === "tools/call")).toHaveLength(2);
    f.controls.issuerPath = "";
    await f.manager.reconnect(f.name, f.definition, requireValue(f.manager.getConnection(f.name)));
    expect((await f.call()).details["error"]).toBeUndefined();
    expect(f.request()?.issuer).toBe(f.origin);
    expect(f.authorizations).toHaveLength(0);
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.exchanges).toHaveLength(1);
    expect(requireValue(f.exchanges[0]).get("grant_type")).toBe("client_credentials");
    expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual(["basic", "write"]);
    expect(f.requests.filter((request) => request.method === "tools/call")).toHaveLength(4);
  });

  it("does not poison a fresh scope request with a rejected discovery issuer", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    await f.seed("basic");
    await f.connect();
    expect((await f.call()).details["error"]).toBe("auth_required");
    expect(f.request()?.issuer).toBeUndefined();
    const before = await f.stored();
    f.controls.issuerPath = "/changed";
    await expect(f.start()).rejects.toThrow("issuer changed");
    expect(f.authorizations).toHaveLength(0);
    expect(f.exchanges).toHaveLength(0);
    expect(await f.stored()).toEqual(before);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    f.controls.issuerPath = "";
    const restarting = f.start();
    await expect(restarting).resolves.toHaveProperty("authorizationUrl", expect.any(String));
    const { authorizationUrl } = await restarting;
    expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toEqual(["basic", "write"]);
    expect(f.request()?.issuer).toBe(f.origin);
    expect((await f.stored())?.tokens).toEqual(before?.tokens);
    expect(f.authorizations).toHaveLength(0);
    expect(f.exchanges).toHaveLength(0);
    await f.manual();
    expect(f.authorizations).toHaveLength(1);
    expect(f.exchanges).toHaveLength(1);
    expect((await f.stored())?.tokens?.scope).toBe("basic write");
    expect((await f.call()).details["error"]).toBeUndefined();
  });

  it("skips redundant probeAuthDiscovery when a challenge already captured resource metadata", async () => {
    const f = await harness.fixture("modern");
    f.definition.auth = "oauth";
    await f.seed("basic");
    await f.connect();
    const discoverBefore = f.requests.filter((r) => r.method === "server/discover").length;
    await f.call();
    expect(f.request()?.challenge?.resourceMetadataUrl).toBeInstanceOf(URL);
    await f.start();
    const discoverAfter = f.requests.filter((r) => r.method === "server/discover").length;
    expect(discoverAfter).toBe(discoverBefore);
  });

  it("shares one automatic flow and replacement between concurrent challenged callers", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    await f.seed("basic");
    f.signIn();
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    const started = await f.connect();
    const results = await Promise.all([f.call(), f.call()]);
    for (const result of results) {
      expect(result.details["error"]).toBeUndefined();
    }
    expect(browser.open).toHaveBeenCalledTimes(1);
    expect(f.exchanges).toHaveLength(1);
    expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(4);
    expect(f.manager.inFlightCount(started)).toBe(0);
  });

  it("does not give an initial-auth invocation another consent for its later scope challenge", async () => {
    const f = await harness.fixture();
    f.controls.protectedMethod = "initialize";
    f.signIn();
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    expect((await f.connect()).status).toBe("needs-auth");
    expect((await f.call()).details["error"]).toBe("auth_required");
    expect(browser.open).toHaveBeenCalledTimes(1);
    expect(f.exchanges).toHaveLength(1);
    expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(1);
    expect(f.request()?.challenge?.requiredScope).toBe("write");
  });

  it("does not turn a warm refresh fetch failure into automatic consent or tool replay", async () => {
    const f = await harness.fixture("modern");
    f.definition.auth = "oauth";
    f.definition.retryOnTransportFailure = true;
    await f.seed("basic", true);
    f.controls.tokenFailure = true;
    f.controls.toolStatuses = [401];
    f.signIn();
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    await f.connect();
    expect((await f.call()).details["error"]).toBe("call_failed");
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.authorizations).toHaveLength(0);
    expect(f.exchanges).toHaveLength(1);
    expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(1);
  });

  it.each([false, true])(
    "keeps native M2M step-up and retry exhaustion (implicit=%s)",
    async (implicit) => {
      const f = await harness.fixture("modern");
      if (!implicit) {
        f.definition.auth = "oauth";
      }
      f.definition.oauth = {
        grantType: "client_credentials",
        clientId: "machine",
        clientSecret: "secret",
      };
      await f.seed("basic");
      f.settings.autoAuth = true;
      await f.connect();
      expect((await f.call()).details["error"]).toBeUndefined();
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(implicit ? 3 : 2);
      expect(f.exchanges.map((p) => p.get("grant_type"))).toEqual(["client_credentials"]);
      expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual(["basic", "write"]);
      f.controls.toolStatuses = [403, 403, 403];
      expect((await f.call()).details["error"]).toBe("call_failed");
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(implicit ? 5 : 4);
      expect(f.exchanges).toHaveLength(2);
      expect(browser.open).not.toHaveBeenCalled();
    },
  );

  it("keeps exhausted native interactive 401 terminal with autoAuth enabled", async () => {
    const f = await harness.fixture("modern");
    f.definition.auth = "oauth";
    await f.seed("basic", true);
    f.controls.toolStatuses = [401, 401];
    f.signIn();
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    await f.connect();
    expect((await f.call()).details["error"]).toBe("call_failed");
    expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
    expect(f.exchanges).toHaveLength(1);
    expect(requireValue(f.exchanges[0]).get("grant_type")).toBe("refresh_token");
    expect(browser.open).not.toHaveBeenCalled();
  });

  it.each([null, "basic"] as const)(
    "keeps a %s issued scope truthful and limits each later invocation",
    async (grant) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      f.definition.oauth = { scope: "basic" };
      await f.seed("basic");
      f.controls.issuedScope = grant;
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      for (let invocation = 1; invocation <= 2; invocation++) {
        expect((await f.call()).details["error"]).toBe("auth_required");
        expect(browser.open).toHaveBeenCalledTimes(invocation);
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(invocation * 2);
        expect(f.exchanges).toHaveLength(invocation);
        expect((await f.stored())?.tokens?.scope).toBe(grant ?? undefined);
        expect(f.request()?.challenge?.requiredScope).toBe("write");
      }
    },
  );

  it.each([undefined, "basic"] as const)(
    "bounds a missing/same required scope (%s) without fabricated grants",
    async (required) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      f.definition.oauth = { scope: "basic" };
      await f.seed("basic", true);
      f.controls.requiredScope = required;
      f.controls.toolStatuses = [403, 403];
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      expect((await f.call()).details["error"]).toBe("auth_required");
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
      expect(f.exchanges).toHaveLength(1);
      expect(requireValue(f.exchanges[0]).get("grant_type")).toBe("refresh_token");
      expect(browser.open).not.toHaveBeenCalled();
      expect((await f.stored())?.tokens?.scope).toBe("basic");
    },
  );

  for (const era of ["legacy", "modern"] as const) {
    it.each([403, 401, 404, 503, 0] as const)(
      `${era} post-auth %s is terminal without stacking transport/session retries`,
      async (second) => {
        const f = await harness.fixture(era);
        f.definition.auth = "oauth";
        f.definition.retryOnTransportFailure = true;
        await f.seed("basic");
        f.controls.toolStatuses = [403, second];
        f.signIn();
        f.settings.autoAuth = true;
        f.state.ui = f.ui;
        await f.connect();
        const errors: Record<number, string> = {
          403: "auth_required",
          401: "call_failed",
          404: "call_failed",
          503: "ambiguous_outcome",
          0: "ambiguous_outcome",
        };
        expect((await f.call()).details["error"]).toBe(errors[second]);
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
        expect(browser.open).toHaveBeenCalledTimes(1);
        expect(f.exchanges).toHaveLength(1);
      },
    );

    it(`${era} transport/session recovery never replays an unknown write or restarts auth`, async () => {
      const f = await harness.fixture(era);
      f.definition.auth = "oauth";
      f.definition.retryOnTransportFailure = true;
      await f.seed("basic");
      f.controls.toolStatuses = [era === "legacy" ? 404 : 503, 403];
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      expect((await f.call()).details["error"]).toBe(
        era === "legacy" ? "auth_required" : "ambiguous_outcome",
      );
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(
        era === "legacy" ? 2 : 1,
      );
      expect(browser.open).not.toHaveBeenCalled();
      const request = f.request();
      expect(request === undefined).toBe(era === "modern");
      expect(request?.challenge?.requiredScope).toBe(era === "legacy" ? "write" : undefined);
    });
  }

  it.each(["discovery", "callback", "token"] as const)(
    "aborts scope authorization during %s without late token saves or dispatch",
    async (phase) => {
      const f = await harness.fixture("modern");
      f.definition.auth = "oauth";
      await f.seed("basic");
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      const before = await f.stored();
      const saveTokens = vi.spyOn(McpOAuthProvider.prototype, "saveTokens");
      const controller = new AbortController();
      if (phase === "discovery") {
        f.controls.holdDiscovery = true;
      }
      if (phase === "token") {
        f.controls.holdToken = true;
        f.signIn();
        f.manager.setTransportHooks({
          fetch: (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            return fetch(input, url.pathname === "/token" ? { ...init, signal: null } : init);
          },
        });
      }
      const call = f.call("write", controller.signal);
      await expect
        .poll(
          () =>
            ({
              discovery: f.controls.discoveryHeld,
              callback: browser.open.mock.calls.length > 0,
              token: f.exchanges.length > 0,
            })[phase],
        )
        .toBe(true);
      controller.abort(new Error("caller cancelled"));
      expect((await call).details["error"]).toBe("aborted");
      expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
      f.controls.releaseToken();
      await expect.poll(() => saveTokens.mock.calls.length).toBe(phase === "token" ? 1 : 0);
      const saves = await Promise.allSettled(
        saveTokens.mock.results.map((result) => {
          assert(result.type === "return");
          return result.value;
        }),
      );
      for (const save of saves) {
        expect(save).toHaveProperty("status", "rejected");
        expect(save).toHaveProperty("reason", expect.any(Error));
        expect(save).toHaveProperty("reason.message", expect.stringContaining("no longer active"));
      }
      expect((await f.stored())?.tokens).toEqual(before?.tokens);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(1);
      expect(f.request()?.challenge?.requiredScope).toBe("write");
    },
  );

  it.each(["abort", "deadline"] as const)(
    "keeps auth-driven reconnect shared after one caller's %s",
    async (cancellation) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      await f.seed("basic");
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      browser.open.mockImplementation(async (url: string) => {
        f.controls.holdCatalog = true;
        f.definition.requestTimeoutMs = 3000;
        await fetch(await f.authorize(url));
      });
      const controller = new AbortController();
      const callerSignal =
        cancellation === "deadline" ? AbortSignal.timeout(300) : controller.signal;
      const first = f.call("write", callerSignal);
      await expect.poll(() => f.controls.catalogHeld).toBe(true);
      const second = f.call("effect");
      if (cancellation === "abort") {
        controller.abort(new Error("caller cancelled"));
      }
      expect((await first).details["error"]).toBe("aborted");
      f.controls.holdCatalog = false;
      f.controls.releaseCatalog();
      expect((await second).details["error"]).toBeUndefined();
      expect(f.requests.filter((r) => r.name === "write")).toHaveLength(1);
      expect(f.requests.filter((r) => r.name === "effect")).toHaveLength(1);
    },
  );
});
