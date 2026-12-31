import { describe, expect, it } from "vitest";
import { z } from "zod";
import { catalogGrantId, type AuthIdentity } from "../../auth-record-types.ts";
import { getAuthEntryAccount } from "../../credential-payloads.ts";
import { getAuthSecretStore } from "../../keyring-store.ts";
import {
  clearAllCredentials,
  clearClientInfo,
  clearCodeVerifier,
  clearOAuthState,
  clearOAuthStateIfMatching,
  clearTokens,
  getAuthForUrl,
  getAuthStorageRevision,
  inspectAuthForUrl,
  saveAuthEntry,
  stampClientIssuerIfMatching,
  stampTokenIssuerIfMatching,
  updateClientInfo,
  updateTokens,
} from "../../mcp-auth.ts";

const url = "https://api.example.com/mcp";
const issuer = "https://auth.example.com";

function credentials() {
  return {
    tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
    clientInfo: { clientId: "old-client", clientSecret: "secret" },
    codeVerifier: "old-verifier",
    oauthState: "old-state",
  };
}

describe("URL-scoped OAuth credentials", () => {
  it.each(["Cloudflare Workers", "сервер", "../escape", "@scope/name", ""])(
    "round-trips credentials for server name %j",
    async (serverName) => {
      const identity = { serverName, serverUrl: url };
      const entry = Object.freeze({
        tokens: { accessToken: `token-for-${serverName}`, futureTokenMetadata: { version: 1 } },
        futureEntryMetadata: { origin: "future" },
      });
      await saveAuthEntry(identity, entry);
      expect(await getAuthForUrl(identity)).toStrictEqual({ ...entry, serverUrl: url });
    },
  );

  const updates = [
    {
      name: "tokens",
      run: async (identity: AuthIdentity) => {
        const tokens = { accessToken: "new-token", expiresAt: 1234567890, scope: "read" };
        const updated = await updateTokens(identity, tokens);
        return {
          tokens: { ...tokens, catalogGrantId: z.string().min(1).parse(updated.catalogGrantId) },
        };
      },
    },
    {
      name: "client registration",
      run: async (identity: AuthIdentity) => {
        const clientInfo = { clientId: "new-client", clientSecret: "new-secret" };
        await updateClientInfo(identity, clientInfo);
        return { clientInfo };
      },
    },
  ];

  it.each(updates)(
    "updates $name without discarding other fields or crossing URLs",
    async ({ name, run }) => {
      const original = { serverName: `update-${name}`, serverUrl: url };
      const other = { ...original, serverUrl: `${url}/` };
      const entry = credentials();
      await saveAuthEntry(original, entry);
      expect(await getAuthForUrl(other)).toBeUndefined();

      const updated = await run(other);
      expect(await getAuthForUrl(other)).toStrictEqual({ ...updated, serverUrl: other.serverUrl });
      expect(await getAuthForUrl(original)).toStrictEqual({ ...entry, serverUrl: url });

      const updatedOriginal = await run(original);
      expect(await getAuthForUrl(original)).toStrictEqual({
        ...entry,
        ...updatedOriginal,
        serverUrl: url,
      });
      await clearAllCredentials(original);
      expect(await getAuthForUrl(original)).toBeUndefined();
      expect(await getAuthForUrl(other)).toStrictEqual({ ...updated, serverUrl: other.serverUrl });
    },
  );

  it.each([
    { field: "tokens", clear: clearTokens },
    { field: "clientInfo", clear: clearClientInfo },
    { field: "codeVerifier", clear: clearCodeVerifier },
    { field: "oauthState", clear: clearOAuthState },
  ] as const)("clears only $field", async ({ field, clear }) => {
    const identity = { serverName: `clear-${field}`, serverUrl: url };
    const entry = credentials();
    await saveAuthEntry(identity, entry);
    const before = getAuthStorageRevision(identity);
    await clear(identity);
    const { [field]: _removed, ...remaining } = entry;
    expect(await getAuthForUrl(identity)).toStrictEqual({ ...remaining, serverUrl: url });
    const cleared = getAuthStorageRevision(identity);
    expect(cleared).toBeGreaterThan(before);
    await clear(identity);
    expect(getAuthStorageRevision(identity)).toBe(cleared);
  });

  it.each([
    { name: "JSON", payload: "{" },
    { name: "tokens", payload: '{"tokens":{"accessToken":17}}' },
    { name: "client", payload: '{"clientInfo":{"clientId":17}}' },
    { name: "record", payload: "[]" },
  ])("rejects malformed stored $name data but permits logout", async ({ name, payload }) => {
    const identity = { serverName: `invalid-${name}`, serverUrl: url };
    const store = await getAuthSecretStore("fitch-mcp-adapter.oauth");
    await store.write(getAuthEntryAccount(identity), payload);
    await expect(getAuthForUrl(identity)).rejects.toThrow(/Invalid OAuth credential record/);
    expect(await inspectAuthForUrl(identity)).toMatchObject({ status: "unavailable" });
    await clearAllCredentials(identity);
    expect(await inspectAuthForUrl(identity)).toEqual({ status: "absent" });
  });
});

