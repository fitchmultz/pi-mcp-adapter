import { Button, Chip, Stack } from "@earendil-works/elanor-react";
import { reportError } from "@earendil-works/pi-roam/v1";
import {
  type Access,
  ActionRow,
  AddIcon,
  ConfirmSheet,
  DeleteIcon,
  ErrorLine,
  InputRow,
  PickRow,
  PlugConnectIcon,
  RowHeading,
  RowList,
  RowNote,
  RowSheet,
  SwitchRow,
  useAction,
  useMessages,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useMemo, useState } from "react";
import { messages } from "./messages.ts";
import {
  formatCommandArgs,
  LEGACY_SERVER_REVISION,
  type McpAdapterSettingsKind,
  type PublicMcpServer,
  type ServerAuthMode,
} from "./settings-contract.ts";
import {
  type AuthChoice,
  buildServerUpsertInput,
  initialServerDraft,
  isOriginChanged,
  type KeyValueDraft,
  type LifecycleChoice,
  type PrefixChoice,
  type ProtocolChoice,
  type ServerDraft,
  type TriChoice,
} from "./settings-server-draft.ts";
import styles from "./settings-ui.module.css";

type EditAccess = Access<typeof McpAdapterSettingsKind.contract, "edit">;

function authLabelKey(
  auth: ServerAuthMode | undefined,
): "authOAuth" | "authBearer" | "authNone" | "authAuto" {
  if (auth === "oauth") {
    return "authOAuth";
  }
  if (auth === "bearer") {
    return "authBearer";
  }
  return auth === false ? "authNone" : "authAuto";
}

function KeyValueEditor({
  rows,
  namePlaceholder,
  valuePlaceholder,
  addLabel,
  secret = false,
  disabled,
  dataPrefix,
  onAdd,
  onUpdate,
  onRemove,
}: {
  readonly rows: readonly KeyValueDraft[];
  readonly namePlaceholder: string;
  readonly valuePlaceholder: string;
  readonly addLabel: string;
  readonly secret?: boolean;
  readonly disabled: boolean;
  readonly dataPrefix: string;
  readonly onAdd: () => void;
  readonly onUpdate: (id: number, field: "key" | "value", value: string) => void;
  readonly onRemove: (id: number) => void;
}): ReactElement {
  const { t } = useMessages(messages);
  return (
    <Stack align="stretch" className={styles["kvList"]} gap="xxSmall">
      {rows.map((row) => (
        <div className={styles["kvRow"]} data-mcp-kv-row={dataPrefix} key={row.id}>
          <input
            aria-label={namePlaceholder}
            autoComplete="off"
            className={styles["kvInput"]}
            data-mcp-kv-key={dataPrefix}
            disabled={disabled}
            onChange={(event) => onUpdate(row.id, "key", event.currentTarget.value)}
            placeholder={namePlaceholder}
            type="text"
            value={row.key}
          />
          <input
            aria-label={valuePlaceholder}
            autoComplete="off"
            className={styles["kvInput"]}
            data-mcp-kv-value={dataPrefix}
            disabled={disabled}
            onChange={(event) => onUpdate(row.id, "value", event.currentTarget.value)}
            placeholder={valuePlaceholder}
            type={secret ? "password" : "text"}
            value={row.value}
          />
          <Button
            disabled={disabled}
            hierarchy="tertiary"
            onClick={() => onRemove(row.id)}
            type="button"
          >
            {t("removeEntry")}
          </Button>
        </div>
      ))}
      <RowList>
        <ActionRow
          data={{ [`data-mcp-add-${dataPrefix}`]: "" }}
          disabled={disabled}
          Icon={AddIcon}
          label={addLabel}
          onChoose={onAdd}
        />
      </RowList>
    </Stack>
  );
}

