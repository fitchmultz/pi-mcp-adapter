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
  McpAdapterSettingsKind,
  type McpAdapterSettingsPatch,
  type McpAdapterSettingsValues,
  type PublicMcpServer,
  SETTINGS_READ,
} from "./settings-contract.ts";
import { ServerEditorSheet, ServerSummaryDescription } from "./settings-server-sheet.tsx";
import styles from "./settings-ui.module.css";

export { SETTINGS_READ };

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

/**
 * Reconcile a server limit update against the user's live text input without clobbering
 * newer keystrokes typed while a save is in flight.
 */
export function reconcileLimitDraft(input: {
  readonly currentText: string;
  readonly nextServerText: string;
  readonly previousServerText: string;
  readonly submittedText: string | undefined;
}): string {
  const trimmed = input.currentText.trim();
  if (trimmed === input.previousServerText || trimmed === input.submittedText) {
    return input.nextServerText;
  }
  return input.currentText;
}

function parseNullableInt(
  raw: string,
  min: number,
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: true, value: null };
  }
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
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
  readonly freezeDirectTools: boolean | null;
  readonly exposeResources: boolean | null;
  readonly exposeSkills: boolean | null;
  readonly autoAuth: boolean | null;
  readonly traceEnabled: boolean | null;
  readonly idleTimeout: number | null;
  readonly requestTimeoutMs: number | null;
}): McpAdapterSettingsValues {
  return {
    includeNativePi: data.includeNativePi,
    hostConfigDiscovery: data.hostConfigDiscovery,
    toolPrefix: data.toolPrefix,
    disableProxyTool: data.disableProxyTool,
    directTools: data.directTools,
    freezeDirectTools: data.freezeDirectTools,
    exposeResources: data.exposeResources,
    exposeSkills: data.exposeSkills,
    autoAuth: data.autoAuth,
    traceEnabled: data.traceEnabled,
    idleTimeout: data.idleTimeout,
    requestTimeoutMs: data.requestTimeoutMs,
  };
}

function LimitsSection({
  idleText,
  requestText,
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
  const currentIdleText = values.idleTimeout === null ? "" : String(values.idleTimeout);
  const currentRequestText =
    values.requestTimeoutMs === null ? "" : String(values.requestTimeoutMs);
  const dirty = idleText.trim() !== currentIdleText || requestText.trim() !== currentRequestText;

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
    field: "freezeDirectTools",
    label: "freezeDirectTools",
    description: "freezeDirectToolsDescription",
  },
  {
    field: "exposeResources",
    label: "exposeResources",
    description: "exposeResourcesDescription",
  },
  { field: "exposeSkills", label: "exposeSkills", description: "exposeSkillsDescription" },
  { field: "autoAuth", label: "autoAuth", description: "autoAuthDescription" },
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
        idleText={idleText}
        mode={mode}
        onIdleChange={onIdleChange}
        onRequestChange={onRequestChange}
        onReset={onResetLimits}
        onSave={onSaveLimits}
        pending={pending}
        requestText={requestText}
        values={values}
      />
    </>
  );
}

