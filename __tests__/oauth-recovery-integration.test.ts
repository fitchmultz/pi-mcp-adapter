import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { InsufficientScopeError } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as callbackServer from "../mcp-callback-server.ts";
import * as authStorage from "../mcp-auth.ts";
import {
  startAuth,
  completeAuthFromInput,
  authenticate,
  hasPendingAuth,
  getOAuthRequest,
  removeAuth,
} from "../mcp-auth-flow.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { executeAuthStart } from "../proxy-modes.ts";
import type { ServerEntry } from "../types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import {
  createOAuthRecoveryFixture,
  content,
  resultText,
  scopes,
  settled,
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

describe("OAuth permission recovery through native HTTP and production hosts", () => {
  it("reports credential store guidance when auth-start lookup and cleanup both fail", async () => {
    const f = await fixture();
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
    const f = await fixture();
    const occupied = createServer();
    await new Promise<void>((resolve) => {
      occupied.listen(0, "127.0.0.1", resolve);
    });
    cleanups.push(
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
    assert(outcome.status === "rejected" && outcome.reason instanceof AggregateError);
    const recorded = binding.mock.settledResults[0];
    assert(recorded?.type === "rejected" && recorded.value instanceof Error);
    expect(recorded.value).toHaveProperty("cause.code", "EADDRINUSE");
    expect(outcome.reason.message).toContain("already in use");
    expect(outcome.reason.message).toContain("state cleanup unavailable");
    expect(outcome.reason.errors).toEqual([recorded.value, cleanup]);
    expect(outcome.reason.errors[0]).toBe(recorded.value);
    expect(outcome.reason.errors[1]).toBe(cleanup);
    expect(outcome.reason.cause).toBe(cleanup);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(f.exchanges).toHaveLength(0);
  });

  it("retains ordered errors and the cleanup cause when native client lookup and startup cleanup fail", async () => {
    const f = await fixture();
    const primary = new Error("client credentials unavailable");
    const cleanup = new Error("state cleanup unavailable");
    vi.spyOn(McpOAuthProvider.prototype, "clientInformation").mockRejectedValueOnce(primary);
    vi.spyOn(authStorage, "clearOAuthStateIfMatching").mockRejectedValueOnce(cleanup);

    const outcome = await settled(f.start());
    assert(outcome.status === "rejected" && outcome.reason instanceof AggregateError);
    expect(outcome.reason.message).toContain("client credentials unavailable");
    expect(outcome.reason.message).toContain("state cleanup unavailable");
    expect(outcome.reason.errors).toEqual([primary, cleanup]);
    expect(outcome.reason.errors[0]).toBe(primary);
    expect(outcome.reason.errors[1]).toBe(cleanup);
    expect(outcome.reason.cause).toBe(cleanup);
    expect(f.http.some((request) => request.path.startsWith("/.well-known/"))).toBe(true);
    expect(f.exchanges).toHaveLength(0);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
  });

  it("retains ordered errors and the cleanup cause when token persistence and completion cleanup fail", async () => {
    const f = await fixture();
    const { authorizationUrl } = await f.start();
    const callback = await f.authorize(authorizationUrl);
    const primary = new Error("token persistence unavailable");
    const cleanup = new Error("state cleanup unavailable");
    vi.spyOn(McpOAuthProvider.prototype, "saveTokens").mockRejectedValueOnce(primary);
    vi.spyOn(authStorage, "clearOAuthStateIfMatching").mockRejectedValueOnce(cleanup);

    const outcome = await settled(completeAuthFromInput(f.name, callback, { runtime: f.runtime }));
    assert(outcome.status === "rejected" && outcome.reason instanceof AggregateError);
    expect(outcome.reason.message).toContain("token persistence unavailable");
    expect(outcome.reason.message).toContain("state cleanup unavailable");
    expect(outcome.reason.errors).toEqual([primary, cleanup]);
    expect(outcome.reason.errors[0]).toBe(primary);
    expect(outcome.reason.errors[1]).toBe(cleanup);
    expect(outcome.reason.cause).toBe(cleanup);
    expect(f.exchanges).toHaveLength(1);
    expect((await f.stored())?.tokens).toBeUndefined();
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect((await fetch(callback)).status).toBe(400);
  });

  it("retains ordered errors and the cleanup cause when cancellation and callback cleanup fail", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const primary = new Error("consent cancelled");
    const cleanup = new Error("state cleanup unavailable");
    const outcome = await settled(
      authenticate(f.name, f.definition.url, f.definition, {
        runtime: f.runtime,
        signal: controller.signal,
        onAuthorizationUrl: () => {
          vi.spyOn(authStorage, "clearOAuthStateIfMatching").mockRejectedValueOnce(cleanup);
          controller.abort(primary);
        },
      }),
    );

    assert(outcome.status === "rejected" && outcome.reason instanceof AggregateError);
    expect(outcome.reason.message).toContain("consent cancelled");
    expect(outcome.reason.message).toContain("state cleanup unavailable");
    expect(outcome.reason.errors).toEqual([primary, cleanup]);
    expect(outcome.reason.errors[0]).toBe(primary);
    expect(outcome.reason.errors[1]).toBe(cleanup);
    expect(outcome.reason.cause).toBe(cleanup);
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(f.exchanges).toHaveLength(0);
    expect(browser.open).not.toHaveBeenCalled();
  });

  it.each(["tools/list", "prompts/list", "resources/list"])(
    "activates implicit OAuth for protected %s",
    async (method) => {
      const f = await fixture();
      f.controls.protectedMethod = method;
      expect((await f.connect()).status).toBe("needs-auth");
      await f.manual();
      await f.manager.close(f.name);
      expect((await f.connect()).status).toBe("connected");
      expect(f.exchanges).toHaveLength(1);
    },
  );

  it("uses a saved token after wholly public bootstrap and a first protected tool", async () => {
    const f = await fixture();
    await f.seed("basic write");
    expect((await f.connect()).status).toBe("connected");
    expect((await f.call()).details["error"]).toBeUndefined();
    expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
    expect(f.exchanges).toHaveLength(0);
  });

  it.each([false, true])(
    "carries a configured basic grant into manual write consent (refresh=%s)",
    async (refresh) => {
      const f = await fixture();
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

  it("validates issuer before provider error on the authenticate callback path", async () => {
    const f = await fixture();
    const marker = "UNTRUSTED_CALLBACK_MARKER";
    browser.open.mockImplementation(async (url: string) => {
      const response = await fetch(denialCallback(url, "http://wrong.invalid", marker));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(marker);
    });
    const outcome = await settled(
      authenticate(f.name, f.definition.url, f.definition, { runtime: f.runtime }),
    );
    expect(outcome).toHaveProperty("status", "rejected");
    expect(outcome).toHaveProperty("reason.message", expect.not.stringContaining(marker));
    expect(hasPendingAuth(f.name, f.runtime)).toBe(false);
    expect(f.exchanges).toHaveLength(0);
  });

  it("validates issuer before provider error on the manual callback path", async () => {
    const f = await fixture();
    const marker = "UNTRUSTED_CALLBACK_MARKER";
    const { authorizationUrl } = await f.start();
    const outcome = await settled(
      completeAuthFromInput(
        f.name,
        denialCallback(authorizationUrl, "http://wrong.invalid", marker).href,
        { runtime: f.runtime },
      ),
    );
    expect(outcome).toHaveProperty("status", "rejected");
    expect(outcome).toHaveProperty("reason.message", expect.not.stringContaining(marker));
    expect(f.exchanges).toHaveLength(0);
  });

  it("validates issuer before provider error on the HTTP callback path", async () => {
    const f = await fixture();
    const marker = "UNTRUSTED_CALLBACK_MARKER";
    const { authorizationUrl } = await f.start();
    const response = await fetch(denialCallback(authorizationUrl, "http://wrong.invalid", marker));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(marker);
    expect(f.exchanges).toHaveLength(0);
  });

  for (const era of ["legacy", "modern"] as const) {
    for (const host of ["proxy", "direct"] as const) {
      it.each([
        [false, false],
        [false, true],
        [true, false],
        [true, true],
      ])(`${era} ${host} warm scope policy autoAuth=%s UI=%s`, async (autoAuth, ui) => {
        const f = await fixture(era);
        f.definition.auth = "oauth";
        await f.seed("basic");
        f.signIn();
        f.settings.autoAuth = autoAuth;
        if (ui) {
          f.state.ui = f.ui;
        }
        await f.connect();
        const result = await f.callHost(host);
        const eligible = autoAuth && ui;
        expect(result).toMatchObject(
          eligible
            ? { ok: true, data: content("write") }
            : { ok: false, error: { code: "auth_required" } },
        );
        expect(browser.open).toHaveBeenCalledTimes(eligible ? 1 : 0);
        expect(f.authorizations).toHaveLength(eligible ? 1 : 0);
        expect(f.exchanges).toHaveLength(eligible ? 1 : 0);
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(eligible ? 2 : 1);
        expect(f.authorizations.map((url) => scopes(url.searchParams.get("scope")))).toEqual(
          eligible ? [["basic", "write"]] : [],
        );
      });
    }
    it.each([401, 403])(
      `${era} first protected tool %s activates once with stored tokens and survives replacement`,
      async (status) => {
        const f = await fixture(era);
        f.controls.challengeStatus = status;
        await f.seed("basic write");
        await f.connect();
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
        const old = requireValue(f.manager.getConnection(f.name));
        await f.manager.reconnect(f.name, f.definition, old);
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
        expect(f.authorizations).toHaveLength(0);
        expect(f.exchanges).toHaveLength(0);
      },
    );
    it(`${era} first protected tool 403 activates then permits only one auth flow`, async () => {
      const f = await fixture(era);
      f.controls.challengeStatus = 403;
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      expect((await f.call()).details["error"]).toBeUndefined();
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
      expect(f.exchanges).toHaveLength(1);
    });

    it(`${era} first protected tool 401 requires a later invocation for write consent`, async () => {
      const f = await fixture(era);
      f.controls.challengeStatus = 401;
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      expect((await f.call()).details["error"]).toBe("auth_required");
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
      expect(f.exchanges).toHaveLength(1);
      expect(f.request()?.challenge?.requiredScope).toBe("write");
      expect((await f.call()).details["error"]).toBeUndefined();
      expect(browser.open).toHaveBeenCalledTimes(2);
    });
  }

  it("does not turn a warm refresh fetch failure into automatic consent or tool replay", async () => {
    const f = await fixture("modern");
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

  it("rejects an unverifiable manual error without metadata", async () => {
    const f = await fixture();
    f.controls.metadataAbsent = true;
    const { authorizationUrl } = await f.start();
    const callback = denialCallback(authorizationUrl, f.origin, "UNVERIFIABLE_MARKER");
    await expect(
      completeAuthFromInput(f.name, callback.href, { runtime: f.runtime }),
    ).rejects.toThrow("Cannot verify");
  });

  it("rejects an unverifiable HTTP error without metadata but keeps code fallback", async () => {
    const f = await fixture();
    f.controls.metadataAbsent = true;
    const { authorizationUrl } = await f.start();
    const response = await fetch(denialCallback(authorizationUrl, f.origin, "UNVERIFIABLE_MARKER"));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("UNVERIFIABLE_MARKER");
    const codeCallback = await f.authorize(authorizationUrl);
    expect(await completeAuthFromInput(f.name, codeCallback, { runtime: f.runtime })).toBe(
      "authenticated",
    );
  });

  it.each([
    "tools/call",
    "prompts/get",
    "resources/read",
    "tools/list",
    "prompts/list",
    "resources/list",
  ])("captures native %s before formatting without changing stored tokens", async (method) => {
    const f = await fixture("modern");
    f.definition.auth = "oauth";
    await f.seed("basic");
    const dir = await mkdtemp(join(tmpdir(), "oauth-trace-"));
    cleanups.unshift(() => rm(dir, { recursive: true, force: true }));
    f.manager.setTraceConfig({ enabled: true, file: join(dir, "trace.jsonl") });
    const connection = await f.connect();
    const before = await f.stored();
    f.controls.protectedMethod = method;
    f.controls.protectScope = true;
    const operations: Record<string, () => Promise<unknown>> = {
      "prompts/get": () => f.manager.getPrompt(f.name, "prompt"),
      "resources/read": () => f.manager.readResource(f.name, "test://document"),
      "tools/list": () => connection.client.listTools(undefined, { cacheMode: "refresh" }),
      "prompts/list": () => connection.client.listPrompts(undefined, { cacheMode: "refresh" }),
      "resources/list": () => connection.client.listResources(undefined, { cacheMode: "refresh" }),
      "tools/call": () => connection.client.callTool({ name: "write" }),
    };
    await expect(requireValue(operations[method])()).rejects.toBeInstanceOf(InsufficientScopeError);
    expect(f.request()?.challenge?.requiredScope).toBe("write");
    expect(await f.stored()).toEqual(before);
    expect(browser.open).not.toHaveBeenCalled();
    const { authorizationUrl } = await f.start();
    expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toEqual(["basic", "write"]);
  });

  it.each(["tools", "prompts", "resources"])(
    "retains %s list-change challenges from the native refresh",
    async (catalog) => {
      const f = await fixture();
      f.definition.auth = "oauth";
      f.controls.notifications = true;
      await f.seed("basic");
      await f.connect();
      await expect.poll(() => f.controls.stream).toBeDefined();
      f.controls.protectedMethod = `${catalog}/list`;
      f.controls.protectScope = true;
      requireValue(f.controls.stream).write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: `notifications/${catalog}/list_changed` })}\n\n`,
      );
      await expect.poll(() => f.request()?.challenge?.requiredScope).toBe("write");
      expect(f.requests.filter((r) => r.method === `${catalog}/list`)).toHaveLength(2);
      expect(browser.open).not.toHaveBeenCalled();
    },
  );

  it("captures modern pre-Protocol discovery scope and never reads credentials for a public bootstrap", async () => {
    const f = await fixture("modern");
    process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"] = "unavailable";
    try {
      expect((await f.connect()).status).toBe("connected");
    } finally {
      process.env["PI_MCP_ADAPTER_TEST_AUTH_STORE"] = "memory";
    }
    expect(f.request()).toBeUndefined();
    await f.manager.close(f.name);
    f.manager.invalidatePriorDiscovery(f.name);
    f.controls.protectedMethod = "server/discover";
    f.controls.challengeStatus = 403;
    expect((await f.connect()).status).toBe("needs-auth");
    expect(f.request()?.challenge?.requiredScope).toBe("write");
    const { authorizationUrl } = await f.start();
    expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toContain("write");
  });

  it.each([
    { auth: false },
    { oauth: false },
    { auth: "bearer", bearerToken: "header-token" },
    { headers: { Authorization: "Bearer header-token" } },
    { disabled: true },
  ] satisfies ServerEntry[])("does not recover OAuth for excluded mode %j", async (options) => {
    const f = await fixture();
    Object.assign(f.definition, options);
    f.controls.challengeStatus = 403;
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    if (!options.disabled) {
      await f.connect();
    }
    expect((await f.call()).details["error"]).toBe(
      options.disabled ? "server_disabled" : "call_failed",
    );
    expect(f.request()).toBeUndefined();
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.exchanges).toHaveLength(0);
  });

  it("keeps explicit OAuth with custom headers eligible but ordinary forbidden errors terminal", async () => {
    const f = await fixture();
    f.definition.auth = "oauth";
    f.definition.headers = { "X-Test": "yes" };
    await f.seed("basic");
    f.signIn();
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    await f.connect();
    f.controls.genericForbidden = true;
    expect((await f.call()).details["error"]).toBe("call_failed");
    expect(f.request()).toBeUndefined();
    f.controls.genericForbidden = false;
    expect((await f.call()).details["error"]).toBeUndefined();
    expect(browser.open).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "keeps native M2M step-up and retry exhaustion (implicit=%s)",
    async (implicit) => {
      const f = await fixture("modern");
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
    const f = await fixture("modern");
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

  it.each([null, "basic"])(
    "keeps a %s issued scope truthful and limits each later invocation",
    async (grant) => {
      const f = await fixture();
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

  it.each([undefined, "basic"])(
    "bounds a missing/same required scope (%s) without fabricated grants",
    async (required) => {
      const f = await fixture();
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
    it.each([403, 401, 404, 503, 0])(
      `${era} post-auth %s is terminal without stacking transport/session retries`,
      async (second) => {
        const f = await fixture(era);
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
      const f = await fixture(era);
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

  it("forces consent when the stored basic token omits scope without changing it on observation", async () => {
    const f = await fixture();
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

  it.each(["runtime", "url"])(
    "does not share permission intent across a different %s binding",
    async (binding) => {
      const f = await fixture();
      f.definition.auth = "oauth";
      f.definition.oauth = { scope: "basic" };
      await f.seed("basic");
      await f.connect();
      await f.call();
      const other = await fixture();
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
    const f = await fixture();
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
    const f = await fixture("modern");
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
    const f = await fixture();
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

  it("replaces a stale pending URL and verifier when a wider challenge arrives", async () => {
    const f = await fixture();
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
    // The old callback state was released when replaced.
    const staleCallback = await f.authorize(first.authorizationUrl);
    expect((await fetch(staleCallback)).status).toBe(400);
    // Completing the widened flow satisfies both write and admin in one consent.
    const callback = await f.authorize(replaced.authorizationUrl);
    expect(await completeAuthFromInput(f.name, callback, { runtime: f.runtime })).toBe(
      "authenticated",
    );
    expect(scopes((await f.stored())?.tokens?.scope)).toEqual(["admin", "basic", "write"]);
    expect(scopes(requireValue(f.exchanges[0]).get("scope"))).toEqual(["admin", "basic", "write"]);
    expect(f.request()?.challenge).toBeUndefined();
    expect((await f.call()).details["error"]).toBeUndefined();
  });

  it("honors a second caller's abort on deduped authenticate without cancelling the first", async () => {
    const f = await fixture();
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

  it("skips redundant probeAuthDiscovery when a challenge already captured resource metadata", async () => {
    const f = await fixture("modern");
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
    const f = await fixture();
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
    const f = await fixture();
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

  it.each(["discovery", "callback", "token"] as const)(
    "aborts scope authorization during %s without late token saves or dispatch",
    async (phase) => {
      const f = await fixture("modern");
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
        // Keep the late-response path for a custom fetch that ignores cancellation.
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

  it.each(["abort", "deadline"])(
    "keeps auth-driven reconnect shared after one caller's %s",
    async (cancellation) => {
      const f = await fixture();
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
