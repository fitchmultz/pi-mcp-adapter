import assert from "node:assert/strict";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { hasPendingAuth } from "../../mcp-oauth-runtime.ts";
import {
  authenticate,
  completeAuthFromInput,
  createOAuthRuntime,
  shutdownOAuth,
  startAuth,
  type OAuthExternalCallbackRegistration,
  type OAuthExternalCallbackResult,
} from "../../public-runtime.ts";
import { createOAuthRecoveryFixture, settled } from "../fixtures/oauth-recovery.ts";

vi.mock("open", () => ({ default: async () => undefined }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const RECEIVER_URL = "https://receiver.example/x/pi.auth/callback";

async function createExternalOAuthFixture(
  prefix: string,
  register: (input: {
    serverName: string;
    serverUrl: string;
    expectedState: string;
    dispose: () => void;
  }) => Promise<OAuthExternalCallbackRegistration | undefined>,
) {
  const fixture = await createOAuthRecoveryFixture("legacy", `${prefix}-${crypto.randomUUID()}`);
  onTestFinished(fixture.dispose);
  const dispose = vi.fn<() => void>();
  const runtime = createOAuthRuntime({
    externalCallback: {
      register: (input) => register({ ...input, dispose }),
    },
  });
  onTestFinished(() => shutdownOAuth(runtime));
  const start = () =>
    startAuth(fixture.name, fixture.definition.url, fixture.definition, { runtime });
  return { fixture, runtime, dispose, start };
}

describe("external OAuth callbacks", () => {
  it("preserves the runtime's fetch when the manager has no fetch hook", async () => {
    const fixture = await createOAuthRecoveryFixture("legacy", `fetch-${crypto.randomUUID()}`);
    onTestFinished(fixture.dispose);
    const fetchFn = vi.fn<typeof globalThis.fetch>(globalThis.fetch);
    const runtime = createOAuthRuntime({ fetch: fetchFn });
    onTestFinished(() => shutdownOAuth(runtime));
    fixture.manager.setOAuthRuntime(runtime);
    fixture.manager.setTransportHooks({});
    fixture.manager.setTransportHooks(undefined);
    const { name, definition } = fixture;
    const { authorizationUrl } = await startAuth(name, definition.url, definition, { runtime });
    await completeAuthFromInput(name, await fixture.authorize(authorizationUrl), { runtime });
    const paths = fetchFn.mock.calls.map(
      ([input]) => new URL(input instanceof Request ? input.url : input).pathname,
    );
    expect(paths).toContain("/.well-known/oauth-authorization-server");
    expect(paths).toContain("/token");
  });

  it.each([true, false])(
    "replaces a denied external callback without iss (issuer required: %s)",
    async (issuerRequired) => {
      const states: string[] = [];
      const { fixture, runtime, dispose, start } = await createExternalOAuthFixture(
        "denied",
        async ({ expectedState, dispose: onDispose }) => {
          states.push(expectedState);
          return {
            redirectUrl: RECEIVER_URL,
            waitForCallback: async () => ({ state: expectedState, error: "access_denied" }),
            dispose: onDispose,
          };
        },
      );
      fixture.controls.issuerRequired = issuerRequired;
      const first = await start();
      expect(await start()).toEqual(first);
      await expect(completeAuthFromInput(fixture.name, undefined, { runtime })).rejects.toThrow(
        "access_denied",
      );
      expect(hasPendingAuth(fixture.name, runtime)).toBe(false);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(fixture.exchanges).toHaveLength(0);
      const second = await start();
      expect(states).toHaveLength(2);
      expect(states[1]).not.toBe(states[0]);
      expect(new URL(second.authorizationUrl).searchParams.get("state")).toBe(states[1]);
    },
  );

  it.each([
    { failure: "receiver disconnected", error: "receiver disconnected" },
    { failure: "receiver cancelled", error: "receiver cancelled" },
    { failure: "state mismatch", error: "OAuth state mismatch" },
    { failure: "missing code", error: "OAuth callback missing authorization code" },
    { failure: "missing issuer", error: 'requires the RFC 9207 "iss" parameter' },
    { failure: "issuer mismatch", error: "does not match the discovered issuer" },
  ])("releases a failed receiver before a fresh sign-in: $failure", async ({ failure, error }) => {
    const controller = new AbortController();
    const { fixture, runtime, dispose, start } = await createExternalOAuthFixture(
      "receiver",
      async ({ expectedState, dispose: onDispose }) => ({
        redirectUrl: RECEIVER_URL,
        waitForCallback: async () => {
          if (failure === "missing issuer") {
            return { state: expectedState, code: "missing-issuer" };
          }
          if (failure === "issuer mismatch") {
            return { state: expectedState, code: "code", iss: "https://wrong.invalid" };
          }
          if (failure === "state mismatch") {
            return { state: "wrong-state", code: "code" };
          }
          if (failure === "missing code") {
            return { state: expectedState };
          }
          if (failure === "receiver cancelled") {
            controller.abort(new Error(failure));
          }
          throw new Error("receiver disconnected");
        },
        dispose: onDispose,
      }),
    );
    const first = await start();
    await expect(
      completeAuthFromInput(fixture.name, undefined, { runtime, signal: controller.signal }),
    ).rejects.toThrow(error);
    expect(dispose).toHaveBeenCalledTimes(1);
    const second = await start();
    expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
    await completeAuthFromInput(fixture.name, await fixture.authorize(second.authorizationUrl), {
      runtime,
    });
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("shuts down without waiting for a receiver and disposes its late registration once", async () => {
    const registering = Promise.withResolvers<OAuthExternalCallbackRegistration>();
    const started = Promise.withResolvers<undefined>();
    const dispose = vi.fn<() => void>();
    const runtime = createOAuthRuntime({
      externalCallback: {
        register: () => {
          started.resolve(undefined);
          return registering.promise;
        },
      },
    });
    const pending = startAuth("late", "https://example.test/mcp", undefined, { runtime });
    await started.promise;
    const stopping = shutdownOAuth(runtime);
    await expect(pending).rejects.toThrow("OAuth runtime stopped");
    await stopping;
    registering.resolve({
      redirectUrl: RECEIVER_URL,
      waitForCallback: async () => ({}),
      dispose,
    });
    await registering.promise;
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("lets a pasted redirect complete a pending external browser wait exactly once", async () => {
    const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
    const { fixture, runtime, dispose } = await createExternalOAuthFixture(
      "paste",
      async ({ dispose: onDispose }) => ({
        redirectUrl: RECEIVER_URL,
        waitForCallback: () => callback.promise,
        dispose: onDispose,
      }),
    );
    const result = await authenticate(fixture.name, fixture.definition.url, fixture.definition, {
      runtime,
      onAuthorizationUrl: async (url) => {
        await completeAuthFromInput(fixture.name, await fixture.authorize(url), { runtime });
      },
    });
    expect(result).toBe("authenticated");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("joins a pasted redirect completion from an external callback waiter", async () => {
    const waiting = Promise.withResolvers<undefined>();
    const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
    const { fixture, runtime, dispose, start } = await createExternalOAuthFixture(
      "wait",
      async ({ dispose: onDispose }) => ({
        redirectUrl: RECEIVER_URL,
        waitForCallback: () => {
          waiting.resolve(undefined);
          return callback.promise;
        },
        dispose: onDispose,
      }),
    );
    const { authorizationUrl } = await start();
    const waiter = settled(
      completeAuthFromInput(fixture.name, undefined, { runtime, waitForCallback: true }),
    );
    await waiting.promise;
    fixture.controls.holdToken = true;
    const pasted = completeAuthFromInput(fixture.name, await fixture.authorize(authorizationUrl), {
      runtime,
    });
    await expect.poll(() => fixture.exchanges.length).toBe(1);
    fixture.controls.releaseToken();
    expect(await pasted).toBe("authenticated");
    expect(await waiter).toEqual({ status: "fulfilled", value: "authenticated" });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it("rejects a different external callback while a pasted exchange is in flight", async () => {
    const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
    let expectedState = "";
    const { fixture, runtime, dispose, start } = await createExternalOAuthFixture(
      "mismatch",
      async ({ expectedState: state, dispose: onDispose }) => {
        expectedState = state;
        return {
          redirectUrl: RECEIVER_URL,
          waitForCallback: () => callback.promise,
          dispose: onDispose,
        };
      },
    );
    const { authorizationUrl } = await start();
    const waiter = settled(
      completeAuthFromInput(fixture.name, undefined, { runtime, waitForCallback: true }),
    );
    const callbackUrl = await fixture.authorize(authorizationUrl);
    fixture.controls.holdToken = true;
    const pasted = completeAuthFromInput(fixture.name, callbackUrl, { runtime });
    await expect.poll(() => fixture.exchanges.length).toBe(1);
    callback.resolve({ state: expectedState, iss: fixture.origin, code: "different-code" });
    expect(await waiter).toHaveProperty(
      "reason.message",
      `A different OAuth callback is already completing for ${fixture.name}`,
    );
    fixture.controls.releaseToken();
    expect(await pasted).toBe("authenticated");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  it.each([true, false])(
    "completes automatic OAuth with registration available: %s",
    async (external) => {
      const callback = Promise.withResolvers<OAuthExternalCallbackResult>();
      let expectedState = "";
      let capturedInput: { serverName: string; serverUrl: string } | undefined;
      const { fixture, runtime, dispose } = await createExternalOAuthFixture(
        "external",
        async ({ serverName, serverUrl, expectedState: state, dispose: onDispose }) => {
          capturedInput = { serverName, serverUrl };
          expectedState = state;
          return external
            ? {
                redirectUrl: RECEIVER_URL,
                waitForCallback: () => callback.promise,
                dispose: onDispose,
              }
            : undefined;
        },
      );
      const fetchFn = vi.fn<typeof globalThis.fetch>(globalThis.fetch);
      fixture.manager.setTransportHooks({ fetch: fetchFn });
      fixture.manager.setOAuthRuntime(runtime);
      const result = await authenticate(fixture.name, fixture.definition.url, fixture.definition, {
        runtime,
        onAuthorizationUrl: async (url) => {
          const destination = new URL(await fixture.authorize(url));
          const params = destination.searchParams;
          expect(params.get("state")).toBe(expectedState);
          expect(external ? destination.origin + destination.pathname : destination.hostname).toBe(
            external ? RECEIVER_URL : "localhost",
          );
          if (external) {
            const code = params.get("code");
            const iss = params.get("iss");
            assert(code !== null && iss !== null);
            callback.resolve({ code, iss, state: expectedState });
          } else {
            const response = await fetch(destination);
            assert.equal(response.status, 200);
            await response.text();
          }
        },
      });
      expect(capturedInput).toEqual({
        serverName: fixture.name,
        serverUrl: fixture.definition.url,
      });
      expect(result).toBe("authenticated");
      expect(fixture.exchanges).toHaveLength(1);
      expect(
        fetchFn.mock.calls.some(
          ([input]) => new URL(input instanceof Request ? input.url : input).pathname === "/token",
        ),
      ).toBe(true);
      expect(dispose).toHaveBeenCalledTimes(external ? 1 : 0);
    },
  );
});
