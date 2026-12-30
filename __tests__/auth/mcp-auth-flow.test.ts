/**
 * Tests for mcp-auth-flow.ts - OAuth flow using MCP SDK
 */

import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert";
import { existsSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

// Set up isolated temp directory for tests
const TEST_DIR = join(tmpdir(), `mcp-oauth-test-${randomBytes(4).toString("hex")}`);

import {
  authenticate,
  createOAuthRuntime,
  startAuth,
  removeAuth,
  supportsOAuth,
  extractOAuthConfig,
  shutdownOAuth,
} from "../../mcp-auth-flow.ts";
import {
  clearPendingAuth,
  getRuntimeState,
  type McpOAuthRuntime,
} from "../../mcp-oauth-runtime.ts";
import { getAuthEntry, getOAuthState, saveAuthEntry, updateTokens } from "../../mcp-auth.ts";
import {
  parseOAuthCallbackUrl,
  parseOAuthRedirectUri,
  validateOAuthClientMetadataUrl,
} from "../../mcp-oauth-config.ts";
import type { ServerEntry } from "../../types.ts";

describe("mcp-auth-flow", () => {
  let runtime: McpOAuthRuntime;

  beforeAll(() => {
    runtime = createOAuthRuntime();
    // Ensure clean state
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true });
      }
      mkdirSync(TEST_DIR, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  afterAll(async () => {
    // Shutdown OAuth and clean up
    await shutdownOAuth(runtime);
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("supportsOAuth", () => {
    it("should return true for OAuth HTTP server", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
      };
      assert.strictEqual(supportsOAuth(definition), true);
    });

    it("should return false for bearer auth", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        auth: "bearer",
      };
      assert.strictEqual(supportsOAuth(definition), false);
    });

    it("should return false for implicit OAuth when custom headers are configured", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        headers: { "X-Goog-Api-Key": "api-key" },
      };
      assert.strictEqual(supportsOAuth(definition), false);
    });

    it("should return true for explicit OAuth even when custom headers are configured", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        auth: "oauth",
        headers: { "X-Tenant": "tenant-id" },
      };
      assert.strictEqual(supportsOAuth(definition), true);
    });

    it("should return false for stdio server", () => {
      const definition: ServerEntry = {
        command: "npx",
        args: ["-y", "@example/mcp-server"],
      };
      assert.strictEqual(supportsOAuth(definition), false);
    });

    it("should return false when no URL", () => {
      const definition: ServerEntry = {};
      assert.strictEqual(supportsOAuth(definition), false);
    });
  });

  describe("removeAuth", () => {
    it("should remove all credentials", async () => {
      await updateTokens(
        { serverName: "remove-test", serverUrl: "https://api.example.com/mcp" },
        { accessToken: "token" },
      );

      await removeAuth(
        { serverName: "remove-test", serverUrl: "https://api.example.com/mcp" },
        { runtime },
      );

      assert.strictEqual(
        await getAuthEntry({ serverName: "remove-test", serverUrl: "https://api.example.com/mcp" }),
        undefined,
      );
    });
  });

  describe("authenticate / completeAuth", () => {
    it("should throw if no server URL provided", async () => {
      await assert.rejects(
        async () => await authenticate("no-url-test", "", undefined, { runtime }),
        /Invalid URL/,
      );
    });

    it("should reject malformed OAuth redirectUri values", async () => {
      await assert.rejects(
        async () =>
          await startAuth(
            "bad-redirect",
            "https://api.example.com/mcp",
            {
              url: "https://api.example.com/mcp",
              auth: "oauth",
              oauth: { redirectUri: "not a url" },
            },
            { runtime },
          ),
        /Invalid OAuth redirectUri/,
      );
    });

    it("should reject non-local OAuth redirectUri values", async () => {
      await assert.rejects(
        async () =>
          await startAuth(
            "remote-redirect",
            "https://api.example.com/mcp",
            {
              url: "https://api.example.com/mcp",
              auth: "oauth",
              oauth: { redirectUri: "https://example.com:3118/callback" },
            },
            { runtime },
          ),
        /localhost or loopback/,
      );
    });

    it("should reject OAuth redirectUri values without an explicit port", async () => {
      await assert.rejects(
        async () =>
          await startAuth(
            "no-port-redirect",
            "https://api.example.com/mcp",
            {
              url: "https://api.example.com/mcp",
              auth: "oauth",
              oauth: { redirectUri: "http://localhost/callback" },
            },
            { runtime },
          ),
        /explicit numeric port/,
      );
    });

    it("should reject blank OAuth redirectUri values", async () => {
      await assert.rejects(
        async () =>
          await startAuth(
            "blank-redirect",
            "https://api.example.com/mcp",
            {
              url: "https://api.example.com/mcp",
              auth: "oauth",
              oauth: { redirectUri: "  " },
            },
            { runtime },
          ),
        /redirectUri must not be empty/,
      );
    });

    it("should reject OAuth redirectUri values with fragments", async () => {
      await assert.rejects(
        async () =>
          await startAuth(
            "fragment-redirect",
            "https://api.example.com/mcp",
            {
              url: "https://api.example.com/mcp",
              auth: "oauth",
              oauth: { redirectUri: "http://localhost:3118/callback#fragment" },
            },
            { runtime },
          ),
        /redirectUri must not include a fragment/,
      );
    });

    it("should reject OAuth redirectUri values with username or password", async () => {
      await assert.rejects(
        async () =>
          await startAuth(
            "credential-redirect",
            "https://api.example.com/mcp",
            {
              url: "https://api.example.com/mcp",
              auth: "oauth",
              oauth: { redirectUri: "http://user:pass@localhost:3118/callback" },
            },
            { runtime },
          ),
        /redirectUri must not include username or password/,
      );
    });

    it("should trim OAuth redirectUri and client metadata values", () => {
      const config = extractOAuthConfig({
        url: "https://api.example.com/mcp",
        auth: "oauth",
        oauth: {
          redirectUri: "  http://localhost:3118/callback  ",
          clientName: "  Custom MCP  ",
          clientUri: "  https://example.com/custom  ",
          authorizationParams: { prompt: "consent" },
        },
      });

      assert.strictEqual(config.redirectUri, "http://localhost:3118/callback");
      assert.strictEqual(config.clientName, "Custom MCP");
      assert.strictEqual(config.clientUri, "https://example.com/custom");
      assert.deepStrictEqual(config.authorizationParams, { prompt: "consent" });
    });

    it("rejects ASCII control characters and whitespace-padded dot segments in clientMetadataUrl", () => {
      for (const invalid of [
        "https://example.com/a/.\t./client.json",
        "https://example.com/a/.\n./client.json",
        "https://example.com/a/.\r./client.json",
        "\u0001https://example.com/client.json",
        "https://example.com/client.json\u007f",
        "   https://example.com/a/../client.json",
        "   https://example.com/%2e%2e/client.json",
        "   https://user@example.com/client.json",
      ]) {
        assert.throws(
          () => validateOAuthClientMetadataUrl(invalid),
          /OAuth clientMetadataUrl must be an HTTPS URL/,
        );
      }
      validateOAuthClientMetadataUrl("  https://example.com/client.json  ");
      assert.ok(true);
    });

    it("preserves explicit HTTP port 80 while still rejecting portless loopback URLs", () => {
      assert.deepStrictEqual(parseOAuthRedirectUri("http://127.0.0.1:80/callback"), {
        port: 80,
        callbackHost: "127.0.0.1",
        callbackPath: "/callback",
      });
      assert.deepStrictEqual(parseOAuthRedirectUri("http://localhost:80/custom"), {
        port: 80,
        callbackHost: "localhost",
        callbackPath: "/custom",
      });
      assert.strictEqual(parseOAuthCallbackUrl("http://[::1]:80/callback").port, 80);
      assert.throws(
        () => parseOAuthRedirectUri("http://localhost/callback"),
        /explicit numeric port/,
      );
      assert.throws(
        () => parseOAuthRedirectUri("http://localhost:/callback"),
        /explicit numeric port/,
      );
      assert.throws(
        () => parseOAuthRedirectUri("http://localhost/callback:80"),
        /explicit numeric port/,
      );
    });
  });

  describe("runtime shutdown and pending state cleanup", () => {
    it("waits for an in-flight shutdown when shutdownOAuth is called concurrently", async () => {
      const concurrentRuntime = createOAuthRuntime();
      let releaseStart: (() => void) | undefined;
      const pendingOperation = new Promise<{ authorizationUrl: string }>((resolve) => {
        releaseStart = () => resolve({ authorizationUrl: "" });
      });
      getRuntimeState(concurrentRuntime).pendingStarts.set("slow-start", {
        serverUrl: "https://api.example.com/mcp",
        oauthConfig: {},
        requiredScope: undefined,
        controller: new AbortController(),
        operation: pendingOperation,
      });

      const first = shutdownOAuth(concurrentRuntime);
      const second = shutdownOAuth(concurrentRuntime);
      let secondSettled = false;
      const trackedSecond = (async () => {
        await second;
        secondSettled = true;
      })();

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
      assert.strictEqual(secondSettled, false);

      releaseStart?.();
      await Promise.all([first, trackedSecond]);
      assert.strictEqual(secondSettled, true);
    });

    it("clears stored oauthState in clearPendingAuth only when it still matches the released state", async () => {
      const scopedRuntime = createOAuthRuntime();
      const identity = {
        serverName: "clear-pending-matching",
        serverUrl: "https://api.example.com/mcp",
      };
      await saveAuthEntry(identity, { oauthState: "newer-flow-state" });

      await clearPendingAuth(scopedRuntime, identity, "older-flow-state");
      assert.strictEqual(await getOAuthState(identity), "newer-flow-state");

      await clearPendingAuth(scopedRuntime, identity, "newer-flow-state");
      assert.strictEqual(await getOAuthState(identity), undefined);

      await shutdownOAuth(scopedRuntime);
    });
  });
});