function StoredSecretNamesList({
  names,
  removed,
  disabled,
  dataPrefix,
  onToggleRemove,
}: {
  readonly names: readonly string[];
  readonly removed: readonly string[];
  readonly disabled: boolean;
  readonly dataPrefix: string;
  readonly onToggleRemove: (name: string) => void;
}): ReactElement | null {
  const { t } = useMessages(messages);
  if (names.length === 0) {
    return null;
  }
  return (
    <RowList>
      {names.map((name) => {
        const marked = removed.includes(name);
        return (
          <ValueRow
            control={
              <Button
                disabled={disabled}
                hierarchy="tertiary"
                onClick={() => onToggleRemove(name)}
                type="button"
              >
                {marked ? t("keepEntry") : t("removeEntry")}
              </Button>
            }
            data={{ [`data-mcp-stored-${dataPrefix}`]: name }}
            description={marked ? t("removeEntry") : t("storedInSecrets")}
            key={name}
            label={name}
          />
        );
      })}
    </RowList>
  );
}

function ReadOnlyServerView({ server }: { readonly server: PublicMcpServer }): ReactElement {
  const { t } = useMessages(messages);
  return (
    <Stack align="stretch" gap="small">
      <RowList>
        <ValueRow
          label={t("serverTransport")}
          value={server.kind === "http" ? t("transportHttp") : t("transportStdio")}
        />
        {server.kind === "http" ? (
          <>
            <ValueRow label={t("serverUrl")} value={server.url} />
            <ValueRow label={t("serverAuth")} value={t(authLabelKey(server.auth))} />
            {server.hasBearerToken ? (
              <ValueRow label={t("bearerToken")} value={t("storedInSecrets")} />
            ) : null}
            {Object.entries(server.headers ?? {}).map(([key, value]) => (
              <ValueRow key={key} label={key} value={value} />
            ))}
            {server.secretHeaderNames.map((key) => (
              <ValueRow key={`secret-${key}`} label={key} value={t("storedInSecrets")} />
            ))}
          </>
        ) : (
          <>
            <ValueRow label={t("serverCommand")} value={server.command} />
            {server.args.length > 0 ? (
              <ValueRow label={t("serverArgs")} value={formatCommandArgs(server.args)} />
            ) : null}
            {server.cwd !== undefined ? (
              <ValueRow label={t("serverCwd")} value={server.cwd} />
            ) : null}
            {Object.entries(server.env ?? {}).map(([key, value]) => (
              <ValueRow key={key} label={key} value={value} />
            ))}
            {server.secretEnvNames.map((key) => (
              <ValueRow key={`secret-${key}`} label={key} value={t("storedInSecrets")} />
            ))}
          </>
        )}
      </RowList>
    </Stack>
  );
}

function BearerTokenField({
  draft,
  hasStoredBearer,
  disabled,
  onChange,
}: {
  readonly draft: ServerDraft;
  readonly hasStoredBearer: boolean;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<ServerDraft>) => void;
}): ReactElement | null {
  const { t } = useMessages(messages);
  const toggleClear = (): void =>
    onChange({ clearBearerToken: !draft.clearBearerToken, bearerToken: "" });
  const toggleLabel = draft.clearBearerToken ? t("keepBearerToken") : t("removeEntry");

  if (draft.auth === "bearer") {
    const activeStored = hasStoredBearer && !draft.clearBearerToken;
    return (
      <InputRow
        data={{ "data-mcp-server-bearer": "" }}
        description={activeStored ? t("bearerTokenStored") : undefined}
        end={
          hasStoredBearer ? (
            <Button disabled={disabled} hierarchy="tertiary" onClick={toggleClear} type="button">
              {toggleLabel}
            </Button>
          ) : undefined
        }
        label={t("bearerToken")}
        onChange={(bearerToken) => onChange({ bearerToken, clearBearerToken: false })}
        placeholder={activeStored ? t("bearerTokenStoredPlaceholder") : t("bearerTokenPlaceholder")}
        secret
        value={draft.bearerToken}
      />
    );
  }
  if (!hasStoredBearer) {
    return null;
  }
  return (
    <ValueRow
      control={
        <Button disabled={disabled} hierarchy="tertiary" onClick={toggleClear} type="button">
          {toggleLabel}
        </Button>
      }
      data={{ "data-mcp-stored-bearer": "" }}
      description={draft.clearBearerToken ? t("removeEntry") : t("bearerTokenStored")}
      label={t("bearerToken")}
    />
  );
}

