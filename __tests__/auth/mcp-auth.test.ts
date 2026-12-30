/**
 * Tests for mcp-auth.ts - Auth storage module
 */

import { describe, it } from "vitest";
import assert from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  getAuthEntry,
  getAuthForUrl,
  getAuthStorageRevision,
  saveAuthEntry,
  removeAuthEntry,
  updateTokens,
  updateClientInfo,
  stampTokenIssuerIfMatching,
  stampClientIssuerIfMatching,
  clearCodeVerifier,
  getOAuthState,
  clearOAuthState,
  clearOAuthStateIfMatching,
  clearAllCredentials,
  clearClientInfo,
  clearTokens,
  type AuthEntry,
} from "../../mcp-auth.ts";
import { catalogGrantId } from "../../auth-record-types.ts";

describe("mcp-auth", () => {
  describe("keyring native binding fallback", () => {
    it("preserves loader failures and tries the Linux musl binding after gnu", async () => {
      const authUrl = new URL("../../mcp-auth.ts", import.meta.url).href;
      const fixtureUrl = new URL("../fixtures/keyring-read-only.cts", import.meta.url).href;
      const script = `
        import assert from "node:assert/strict";
        import { registerHooks } from "node:module";
        const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
        const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
        assert(platformDescriptor !== undefined && archDescriptor !== undefined);
        const loaderError = new Error("package loader failed");
        const resolved = [];
        let linuxFallback = false;
        const hooks = registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === "@napi-rs/keyring") {
              throw loaderError;
            }
            if (linuxFallback && specifier.startsWith("@napi-rs/keyring-linux-x64-")) {
              resolved.push(specifier);
              if (specifier.includes("-gnu/")) {
                throw new Error("gnu binding unavailable");
              }
              return { url: "file:///tmp/keyring-linux-x64-musl/package.json", shortCircuit: true };
            }
            if (specifier.endsWith(".node")) {
              if (linuxFallback && specifier.endsWith("keyring.linux-x64-musl.node")) {
                return { url: ${JSON.stringify(fixtureUrl)}, shortCircuit: true };
              }
              throw new Error("native binding failed");
            }
            return nextResolve(specifier, context);
          },
        });
        try {
          const { getAuthEntry } = await import(${JSON.stringify(authUrl)});
          await assert.rejects(
            async () => getAuthEntry({ serverName: "fallback-failure", serverUrl: "https://api.example.com" }),
            (error) => {
              assert(error instanceof Error);
              assert.match(error.message, /Failed to read OAuth credentials/);
              let current = error;
              while (typeof current === "object" && current !== null) {
                if (current === loaderError) return true;
                current = "cause" in current ? current.cause : undefined;
              }
              assert.fail("original loader error was not preserved in the cause chain");
            },
          );
          Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
          Object.defineProperty(process, "arch", { ...archDescriptor, value: "x64" });
          linuxFallback = true;
          let eventLoopTicks = 0;
          let settled = false;
          const tick = setInterval(() => { if (!settled) eventLoopTicks += 1; }, 2);
          try {
            const entry = await getAuthEntry({ serverName: "fallback-success", serverUrl: "https://api.example.com" });
            settled = true;
            assert.strictEqual(entry, undefined);
          } finally {
            clearInterval(tick);
          }
          assert.ok(eventLoopTicks > 0, "expected event loop progress during AsyncEntry read");
          assert.deepStrictEqual(resolved, [
            "@napi-rs/keyring-linux-x64-gnu/package.json",
            "@napi-rs/keyring-linux-x64-musl/package.json",
          ]);
        } finally {
          hooks.deregister();
        }
      `;
      const env = { ...process.env };
      delete env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
      delete env.PREFIX;
      const result = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", script],
        { cwd: fileURLToPath(new URL("../..", import.meta.url)), env, timeout: 10_000 },
      );
      assert.strictEqual(result.stderr, "");
    });

    it("resolves Linux arm and riscv64 native bindings in the fallback table", async () => {
      const authUrl = new URL("../../mcp-auth.ts", import.meta.url).href;
      const fixtureUrl = new URL("../fixtures/keyring-read-only.cts", import.meta.url).href;
      for (const [arch, suffix] of [
        ["arm", "linux-arm-gnueabihf"],
        ["riscv64", "linux-riscv64-gnu"],
      ] as const) {
        const script = `
          import assert from "node:assert/strict";
          import { registerHooks } from "node:module";
          const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
          const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
          assert(platformDescriptor !== undefined && archDescriptor !== undefined);
          Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
          Object.defineProperty(process, "arch", { ...archDescriptor, value: ${JSON.stringify(arch)} });
          const resolved = [];
          const hooks = registerHooks({
            resolve(specifier, context, nextResolve) {
              if (specifier === "@napi-rs/keyring") {
                throw new Error("package loader failed");
              }
              if (specifier === "@napi-rs/keyring-${suffix}/package.json") {
                resolved.push(specifier);
                return { url: "file:///tmp/keyring-${suffix}/package.json", shortCircuit: true };
              }
              if (specifier.endsWith("keyring.${suffix}.node")) {
                return { url: ${JSON.stringify(fixtureUrl)}, shortCircuit: true };
              }
              return nextResolve(specifier, context);
            },
          });
          try {
            const { getAuthEntry } = await import(${JSON.stringify(authUrl)});
            const entry = await getAuthEntry({
              serverName: "fallback-${arch}",
              serverUrl: "https://api.example.com",
            });
            assert.strictEqual(entry, undefined);
            assert.deepStrictEqual(resolved, ["@napi-rs/keyring-${suffix}/package.json"]);
          } finally {
            hooks.deregister();
          }
        `;
        const env = { ...process.env };
        delete env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
        delete env.PREFIX;
        const result = await promisify(execFile)(
          process.execPath,
          ["--input-type=module", "-e", script],
          { cwd: fileURLToPath(new URL("../..", import.meta.url)), env, timeout: 10_000 },
        );
        assert.strictEqual(result.stderr, "");
      }
    });
  });

  describe("getAuthEntry", () => {
    it("should return undefined for non-existent entry", async () => {
      const entry = await getAuthEntry({
        serverName: "non-existent",
        serverUrl: "https://api.example.com",
      });
      assert.strictEqual(entry, undefined);
    });

    it("should fail closed when the secure credential store is unavailable", async () => {
      const previous = process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
      process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "unavailable";
      try {
        await assert.rejects(
          async () =>
            getAuthEntry({
              serverName: "secure-store-unavailable",
              serverUrl: "https://api.example.com",
            }),
          /Failed to read OAuth credentials.*OS secure credential store/,
        );
      } finally {
        if (previous === undefined) {
          delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
        } else {
          process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = previous;
        }
      }
    });
  });

  describe("saveAuthEntry / getAuthEntry", () => {
    it("saves the URL without mutating the supplied auth entry", async () => {
      const entry: AuthEntry = Object.freeze({
        tokens: {
          accessToken: "test-token",
          refreshToken: "refresh-token",
          expiresAt: 1234567890,
          scope: "read write",
        },
      });

      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry,
      );
      assert.strictEqual(entry.serverUrl, undefined);
      const retrieved = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });

      assert.deepStrictEqual(retrieved, { ...entry, serverUrl: "https://api.example.com" });
    });

    it("should update existing entries", async () => {
      const entry1: AuthEntry = {
        tokens: { accessToken: "token1" },
        serverUrl: "https://api.example.com",
      };
      const entry2: AuthEntry = {
        tokens: { accessToken: "token2" },
        serverUrl: "https://api.example.com",
      };

      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry1,
      );
      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry2,
      );
      const retrieved = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });

      assert.strictEqual(retrieved?.tokens?.accessToken, "token2");
    });
  });

  describe("getAuthForUrl", () => {
    it("should return entry when URL matches", async () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
        serverUrl: "https://api.example.com",
      };

      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry,
      );
      const retrieved = await getAuthForUrl({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });

      assert.deepStrictEqual(retrieved, entry);
    });

    it("should return undefined when URL doesn't match", async () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
        serverUrl: "https://api.example.com",
      };

      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry,
      );
      const retrieved = await getAuthForUrl({
        serverName: "test-server",
        serverUrl: "https://different.com",
      });

      assert.strictEqual(retrieved, undefined);
    });

    it("stores the URL from identity even when the supplied record omits it", async () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
      };

      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry,
      );
      const retrieved = await getAuthForUrl({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });

      assert.strictEqual(retrieved?.serverUrl, "https://api.example.com");
    });
  });

  describe("removeAuthEntry", () => {
    it("should remove an entry", async () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
      };

      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        entry,
      );
      await removeAuthEntry({ serverName: "test-server", serverUrl: "https://api.example.com" });
      const retrieved = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });

      assert.strictEqual(retrieved, undefined);
    });
  });

  describe("updateTokens", () => {
    it("should update tokens for a server", async () => {
      await updateTokens(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        {
          accessToken: "new-token",
          refreshToken: "new-refresh",
          expiresAt: 1234567890,
          scope: "read",
        },
      );

      const entry = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });
      assert.strictEqual(entry?.tokens?.accessToken, "new-token");
    });

    it("should preserve existing client info", async () => {
      await updateClientInfo(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { clientId: "client-123" },
      );
      await updateTokens(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { accessToken: "token" },
      );

      const entry = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });
      assert.strictEqual(entry?.clientInfo?.clientId, "client-123");
      assert.strictEqual(entry.tokens?.accessToken, "token");
    });

    it("keeps old URL credentials separate when saving tokens for a new URL", async () => {
      await saveAuthEntry(
        { serverName: "token-url-change", serverUrl: "https://old.example.com/mcp" },
        {
          tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
          clientInfo: { clientId: "old-client" },
          codeVerifier: "old-verifier",
          oauthState: "old-state",
          serverUrl: "https://old.example.com/mcp",
        },
      );

      await updateTokens(
        { serverName: "token-url-change", serverUrl: "https://new.example.com/mcp" },
        { accessToken: "new-token" },
      );

      assert.strictEqual(
        (
          await getAuthForUrl({
            serverName: "token-url-change",
            serverUrl: "https://old.example.com/mcp",
          })
        )?.tokens?.accessToken,
        "old-token",
      );
      const newEntry = await getAuthForUrl({
        serverName: "token-url-change",
        serverUrl: "https://new.example.com/mcp",
      });
      assert.strictEqual(newEntry?.tokens?.accessToken, "new-token");
      assert.strictEqual(newEntry.clientInfo, undefined);
      assert.strictEqual(newEntry.codeVerifier, undefined);
      assert.strictEqual(newEntry.oauthState, undefined);
    });

    it("should clear legacy URL-bound auth state when saving tokens with a server URL", async () => {
      await saveAuthEntry(
        { serverName: "token-legacy-url-change", serverUrl: "https://api.example.com" },
        {
          tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
          clientInfo: { clientId: "old-client" },
          codeVerifier: "old-verifier",
          oauthState: "old-state",
        },
      );

      await updateTokens(
        { serverName: "token-legacy-url-change", serverUrl: "https://new.example.com/mcp" },
        { accessToken: "new-token" },
      );

      const newEntry = await getAuthForUrl({
        serverName: "token-legacy-url-change",
        serverUrl: "https://new.example.com/mcp",
      });
      assert.strictEqual(newEntry?.tokens?.accessToken, "new-token");
      assert.strictEqual(newEntry.clientInfo, undefined);
      assert.strictEqual(newEntry.codeVerifier, undefined);
      assert.strictEqual(newEntry.oauthState, undefined);
    });
  });

  describe("updateClientInfo", () => {
    it("should update client info for a server", async () => {
      await updateClientInfo(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        {
          clientId: "client-123",
          clientSecret: "secret",
          clientIdIssuedAt: 1234567890,
          clientSecretExpiresAt: 1234567999,
        },
      );

      const entry = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });
      assert.strictEqual(entry?.clientInfo?.clientId, "client-123");
      assert.strictEqual(entry.clientInfo.clientSecret, "secret");
    });

    it("keeps old URL credentials separate when saving client info for a new URL", async () => {
      await saveAuthEntry(
        { serverName: "url-change", serverUrl: "https://old.example.com/mcp" },
        {
          tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
          clientInfo: { clientId: "old-client" },
          codeVerifier: "old-verifier",
          oauthState: "old-state",
          serverUrl: "https://old.example.com/mcp",
        },
      );

      await updateClientInfo(
        { serverName: "url-change", serverUrl: "https://new.example.com/mcp" },
        { clientId: "new-client" },
      );

      assert.strictEqual(
        (
          await getAuthForUrl({
            serverName: "url-change",
            serverUrl: "https://old.example.com/mcp",
          })
        )?.tokens?.accessToken,
        "old-token",
      );
      const newEntry = await getAuthForUrl({
        serverName: "url-change",
        serverUrl: "https://new.example.com/mcp",
      });
      assert.strictEqual(newEntry?.clientInfo?.clientId, "new-client");
      assert.strictEqual(newEntry.tokens, undefined);
      assert.strictEqual(newEntry.codeVerifier, undefined);
      assert.strictEqual(newEntry.oauthState, undefined);
    });

    it("should clear stale verifier and state when legacy client info gains a server URL", async () => {
      await saveAuthEntry(
        { serverName: "legacy-url-change", serverUrl: "https://api.example.com" },
        {
          tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
          clientInfo: { clientId: "old-client" },
          codeVerifier: "old-verifier",
          oauthState: "old-state",
        },
      );

      await updateClientInfo(
        { serverName: "legacy-url-change", serverUrl: "https://new.example.com/mcp" },
        { clientId: "new-client" },
      );

      const newEntry = await getAuthForUrl({
        serverName: "legacy-url-change",
        serverUrl: "https://new.example.com/mcp",
      });
      assert.strictEqual(newEntry?.clientInfo?.clientId, "new-client");
      assert.strictEqual(newEntry.tokens, undefined);
      assert.strictEqual(newEntry.codeVerifier, undefined);
      assert.strictEqual(newEntry.oauthState, undefined);
    });
  });

  describe("legacy flow state cleanup", () => {
    it("clears a code verifier", async () => {
      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { codeVerifier: "verifier-123" },
      );
      await clearCodeVerifier({ serverName: "test-server", serverUrl: "https://api.example.com" });
      assert.strictEqual(
        (await getAuthEntry({ serverName: "test-server", serverUrl: "https://api.example.com" }))
          ?.codeVerifier,
        undefined,
      );
    });

    it("clears OAuth state", async () => {
      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { oauthState: "state-abc-123" },
      );
      assert.strictEqual(
        await getOAuthState({ serverName: "test-server", serverUrl: "https://api.example.com" }),
        "state-abc-123",
      );
      await clearOAuthState({ serverName: "test-server", serverUrl: "https://api.example.com" });
      assert.strictEqual(
        await getOAuthState({ serverName: "test-server", serverUrl: "https://api.example.com" }),
        undefined,
      );
    });
  });

  describe("clearAllCredentials", () => {
    it("should remove all credentials", async () => {
      await saveAuthEntry(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        {
          tokens: { accessToken: "token" },
          clientInfo: { clientId: "client" },
          codeVerifier: "verifier",
        },
      );

      await clearAllCredentials({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });

      assert.strictEqual(
        await getAuthEntry({ serverName: "test-server", serverUrl: "https://api.example.com" }),
        undefined,
      );
    });
  });

  describe("clearClientInfo", () => {
    it("should only remove client info", async () => {
      await updateTokens(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { accessToken: "token" },
      );
      await updateClientInfo(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { clientId: "client" },
      );

      await clearClientInfo({ serverName: "test-server", serverUrl: "https://api.example.com" });

      const entry = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });
      assert.strictEqual(entry?.clientInfo, undefined);
      assert.strictEqual(entry?.tokens?.accessToken, "token");
    });
  });

  describe("clearTokens", () => {
    it("should only remove tokens", async () => {
      await updateTokens(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { accessToken: "token" },
      );
      await updateClientInfo(
        { serverName: "test-server", serverUrl: "https://api.example.com" },
        { clientId: "client" },
      );

      await clearTokens({ serverName: "test-server", serverUrl: "https://api.example.com" });

      const entry = await getAuthEntry({
        serverName: "test-server",
        serverUrl: "https://api.example.com",
      });
      assert.strictEqual(entry?.tokens, undefined);
      assert.strictEqual(entry?.clientInfo?.clientId, "client");
    });

    it("skips storage writes and revision bumps when clearing an absent field", async () => {
      const identity = { serverName: "absent-field-clear", serverUrl: "https://api.example.com" };
      await saveAuthEntry(identity, { tokens: { accessToken: "token" } });
      const revisionBefore = getAuthStorageRevision(identity);

      await clearCodeVerifier(identity);
      await clearOAuthState(identity);
      await clearClientInfo(identity);

      assert.strictEqual(getAuthStorageRevision(identity), revisionBefore);

      await clearTokens(identity);
      assert.strictEqual(getAuthStorageRevision(identity), revisionBefore + 1);
      await clearTokens(identity);
      assert.strictEqual(getAuthStorageRevision(identity), revisionBefore + 1);
    });
  });

  describe("conditional atomic updates", () => {
    it("stamps token issuer only when matching and preserves legacy catalogGrantId", async () => {
      const identity = { serverName: "stamp-token-cas", serverUrl: "https://api.example.com" };
      const legacyTokens = { accessToken: "legacy-access", refreshToken: "legacy-refresh" };
      const expectedGrantId = catalogGrantId(legacyTokens);
      await saveAuthEntry(identity, { tokens: legacyTokens });

      const stamped = await stampTokenIssuerIfMatching(
        identity,
        { accessToken: "legacy-access", refreshToken: "legacy-refresh" },
        "https://auth.example.com",
      );
      assert.strictEqual(stamped?.issuer, "https://auth.example.com");
      assert.strictEqual(stamped.catalogGrantId, expectedGrantId);

      // Already stamped: must not overwrite issuer.
      const unchanged = await stampTokenIssuerIfMatching(
        identity,
        { accessToken: "legacy-access", refreshToken: "legacy-refresh" },
        "https://other.example.com",
      );
      assert.strictEqual(unchanged?.issuer, "https://auth.example.com");

      // Concurrent rotation: mismatched snapshot returns newer tokens unchanged.
      await saveAuthEntry(identity, {
        tokens: { accessToken: "rotated-access", refreshToken: "rotated-refresh" },
      });
      const rotated = await stampTokenIssuerIfMatching(
        identity,
        { accessToken: "legacy-access", refreshToken: "legacy-refresh" },
        "https://auth.example.com",
      );
      assert.strictEqual(rotated?.accessToken, "rotated-access");
      assert.strictEqual(rotated.issuer, undefined);

      // Logged out: returns undefined without resurrecting credentials.
      await clearAllCredentials(identity);
      const afterLogout = await stampTokenIssuerIfMatching(
        identity,
        { accessToken: "rotated-access", refreshToken: "rotated-refresh" },
        "https://auth.example.com",
      );
      assert.strictEqual(afterLogout, undefined);
      assert.strictEqual(await getAuthEntry(identity), undefined);
    });

    it("stamps client issuer only when clientId matches and issuer is unset", async () => {
      const identity = { serverName: "stamp-client-cas", serverUrl: "https://api.example.com" };
      await saveAuthEntry(identity, {
        clientInfo: { clientId: "client-a", redirectUris: ["http://localhost:19876/callback"] },
      });

      assert.strictEqual(
        await stampClientIssuerIfMatching(identity, "client-other", "https://auth.example.com"),
        false,
      );
      assert.strictEqual((await getAuthEntry(identity))?.clientInfo?.issuer, undefined);

      assert.strictEqual(
        await stampClientIssuerIfMatching(identity, "client-a", "https://auth.example.com"),
        true,
      );
      assert.strictEqual(
        (await getAuthEntry(identity))?.clientInfo?.issuer,
        "https://auth.example.com",
      );

      // Already stamped: refuses to overwrite.
      assert.strictEqual(
        await stampClientIssuerIfMatching(identity, "client-a", "https://other.example.com"),
        false,
      );
      assert.strictEqual(
        (await getAuthEntry(identity))?.clientInfo?.issuer,
        "https://auth.example.com",
      );

      // Removed entry: refuses to resurrect.
      await clearAllCredentials(identity);
      assert.strictEqual(
        await stampClientIssuerIfMatching(identity, "client-a", "https://auth.example.com"),
        false,
      );
      assert.strictEqual(await getAuthEntry(identity), undefined);
    });

    it("clears OAuth state only when it matches expectedState", async () => {
      const identity = { serverName: "clear-state-cas", serverUrl: "https://api.example.com" };
      await saveAuthEntry(identity, {
        oauthState: "state-current",
        tokens: { accessToken: "keep-token" },
      });
      const revBefore = getAuthStorageRevision(identity);

      assert.strictEqual(await clearOAuthStateIfMatching(identity, "state-stale"), false);
      assert.strictEqual(getAuthStorageRevision(identity), revBefore);
      assert.strictEqual(await getOAuthState(identity), "state-current");

      assert.strictEqual(await clearOAuthStateIfMatching(identity, "state-current"), true);
      assert.strictEqual(await getOAuthState(identity), undefined);
      assert.strictEqual((await getAuthEntry(identity))?.tokens?.accessToken, "keep-token");
    });
  });
});
