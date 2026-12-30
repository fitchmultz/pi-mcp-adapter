import { Button, Stack } from "@earendil-works/elanor-react";
import { type InputOf, reportError, type ThingId } from "@earendil-works/pi-roam/v1";
import {
  ActionRow,
  AddIcon,
  ErrorLine,
  InputRow,
  type MakeProps,
  PickRow,
  RowHeading,
  RowList,
  RowNote,
  type ThingSettingsProps,
  useAction,
  useMakeState,
  useMessages,
  useOverriddenStart,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import { messages } from "./messages.ts";
import {
  DEFAULT_SETTINGS_VALUES,
  getOwnRecordValue,
  IDLE_TIMEOUT_RANGE,
  isTimeoutInRange,
  McpAdapterSettingsKind,
  type McpAdapterSettingsPatch,
  type McpAdapterSettingsValues,
  type PublicMcpServer,
  REQUEST_TIMEOUT_RANGE,
  SETTINGS_UI_READ,
} from "./settings-contract.ts";
import { ServerEditorSheet, ServerSummaryDescription } from "./settings-server-sheet.tsx";
import styles from "./settings-ui.module.css";

export { SETTINGS_UI_READ };

type SettingsGroup = "discovery" | "exposure" | "limits";
type SettingsMakeProps = MakeProps<InputOf<typeof McpAdapterSettingsKind>>;
type TriOption = "default" | "on" | "off";
type HostDiscoveryOption = "default" | "off" | "on";
type PrefixOption = "default" | "server" | "none" | "short" | "mcp";

function boolToOption(value: boolean | null): TriOption {
  if (value === true) {
    return "on";
  }
  return value === false ? "off" : "default";
}

function optionToBool(option: TriOption): boolean | null {
  if (option === "on") {
    return true;
  }
  return option === "off" ? false : null;
}

function formatNullableInt(value: number | null): string {
  return value === null ? "" : String(value);
}

function canonicalLimitText(value: string): string {
  const trimmed = value.trim();
  return /^\d+$/u.test(trimmed) ? trimmed.replace(/^0+(?=\d)/u, "") : trimmed;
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

function parseNullableInt(
  raw: string,
  range: { min: number; max: number },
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

function extractValues(data: {
  readonly includeNativePi: boolean | null;
  readonly hostConfigDiscovery: "off" | "on" | null;
  readonly toolPrefix: "server" | "none" | "short" | "mcp" | null;
  readonly disableProxyTool: boolean | null;
  readonly directTools: boolean | null;
  readonly exposeResources: boolean | null;
  readonly traceEnabled: boolean | null;
  readonly idleTimeout: number | null;
  readonly requestTimeoutMs: number | null;
}): McpAdapterSettingsValues {
  return {
    ...DEFAULT_SETTINGS_VALUES,
    includeNativePi: data.includeNativePi,
    hostConfigDiscovery: data.hostConfigDiscovery,
    toolPrefix: data.toolPrefix,
    disableProxyTool: data.disableProxyTool,
    directTools: data.directTools,
    exposeResources: data.exposeResources,
    traceEnabled: data.traceEnabled,
    idleTimeout: data.idleTimeout,
    requestTimeoutMs: data.requestTimeoutMs,
  };
}

function LimitsSection({
  idleText,
  requestText,
  idleBaseline,
  requestBaseline,
  values,
  editable,
  pending,
  mode,
  error,
  onIdleChange,
  onRequestChange,
  onSave,
  onReset,
}: {
  readonly idleText: string;
  readonly requestText: string;
  readonly idleBaseline?: string | undefined;
  readonly requestBaseline?: string | undefined;
  readonly values: McpAdapterSettingsValues;
  readonly editable: boolean;
  readonly pending: boolean;
  readonly mode: "live" | "make";
  readonly error: string | undefined;
  readonly onIdleChange: (text: string) => void;
  readonly onRequestChange: (text: string) => void;
  readonly onSave?: (() => void) | undefined;
  readonly onReset?: (() => void) | undefined;
}): ReactElement {
  const { t } = useMessages(messages);
  const currentIdleText = idleBaseline ?? formatNullableInt(values.idleTimeout);
  const currentRequestText = requestBaseline ?? formatNullableInt(values.requestTimeoutMs);
  const dirty =
    canonicalLimitText(idleText) !== currentIdleText ||
    canonicalLimitText(requestText) !== currentRequestText;

  return (
    <>
      <RowHeading>{t("groupLimits")}</RowHeading>
      <RowList data={{ "data-mcp-group": "limits" }}>
        {editable ? (
          <>
            <InputRow
              data={{ "data-mcp-setting": "idleTimeout" }}
              description={t("idleTimeoutDescription")}
              label={t("idleTimeout")}
              onChange={onIdleChange}
              {...(onSave === undefined ? {} : { onSubmit: onSave })}
              placeholder={t("idleTimeoutPlaceholder")}
              value={idleText}
            />
            <InputRow
              data={{ "data-mcp-setting": "requestTimeoutMs" }}
              description={t("requestTimeoutMsDescription")}
              label={t("requestTimeoutMs")}
              onChange={onRequestChange}
              {...(onSave === undefined ? {} : { onSubmit: onSave })}
              placeholder={t("requestTimeoutPlaceholder")}
              value={requestText}
            />
          </>
        ) : (
          <>
            <ValueRow
              data={{ "data-mcp-setting": "idleTimeout" }}
              description={t("idleTimeoutDescription")}
              label={t("idleTimeout")}
              value={
                values.idleTimeout === null
                  ? t("idleTimeoutPlaceholder")
                  : `${values.idleTimeout} min`
              }
            />
            <ValueRow
              data={{ "data-mcp-setting": "requestTimeoutMs" }}
              description={t("requestTimeoutMsDescription")}
              label={t("requestTimeoutMs")}
              value={
                values.requestTimeoutMs === null
                  ? t("requestTimeoutPlaceholder")
                  : `${values.requestTimeoutMs} ms`
              }
            />
          </>
        )}
      </RowList>
      {editable && mode === "live" && dirty ? (
        <div className={styles.actionsRow}>
          <Button disabled={pending} hierarchy="tertiary" onClick={onReset} type="button">
            {t("resetTimeouts")}
          </Button>
          <Button
            data-mcp-save-limits=""
            disabled={pending}
            hierarchy="primary"
            onClick={onSave}
            pending={pending}
            type="button"
          >
            {t("saveTimeouts")}
          </Button>
        </div>
      ) : null}
      {error === undefined ? null : <ErrorLine text={error} />}
    </>
  );
}

const EXPOSURE_BOOL_ROWS = [
  {
    field: "disableProxyTool",
    label: "disableProxyTool",
    description: "disableProxyToolDescription",
  },
  { field: "directTools", label: "directTools", description: "directToolsDescription" },
  {
    field: "exposeResources",
    label: "exposeResources",
    description: "exposeResourcesDescription",
  },
  { field: "traceEnabled", label: "traceEnabled", description: "traceEnabledDescription" },
] as const;

function DiscoveryGroup({
  values,
  triOptions,
  pending,
  error,
  onChange,
}: {
  readonly values: McpAdapterSettingsValues;
  readonly triOptions: ReadonlyArray<{ readonly value: TriOption; readonly label: string }>;
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly onChange: ((patch: McpAdapterSettingsPatch, group: SettingsGroup) => void) | undefined;
}): ReactElement {
  const { t } = useMessages(messages);
  const hostDiscoveryOptions = useMemo(
    () => [
      { value: "default" as const, label: t("optionDefault") },
      { value: "off" as const, label: t("optionOff") },
      { value: "on" as const, label: t("optionOn") },
    ],
    [t],
  );
  const onPickNativePi =
    onChange === undefined
      ? undefined
      : (option: TriOption) => onChange({ includeNativePi: optionToBool(option) }, "discovery");
  const onPickHostDiscovery =
    onChange === undefined
      ? undefined
      : (choice: HostDiscoveryOption) =>
          onChange({ hostConfigDiscovery: choice === "default" ? null : choice }, "discovery");
  return (
    <>
      <RowHeading>{t("groupDiscovery")}</RowHeading>
      <RowList data={{ "data-mcp-group": "discovery" }}>
        <PickRow<TriOption>
          data={{ "data-mcp-setting": "includeNativePi" }}
          description={t("includeNativePiDescription")}
          label={t("includeNativePi")}
          {...(onPickNativePi === undefined ? {} : { onPick: onPickNativePi })}
          options={triOptions}
          pending={pending}
          presentation="dropdown"
          value={boolToOption(values.includeNativePi)}
        />
        <PickRow<HostDiscoveryOption>
          data={{ "data-mcp-setting": "hostConfigDiscovery" }}
          description={t("hostConfigDiscoveryDescription")}
          label={t("hostConfigDiscovery")}
          {...(onPickHostDiscovery === undefined ? {} : { onPick: onPickHostDiscovery })}
          options={hostDiscoveryOptions}
          pending={pending}
          presentation="dropdown"
          value={values.hostConfigDiscovery ?? "default"}
        />
      </RowList>
      {error === undefined ? null : <ErrorLine text={error} />}
    </>
  );
}

function ExposureGroup({
  values,
  triOptions,
  pending,
  error,
  onChange,
}: {
  readonly values: McpAdapterSettingsValues;
  readonly triOptions: ReadonlyArray<{ readonly value: TriOption; readonly label: string }>;
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly onChange: ((patch: McpAdapterSettingsPatch, group: SettingsGroup) => void) | undefined;
}): ReactElement {
  const { t } = useMessages(messages);
  const prefixOptions = useMemo(
    () => [
      { value: "default" as const, label: t("optionDefault") },
      { value: "server" as const, label: t("prefixServer") },
      { value: "none" as const, label: t("prefixNone") },
      { value: "short" as const, label: t("prefixShort") },
      { value: "mcp" as const, label: t("prefixMcp") },
    ],
    [t],
  );
  const onPickToolPrefix =
    onChange === undefined
      ? undefined
      : (choice: PrefixOption) =>
          onChange({ toolPrefix: choice === "default" ? null : choice }, "exposure");
  return (
    <>
      <RowHeading>{t("groupExposure")}</RowHeading>
      <RowList data={{ "data-mcp-group": "exposure" }}>
        <PickRow<PrefixOption>
          data={{ "data-mcp-setting": "toolPrefix" }}
          description={t("toolPrefixDescription")}
          label={t("toolPrefix")}
          {...(onPickToolPrefix === undefined ? {} : { onPick: onPickToolPrefix })}
          options={prefixOptions}
          pending={pending}
          presentation="dropdown"
          value={values.toolPrefix ?? "default"}
        />
        {EXPOSURE_BOOL_ROWS.map((row) => {
          const onPick =
            onChange === undefined
              ? undefined
              : (option: TriOption) => onChange({ [row.field]: optionToBool(option) }, "exposure");
          return (
            <PickRow<TriOption>
              data={{ "data-mcp-setting": row.field }}
              description={t(row.description)}
              key={row.field}
              label={t(row.label)}
              {...(onPick === undefined ? {} : { onPick })}
              options={triOptions}
              pending={pending}
              presentation="dropdown"
              value={boolToOption(values[row.field])}
            />
          );
        })}
      </RowList>
      {error === undefined ? null : <ErrorLine text={error} />}
    </>
  );
}

function AdapterSettingsFields({
  values,
  idleText,
  requestText,
  idleBaseline,
  requestBaseline,
  mode,
  error,
  errorGroup,
  limitsError,
  pending,
  onChange,
  onIdleChange,
  onRequestChange,
  onSaveLimits,
  onResetLimits,
}: {
  readonly values: McpAdapterSettingsValues;
  readonly idleText: string;
  readonly requestText: string;
  readonly idleBaseline?: string | undefined;
  readonly requestBaseline?: string | undefined;
  readonly mode: "live" | "make";
  readonly error?: string | undefined;
  readonly errorGroup?: SettingsGroup | undefined;
  readonly limitsError?: string | undefined;
  readonly pending: boolean;
  readonly onChange: ((patch: McpAdapterSettingsPatch, group: SettingsGroup) => void) | undefined;
  readonly onIdleChange: (text: string) => void;
  readonly onRequestChange: (text: string) => void;
  readonly onSaveLimits?: () => void;
  readonly onResetLimits?: () => void;
}): ReactElement {
  const { t } = useMessages(messages);
  const triOptions = useMemo(
    () => [
      { value: "default" as const, label: t("optionDefault") },
      { value: "on" as const, label: t("optionOn") },
      { value: "off" as const, label: t("optionOff") },
    ],
    [t],
  );

  return (
    <>
      <DiscoveryGroup
        error={errorGroup === "discovery" ? error : undefined}
        onChange={onChange}
        pending={pending}
        triOptions={triOptions}
        values={values}
      />
      <ExposureGroup
        error={errorGroup === "exposure" ? error : undefined}
        onChange={onChange}
        pending={pending}
        triOptions={triOptions}
        values={values}
      />
      <LimitsSection
        editable={onChange !== undefined}
        error={limitsError ?? (errorGroup === "limits" ? error : undefined)}
        idleBaseline={idleBaseline}
        idleText={idleText}
        mode={mode}
        onIdleChange={onIdleChange}
        onRequestChange={onRequestChange}
        onReset={onResetLimits}
        onSave={onSaveLimits}
        pending={pending}
        requestBaseline={requestBaseline}
        requestText={requestText}
        values={values}
      />
    </>
  );
}

interface LimitFieldController {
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

function useLimitField(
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
  textRef.current = text;
  serverTextRef.current = serverText;
  revisionRef.current = watchedRevision;
  pendingRef.current = pending;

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

export function McpAdapterSettings({
  held,
  readOnly,
}: ThingSettingsProps<typeof McpAdapterSettingsKind, typeof SETTINGS_UI_READ>): ReactElement {
  const { t } = useMessages(messages);
  const edit = readOnly ? undefined : held.can.edit;
  const action = useAction(held);
  const [errorGroup, setErrorGroup] = useState<SettingsGroup | undefined>(undefined);
  const [limitsError, setLimitsError] = useState<string | undefined>(undefined);
  const [pendingLimits, setPendingLimits] = useState<{
    readonly idle: boolean;
    readonly request: boolean;
  }>({ idle: false, request: false });
  const [editorTarget, setEditorTarget] = useState<
    { readonly mode: "new" } | { readonly mode: "edit"; readonly name: string } | undefined
  >(undefined);

  const values = extractValues(held.data);
  const servers: Readonly<Record<string, PublicMcpServer>> = held.data.servers;
  const serverEntries = Object.entries(servers).sort(([a], [b]) => a.localeCompare(b));

  const clearLimitsError = (): void => setLimitsError(undefined);
  const watchedRevision = held.data.revision;
  const idleField = useLimitField(
    values.idleTimeout,
    watchedRevision,
    pendingLimits.idle,
    clearLimitsError,
  );
  const requestField = useLimitField(
    values.requestTimeoutMs,
    watchedRevision,
    pendingLimits.request,
    clearLimitsError,
  );

  const handleSaveLimits = (): void => {
    if (edit === undefined || action.pending) {
      return;
    }
    const parsedIdle = parseNullableInt(idleField.text, IDLE_TIMEOUT_RANGE);
    if (!parsedIdle.ok) {
      setLimitsError(t("invalidIdleTimeout"));
      return;
    }
    const parsedRequest = parseNullableInt(requestField.text, REQUEST_TIMEOUT_RANGE);
    if (!parsedRequest.ok) {
      setLimitsError(t("invalidRequestTimeout"));
      return;
    }
    const patch = buildLimitsPatch({
      idleValue: parsedIdle.value,
      requestValue: parsedRequest.value,
      currentIdle: idleField.baselineValue,
      currentRequest: requestField.baselineValue,
    });
    if (Object.keys(patch).length === 0) {
      setLimitsError(undefined);
      idleField.reset();
      requestField.reset();
      return;
    }
    const idleChanged = Object.hasOwn(patch, "idleTimeout");
    const requestChanged = Object.hasOwn(patch, "requestTimeoutMs");
    const submittedIdleText = idleChanged ? formatNullableInt(parsedIdle.value) : undefined;
    const submittedRequestText = requestChanged
      ? formatNullableInt(parsedRequest.value)
      : undefined;
    const idleSubmittedSeq =
      submittedIdleText !== undefined ? idleField.markSubmitted(submittedIdleText) : undefined;
    const requestSubmittedSeq =
      submittedRequestText !== undefined
        ? requestField.markSubmitted(submittedRequestText)
        : undefined;
    setLimitsError(undefined);
    setErrorGroup("limits");
    setPendingLimits({ idle: idleChanged, request: requestChanged });
    void action
      .run((ctx) => edit.configure(patch, ctx))
      .then((result) => {
        setPendingLimits({ idle: false, request: false });
        const committedRevision = result.kind === "done" ? result.value.revision : undefined;
        idleField.finishSubmitted(
          idleSubmittedSeq,
          submittedIdleText,
          idleChanged ? parsedIdle.value : undefined,
          committedRevision,
        );
        requestField.finishSubmitted(
          requestSubmittedSeq,
          submittedRequestText,
          requestChanged ? parsedRequest.value : undefined,
          committedRevision,
        );
      })
      .catch((error: unknown) => {
        setPendingLimits({ idle: false, request: false });
        idleField.finishSubmitted(
          idleSubmittedSeq,
          submittedIdleText,
          idleChanged ? parsedIdle.value : undefined,
          undefined,
        );
        requestField.finishSubmitted(
          requestSubmittedSeq,
          submittedRequestText,
          requestChanged ? parsedRequest.value : undefined,
          undefined,
        );
        reportError("MCP adapter settings", error);
      });
  };

  const handleResetLimits = (): void => {
    setLimitsError(undefined);
    idleField.reset();
    requestField.reset();
  };

  const editingServer =
    editorTarget?.mode === "edit" ? getOwnRecordValue(servers, editorTarget.name) : undefined;

  return (
    <Stack
      align="stretch"
      aria-busy={action.pending}
      className={styles.settings}
      data-mcp-adapter-settings=""
      gap="xxSmall"
    >
      <RowNote data={{ "data-mcp-settings-note": "" }}>{t("settingsHelp")}</RowNote>

      <RowHeading>{t("groupServers")}</RowHeading>
      <RowNote>{t("groupServersNote")}</RowNote>
      {serverEntries.length === 0 ? (
        <RowNote data={{ "data-mcp-no-servers": "" }}>{t("noConfiguredServers")}</RowNote>
      ) : (
        <RowList data={{ "data-mcp-configured-servers": "" }}>
          {serverEntries.map(([name, server]) => (
            <ValueRow
              data={{ "data-mcp-configured-server": name }}
              description={<ServerSummaryDescription server={server} />}
              key={name}
              label={name}
              onChoose={() => setEditorTarget({ mode: "edit", name })}
            />
          ))}
        </RowList>
      )}
      {edit !== undefined ? (
        <RowList>
          <ActionRow
            data={{ "data-mcp-add-server": "" }}
            disabled={action.pending}
            Icon={AddIcon}
            label={t("addServer")}
            onChoose={() => setEditorTarget({ mode: "new" })}
          />
        </RowList>
      ) : null}

      <AdapterSettingsFields
        error={action.error}
        errorGroup={errorGroup}
        idleBaseline={idleField.baselineText}
        idleText={idleField.text}
        limitsError={limitsError}
        mode="live"
        onChange={
          edit === undefined
            ? undefined
            : (patch, group) => {
                setErrorGroup(group);
                void action
                  .run((ctx) => edit.configure(patch, ctx))
                  .catch((error: unknown) => reportError("MCP adapter settings", error));
              }
        }
        onIdleChange={idleField.onChange}
        onRequestChange={requestField.onChange}
        onResetLimits={handleResetLimits}
        onSaveLimits={handleSaveLimits}
        pending={action.pending}
        requestBaseline={requestField.baselineText}
        requestText={requestField.text}
        values={values}
      />

      {editorTarget !== undefined ? (
        <ServerEditorSheet
          edit={edit}
          existing={editingServer}
          existingName={editorTarget.mode === "edit" ? editorTarget.name : undefined}
          key={editorTarget.mode === "edit" ? `edit:${editorTarget.name}` : "new"}
          onClose={() => setEditorTarget(undefined)}
        />
      ) : null}
    </Stack>
  );
}

function MakeForm({
  blocked,
  onState,
  prefill,
  start,
}: SettingsMakeProps & { readonly start: McpAdapterSettingsValues }): ReactElement {
  const { t } = useMessages(messages);
  const [values, setValues] = useState<McpAdapterSettingsValues>(() => ({
    ...start,
    ...prefill,
  }));
  const [idleText, setIdleText] = useState<string>(() =>
    values.idleTimeout === null ? "" : String(values.idleTimeout),
  );
  const [requestText, setRequestText] = useState<string>(() =>
    values.requestTimeoutMs === null ? "" : String(values.requestTimeoutMs),
  );

  const parsedIdle = parseNullableInt(idleText, IDLE_TIMEOUT_RANGE);
  const parsedRequest = parseNullableInt(requestText, REQUEST_TIMEOUT_RANGE);
  let limitsError: string | undefined;
  if (!parsedIdle.ok) {
    limitsError = t("invalidIdleTimeout");
  } else if (!parsedRequest.ok) {
    limitsError = t("invalidRequestTimeout");
  }

  useMakeState(onState, () => {
    const idle = parseNullableInt(idleText, IDLE_TIMEOUT_RANGE);
    if (!idle.ok) {
      return { kind: "missing", line: t("invalidIdleTimeout") };
    }
    const request = parseNullableInt(requestText, REQUEST_TIMEOUT_RANGE);
    if (!request.ok) {
      return { kind: "missing", line: t("invalidRequestTimeout") };
    }
    return {
      kind: "ready",
      input: {
        ...values,
        idleTimeout: idle.value,
        requestTimeoutMs: request.value,
      },
    };
  }, [values, idleText, requestText, t]);

  return (
    <Stack
      align="stretch"
      aria-busy={blocked}
      className={styles.settings}
      data-mcp-adapter-settings=""
      gap="xxSmall"
    >
      <RowNote>{t("settingsHelp")}</RowNote>
      <RowNote>{t("makeServersHint")}</RowNote>
      <AdapterSettingsFields
        idleText={idleText}
        limitsError={limitsError}
        mode="make"
        onChange={
          blocked
            ? undefined
            : (patch) => {
                setValues((current) => ({ ...current, ...patch }));
              }
        }
        onIdleChange={setIdleText}
        onRequestChange={setRequestText}
        pending={blocked}
        requestText={requestText}
        values={values}
      />
    </Stack>
  );
}

function FromOverridden({
  thing,
  ...props
}: SettingsMakeProps & { readonly thing: ThingId }): ReactElement | null {
  const { start } = useOverriddenStart(
    McpAdapterSettingsKind,
    props.workspace,
    thing,
    SETTINGS_UI_READ,
    (data): McpAdapterSettingsValues => extractValues(data),
    DEFAULT_SETTINGS_VALUES,
  );
  if (start === undefined) {
    return null;
  }
  return <MakeForm {...props} start={start} />;
}

export function McpAdapterSettingsMake({
  overrides,
  ...props
}: SettingsMakeProps): ReactElement | null {
  if (overrides === undefined) {
    return <MakeForm {...props} start={DEFAULT_SETTINGS_VALUES} />;
  }
  return <FromOverridden {...props} thing={overrides} />;
}
