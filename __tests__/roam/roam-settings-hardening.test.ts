import { checkValue } from "@earendil-works/pi-roam/v1";
import { describe, expect, it } from "vitest";
import { SettingsPatch, UpsertMcpServer } from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";
import {
  decodeSecretPayload,
  InvalidSecretPayloadError,
} from "../../roam/settings-server-validation.ts";

const draft = {
  ...initialServerDraft(undefined, undefined, () => 0),
  name: "example",
  url: "https://example.test/mcp",
  command: "node",
};

describe("Roam settings boundary validation", () => {
  it("R09-03 rejects malformed UTF-8 even if the replacement character would yield valid JSON", () => {
    const bytes = Uint8Array.of(
      ...Buffer.from('{"headers":{"X-Token":"'),
      0xff,
      ...Buffer.from('"}}'),
    );
    expect(() => decodeSecretPayload(bytes)).toThrow(InvalidSecretPayloadError);
  });

  it.each([
    { headers: { "Not a token": "value" } },
    { headers: { "X-Key": "" } },
    { headers: { "X-Key": "value\r" } },
    { env: { " ": "value" } },
    { env: { "KEY\u0000": "value" } },
    { env: { KEY: "" } },
    { env: { KEY: "value\u0000" } },
  ])("R09-04 rejects semantically invalid decrypted vault maps: %j", (payload) => {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    expect(() => decodeSecretPayload(bytes)).toThrow(InvalidSecretPayloadError);
  });

  it("R09-04 allows multiline credentials (e.g. PEM keys) in secret env maps", () => {
    const pem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBK\n-----END PRIVATE KEY-----\n";
    const bytes = new TextEncoder().encode(JSON.stringify({ env: { PEM_KEY: pem } }));
    expect(decodeSecretPayload(bytes)).toEqual({ env: { PEM_KEY: pem } });
  });

  it.each(["\r", "\n", "\u0000", "\t", "\u007f"])(
    "R09-05/06 rejects controls in draft headers and bearer tokens: %j",
    (control) => {
      const value = `a${control}b`;
      const rows = [{ id: 1, key: "X-Key", value }];
      expect(buildServerUpsertInput({ ...draft, headers: rows }, undefined).ok).toBe(false);
      expect(buildServerUpsertInput({ ...draft, newSecretHeaders: rows }, undefined).ok).toBe(
        false,
      );
      expect(
        buildServerUpsertInput({ ...draft, auth: "bearer", bearerToken: value }, undefined).ok,
      ).toBe(false);
    },
  );

  it("R09-07 rejects draft duplicates after trimming, with case-insensitivity only for headers", () => {
    const rows = [
      { id: 1, key: "X-Key", value: "first" },
      { id: 2, key: " x-key ", value: "second" },
    ];
    expect(buildServerUpsertInput({ ...draft, headers: rows }, undefined).ok).toBe(false);
    expect(buildServerUpsertInput({ ...draft, newSecretHeaders: rows }, undefined).ok).toBe(false);
    expect(buildServerUpsertInput({ ...draft, kind: "stdio", env: rows }, undefined).ok).toBe(true);
    const duplicateEnv = [...rows, { id: 3, key: " X-Key ", value: "third" }];
    expect(
      buildServerUpsertInput({ ...draft, kind: "stdio", env: duplicateEnv }, undefined).ok,
    ).toBe(false);
    expect(
      buildServerUpsertInput({ ...draft, kind: "stdio", newSecretEnv: duplicateEnv }, undefined).ok,
    ).toBe(false);
  });

  it.each([
    { idleTimeout: 35_792 },
    { idleTimeout: -1 },
    { idleTimeout: 1.5 },
    { requestTimeoutMs: 2_147_483_648 },
    { requestTimeoutMs: 0 },
    { requestTimeoutMs: Number.MAX_SAFE_INTEGER + 1 },
  ])("R09-09 rejects invalid limits in settings, server contracts, and drafts: %j", (limits) => {
    expect(checkValue(SettingsPatch, limits)).toBeDefined();
    expect(checkValue(UpsertMcpServer, { kind: "http", url: draft.url, ...limits })).toBeDefined();
    expect(buildServerUpsertInput({ ...draft, ...limits }, undefined).ok).toBe(false);
  });

  it.each([0, 35_791])("R09-09 accepts idle %i and maximum request timeout", (idleTimeout) => {
    const limits = { idleTimeout, requestTimeoutMs: 2_147_483_647 };
    expect(checkValue(SettingsPatch, limits)).toBeUndefined();
    expect(
      checkValue(UpsertMcpServer, { kind: "http", url: draft.url, ...limits }),
    ).toBeUndefined();
    expect(buildServerUpsertInput({ ...draft, ...limits }, undefined).ok).toBe(true);
  });
});