function HttpTransportFields({
  draft,
  existing,
  disabled,
  onChange,
  onAddRow,
  onUpdateRow,
  onRemoveRow,
  onToggleRemovedSecret,
}: {
  readonly draft: ServerDraft;
  readonly existing: PublicMcpServer | undefined;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<ServerDraft>) => void;
  readonly onAddRow: (field: "headers" | "newSecretHeaders") => void;
  readonly onUpdateRow: (
    field: "headers" | "newSecretHeaders",
    id: number,
    part: "key" | "value",
    value: string,
  ) => void;
  readonly onRemoveRow: (field: "headers" | "newSecretHeaders", id: number) => void;
  readonly onToggleRemovedSecret: (name: string) => void;
}): ReactElement {
  const { t } = useMessages(messages);
  const authOptions = useMemo(
    () => [
      { value: "auto" as const, label: t("authAuto") },
      { value: "oauth" as const, label: t("authOAuth") },
      { value: "bearer" as const, label: t("authBearer") },
      { value: "none" as const, label: t("authNone") },
    ],
    [t],
  );
  const originChanged = isOriginChanged(draft);
  const existingHasHttpSecrets =
    existing?.kind === "http" && (existing.hasBearerToken || existing.secretHeaderNames.length > 0);
  const originWillDropSecrets = originChanged && existingHasHttpSecrets;
  const hasStoredBearer =
    existing?.kind === "http" && existing.hasBearerToken && !originWillDropSecrets;
  const storedSecretHeaders =
    existing?.kind === "http" && !originWillDropSecrets ? existing.secretHeaderNames : [];
  return (
    <>
      <RowList>
        <InputRow
          data={{ "data-mcp-server-url": "" }}
          label={t("serverUrl")}
          onChange={(url) => onChange({ url })}
          placeholder={t("serverUrlPlaceholder")}
          value={draft.url}
        />
        <PickRow<AuthChoice>
          data={{ "data-mcp-server-auth": "" }}
          label={t("serverAuth")}
          onPick={(auth) => onChange({ auth })}
          options={authOptions}
          pending={disabled}
          presentation="dropdown"
          value={draft.auth}
        />
        <BearerTokenField
          disabled={disabled}
          draft={draft}
          hasStoredBearer={hasStoredBearer}
          onChange={onChange}
        />
      </RowList>
      {originWillDropSecrets ? (
        <RowNote data={{ "data-mcp-origin-secret-warning": "" }}>
          {t("originChangeClearsSecrets")}
        </RowNote>
      ) : null}
      <RowHeading>{t("customHeaders")}</RowHeading>
      <RowNote>{t("customHeadersNote")}</RowNote>
      <KeyValueEditor
        addLabel={t("addHeader")}
        dataPrefix="header"
        disabled={disabled}
        namePlaceholder={t("headerNamePlaceholder")}
        onAdd={() => onAddRow("headers")}
        onRemove={(id) => onRemoveRow("headers", id)}
        onUpdate={(id, part, value) => onUpdateRow("headers", id, part, value)}
        rows={draft.headers}
        valuePlaceholder={t("headerValuePlaceholder")}
      />
      <RowHeading>{t("secretHeaders")}</RowHeading>
      <RowNote>{t("secretHeadersNote")}</RowNote>
      <StoredSecretNamesList
        dataPrefix="secret-header"
        disabled={disabled}
        names={storedSecretHeaders}
        onToggleRemove={onToggleRemovedSecret}
        removed={draft.removedSecretHeaders}
      />
      <KeyValueEditor
        addLabel={t("addSecretHeader")}
        dataPrefix="secret-header"
        disabled={disabled}
        namePlaceholder={t("headerNamePlaceholder")}
        onAdd={() => onAddRow("newSecretHeaders")}
        onRemove={(id) => onRemoveRow("newSecretHeaders", id)}
        onUpdate={(id, part, value) => onUpdateRow("newSecretHeaders", id, part, value)}
        rows={draft.newSecretHeaders}
        secret
        valuePlaceholder={t("secretHeaderValuePlaceholder")}
      />
    </>
  );
}

