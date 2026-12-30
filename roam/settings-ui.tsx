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
import { type ReactElement, useMemo, useState } from "react";
import { messages } from "./messages.ts";
import {
  DEFAULT_SETTINGS_VALUES,
  getOwnRecordValue,
  IDLE_TIMEOUT_RANGE,
  McpAdapterSettingsKind,
  type McpAdapterSettingsPatch,
  type McpAdapterSettingsValues,
  type PublicMcpServer,
  REQUEST_TIMEOUT_RANGE,
  SETTINGS_UI_READ,
} from "./settings-contract.ts";
import {
  buildLimitsPatch,
  canonicalLimitText,
  formatNullableInt,
  parseNullableInt,
  useLimitField,
} from "./settings-limits-state.ts";
import { ServerEditorSheet, ServerSummaryDescription } from "./settings-server-sheet.tsx";
import styles from "./settings-ui.module.css";

export { SETTINGS_UI_READ };
export {
  advanceAcknowledgedOnWatch,
  buildLimitsPatch,
  nextSyncedSeqOnEdit,
  nextSyncedSeqOnSettle,
  reconcileLimitOnWatch,
  shouldSyncLimitFromServer,
  type AcknowledgedLimit,
} from "./settings-limits-state.ts";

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
        <div className={styles["actionsRow"]}>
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
      className={styles["settings"]}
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
      className={styles["settings"]}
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
