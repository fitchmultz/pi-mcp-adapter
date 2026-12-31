import assert from "node:assert/strict";
import { validateAuthorizationResponseIssuer } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { authenticate, completeAuthFromInput, hasPendingAuth } from "../mcp-auth-flow.ts";
import { ensureCallbackServer, waitForCallback } from "../mcp-callback-server.ts";
import { getOAuthCallbackPort } from "../mcp-oauth-provider.ts";
import { denialCallback, settled } from "./fixtures/oauth-recovery.ts";
import { useRecoveryHarness } from "./oauth-recovery-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<(_url: string) => Promise<void>>() }));
vi.mock("open", () => ({ default: browser.open }));
const harness = useRecoveryHarness(browser.open);

const invalidCallbacks = [
  "wrong-state",
  "missing-state",
  "wrong-issuer",
  "missing-issuer",
  "trailing-slash",
  "unexpected-issuer",
] as const;

type InvalidCallback = (typeof invalidCallbacks)[number];

function invalidErrorCallback(
  authorizationUrl: string,
  origin: string,
  invalid: InvalidCallback,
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

const manualErrorCases: Array<["url" | "query" | "fragment", InvalidCallback]> = [
  ...invalidCallbacks.map((invalid): ["url", InvalidCallback] => ["url", invalid]),
  ["query", "wrong-state"],
  ["query", "wrong-issuer"],
  ["fragment", "wrong-state"],
  ["fragment", "wrong-issuer"],
];

describe("OAuth callback error validation, issuer verification, and isolation", () => {
  it.each(manualErrorCases)(
    "%s validates callback errors before presentation: %s",
    async (path, invalid) => {
      const f = await harness.fixture();
      f.controls.issuerRequired = invalid !== "unexpected-issuer";
      const callback = invalidErrorCallback((await f.start()).authorizationUrl, f.origin, invalid);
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

  it.each(invalidCallbacks)(
    "http validates callback errors before presentation: %s",
    async (invalid) => {
      const f = await harness.fixture();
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
      const f = await harness.fixture();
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

  it("rejects unverifiable HTTP and manual errors without metadata while keeping code fallback", async () => {
    const f = await harness.fixture();
    f.controls.metadataAbsent = true;
    const { authorizationUrl } = await f.start();
    const callback = denialCallback(authorizationUrl, f.origin, "UNVERIFIABLE_MARKER");

    const response = await fetch(callback);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("UNVERIFIABLE_MARKER");

    const codeCallback = await f.authorize(authorizationUrl);
    expect(await completeAuthFromInput(f.name, codeCallback, { runtime: f.runtime })).toBe(
      "authenticated",
    );

    const second = await f.start();
    const manualCallback = denialCallback(second.authorizationUrl, f.origin, "UNVERIFIABLE_MARKER");
    await expect(
      completeAuthFromInput(f.name, manualCallback.href, { runtime: f.runtime }),
    ).rejects.toThrow("Cannot verify");
  });

  it("presents only a verified manual provider denial and preserves the existing retry policy", async () => {
    const f = await harness.fixture();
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
    const f = await harness.fixture();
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
    const a = await harness.fixture();
    const b = await harness.fixture();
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

  it("removes the HTTP waiter's issuer context at its callback timeout", async () => {
    await harness.fixture();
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
});