function StdioTransportFields({
  draft,
  existing,
  disabled,
  onChange,
  onAddRow,
  onUpdateRow,
  onRemoveRow,
  onToggleRemovedSecret,
}: {
  readonly draft: ServerDraft;
  readonly existing: PublicMcpServer | undefined;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<ServerDraft>) => void;
  readonly onAddRow: (field: "env" | "newSecretEnv") => void;
  readonly onUpdateRow: (
    field: "env" | "newSecretEnv",
    id: number,
    part: "key" | "value",
    value: string,
  ) => void;
  readonly onRemoveRow: (field: "env" | "newSecretEnv", id: number) => void;
  readonly onToggleRemovedSecret: (name: string) => void;
}): ReactElement {
  const { t } = useMessages(messages);
  const storedSecretEnv = existing?.kind === "stdio" ? existing.secretEnvNames : [];
  return (
    <>
      <RowList>
        <InputRow
          data={{ "data-mcp-server-command": "" }}
          label={t("serverCommand")}
          onChange={(command) => onChange({ command })}
          placeholder={t("serverCommandPlaceholder")}
          value={draft.command}
        />
        <InputRow
          data={{ "data-mcp-server-args": "" }}
          label={t("serverArgs")}
          onChange={(argsText) => onChange({ argsText })}
          placeholder={t("serverArgsPlaceholder")}
          value={draft.argsText}
        />
        <InputRow
          data={{ "data-mcp-server-cwd": "" }}
          label={t("serverCwd")}
          onChange={(cwd) => onChange({ cwd })}
          placeholder={t("serverCwdPlaceholder")}
          value={draft.cwd}
        />
      </RowList>
      <RowHeading>{t("envVars")}</RowHeading>
      <RowNote>{t("envVarsNote")}</RowNote>
      <KeyValueEditor
        addLabel={t("addEnvVar")}
        dataPrefix="env"
        disabled={disabled}
        namePlaceholder={t("envNamePlaceholder")}
        onAdd={() => onAddRow("env")}
        onRemove={(id) => onRemoveRow("env", id)}
        onUpdate={(id, part, value) => onUpdateRow("env", id, part, value)}
        rows={draft.env}
        valuePlaceholder={t("envValuePlaceholder")}
      />
      <RowHeading>{t("secretEnvVars")}</RowHeading>
      <RowNote>{t("secretEnvVarsNote")}</RowNote>
      <StoredSecretNamesList
        dataPrefix="secret-env"
        disabled={disabled}
        names={storedSecretEnv}
        onToggleRemove={onToggleRemovedSecret}
        removed={draft.removedSecretEnv}
      />
      <KeyValueEditor
        addLabel={t("addSecretEnvVar")}
        dataPrefix="secret-env"
        disabled={disabled}
        namePlaceholder={t("envNamePlaceholder")}
        onAdd={() => onAddRow("newSecretEnv")}
        onRemove={(id) => onRemoveRow("newSecretEnv", id)}
        onUpdate={(id, part, value) => onUpdateRow("newSecretEnv", id, part, value)}
        rows={draft.newSecretEnv}
        secret
        valuePlaceholder={t("secretEnvValuePlaceholder")}
      />
    </>
  );
}