export function McpAdapterSettings({
  held,
  readOnly,
}: ThingSettingsProps<typeof McpAdapterSettingsKind, typeof SETTINGS_READ>): ReactElement {
  const { t } = useMessages(messages);
  const edit = readOnly ? undefined : held.can.edit;
  const action = useAction(held);
  const [errorGroup, setErrorGroup] = useState<SettingsGroup | undefined>(undefined);
  const [limitsError, setLimitsError] = useState<string | undefined>(undefined);
  const [editorTarget, setEditorTarget] = useState<
    { readonly mode: "new" } | { readonly mode: "edit"; readonly name: string } | undefined
  >(undefined);

  const values = extractValues(held.data);
  const servers: Readonly<Record<string, PublicMcpServer>> = held.data.servers;
  const serverEntries = Object.entries(servers).sort(([a], [b]) => a.localeCompare(b));

  const serverIdleText = formatNullableInt(values.idleTimeout);
  const serverRequestText = formatNullableInt(values.requestTimeoutMs);

  const [idleText, setIdleText] = useState<string>(() => serverIdleText);
  const [requestText, setRequestText] = useState<string>(() => serverRequestText);
  const prevIdleRef = useRef<string>(serverIdleText);
  const prevRequestRef = useRef<string>(serverRequestText);
  const submittedIdleRef = useRef<string | undefined>(undefined);
  const submittedRequestRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const previousServerText = prevIdleRef.current;
    prevIdleRef.current = serverIdleText;
    setIdleText((current) =>
      reconcileLimitDraft({
        currentText: current,
        nextServerText: serverIdleText,
        previousServerText,
        submittedText: submittedIdleRef.current,
      }),
    );
    if (submittedIdleRef.current === serverIdleText) {
      submittedIdleRef.current = undefined;
    }
  }, [serverIdleText]);

  useEffect(() => {
    const previousServerText = prevRequestRef.current;
    prevRequestRef.current = serverRequestText;
    setRequestText((current) =>
      reconcileLimitDraft({
        currentText: current,
        nextServerText: serverRequestText,
        previousServerText,
        submittedText: submittedRequestRef.current,
      }),
    );
    if (submittedRequestRef.current === serverRequestText) {
      submittedRequestRef.current = undefined;
    }
  }, [serverRequestText]);

  const handleSaveLimits = (): void => {
    if (edit === undefined || action.pending) {
      return;
    }
    const parsedIdle = parseNullableInt(idleText, 0);
    if (!parsedIdle.ok) {
      setLimitsError(t("invalidIdleTimeout"));
      return;
    }
    const parsedRequest = parseNullableInt(requestText, 1);
    if (!parsedRequest.ok) {
      setLimitsError(t("invalidRequestTimeout"));
      return;
    }
    const submittedIdle = formatNullableInt(parsedIdle.value);
    const submittedRequest = formatNullableInt(parsedRequest.value);
    submittedIdleRef.current = submittedIdle;
    submittedRequestRef.current = submittedRequest;
    setLimitsError(undefined);
    setErrorGroup("limits");
    void action
      .run((ctx) =>
        edit.configure(
          { idleTimeout: parsedIdle.value, requestTimeoutMs: parsedRequest.value },
          ctx,
        ),
      )
      .then((result) => {
        if (result.kind !== "done") {
          submittedIdleRef.current = undefined;
          submittedRequestRef.current = undefined;
        }
      })
      .catch((error: unknown) => {
        submittedIdleRef.current = undefined;
        submittedRequestRef.current = undefined;
        reportError("MCP adapter settings", error);
      });
  };

  const handleResetLimits = (): void => {
    submittedIdleRef.current = undefined;
    submittedRequestRef.current = undefined;
    setLimitsError(undefined);
    setIdleText(serverIdleText);
    setRequestText(serverRequestText);
  };

  const editingServer = editorTarget?.mode === "edit" ? servers[editorTarget.name] : undefined;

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
        idleText={idleText}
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
        onIdleChange={(text) => {
          setLimitsError(undefined);
          setIdleText(text);
        }}
        onRequestChange={(text) => {
          setLimitsError(undefined);
          setRequestText(text);
        }}
        onResetLimits={handleResetLimits}
        onSaveLimits={handleSaveLimits}
        pending={action.pending}
        requestText={requestText}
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

  const parsedIdle = parseNullableInt(idleText, 0);
  const parsedRequest = parseNullableInt(requestText, 1);
  let limitsError: string | undefined;
  if (!parsedIdle.ok) {
    limitsError = t("invalidIdleTimeout");
  } else if (!parsedRequest.ok) {
    limitsError = t("invalidRequestTimeout");
  }

  useMakeState(onState, () => {
    if (!parsedIdle.ok) {
      return { kind: "missing", line: t("invalidIdleTimeout") };
    }
    if (!parsedRequest.ok) {
      return { kind: "missing", line: t("invalidRequestTimeout") };
    }
    return {
      kind: "ready",
      input: {
        ...values,
        idleTimeout: parsedIdle.value,
        requestTimeoutMs: parsedRequest.value,
      },
    };
  }, [values, parsedIdle, parsedRequest, t]);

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
    SETTINGS_READ,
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
