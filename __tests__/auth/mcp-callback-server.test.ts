/**
 * Tests for mcp-callback-server.ts - OAuth callback server
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import assert from "node:assert";
import { validateAuthorizationResponseIssuer } from "@modelcontextprotocol/client";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ensureCallbackServer,
  waitForCallback,
  cancelPendingCallback,
  stopCallbackServer,
  releaseCallbackServer,
  takeCallbackResult,
} from "../../mcp-callback-server.ts";
import { getOAuthCallbackPath, getOAuthCallbackPort } from "../../mcp-oauth-provider.ts";

async function getFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "localhost", resolve);
  });
  const address = probe.address();
  await new Promise<void>((resolve) => {
    probe.close(() => resolve());
  });
  if (address === null || typeof address === "string") {
    throw new Error("Failed to reserve a free test port");
  }
  return address.port;
}

describe("mcp-callback-server", () => {
  beforeEach(async () => {
    // Stop any running server before each test
    await stopCallbackServer();
  });

  afterEach(async () => {
    // Stop server after each test
    await stopCallbackServer();
  });

  describe("ensureCallbackServer", () => {
    it("should reserve callback state atomically with the initial bind", async () => {
      await ensureCallbackServer({ oauthState: "reserved-initial-state", reserveState: true });

      await assert.rejects(
        async () => await ensureCallbackServer({ callbackHost: "127.0.0.1" }),
        /cannot be switched while authorizations are pending/,
      );

      releaseCallbackServer("reserved-initial-state");
    });

    it("should not switch callback paths while callback state is reserved", async () => {
      await ensureCallbackServer({
        callbackPath: "/first/callback",
        oauthState: "reserved-path-state",
        reserveState: true,
      });

      await assert.rejects(
        async () => await ensureCallbackServer({ callbackPath: "/second/callback" }),
        /cannot be switched while authorizations are pending/,
      );
      assert.strictEqual(getOAuthCallbackPath(), "/first/callback");

      releaseCallbackServer("reserved-path-state");
    });

    it("should release reserved callback state when strict binding fails", async () => {
      const port = await getFreePort();
      const blocker = createServer((_req, res) => {
        res.writeHead(200);
        res.end("blocked");
      });

      await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(port, "localhost", resolve);
      });

      try {
        await assert.rejects(
          async () =>
            await ensureCallbackServer({
              strictPort: true,
              port,
              oauthState: "failed-bind-state",
              reserveState: true,
            }),
          /already in use/,
        );
      } finally {
        await new Promise<void>((resolve) => {
          blocker.close(() => resolve());
        });
      }

      await ensureCallbackServer({ callbackPath: "/after-failure" });
      await ensureCallbackServer({ callbackPath: "/after-failure-switch" });
      assert.strictEqual(getOAuthCallbackPath(), "/after-failure-switch");
    });

    it("should bind an explicit strict host, port, and custom callback path", async () => {
      const port = await getFreePort();

      await ensureCallbackServer({
        strictPort: true,
        port,
        callbackHost: "127.0.0.1",
        callbackPath: "/custom/callback",
      });

      assert.strictEqual(getOAuthCallbackPort(), port);
      assert.strictEqual(getOAuthCallbackPath(), "/custom/callback");
      assert.strictEqual(
        (await fetch(`http://127.0.0.1:${port}/callback?code=nope&state=custom-state`)).status,
        404,
      );

      const callbackPromise = waitForCallback("custom-state");
      const response = await fetch(
        `http://127.0.0.1:${port}/custom/callback?code=ok&state=custom-state`,
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual((await callbackPromise).code, "ok");
    });

    it("should reject an occupied explicit strict port", async () => {
      const port = await getFreePort();
      const blocker = createServer((_req, res) => {
        res.writeHead(200);
        res.end("blocked");
      });

      await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(port, "localhost", resolve);
      });

      try {
        await assert.rejects(
          async () => await ensureCallbackServer({ strictPort: true, port }),
          /already in use/,
        );
      } finally {
        await new Promise<void>((resolve) => {
          blocker.close(() => resolve());
        });
      }
    });

    it("should use an OS-assigned port when the requested non-strict port is occupied", async () => {
      const requestedPort = await getFreePort();
      const blocker = createServer((_req, res) => {
        res.writeHead(200);
        res.end("blocked");
      });

      await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(requestedPort, "localhost", resolve);
      });

      try {
        await ensureCallbackServer({ port: requestedPort });
        const callbackPort = getOAuthCallbackPort();
        assert.notStrictEqual(callbackPort, requestedPort);

        const state = "occupied-port-state";
        const callbackPromise = waitForCallback(state);
        const response = await fetch(
          `http://localhost:${callbackPort}/callback?code=ok&state=${state}`,
        );
        assert.strictEqual(response.status, 200);
        assert.strictEqual((await callbackPromise).code, "ok");

        await assert.rejects(
          async () => await ensureCallbackServer({ strictPort: true, port: requestedPort }),
          /already in use/,
        );
      } finally {
        await new Promise<void>((resolve) => {
          blocker.close(() => resolve());
        });
      }
    });

    it("should rebind across loopback hosts on the same strict port after prior callbacks complete", async () => {
      const port = await getFreePort();

      await ensureCallbackServer({
        strictPort: true,
        port,
        callbackHost: "localhost",
        callbackPath: "/callback",
      });
      const firstCallback = waitForCallback("first-host-state");
      const firstResponse = await fetch(
        `http://localhost:${port}/callback?code=first&state=first-host-state`,
      );
      assert.strictEqual(firstResponse.status, 200);
      assert.strictEqual((await firstCallback).code, "first");

      await ensureCallbackServer({
        strictPort: true,
        port,
        callbackHost: "127.0.0.1",
        callbackPath: "/callback",
      });
      assert.strictEqual(getOAuthCallbackPort(), port);
      const secondCallback = waitForCallback("second-host-state");
      const secondResponse = await fetch(
        `http://127.0.0.1:${port}/callback?code=second&state=second-host-state`,
      );
      assert.strictEqual(secondResponse.status, 200);
      assert.strictEqual((await secondCallback).code, "second");
    });
  });

  describe("manual callbacks", () => {
    it("retains a validated result for one-shot consumption while keeping the reservation", async () => {
      const state = "manual-state";
      const iss = "https://auth.example.com";
      await ensureCallbackServer({
        oauthState: state,
        reserveState: true,
        validate: (response) =>
          validateAuthorizationResponseIssuer({
            iss: response.iss,
            expectedIssuer: iss,
            issParameterSupported: true,
          }),
      });
      assert.strictEqual(takeCallbackResult(state), undefined);
      const callback = `http://localhost:${getOAuthCallbackPort()}/callback?state=${state}&code=manual-code&iss=${encodeURIComponent(iss)}`;
      assert.strictEqual((await fetch(callback)).status, 200);
      assert.deepStrictEqual(takeCallbackResult(state), { code: "manual-code", iss });
      assert.strictEqual(takeCallbackResult(state), undefined);
      await assert.rejects(ensureCallbackServer({ callbackPath: "/other" }), /cannot be switched/);
      releaseCallbackServer(state);
      assert.strictEqual((await fetch(callback)).status, 400);
    });

    it("uses an already captured callback when an interactive waiter takes over", async () => {
      await ensureCallbackServer({ oauthState: "manual-to-waiter", reserveState: true });
      const response = await fetch(
        `http://localhost:${getOAuthCallbackPort()}/callback?state=manual-to-waiter&code=ready`,
      );
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(await waitForCallback("manual-to-waiter"), { code: "ready" });
      assert.strictEqual(takeCallbackResult("manual-to-waiter"), undefined);
    });
  });

  describe("waitForCallback / callback handling", () => {
    it("does not keep a process alive solely for an unanswered callback", async () => {
      await expect(
        promisify(execFile)(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { ensureCallbackServer, waitForCallback } from "../../mcp-callback-server.ts";
           await ensureCallbackServer();
           void waitForCallback("unanswered").catch(() => {});`,
          ],
          { cwd: import.meta.dirname, timeout: 5000 },
        ),
      ).resolves.toBeDefined();
    });
    it("should resolve with code on successful callback", async () => {
      await ensureCallbackServer();

      const state = "test-state-123";
      const expectedCode = "auth-code-abc";

      // Start waiting for callback
      const callbackPromise = waitForCallback(state);

      // Simulate callback by making HTTP request
      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(
        `http://localhost:${callbackPort}/callback?code=${expectedCode}&state=${state}`,
      );

      // Should get HTML success response
      assert.strictEqual(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes("Authorization Received"));

      // Callback promise should resolve
      const result = await callbackPromise;
      assert.strictEqual(result.code, expectedCode);
      assert.strictEqual(result.iss, undefined);
    });

    it("should propagate the RFC 9207 iss parameter when present", async () => {
      await ensureCallbackServer();

      const state = "test-state-iss";
      const expectedCode = "auth-code-iss";
      const expectedIss = "https://auth.example.com";

      const callbackPromise = waitForCallback(state);

      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(
        `http://localhost:${callbackPort}/callback?code=${expectedCode}&state=${state}&iss=${encodeURIComponent(expectedIss)}`,
      );
      assert.strictEqual(response.status, 200);
      await response.text();

      const result = await callbackPromise;
      assert.strictEqual(result.code, expectedCode);
      assert.strictEqual(result.iss, expectedIss);
    });

    it("should reject on error parameter", async () => {
      await ensureCallbackServer({
        oauthState: "test-state-error",
        reserveState: true,
        validate: ({ iss }) =>
          validateAuthorizationResponseIssuer({
            iss,
            expectedIssuer: "https://auth.example.com",
            issParameterSupported: false,
          }),
      });

      const state = "test-state-error";
      const errorMsg = "access_denied";

      const callbackPromise = waitForCallback(state);
      const rejection = assert.rejects(callbackPromise, /access_denied/);

      // Simulate error callback
      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(
        `http://localhost:${callbackPort}/callback?error=${errorMsg}&state=${state}`,
      );

      assert.strictEqual(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes("Authorization Failed"));

      // Callback promise should reject
      await rejection;
    });

    it("should escape provider-controlled OAuth error details", async () => {
      await ensureCallbackServer({
        oauthState: "test-state-error-escaping",
        reserveState: true,
        validate: ({ iss }) =>
          validateAuthorizationResponseIssuer({
            iss,
            expectedIssuer: "https://auth.example.com",
            issParameterSupported: false,
          }),
      });

      const state = "test-state-error-escaping";
      const callbackPromise = waitForCallback(state);
      const rejection = assert.rejects(
        callbackPromise,
        /<script>alert\("x"\)<\/script>&reason=bad/,
      );
      const callbackPort = getOAuthCallbackPort();
      const description = `<script>alert("x")</script>&reason=bad`;
      const response = await fetch(
        `http://localhost:${callbackPort}/callback?error=access_denied&error_description=${encodeURIComponent(description)}&state=${state}`,
      );

      assert.strictEqual(response.status, 200);
      const html = await response.text();
      assert.ok(!html.includes("<script>"));
      assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;reason=bad"));
      await rejection;
    });

    it("should not reflect OAuth error details for invalid state", async () => {
      await ensureCallbackServer();

      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(
        `http://localhost:${callbackPort}/callback?error=access_denied&error_description=${encodeURIComponent("<script>bad()</script>")}&state=invalid-state`,
      );

      assert.strictEqual(response.status, 400);
      const html = await response.text();
      assert.ok(html.includes("invalid, expired, or already used"));
      assert.ok(!html.includes("<script>"));
      assert.ok(!html.includes("bad()"));
    });

    it("should return 400 for missing state", async () => {
      await ensureCallbackServer();

      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(`http://localhost:${callbackPort}/callback?code=abc123`);

      assert.strictEqual(response.status, 400);
      const html = await response.text();
      assert.ok(html.includes("Missing required state parameter"));
    });

    it("should return 400 for invalid state", async () => {
      await ensureCallbackServer();

      // Register a different state
      const pendingCallback = waitForCallback("valid-state");

      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(
        `http://localhost:${callbackPort}/callback?code=abc123&state=invalid-state`,
      );

      assert.strictEqual(response.status, 400);
      const html = await response.text();
      assert.ok(html.includes("invalid, expired, or already used"));

      cancelPendingCallback("valid-state");
      await assert.rejects(pendingCallback, /Authorization cancelled/);
    });

    it("should return 400 for missing code", async () => {
      await ensureCallbackServer();

      const state = "test-state-no-code";
      const pendingCallback = waitForCallback(state);

      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(`http://localhost:${callbackPort}/callback?state=${state}`);

      assert.strictEqual(response.status, 400);
      const html = await response.text();
      assert.ok(html.includes("No authorization code provided"));

      cancelPendingCallback(state);
      await assert.rejects(pendingCallback, /Authorization cancelled/);
    });

    it("should not switch callback paths while callbacks are pending", async () => {
      await ensureCallbackServer({ callbackPath: "/first/callback" });

      const state = "pending-path-state";
      const callbackPromise = waitForCallback(state);

      await assert.rejects(
        async () => await ensureCallbackServer({ callbackPath: "/second/callback" }),
        /cannot be switched while authorizations are pending/,
      );
      assert.strictEqual(getOAuthCallbackPath(), "/first/callback");

      cancelPendingCallback(state);
      await assert.rejects(callbackPromise, /Authorization cancelled/);
    });

    it("should return 404 for wrong path", async () => {
      await ensureCallbackServer();

      const callbackPort = getOAuthCallbackPort();
      const response = await fetch(`http://localhost:${callbackPort}/wrong/path`);

      assert.strictEqual(response.status, 404);
    });

    it("should return 400 for malformed request targets or Host headers without crashing the server", async () => {
      await ensureCallbackServer();
      const port = getOAuthCallbackPort();

      const sendRaw = async (rawRequest: string): Promise<string> =>
        await new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const socket = createConnection({ host: "localhost", port }, () => {
            socket.end(rawRequest);
          });
          socket.on("data", (chunk: Buffer) => chunks.push(chunk));
          socket.on("error", reject);
          socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        });

      const missingHost = await sendRaw("GET /callback?code=abc&state=s HTTP/1.0\r\n\r\n");
      assert.match(missingHost, /^HTTP\/1\.1 400 Bad Request\r\n/);
      assert.ok(missingHost.includes("Invalid callback request"));

      const malformedHost = await sendRaw(
        "GET /callback?code=abc&state=s HTTP/1.1\r\nHost: [bad-host\r\nConnection: close\r\n\r\n",
      );
      assert.match(malformedHost, /^HTTP\/1\.1 400 Bad Request\r\n/);

      const malformedTarget = await sendRaw(
        "GET http://[bad-host/callback HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
      );
      assert.match(malformedTarget, /^HTTP\/1\.1 400 Bad Request\r\n/);
      assert.ok(malformedTarget.includes("Invalid callback request"));

      const state = "still-alive-state";
      const callbackPromise = waitForCallback(state);
      const healthy = await fetch(
        `http://localhost:${port}/callback?code=still-alive&state=${state}`,
      );
      assert.strictEqual(healthy.status, 200);
      assert.strictEqual((await callbackPromise).code, "still-alive");
    });

    it("rejects non-GET callback methods with 405 and Allow: GET without consuming state", async () => {
      await ensureCallbackServer();
      const port = getOAuthCallbackPort();
      const state = "method-guard-state";
      const callbackPromise = waitForCallback(state);

      for (const method of ["POST", "PUT", "HEAD"] as const) {
        const res = await fetch(`http://localhost:${port}/callback?code=evil&state=${state}`, {
          method,
        });
        assert.strictEqual(res.status, 405);
        assert.strictEqual(res.headers.get("allow"), "GET");
        if (method !== "HEAD") {
          assert.strictEqual(await res.text(), "Method not allowed");
        }
      }

      const valid = await fetch(`http://localhost:${port}/callback?code=real&state=${state}`);
      assert.strictEqual(valid.status, 200);
      assert.strictEqual((await callbackPromise).code, "real");
    });

    it("rejects duplicate OAuth callback query parameters with 400 without consuming state", async () => {
      await ensureCallbackServer();
      const port = getOAuthCallbackPort();
      const state = "dup-param-state";
      const callbackPromise = waitForCallback(state);

      for (const query of [
        `state=${state}&state=other&code=abc`,
        `state=${state}&code=first&code=second`,
        `state=${state}&error=access_denied&error=server_error`,
        `state=${state}&error=access_denied&error_description=a&error_description=b`,
        `state=${state}&code=abc&iss=https://a.example&iss=https://b.example`,
      ]) {
        const res = await fetch(`http://localhost:${port}/callback?${query}`);
        assert.strictEqual(res.status, 400);
        const body = await res.text();
        assert.ok(body.includes("Duplicate OAuth callback parameter"));
      }

      const valid = await fetch(`http://localhost:${port}/callback?code=real&state=${state}`);
      assert.strictEqual(valid.status, 200);
      assert.strictEqual((await callbackPromise).code, "real");
    });
  });

  describe("cancelPendingCallback", () => {
    it("should reject pending callback", async () => {
      await ensureCallbackServer();

      const state = "test-state-cancel";
      const callbackPromise = waitForCallback(state);

      cancelPendingCallback(state);

      await assert.rejects(callbackPromise, /Authorization cancelled/);
    });
  });

  describe("stopCallbackServer", () => {
    it("should reject all pending callbacks", async () => {
      await ensureCallbackServer();

      const state1 = "state-1";
      const state2 = "state-2";

      const promise1 = assert.rejects(waitForCallback(state1), /OAuth callback server stopped/);
      const promise2 = assert.rejects(waitForCallback(state2), /OAuth callback server stopped/);
      let settled = false;
      const both = Promise.all([promise1, promise2]).then(() => {
        settled = true;
        return null;
      });

      await stopCallbackServer();
      await Promise.resolve();
      expect.soft(settled).toBe(true);
      await both;
    });

    it("closes idle keep-alive sockets promptly instead of stalling server shutdown", async () => {
      await ensureCallbackServer();
      const port = getOAuthCallbackPort();

      const socket = createConnection({ host: "localhost", port });
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      socket.write("GET /wrong/path HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
      await new Promise<void>((resolve, reject) => {
        socket.once("data", () => resolve());
        socket.once("error", reject);
      });

      const startedAt = Date.now();
      try {
        await stopCallbackServer();
      } finally {
        socket.destroy();
      }
      assert.ok(
        Date.now() - startedAt < 2000,
        "stopCallbackServer stalled on idle keep-alive socket",
      );
    });
  });
});