function ServerOptionsFields({
  draft,
  disabled,
  onChange,
}: {
  readonly draft: ServerDraft;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<ServerDraft>) => void;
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
  const lifecycleOptions = useMemo(
    () => [
      { value: "default" as const, label: t("optionDefault") },
      { value: "lazy" as const, label: t("lifecycleLazy") },
      { value: "lazy-keep-alive" as const, label: t("lifecycleLazyKeepAlive") },
      { value: "keep-alive" as const, label: t("lifecycleKeepAlive") },
      { value: "eager" as const, label: t("lifecycleEager") },
    ],
    [t],
  );
  const protocolOptions = useMemo(
    () => [
      { value: "default" as const, label: t("optionDefault") },
      { value: "auto" as const, label: t("protocolAuto") },
      { value: "legacy" as const, label: t("protocolLegacy") },
      { value: "2025-11-25" as const, label: "2025-11-25" },
      { value: "2026-07-28" as const, label: "2026-07-28" },
    ],
    [t],
  );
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
  return (
    <>
      <RowHeading>{t("serverOptions")}</RowHeading>
      <RowList>
        <InputRow
          data={{ "data-mcp-server-description": "" }}
          label={t("serverDescription")}
          onChange={(description) => onChange({ description })}
          placeholder={t("serverDescriptionPlaceholder")}
          value={draft.description}
        />
        <PickRow<LifecycleChoice>
          data={{ "data-mcp-server-lifecycle": "" }}
          label={t("serverLifecycle")}
          onPick={(lifecycle) => onChange({ lifecycle })}
          options={lifecycleOptions}
          pending={disabled}
          presentation="dropdown"
          value={draft.lifecycle}
        />
        <PickRow<ProtocolChoice>
          data={{ "data-mcp-server-protocol": "" }}
          label={t("serverProtocol")}
          onPick={(protocolVersion) => onChange({ protocolVersion })}
          options={protocolOptions}
          pending={disabled}
          presentation="dropdown"
          value={draft.protocolVersion}
        />
        <PickRow<PrefixChoice>
          data={{ "data-mcp-server-prefix": "" }}
          label={t("toolPrefix")}
          onPick={(toolPrefix) => onChange({ toolPrefix })}
          options={prefixOptions}
          pending={disabled}
          presentation="dropdown"
          value={draft.toolPrefix}
        />
        <PickRow<TriChoice>
          data={{ "data-mcp-server-direct": "" }}
          label={t("directTools")}
          onPick={(directTools) => onChange({ directTools })}
          options={triOptions}
          pending={disabled}
          presentation="dropdown"
          value={draft.directTools}
        />
        <PickRow<TriChoice>
          data={{ "data-mcp-server-resources": "" }}
          label={t("exposeResources")}
          onPick={(exposeResources) => onChange({ exposeResources })}
          options={triOptions}
          pending={disabled}
          presentation="dropdown"
          value={draft.exposeResources}
        />
        <SwitchRow
          checked={draft.disabled}
          data={{ "data-mcp-server-disabled": "" }}
          disabled={disabled}
          label={t("serverDisabled")}
          onChange={(isDisabled) => onChange({ disabled: isDisabled })}
        />
      </RowList>
    </>
  );
}

export function ServerSummaryDescription({
  server,
}: {
  readonly server: PublicMcpServer;
}): ReactElement {
  const { t } = useMessages(messages);
  const target =
    server.kind === "http"
      ? server.url
      : `${server.command}${server.args.length > 0 ? ` ${formatCommandArgs(server.args)}` : ""}`;
  const secretCount =
    server.kind === "http"
      ? Number(server.hasBearerToken) + server.secretHeaderNames.length
      : server.secretEnvNames.length;
  return (
    <span className={styles["serverSummary"]}>
      <span>{target}</span>
      <span className={styles["serverMeta"]}>
        <Chip.Root density="compact" semantic="neutral" variant="soft">
          <Chip.Label>
            {server.kind === "http" ? t("transportHttp") : t("transportStdio")}
          </Chip.Label>
        </Chip.Root>
        <Chip.Root density="compact" semantic="neutral" variant="soft">
          <Chip.Label>{t("sourceSettings")}</Chip.Label>
        </Chip.Root>
        {server.disabled === true ? (
          <Chip.Root density="compact" semantic="warning" variant="soft">
            <Chip.Label>{t("disabled")}</Chip.Label>
          </Chip.Root>
        ) : null}
        {secretCount > 0 ? (
          <Chip.Root density="compact" semantic="neutral" variant="soft">
            <Chip.Label>{t("secretCount", secretCount)}</Chip.Label>
          </Chip.Root>
        ) : null}
      </span>
    </span>
  );
}

