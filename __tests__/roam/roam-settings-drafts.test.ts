import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { messages } from "../../roam/messages.ts";
import { formatCommandArgs, parseCommandArgs } from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";
import {
  advanceAcknowledgedOnWatch,
  nextSyncedSeqOnEdit,
  nextSyncedSeqOnSettle,
  reconcileLimitOnWatch,
} from "../../roam/settings-ui.tsx";

describe("Roam MCP settings editor drafts", () => {
  it("keeps a newer edit to the previous limit when save is acknowledged before the watch", () => {
    const keptDirtyAfterAck = nextSyncedSeqOnEdit({
      nextEditSeq: 2,
      syncedSeq: 1,
      pending: false,
      nextValue: "10",
      serverText: "10",
      acknowledgedText: "15",
    });
    expect(keptDirtyAfterAck).toBe(1);
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 2,
        syncedSeq: 0,
        currentText: "10",
        serverText: "10",
        submittedText: "15",
        ok: true,
      }),
    ).toBe(0);
  });

  it("accepts an external limit change after a newer watch skips an acknowledged revision", () => {
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        currentText: "15",
        serverText: "20",
        submittedText: "15",
        ok: true,
        watchedRevision: 3,
        committedRevision: 2,
      }),
    ).toBe(1);
  });

  it("ignores an earlier watch revision only until the acknowledged revision arrives", () => {
    const ackRev3 = { text: "10", value: 10, revision: 3 };
    expect(advanceAcknowledgedOnWatch(ackRev3, 2)).toEqual({
      acknowledged: ackRev3,
      ignoreWatch: true,
    });
    expect(advanceAcknowledgedOnWatch(ackRev3, 3)).toEqual({
      acknowledged: undefined,
      ignoreWatch: false,
    });
  });

  it("accepts remote updates once another editor has saved the local draft", () => {
    const converged = reconcileLimitOnWatch({
      editSeq: 3,
      syncedSeq: 0,
      submittedSeq: undefined,
      submittedText: undefined,
      currentText: " 25 ",
      nextServerText: "25",
      pending: false,
    });
    expect(converged).toEqual({ syncText: true, nextSyncedSeq: 3, clearSubmitted: true });
  });

  it("preserves per-server timeouts and validates RFC 7230 header names in editor drafts", () => {
    let seed = 0;
    const draft = initialServerDraft(
      "timed-srv",
      {
        kind: "http",
        url: "https://api.example.com/mcp",
        auth: "auto",
        hasBearerToken: false,
        secretHeaderNames: [],
        idleTimeout: 12,
        requestTimeoutMs: 45000,
      },
      () => ++seed,
    );
    const updated = buildServerUpsertInput({ ...draft, description: "Updated desc" }, "timed-srv");
    assert(updated.ok);
    expect(updated.input.server.idleTimeout).toBe(12);
    expect(updated.input.server.requestTimeoutMs).toBe(45000);
    expect(updated.input.server.description).toBe("Updated desc");

    const badPlainHeader = buildServerUpsertInput(
      { ...draft, headers: [{ id: 1, key: "Authorization:", value: "Bearer x" }] },
      "timed-srv",
    );
    expect(badPlainHeader).toEqual({ ok: false, errorKey: "invalidHeaderName" });

    const badSecretHeader = buildServerUpsertInput(
      { ...draft, newSecretHeaders: [{ id: 2, key: "X-Key:", value: "secret" }] },
      "timed-srv",
    );
    expect(badSecretHeader).toEqual({ ok: false, errorKey: "invalidSecretEntry" });
  });

  it("reports field-specific validation errors for missing HTTP header and stdio env names", () => {
    let seed = 0;
    const base = initialServerDraft(undefined, undefined, () => ++seed);

    const missingHeader = buildServerUpsertInput(
      {
        ...base,
        name: "http-srv",
        kind: "http",
        url: "https://api.example.com/mcp",
        headers: [{ id: 1, key: "   ", value: "abc" }],
      },
      undefined,
    );
    expect(missingHeader).toEqual({ ok: false, errorKey: "invalidHeaderName" });

    const missingEnv = buildServerUpsertInput(
      {
        ...base,
        name: "stdio-srv",
        kind: "stdio",
        command: "node",
        env: [{ id: 1, key: "   ", value: "abc" }],
      },
      undefined,
    );
    expect(missingEnv).toEqual({ ok: false, errorKey: "invalidEnvName" });
  });

  it("round-trips stdio command arguments and maintains full EN/DE message parity", () => {
    const sample = ["-y", "@scope/pkg", "path with spaces", "it's", `a"b`, ""];
    const formatted = formatCommandArgs(sample);
    expect(parseCommandArgs(formatted)).toEqual(sample);
    expect(parseCommandArgs(`--flag "unclosed`)).toBeUndefined();
    expect(parseCommandArgs(`trailing\\`)).toBeUndefined();

    const translations = messages.translations as ReadonlyArray<{
      readonly locale: string;
      readonly messages: Readonly<Record<string, unknown>>;
    }>;
    const en = translations.find((item) => item.locale === "en");
    const de = translations.find((item) => item.locale === "de");
    assert(en !== undefined && de !== undefined);
    expect(Object.keys(de.messages).sort()).toEqual(Object.keys(en.messages).sort());
  });
});