describe("conditional OAuth credential updates", () => {
  it("stamps a matching token's issuer without changing its grant or reviving logged-out tokens", async () => {
    const identity = { serverName: "stamp-token", serverUrl: url };
    const legacy = credentials().tokens;
    const rotated = { ...legacy, refreshToken: "rotated-refresh" };
    await saveAuthEntry(identity, { tokens: legacy });
    const stamped = { ...legacy, issuer, catalogGrantId: catalogGrantId(legacy) };
    expect(await stampTokenIssuerIfMatching(identity, legacy, issuer)).toEqual(stamped);
    expect(await stampTokenIssuerIfMatching(identity, legacy, "https://other.example.com")).toEqual(
      stamped,
    );
    expect((await getAuthForUrl(identity))?.tokens).toEqual(stamped);

    await saveAuthEntry(identity, { tokens: rotated });
    expect(await stampTokenIssuerIfMatching(identity, legacy, issuer)).toEqual(rotated);
    expect((await getAuthForUrl(identity))?.tokens).toEqual(rotated);
    await clearAllCredentials(identity);
    expect(await stampTokenIssuerIfMatching(identity, rotated, issuer)).toBeUndefined();
    expect(await getAuthForUrl(identity)).toBeUndefined();
  });

  it("stamps only the matching client registration when it has no issuer", async () => {
    const identity = { serverName: "stamp-client", serverUrl: url };
    const clientInfo = { clientId: "client-a", redirectUris: ["http://localhost:19876/callback"] };
    await saveAuthEntry(identity, { clientInfo });
    expect(await stampClientIssuerIfMatching(identity, "other-client", issuer)).toBe(false);
    expect((await getAuthForUrl(identity))?.clientInfo).toEqual(clientInfo);
    expect(await stampClientIssuerIfMatching(identity, clientInfo.clientId, issuer)).toBe(true);
    expect(
      await stampClientIssuerIfMatching(identity, clientInfo.clientId, "https://other.example.com"),
    ).toBe(false);
    expect((await getAuthForUrl(identity))?.clientInfo).toEqual({ ...clientInfo, issuer });
    await clearAllCredentials(identity);
    expect(await stampClientIssuerIfMatching(identity, clientInfo.clientId, issuer)).toBe(false);
    expect(await getAuthForUrl(identity)).toBeUndefined();
  });

  it("keeps replacement OAuth state when releasing a stale flow", async () => {
    const identity = { serverName: "clear-state-matching", serverUrl: url };
    const tokens = { accessToken: "keep-token" };
    await saveAuthEntry(identity, { oauthState: "state-current", tokens });
    expect(await clearOAuthStateIfMatching(identity, "state-stale")).toBe(false);
    expect(await getAuthForUrl(identity)).toEqual({
      oauthState: "state-current",
      tokens,
      serverUrl: url,
    });
    expect(await clearOAuthStateIfMatching(identity, "state-current")).toBe(true);
    expect(await getAuthForUrl(identity)).toEqual({ tokens, serverUrl: url });
  });
});