export function ServerEditorSheet({
  existingName,
  existing,
  edit,
  onClose,
}: {
  readonly existingName: string | undefined;
  readonly existing: PublicMcpServer | undefined;
  readonly edit: EditAccess | undefined;
  readonly onClose: () => void;
}): ReactElement {
  const { t } = useMessages(messages);
  const [counter, setCounter] = useState(1);
  // Legacy entries had no per-server revision. Capture their baseline just like a versioned entry.
  const [capturedServerRevision] = useState(() => existing?.revision ?? LEGACY_SERVER_REVISION);
  const [draft, setDraft] = useState<ServerDraft>(() => {
    let seed = 1;
    return initialServerDraft(existingName, existing, () => {
      seed += 1;
      return seed;
    });
  });
  const [validationError, setValidationError] = useState<string | undefined>(undefined);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const saveAction = useAction(edit);
  const transportOptions = useMemo(
    () => [
      { value: "http" as const, label: t("transportHttp") },
      { value: "stdio" as const, label: t("transportStdio") },
    ],
    [t],
  );

  const patchDraft = (patch: Partial<ServerDraft>): void => {
    setValidationError(undefined);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const addRow = (field: "headers" | "newSecretHeaders" | "env" | "newSecretEnv"): void => {
    const id = counter + 1000;
    setCounter((current) => current + 1);
    setValidationError(undefined);
    setDraft((current) => ({
      ...current,
      [field]: [...current[field], { id, key: "", value: "" }],
    }));
  };

  const updateRow = (
    field: "headers" | "newSecretHeaders" | "env" | "newSecretEnv",
    id: number,
    part: "key" | "value",
    value: string,
  ): void => {
    setValidationError(undefined);
    setDraft((current) => ({
      ...current,
      [field]: current[field].map((row) => (row.id === id ? { ...row, [part]: value } : row)),
    }));
  };

  const removeRow = (
    field: "headers" | "newSecretHeaders" | "env" | "newSecretEnv",
    id: number,
  ): void => {
    setValidationError(undefined);
    setDraft((current) => ({
      ...current,
      [field]: current[field].filter((row) => row.id !== id),
    }));
  };

  const toggleRemoved = (
    field: "removedSecretHeaders" | "removedSecretEnv",
    name: string,
  ): void => {
    setValidationError(undefined);
    setDraft((current) => {
      const list = current[field];
      const next = list.includes(name) ? list.filter((item) => item !== name) : [...list, name];
      return { ...current, [field]: next };
    });
  };

  const existingHasSecrets =
    existing !== undefined &&
    (existing.kind === "http"
      ? existing.hasBearerToken || existing.secretHeaderNames.length > 0
      : existing.secretEnvNames.length > 0);
  const transportWillDropSecrets =
    existing !== undefined && existing.kind !== draft.kind && existingHasSecrets;

  const title =
    existingName !== undefined ? t("editServerTitle", existingName) : t("newServerTitle");
  const line =
    existing === undefined
      ? t("sourceSettings")
      : t(existing.kind === "http" ? "transportHttp" : "transportStdio");
  const sheetError = validationError ?? saveAction.error;

  return (
    <>
      <RowSheet
        data={{ "data-mcp-server-sheet": existingName ?? "new" }}
        Icon={PlugConnectIcon}
        line={line}
        onClose={onClose}
        title={title}
      >
        {({ close }) => {
          if (edit === undefined) {
            return existing === undefined ? null : <ReadOnlyServerView server={existing} />;
          }
          const handleSave = (): void => {
            const built = buildServerUpsertInput(draft, existingName, capturedServerRevision);
            if (!built.ok) {
              setValidationError(t(built.errorKey));
              return;
            }
            setValidationError(undefined);
            void saveAction
              .run((ctx) => edit.upsertServer(built.input, ctx))
              .then((result) => {
                if (result.kind === "done") {
                  close();
                }
              })
              .catch((error: unknown) => reportError("MCP server save", error));
          };
          return (
            <Stack align="stretch" gap="small">
              <fieldset className={styles["fieldset"]} disabled={saveAction.pending}>
                <Stack align="stretch" gap="small">
                  <RowList>
                    <InputRow
                      autoFocus={existingName === undefined}
                      data={{ "data-mcp-server-name": "" }}
                      label={t("serverName")}
                      onChange={(name) => patchDraft({ name })}
                      placeholder={t("serverNamePlaceholder")}
                      value={draft.name}
                    />
                    <PickRow<"http" | "stdio">
                      data={{ "data-mcp-server-transport": "" }}
                      label={t("serverTransport")}
                      onPick={(kind) => patchDraft({ kind })}
                      options={transportOptions}
                      pending={saveAction.pending}
                      presentation="dropdown"
                      value={draft.kind}
                    />
                  </RowList>
                  {transportWillDropSecrets ? (
                    <RowNote data={{ "data-mcp-transport-secrets-warning": "" }}>
                      {t("transportChangeSecretsWarning")}
                    </RowNote>
                  ) : null}

                  {draft.kind === "http" ? (
                    <HttpTransportFields
                      disabled={saveAction.pending}
                      draft={draft}
                      existing={existing}
                      onAddRow={addRow}
                      onChange={patchDraft}
                      onRemoveRow={removeRow}
                      onToggleRemovedSecret={(name) => toggleRemoved("removedSecretHeaders", name)}
                      onUpdateRow={updateRow}
                    />
                  ) : (
                    <StdioTransportFields
                      disabled={saveAction.pending}
                      draft={draft}
                      existing={existing}
                      onAddRow={addRow}
                      onChange={patchDraft}
                      onRemoveRow={removeRow}
                      onToggleRemovedSecret={(name) => toggleRemoved("removedSecretEnv", name)}
                      onUpdateRow={updateRow}
                    />
                  )}

                  <ServerOptionsFields
                    disabled={saveAction.pending}
                    draft={draft}
                    onChange={patchDraft}
                  />
                </Stack>
              </fieldset>

              {sheetError === undefined ? null : <ErrorLine text={sheetError} />}

              <div className={styles["actionsRow"]}>
                <Button
                  data-mcp-save-server=""
                  hierarchy="primary"
                  onClick={handleSave}
                  pending={saveAction.pending}
                  type="button"
                >
                  {saveAction.pending ? t("saving") : t("saveServer")}
                </Button>
              </div>

              {existingName !== undefined ? (
                <RowList>
                  <ActionRow
                    danger
                    data={{ "data-mcp-remove-server": existingName }}
                    disabled={saveAction.pending}
                    Icon={DeleteIcon}
                    label={t("removeServer")}
                    onChoose={() => setConfirmRemove(true)}
                  />
                </RowList>
              ) : null}
            </Stack>
          );
        }}
      </RowSheet>
      {confirmRemove && existingName !== undefined && edit !== undefined ? (
        <ConfirmSheet
          act={t("removeServer")}
          danger
          onClose={() => setConfirmRemove(false)}
          onConfirm={async (ctx) => {
            await edit.removeServer(
              {
                name: existingName,
                expectedServerRevision: capturedServerRevision,
              },
              ctx,
            );
            setConfirmRemove(false);
            onClose();
          }}
          text={t("removeServerBody")}
          title={t("removeServerTitle", existingName)}
        />
      ) : null}
    </>
  );
}
