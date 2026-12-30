import { describe, expect, it } from "vitest";
import {
  copyLiteralSecretFields,
  getLiteralRecordKeys,
  getLiteralSecretFingerprint,
  isLiteralBearerToken,
  setLiteralSecretFields,
} from "../literal-secrets.ts";

function makeEntry() {
  return {
    bearerToken: "${TOKEN}",
    headers: { "X-Key": "${KEY}" },
    env: { API_KEY: "${API_KEY}" },
  };
}

describe("literal secret provenance", () => {
  it("removes record keys omitted from partial updates and clears", () => {
    const entry = makeEntry();
    setLiteralSecretFields(entry, { headers: ["X-Key"], bearerToken: true });
    expect(getLiteralRecordKeys(entry.headers)).toEqual(new Set(["X-Key"]));

    setLiteralSecretFields(entry, { env: ["API_KEY"] });
    expect(isLiteralBearerToken(entry)).toBe(false);
    expect(getLiteralRecordKeys(entry.headers)).toBeUndefined();
    expect(getLiteralRecordKeys(entry.env)).toEqual(new Set(["API_KEY"]));

    setLiteralSecretFields(entry, {});
    expect(getLiteralRecordKeys(entry.env)).toBeUndefined();
    expect(getLiteralSecretFingerprint(entry)).toBeUndefined();
  });

  it("replaces record and entry provenance when copying from a partial or plain source", () => {
    const target = makeEntry();
    setLiteralSecretFields(target, { headers: ["X-Key"], env: ["API_KEY"] });
    const partial = setLiteralSecretFields(makeEntry(), { headers: ["X-Key"], bearerToken: true });
    copyLiteralSecretFields(target, partial);
    expect(isLiteralBearerToken(target)).toBe(true);
    expect(getLiteralRecordKeys(target.headers)).toEqual(new Set(["X-Key"]));
    expect(getLiteralRecordKeys(target.env)).toBeUndefined();

    copyLiteralSecretFields(target, makeEntry());
    expect(getLiteralRecordKeys(target.headers)).toBeUndefined();
    expect(getLiteralSecretFingerprint(target)).toBeUndefined();
    expect(isLiteralBearerToken(partial)).toBe(true);
    expect(getLiteralRecordKeys(partial.headers)).toEqual(new Set(["X-Key"]));
  });

  it("merges literal header and environment keys when both use one record", () => {
    const record = { Header: "!literal", Env: "${LITERAL}" };
    const entry = { headers: record, env: record };
    setLiteralSecretFields(entry, { headers: ["Header"], env: ["Env"] });
    expect(getLiteralRecordKeys(record)).toEqual(new Set(["Header", "Env"]));

    setLiteralSecretFields(entry, { headers: ["Header"] });
    expect(getLiteralRecordKeys(record)).toEqual(new Set(["Header"]));
  });

  it("does not clear provenance on shared records it never registered", () => {
    const owner = makeEntry();
    setLiteralSecretFields(owner, { headers: ["X-Key"], env: ["API_KEY"] });
    const borrower = { ...owner };
    setLiteralSecretFields(borrower, { bearerToken: true });
    expect(getLiteralRecordKeys(owner.headers)).toEqual(new Set(["X-Key"]));
    expect(getLiteralRecordKeys(owner.env)).toEqual(new Set(["API_KEY"]));

    copyLiteralSecretFields(borrower, makeEntry());
    expect(getLiteralRecordKeys(owner.headers)).toEqual(new Set(["X-Key"]));
    expect(getLiteralRecordKeys(owner.env)).toEqual(new Set(["API_KEY"]));
  });
});
