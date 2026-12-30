import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isTimeoutInRange, type McpAdapterSettingsPatch } from "./settings-contract.ts";

export function formatNullableInt(value: number | null): string {
  return value === null ? "" : String(value);
}

export function canonicalLimitText(value: string): string {
  const trimmed = value.trim();
  return /^\d+$/u.test(trimmed) ? trimmed.replace(/^0+(?=\d)/u, "") : trimmed;
}

export function parseNullableInt(
  raw: string,
  range: { readonly min: number; readonly max: number },
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  const text = canonicalLimitText(raw);
  if (text === "") {
    return { ok: true, value: null };
  }
  if (!/^\d+$/u.test(text)) {
    return { ok: false };
  }
  const parsed = Number.parseInt(text, 10);
  if (!isTimeoutInRange(parsed, range)) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

/**
 * Build a minimal limits patch containing only the field(s) that differ from the current
 * saved server values so saving one timeout never overwrites a concurrent edit to the other.
 */
export function buildLimitsPatch(input: {
  readonly idleValue: number | null;
  readonly requestValue: number | null;
  readonly currentIdle: number | null;
  readonly currentRequest: number | null;
}): McpAdapterSettingsPatch {
  return {
    ...(input.idleValue !== input.currentIdle ? { idleTimeout: input.idleValue } : {}),
    ...(input.requestValue !== input.currentRequest
      ? { requestTimeoutMs: input.requestValue }
      : {}),
  };
}

/**
 * Compute the updated `syncedSeq` after a user keystroke.
 * When no save is in flight and the canonical input matches the effective clean baseline
 * (`acknowledgedText` while waiting for the watch to catch up to a just-acknowledged save,
 * otherwise `serverText`), clear the dirty marker so subsequent external/policy updates are
 * not masked; while a save is pending, keep the sequence guard intact.
 */
export function nextSyncedSeqOnEdit(input: {
  readonly nextEditSeq: number;
  readonly syncedSeq: number;
  readonly pending: boolean;
  readonly nextValue: string;
  readonly serverText: string;
  readonly acknowledgedText?: string | undefined;
}): number {
  const baseline = input.acknowledgedText ?? input.serverText;
  if (!input.pending && canonicalLimitText(input.nextValue) === baseline) {
    return input.nextEditSeq;
  }
  return input.syncedSeq;
}

/**
 * Compute the updated `syncedSeq` and display target once an in-flight save settles.
 * - If another tab already advanced the watched revision past our committed save
 *   (`watchedRevision > committedRevision`) and the user made no post-submit edits,
 *   sync immediately to `serverText` and mark clean.
 * - If our save succeeded ahead of the watch (`watchedRevision <= committedRevision`),
 *   compare against `submittedText` rather than stale pre-watch `serverText`.
 * - For failed or unsubmitted fields, compare against `serverText`.
 */
export function nextSyncedSeqOnSettle(input: {
  readonly editSeq: number;
  readonly syncedSeq: number;
  readonly submittedSeq?: number | undefined;
  readonly currentText: string;
  readonly serverText: string;
  readonly submittedText?: string | undefined;
  readonly ok?: boolean | undefined;
  readonly watchedRevision?: number | undefined;
  readonly committedRevision?: number | undefined;
}): number {
  if (
    input.ok === true &&
    input.submittedSeq !== undefined &&
    input.editSeq === input.submittedSeq
  ) {
    return input.editSeq;
  }
  const supersededByRemote =
    input.ok === true &&
    input.committedRevision !== undefined &&
    input.watchedRevision !== undefined &&
    input.watchedRevision > input.committedRevision;
  const settledTarget =
    input.ok === true && input.submittedText !== undefined && !supersededByRemote
      ? input.submittedText
      : input.serverText;
  return canonicalLimitText(input.currentText) === settledTarget ? input.editSeq : input.syncedSeq;
}

/**
 * Decide whether a server limit value should sync into the live text field.
 * Uses explicit per-field edit sequence counters so saving "15" then typing "10" back
 * mid-flight never gets clobbered by the in-flight response for "15".
 */
export function shouldSyncLimitFromServer(input: {
  readonly editSeq: number;
  readonly syncedSeq: number;
  readonly submittedSeq: number | undefined;
  readonly submittedText: string | undefined;
  readonly nextServerText: string;
}): boolean {
  if (input.editSeq === input.syncedSeq) {
    return true;
  }
  return (
    input.submittedSeq !== undefined &&
    input.editSeq === input.submittedSeq &&
    input.nextServerText === input.submittedText
  );
}

export interface AcknowledgedLimit {
  readonly text: string;
  readonly value: number | null;
  readonly revision: number;
}

/**
 * Reconcile a single monotonic-revision acknowledgement when a watched `revision` arrives.
 * Ignores stale watches (`watchedRevision < acknowledged.revision`), and clears `acknowledged`
 * once the watch catches up (`watchedRevision >= acknowledged.revision`) — handling both
 * coalesced watches (`rev 1 -> rev 3`) and later external writes (`rev 4`) cleanly.
 */
export function advanceAcknowledgedOnWatch(
  acknowledged: AcknowledgedLimit | undefined,
  watchedRevision: number,
): {
  readonly acknowledged: AcknowledgedLimit | undefined;
  readonly ignoreWatch: boolean;
} {
  if (acknowledged === undefined) {
    return { acknowledged: undefined, ignoreWatch: false };
  }
  if (watchedRevision < acknowledged.revision) {
    return { acknowledged, ignoreWatch: true };
  }
  return { acknowledged: undefined, ignoreWatch: false };
}

/**
 * Reconcile a watched `serverText` arrival against a limits field's edit sequence state.
 * - Syncs when clean (`editSeq === syncedSeq`) or when the submitted save matches.
 * - When idle (`!pending`) and an incoming remote update converges with the user's canonical
 *   draft, advances `syncedSeq = editSeq` so subsequent remote edits are not masked.
 */
export function reconcileLimitOnWatch(input: {
  readonly editSeq: number;
  readonly syncedSeq: number;
  readonly submittedSeq: number | undefined;
  readonly submittedText: string | undefined;
  readonly currentText: string;
  readonly nextServerText: string;
  readonly pending: boolean;
}): {
  readonly syncText: boolean;
  readonly nextSyncedSeq: number;
  readonly clearSubmitted: boolean;
} {
  if (shouldSyncLimitFromServer(input)) {
    return { syncText: true, nextSyncedSeq: input.editSeq, clearSubmitted: true };
  }
  if (!input.pending && canonicalLimitText(input.currentText) === input.nextServerText) {
    return { syncText: true, nextSyncedSeq: input.editSeq, clearSubmitted: true };
  }
  const clearSubmitted =
    input.submittedSeq !== undefined && input.submittedText === input.nextServerText;
  return { syncText: false, nextSyncedSeq: input.syncedSeq, clearSubmitted };
}

export interface LimitFieldController {
  readonly text: string;
  readonly baselineText: string;
  readonly baselineValue: number | null;
  readonly onChange: (value: string) => void;
  readonly markSubmitted: (canonicalText: string) => number;
  readonly finishSubmitted: (
    submittedSeq: number | undefined,
    canonicalText: string | undefined,
    submittedValue: number | null | undefined,
    committedRevision: number | undefined,
  ) => void;
  readonly reset: () => void;
}

export function useLimitField(
  serverValue: number | null,
  watchedRevision: number,
  pending: boolean,
  onClearError: () => void,
): LimitFieldController {
  const serverText = formatNullableInt(serverValue);
  const [text, setText] = useState<string>(() => serverText);
  const [acknowledged, setAcknowledged] = useState<AcknowledgedLimit | undefined>(undefined);
  const textRef = useRef<string>(text);
  const serverTextRef = useRef<string>(serverText);
  const revisionRef = useRef<number>(watchedRevision);
  const pendingRef = useRef<boolean>(pending);

  const seqRef = useRef<{
    edit: number;
    synced: number;
    submitted: number | undefined;
    submittedText: string | undefined;
    acknowledged: AcknowledgedLimit | undefined;
  }>({
    edit: 0,
    synced: 0,
    submitted: undefined,
    submittedText: undefined,
    acknowledged: undefined,
  });

  useLayoutEffect(() => {
    textRef.current = text;
    serverTextRef.current = serverText;
    revisionRef.current = watchedRevision;
    pendingRef.current = pending;
  }, [text, serverText, watchedRevision, pending]);

  useEffect(() => {
    const state = seqRef.current;
    const advanced = advanceAcknowledgedOnWatch(state.acknowledged, watchedRevision);
    state.acknowledged = advanced.acknowledged;
    setAcknowledged(advanced.acknowledged);
    if (advanced.ignoreWatch) {
      return;
    }
    const outcome = reconcileLimitOnWatch({
      editSeq: state.edit,
      syncedSeq: state.synced,
      submittedSeq: state.submitted,
      submittedText: state.submittedText,
      currentText: textRef.current,
      nextServerText: serverText,
      pending: pendingRef.current,
    });
    state.synced = outcome.nextSyncedSeq;
    if (outcome.clearSubmitted) {
      state.submitted = undefined;
      state.submittedText = undefined;
    }
    if (outcome.syncText) {
      textRef.current = serverText;
      setText(serverText);
    }
  }, [serverText, watchedRevision]);

  const baselineText = acknowledged?.text ?? serverText;
  const baselineValue = acknowledged !== undefined ? acknowledged.value : serverValue;

  return {
    text,
    baselineText,
    baselineValue,
    onChange: (value: string) => {
      const nextEditSeq = seqRef.current.edit + 1;
      seqRef.current.edit = nextEditSeq;
      seqRef.current.synced = nextSyncedSeqOnEdit({
        nextEditSeq,
        syncedSeq: seqRef.current.synced,
        pending,
        nextValue: value,
        serverText,
        acknowledgedText: seqRef.current.acknowledged?.text,
      });
      textRef.current = value;
      onClearError();
      setText(value);
    },
    markSubmitted: (canonicalText: string) => {
      const submittedSeq = seqRef.current.edit;
      seqRef.current.submitted = submittedSeq;
      seqRef.current.submittedText = canonicalText;
      return submittedSeq;
    },
    finishSubmitted: (
      submittedSeq: number | undefined,
      canonicalText: string | undefined,
      submittedValue: number | null | undefined,
      committedRevision: number | undefined,
    ) => {
      const state = seqRef.current;
      const latestServer = serverTextRef.current;
      const ok = committedRevision !== undefined;
      const hasSubmitted = ok && submittedSeq !== undefined && canonicalText !== undefined;
      if (hasSubmitted && submittedValue !== undefined) {
        const nextAck =
          revisionRef.current < committedRevision
            ? { text: canonicalText, value: submittedValue, revision: committedRevision }
            : undefined;
        state.acknowledged = nextAck;
        setAcknowledged(nextAck);
      }
      if (!hasSubmitted || state.acknowledged === undefined) {
        state.submitted = undefined;
        state.submittedText = undefined;
      }
      const effectiveBaseline = state.acknowledged?.text ?? latestServer;
      const supersededByRemote = hasSubmitted && revisionRef.current > committedRevision;
      const settledTarget = hasSubmitted && !supersededByRemote ? canonicalText : effectiveBaseline;
      const settledSynced = nextSyncedSeqOnSettle({
        editSeq: state.edit,
        syncedSeq: state.synced,
        submittedSeq,
        currentText: textRef.current,
        serverText: effectiveBaseline,
        submittedText: canonicalText,
        ok,
        watchedRevision: revisionRef.current,
        committedRevision,
      });
      state.synced = settledSynced;
      if (settledSynced === state.edit && textRef.current !== settledTarget) {
        textRef.current = settledTarget;
        setText(settledTarget);
      }
    },
    reset: () => {
      const target = seqRef.current.acknowledged?.text ?? serverTextRef.current;
      seqRef.current.synced = seqRef.current.edit;
      seqRef.current.submitted = undefined;
      seqRef.current.submittedText = undefined;
      textRef.current = target;
      setText(target);
    },
  };
}
