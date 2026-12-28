import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { validateAuthEntry } from "../../auth-record-types.ts";

const execFileAsync = promisify(execFile);

const probeSchema = z.object({
  zodModules: z.array(z.string()),
  validSameRef: z.boolean(),
  keys: z.array(z.string()),
});

describe("auth-record-types structural validator", () => {
  it("validates exact optional fields, finite numbers, redirectUris, and preserves identity and key order", async () => {
    const valid = {
      serverUrl: "https://example.test/mcp",
      extraOuter: { kept: true },
      tokens: {
        accessToken: "tok",
        refreshToken: "ref",
        expiresAt: 0,
        scope: "read",
        issuer: "https://auth.example.test",
        catalogGrantId: "grant-1",
        extraTokenField: 42,
      },
      clientInfo: {
        clientId: "client-1",
        clientSecret: "sec",
        clientIdIssuedAt: 100,
        clientSecretExpiresAt: 200,
        redirectUris: undefined,
        registrationType: "cimd" as const,
        issuer: "https://auth.example.test",
        configPreRegistered: true,
        extraClientField: ["a"],
      },
      codeVerifier: "verifier",
      oauthState: "state",
    };

    const validated = await validateAuthEntry(valid);
    expect(validated).toBe(valid);
    expect(Object.keys(validated ?? {})).toEqual(Object.keys(valid));
    expect(await validateAuthEntry({})).toEqual({});
    expect(await validateAuthEntry(Object.create(null))).toEqual({});

    const invalidCases: unknown[] = [
      null,
      undefined,
      [],
      "bad",
      { tokens: undefined },
      { tokens: { accessToken: 123 } },
      { tokens: { accessToken: "a", refreshToken: undefined } },
      { tokens: { accessToken: "a", expiresAt: Number.NaN } },
      { tokens: { accessToken: "a", expiresAt: Number.POSITIVE_INFINITY } },
      { tokens: { accessToken: "a", expiresAt: Number.NEGATIVE_INFINITY } },
      { clientInfo: undefined },
      { clientInfo: { clientId: 123 } },
      { clientInfo: { clientId: "c", registrationType: "dcr" } },
      { clientInfo: { clientId: "c", registrationType: undefined } },
      { clientInfo: { clientId: "c", configPreRegistered: "yes" } },
      { clientInfo: { clientId: "c", configPreRegistered: undefined } },
      { clientInfo: { clientId: "c", clientIdIssuedAt: Number.NaN } },
      { codeVerifier: undefined },
      { oauthState: 9 },
      { serverUrl: undefined },
    ];
    for (const candidate of invalidCases) {
      expect(await validateAuthEntry(candidate)).toBeUndefined();
    }
  });

  it("validates auth entries without importing zod", async () => {
    const modulePath = resolve("auth-record-types.ts");
    const script = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        load(url, context, next) {
          const result = next(url, context);
          loaded.push(url);
          return result;
        },
      });
      const { validateAuthEntry } = await import(${JSON.stringify(pathToFileURL(modulePath).href)});
      const record = {
        serverUrl: "https://example.test/mcp",
        tokens: { accessToken: "abc", expiresAt: 1700000000 },
        clientInfo: { clientId: "cid", redirectUris: undefined, registrationType: "cimd" },
        legacyKey: 1,
      };
      const out = await validateAuthEntry(record);
      console.log(JSON.stringify({
        zodModules: loaded.filter((u) => /(?:\\/|%2[fF])zod(?:\\/|%2[fF])/.test(u)),
        validSameRef: out === record,
        keys: out ? Object.keys(out) : [],
      }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        timeout: 15_000,
      },
    );
    const result = probeSchema.parse(JSON.parse(stdout.trim()));
    expect(result.zodModules).toEqual([]);
    expect(result.validSameRef).toBe(true);
    expect(result.keys).toEqual(["serverUrl", "tokens", "clientInfo", "legacyKey"]);
  });
});
