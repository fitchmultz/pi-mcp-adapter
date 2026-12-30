/**
 * Tests for mcp-auth-flow.ts - OAuth flow using MCP SDK
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

// Set up isolated temp directory for tests
const TEST_DIR = join(tmpdir(), `mcp-oauth-test-${randomBytes(4).toString("hex")}`);

import {
  authenticate,
  createOAuthRuntime,
  extractOAuthConfig,
  removeAuth,
  shutdownOAuth,
  startAuth,
  supportsOAuth,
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
      expect(supportsOAuth(definition)).toBe(true);
    });

    it("should return false for bearer auth", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        auth: "bearer",
      };
      expect(supportsOAuth(definition)).toBe(false);
    });

    it("should return false for implicit OAuth when custom headers are configured", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        headers: { "X-Goog-Api-Key": "api-key" },
      };
      expect(supportsOAuth(definition)).toBe(false);
    });

    it("should return true for explicit OAuth even when custom headers are configured", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        auth: "oauth",
        headers: { "X-Tenant": "tenant-id" },
      };
      expect(supportsOAuth(definition)).toBe(true);
    });

    it("should return false for stdio server", () => {
      const definition: ServerEntry = {
        command: "npx",
        args: ["-y", "@example/mcp-server"],
      };
      expect(supportsOAuth(definition)).toBe(false);
    });

    it("should return false when no URL", () => {
      const definition: ServerEntry = {};
      expect(supportsOAuth(definition)).toBe(false);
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

      expect(
        await getAuthEntry({ serverName: "remove-test", serverUrl: "https://api.example.com/mcp" }),
      ).toBeUndefined();
    });
  });

  describe("authenticate / completeAuth", () => {
    it("should throw if no server URL provided", async () => {
      await expect(authenticate("no-url-test", "", undefined, { runtime })).rejects.toThrow(
        /Invalid URL/,
      );
    });

    it("should reject malformed OAuth redirectUri values", async () => {
      await expect(
        startAuth(
          "bad-redirect",
          "https://api.example.com/mcp",
          {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: "not a url" },
          },
          { runtime },
        ),
      ).rejects.toThrow(/Invalid OAuth redirectUri/);
    });

    it("should reject non-local OAuth redirectUri values", async () => {
      await expect(
        startAuth(
          "remote-redirect",
          "https://api.example.com/mcp",
          {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: "https://example.com:3118/callback" },
          },
          { runtime },
        ),
      ).rejects.toThrow(/localhost or loopback/);
    });

    it("should reject OAuth redirectUri values without an explicit port", async () => {
      await expect(
        startAuth(
          "no-port-redirect",
          "https://api.example.com/mcp",
          {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: "http://localhost/callback" },
          },
          { runtime },
        ),
      ).rejects.toThrow(/explicit numeric port/);
    });

    it("should reject blank OAuth redirectUri values", async () => {
      await expect(
        startAuth(
          "blank-redirect",
          "https://api.example.com/mcp",
          {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: "  " },
          },
          { runtime },
        ),
      ).rejects.toThrow(/redirectUri must not be empty/);
    });

    it("should reject OAuth redirectUri values with fragments", async () => {
      await expect(
        startAuth(
          "fragment-redirect",
          "https://api.example.com/mcp",
          {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: "http://localhost:3118/callback#fragment" },
          },
          { runtime },
        ),
      ).rejects.toThrow(/redirectUri must not include a fragment/);
    });

    it("should reject OAuth redirectUri values with username or password", async () => {
      await expect(
        startAuth(
          "credential-redirect",
          "https://api.example.com/mcp",
          {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: "http://user:pass@localhost:3118/callback" },
          },
          { runtime },
        ),
      ).rejects.toThrow(/redirectUri must not include username or password/);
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

      expect(config.redirectUri).toBe("http://localhost:3118/callback");
      expect(config.clientName).toBe("Custom MCP");
      expect(config.clientUri).toBe("https://example.com/custom");
      expect(config.authorizationParams).toStrictEqual({ prompt: "consent" });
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
        expect(() => validateOAuthClientMetadataUrl(invalid)).toThrow(
          /OAuth clientMetadataUrl must be an HTTPS URL/,
        );
      }
      expect(() =>
        validateOAuthClientMetadataUrl("  https://example.com/client.json  "),
      ).not.toThrow();
    });

    it("preserves explicit HTTP port 80 while still rejecting portless loopback URLs", () => {
      expect(parseOAuthRedirectUri("http://127.0.0.1:80/callback")).toStrictEqual({
        port: 80,
        callbackHost: "127.0.0.1",
        callbackPath: "/callback",
      });
      expect(parseOAuthRedirectUri("http://localhost:80/custom")).toStrictEqual({
        port: 80,
        callbackHost: "localhost",
        callbackPath: "/custom",
      });
      expect(parseOAuthCallbackUrl("http://[::1]:80/callback").port).toBe(80);
      expect(() => parseOAuthRedirectUri("http://localhost/callback")).toThrow(
        /explicit numeric port/,
      );
      expect(() => parseOAuthRedirectUri("http://localhost:/callback")).toThrow(
        /explicit numeric port/,
      );
      expect(() => parseOAuthRedirectUri("http://localhost/callback:80")).toThrow(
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
      expect(secondSettled).toBe(false);

      releaseStart?.();
      await Promise.all([first, trackedSecond]);
      expect(secondSettled).toBe(true);
    });

    it("clears stored oauthState in clearPendingAuth only when it still matches the released state", async () => {
      const scopedRuntime = createOAuthRuntime();
      const identity = {
        serverName: "clear-pending-matching",
        serverUrl: "https://api.example.com/mcp",
      };
      await saveAuthEntry(identity, { oauthState: "newer-flow-state" });

      await clearPendingAuth(scopedRuntime, identity, "older-flow-state");
      expect(await getOAuthState(identity)).toBe("newer-flow-state");

      await clearPendingAuth(scopedRuntime, identity, "newer-flow-state");
      expect(await getOAuthState(identity)).toBeUndefined();

      await shutdownOAuth(scopedRuntime);
    });
  });
});
