import { Button, Chip, Link, Stack, Text } from "@earendil-works/elanor-react";
import { reportError, type SessionId } from "@earendil-works/pi-roam/v1";
import {
  type Action,
  type Access,
  ActionRow,
  ErrorLine,
  KeyIcon,
  NotAvailable,
  PlugConnectIcon,
  RefreshIcon,
  RowHeading,
  RowList,
  RowNote,
  useAction,
  useHeld,
  useMessages,
  useWatch,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { messages } from "./messages.ts";
import { openProviderTab } from "./provider-tab.ts";
import { McpAdapterStatus, type AdapterStatus, type ServerSnapshot } from "./status-contract.ts";
import styles from "./status-pane.module.css";

type Manage = Access<typeof McpAdapterStatus, "manage">;
type Server = ServerSnapshot;
interface RefreshFailure {
  readonly status: AdapterStatus;
  readonly error: string;
}
const chips = {
  "needs-auth": { semantic: "warning", label: "needsAuth" },
  "not-connected": { semantic: "neutral", label: "onDemand" },
  failed: { semantic: "negative", label: "failed" },
  cached: { semantic: "neutral", label: "cached" },
  disabled: { semantic: "neutral", label: "disabled" },
} as const;

function Status({ server }: { readonly server: Server }): ReactElement {
  const { t } = useMessages(messages);
  const { status, toolCount } = server;
  if (status === "connected" || status === "connecting") {
    return (
      <Text render={<span />}>
        <span aria-hidden="true" className={styles.dot} data-status={status} />
        {t(status)}
        {status === "connected" ? ` · ${t("tools", toolCount)}` : null}
      </Text>
    );
  }
  const { semantic, label } = chips[status];
  return (
    <span className={styles.status}>
      <Chip.Root density="compact" variant="soft" semantic={semantic}>
        <Chip.Label>{server.signingIn === true ? t("signingIn") : t(label)}</Chip.Label>
      </Chip.Root>
      {toolCount > 0 ? t("tools", toolCount) : null}
    </span>
  );
}

function serverAction(server: Server): "signIn" | "connect" | "reconnect" {
  if (server.status === "needs-auth" && server.supportsAuth) {
    return "signIn";
  }
  return server.status === "not-connected" || server.status === "cached" ? "connect" : "reconnect";
}

function ServerRow({
  server,
  manage,
  pendingLink,
}: {
  readonly server: Server;
  readonly manage: Manage | undefined;
  readonly pendingLink: string | undefined;
}): ReactElement {
  const { t } = useMessages(messages);
  const action = useAction(manage);
  const [localError, setLocalError] = useState<string>();
  useEffect(() => {
    if (server.status === "connected" || server.error !== undefined) {
      setLocalError(undefined);
    }
  }, [server.status, server.error, localError]);
  const blank = useRef<ReturnType<typeof openProviderTab> | null>(null);
  useEffect(
    () => () => {
      blank.current?.cancel();
      blank.current = null;
    },
    [],
  );
  const serverName = server.name;
  const mode = serverAction(server);
  const signIn = mode === "signIn";
  const label = t(mode);
  async function choose(access: Manage): Promise<void> {
    setLocalError(undefined);
    if (!signIn) {
      const result = await action.run((ctx) => access.reconnect({ serverName }, ctx));
      if (result.kind === "failed") {
        setLocalError(result.error);
      }
      return;
    }
    const tab = openProviderTab(async () => {
      const result = await action.run((ctx) => access.startSignIn({ serverName }, ctx));
      if (result.kind === "failed") {
        setLocalError(result.error);
      }
      return result.kind === "done" ? result.value.authorizationUrl : undefined;
    });
    blank.current = tab;
    await tab.link;
    if (blank.current === tab) {
      blank.current = null;
    }
  }
  const problem = server.error ?? (server.status === "connected" ? undefined : localError);
  return (
    <ValueRow
      data={{ "data-mcp-server": serverName }}
      label={<span className={styles.name}>{serverName}</span>}
      description={
        <span className={styles.details}>
          <Status server={server} />
          {problem === undefined ? (
            server.description
          ) : (
            <span className={styles.problem} role="alert">
              {problem}
            </span>
          )}
          {server.signingIn === true && typeof pendingLink === "string" && pendingLink !== "" ? (
            <Link href={pendingLink} target="_blank" rel="noopener">
              {t("openSignIn")}
            </Link>
          ) : null}
        </span>
      }
      control={
        manage === undefined || server.status === "disabled" ? null : (
          <Button
            aria-label={`${label} · ${serverName}`}
            hierarchy={signIn ? "secondary" : "tertiary"}
            iconStart={signIn ? <KeyIcon /> : mode === "connect" && <PlugConnectIcon />}
            pending={action.pending || server.signingIn === true || server.status === "connecting"}
            onClick={() => {
              choose(manage).catch((error: unknown) => reportError("MCP connection", error));
            }}
          >
            {label}
          </Button>
        )
      }
    />
  );
}

function RetryAction({
  manage,
  pending,
  label,
  onRefresh,
}: {
  readonly manage: Manage | undefined;
  readonly pending: boolean;
  readonly label: string;
  readonly onRefresh: () => void;
}): ReactElement | null {
  if (manage === undefined) {
    return null;
  }
  return (
    <RowList>
      <ActionRow Icon={RefreshIcon} label={label} disabled={pending} onChoose={onRefresh} />
    </RowList>
  );
}

function SummaryRefresh({
  manage,
  pending,
  label,
  onRefresh,
}: {
  readonly manage: Manage | undefined;
  readonly pending: boolean;
  readonly label: string;
  readonly onRefresh: () => void;
}): ReactElement | null {
  if (manage === undefined) {
    return null;
  }
  return (
    <Button hierarchy="tertiary" iconStart={<RefreshIcon />} pending={pending} onClick={onRefresh}>
      {label}
    </Button>
  );
}

function startRefresh(
  manage: Manage,
  refresh: Action,
  status: AdapterStatus,
  setFailure: (failure: RefreshFailure | undefined) => void,
): void {
  setFailure(undefined);
  void refresh
    .run((ctx) => manage.refresh({}, ctx))
    .then((result) => {
      if (result.kind === "failed") {
        setFailure({ status, error: result.error });
      }
    })
    .catch((error: unknown) => reportError("MCP refresh", error));
}

function refreshErrorFor(
  failure: RefreshFailure | undefined,
  status: AdapterStatus,
): string | undefined {
  return failure?.status === status ? failure.error : undefined;
}

export function McpServersPane({ session }: { readonly session: SessionId }): ReactElement {
  const { t } = useMessages(messages);
  const hold = useHeld(McpAdapterStatus, { session }, ["status"]);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const manage = held?.can.manage;
  const signInLinks = useWatch(manage?.signInLinks);
  const refresh = useAction(manage);
  const [refreshFailure, setRefreshFailure] = useState<RefreshFailure>();
  if (hold.kind === "loading") {
    return <RowNote>{t("loading")}</RowNote>;
  }
  if (hold.kind === "unavailable") {
    return hold.why === undefined ? <NotAvailable /> : <ErrorLine text={hold.why} />;
  }
  if (hold.kind === "failed") {
    return <ErrorLine text={hold.error} />;
  }
  const status = hold.held.data.status;
  if (status === null) {
    return <RowNote>{t("offline")}</RowNote>;
  }
  if (status.kind === "starting") {
    return <RowNote>{t("loading")}</RowNote>;
  }
  const reload = (): void => {
    if (manage) {
      startRefresh(manage, refresh, status, setRefreshFailure);
    }
  };
  const retry = (
    <RetryAction
      manage={manage}
      pending={refresh.pending}
      label={t("refresh")}
      onRefresh={reload}
    />
  );
  if (status.kind === "failed" || status.kind === "unavailable") {
    const problem = status.kind === "failed" ? t("startupFailed") : t("machineUnavailable");
    return (
      <Stack className={styles.pane} align="stretch" gap="small">
        <ErrorLine text={problem} />
        {retry}
      </Stack>
    );
  }
  const refreshError = refreshErrorFor(refreshFailure, status);
  return (
    <Stack className={styles.pane} align="stretch" gap="small">
      {status.servers.length === 0 ? (
        <>
          <RowHeading>{t("empty")}</RowHeading>
          {retry}
        </>
      ) : (
        <>
          <RowNote
            end={
              <SummaryRefresh
                manage={manage}
                pending={refresh.pending}
                label={t("refresh")}
                onRefresh={reload}
              />
            }
          >
            <span role="status">{t("summary", status.connectedCount, status.totalTools)}</span>
          </RowNote>
          <RowList>
            {status.servers.map((server) => (
              <ServerRow
                key={server.name}
                server={server}
                manage={manage}
                pendingLink={signInLinks?.[server.name]}
              />
            ))}
          </RowList>
        </>
      )}
      {refreshError === undefined ? null : <ErrorLine text={refreshError} />}
    </Stack>
  );
}
