import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { messages } from "../../roam/messages.ts";
import { formatCommandArgs, parseCommandArgs } from "../../roam/settings-contract.ts";
import { buildServerUpsertInput, initialServerDraft } from "../../roam/settings-server-draft.ts";
import {
  advanceAcknowledgedOnWatch,
  buildLimitsPatch,
  nextSyncedSeqOnEdit,
  nextSyncedSeqOnSettle,
  reconcileLimitOnWatch,
  shouldSyncLimitFromServer,
} from "../../roam/settings-ui.tsx";

describe("Roam MCP settings editor drafts", () => {
  it("tracks edit sequence so saving 15 then typing 10 back mid-flight preserves 10", () => {
    // Clean external/policy update when the field has no local edits.
    expect(
      shouldSyncLimitFromServer({
        editSeq: 0,
        syncedSeq: 0,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "20",
      }),
    ).toBe(true);

    // Normal save (user typed " 15 " -> seq 1, saved "15" -> server echoes "15") syncs cleanly.
    expect(
      shouldSyncLimitFromServer({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(true);

    // User typed "15" (seq 1), clicked Save, then typed "10" back mid-flight (seq 2):
    // when server responds "15", MUST NOT clobber "10" back to "15"!
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: 0,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(false);

    // Unrelated external push ("20") while save for "15" (seq 1) is still in flight does not clobber.
    expect(
      shouldSyncLimitFromServer({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "20",
      }),
    ).toBe(false);

    // When idle (!pending), editing back to the saved server value clears the dirty marker
    // so subsequent updates from another tab or policy are NOT masked.
    const clearedSynced = nextSyncedSeqOnEdit({
      nextEditSeq: 2,
      syncedSeq: 0,
      pending: false,
      nextValue: " 10 ",
      serverText: "10",
    });
    expect(clearedSynced).toBe(2);
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: clearedSynced,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "25",
      }),
    ).toBe(true);

    // While pending is true, typing back to the previous server value keeps the dirty guard intact!
    const keptDirty = nextSyncedSeqOnEdit({
      nextEditSeq: 2,
      syncedSeq: 0,
      pending: true,
      nextValue: "10",
      serverText: "10",
    });
    expect(keptDirty).toBe(0);
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: keptDirty,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(false);

    // During the settle-to-watch window (save of "15" acknowledged, watch still at "10"),
    // typing "10" back compares against acknowledgedText ("15") and stays dirty!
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
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: keptDirtyAfterAck,
        submittedSeq: 1,
        submittedText: "15",
        nextServerText: "15",
      }),
    ).toBe(false);

    // Save limits builds a minimal patch containing only changed fields.
    expect(
      buildLimitsPatch({
        idleValue: 15,
        requestValue: 30000,
        currentIdle: 10,
        currentRequest: 30000,
      }),
    ).toEqual({ idleTimeout: 15 });
    expect(
      buildLimitsPatch({
        idleValue: 10,
        requestValue: 30000,
        currentIdle: 10,
        currentRequest: 30000,
      }),
    ).toEqual({});

    // On settle, clear dirty marker if trimmed draft matches saved server value,
    // while preserving newer unsaved edits (including settlement before watch catches up)!
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 2,
        syncedSeq: 0,
        currentText: " 10 ",
        serverText: "10",
        submittedText: "15",
        ok: false,
      }),
    ).toBe(2);
    // Save of "15" succeeded before watch delivered "15" (serverText is still "10"):
    // typing "10" back mid-flight MUST stay dirty (0) so incoming watch "15" does not clobber it!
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
    // Unsubmitted field settles cleanly against current serverText.
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 2,
        syncedSeq: 0,
        currentText: "10",
        serverText: "10",
        submittedText: undefined,
        ok: true,
      }),
    ).toBe(2);

    // When idle (!pending), a remote save converging with an existing local draft marks
    // the field clean so a subsequent remote edit is NOT masked.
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
    expect(
      shouldSyncLimitFromServer({
        editSeq: 3,
        syncedSeq: converged.nextSyncedSeq,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "30",
      }),
    ).toBe(true);

    // Monotonic integer revision handles coalesced watch (rev 1 -> rev 3) AND external rev 4:
    // Start at rev 1 ("10"), save "15" -> rev 2, save "10" -> rev 3 (replaces prior ack).
    const ackRev3 = { text: "10", value: 10, revision: 3 };
    // Stale rev 2 ("15") is ignored because 2 < 3.
    expect(advanceAcknowledgedOnWatch(ackRev3, 2)).toEqual({
      acknowledged: ackRev3,
      ignoreWatch: true,
    });
    // Coalesced watch jumps straight from rev 1 -> rev 3 ("10"): clears ack and reconciles.
    expect(advanceAcknowledgedOnWatch(ackRev3, 3)).toEqual({
      acknowledged: undefined,
      ignoreWatch: false,
    });
    // Later external tab saves "15" at rev 4: no stale ack remains, so "15" syncs cleanly!
    expect(advanceAcknowledgedOnWatch(undefined, 4)).toEqual({
      acknowledged: undefined,
      ignoreWatch: false,
    });
    expect(
      shouldSyncLimitFromServer({
        editSeq: 2,
        syncedSeq: 2,
        submittedSeq: undefined,
        submittedText: undefined,
        nextServerText: "15",
      }),
    ).toBe(true);

    // No post-submit edits after saving "015" -> immediately marks clean so display normalizes to "15".
    expect(
      nextSyncedSeqOnSettle({
        editSeq: 1,
        syncedSeq: 0,
        submittedSeq: 1,
        currentText: "015",
        serverText: "10",
        submittedText: "15",
        ok: true,
        watchedRevision: 1,
        committedRevision: 2,
      }),
    ).toBe(1);

    // Editing a timeout back to the saved server value while a dropdown save is in flight
    // (`limitsPending === false`) still clears the dirty marker normally!
    expect(
      nextSyncedSeqOnEdit({
        nextEditSeq: 3,
        syncedSeq: 0,
        pending: false,
        nextValue: "10",
        serverText: "10",
      }),
    ).toBe(3);

    // Coalesced remote advance (rev 1 -> save "15" commits rev 2 -> watch is already at "20" rev 3):
    // with no post-submit edits, settlement marks clean so input reconciles immediately to "20"!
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
