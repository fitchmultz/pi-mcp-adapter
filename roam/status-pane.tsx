import { Button, Chip, Link, Stack, Text } from "@earendil-works/elanor-react";
import { reportError, type SessionId } from "@earendil-works/pi-roam/v1";
import {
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
type VisibleStatus = Exclude<AdapterStatus, { readonly kind: "starting" }>;
const chips = {
  "needs-auth": { semantic: "warning", label: "needsAuth" },
  "not-connected": { semantic: "neutral", label: "onDemand" },
  failed: { semantic: "negative", label: "failed" },
  cached: { semantic: "neutral", label: "cached" },
  disabled: { semantic: "neutral", label: "disabled" },
} as const;

function Status({ server }: { readonly server: Server }): ReactElement {
  const { t } = useMessages(messages);
  const { status, toolCount, source } = server;
  const sourceChip =
    source === undefined ? null : (
      <Chip.Root density="compact" variant="soft" semantic="neutral">
        <Chip.Label>{source === "settings" ? t("sourceSettings") : t("sourceFile")}</Chip.Label>
      </Chip.Root>
    );
  if (status === "connected" || status === "connecting") {
    return (
      <span className={styles["status"]}>
        <Text render={<span />}>
          <span aria-hidden="true" className={styles["dot"]} data-status={status} />
          {t(status)}
          {status === "connected" ? ` · ${t("tools", toolCount)}` : null}
        </Text>
        {sourceChip}
      </span>
    );
  }
  const { semantic, label } = chips[status];
  return (
    <span className={styles["status"]}>
      <Chip.Root density="compact" variant="soft" semantic={semantic}>
        <Chip.Label>{server.signingIn === true ? t("signingIn") : t(label)}</Chip.Label>
      </Chip.Root>
      {sourceChip}
      {toolCount > 0 ? t("tools", toolCount) : null}
    </span>
  );
}

function serverAction(server: Server): "signIn" | "connect" | "reconnect" {
  if (server.status === "needs-auth" && server.supportsAuth) {
    return "signIn";
  }
  return server.status === "not-connected" ||
    server.status === "cached" ||
    server.status === "connecting"
    ? "connect"
    : "reconnect";
}

function hasSignInLink(server: Server, pendingLink: string | undefined): pendingLink is string {
  return server.signingIn === true && typeof pendingLink === "string" && pendingLink !== "";
}

function ServerDescription({
  server,
  problem,
  pendingLink,
  announcement,
}: {
  readonly server: Server;
  readonly problem: string | undefined;
  readonly pendingLink: string | undefined;
  readonly announcement: string | undefined;
}): ReactElement {
  const { t } = useMessages(messages);
  const link = hasSignInLink(server, pendingLink) ? pendingLink : undefined;
  return (
    <span className={styles["details"]}>
      <Status server={server} />
      {problem === undefined ? (
        server.description
      ) : (
        <span className={styles["problem"]} role="alert">
          {problem}
        </span>
      )}
      {link === undefined ? null : (
        <Link
          href={link}
          target="_blank"
          rel="noopener"
          aria-label={`${t("openSignIn")} · ${server.name}`}
        >
          {t("openSignIn")}
        </Link>
      )}
      <span className={styles["visuallyHidden"]} role="status">
        {announcement ?? ""}
      </span>
    </span>
  );
}

function ServerControl({
  server,
  manage,
  signIn,
  mode,
  label,
  actionPending,
  cancelPending,
  choose,
  stopSignIn,
}: {
  readonly server: Server;
  readonly manage: Manage | undefined;
  readonly signIn: boolean;
  readonly mode: "signIn" | "connect" | "reconnect";
  readonly label: string;
  readonly actionPending: boolean;
  readonly cancelPending: boolean;
  readonly choose: (access: Manage) => Promise<void>;
  readonly stopSignIn: (access: Manage) => void;
}): ReactElement | null {
  const { t } = useMessages(messages);
  if (manage === undefined || server.status === "disabled") {
    return null;
  }
  if (server.signingIn === true) {
    return (
      <Button
        aria-label={`${t("cancelSignIn")} · ${server.name}`}
        hierarchy="tertiary"
        pending={cancelPending}
        onClick={() => stopSignIn(manage)}
      >
        {t("cancelSignIn")}
      </Button>
    );
  }
  return (
    <Button
      aria-label={`${label} · ${server.name}`}
      hierarchy={signIn ? "secondary" : "tertiary"}
      iconStart={signIn ? <KeyIcon /> : mode === "connect" && <PlugConnectIcon />}
      pending={actionPending || server.status === "connecting"}
      onClick={() => {
        choose(manage).catch((error: unknown) => reportError("MCP connection", error));
      }}
    >
      {label}
    </Button>
  );
}

function useServerRowFeedback(
  server: Server,
  pendingLink: string | undefined,
): {
  readonly localError: string | undefined;
  readonly setLocalError: (value: string | undefined) => void;
  readonly markSignInFallback: () => void;
  readonly announcement: string | undefined;
} {
  const { t } = useMessages(messages);
  const [localError, setLocalError] = useState<string>();
  const [signInFallback, setSignInFallback] = useState<"idle" | "pending" | "announced">("idle");
  const [prevServer, setPrevServer] = useState({
    status: server.status,
    error: server.error,
    signingIn: server.signingIn,
  });
  const linkVisible = hasSignInLink(server, pendingLink);
  if (
    prevServer.status !== server.status ||
    prevServer.error !== server.error ||
    prevServer.signingIn !== server.signingIn
  ) {
    setPrevServer({
      status: server.status,
      error: server.error,
      signingIn: server.signingIn,
    });
    if (server.status === "connected" || server.error !== undefined) {
      setLocalError(undefined);
    }
    if (server.signingIn !== true && signInFallback !== "idle") {
      setSignInFallback("idle");
    }
  }
  if (server.signingIn === true && signInFallback === "pending" && linkVisible) {
    setSignInFallback("announced");
  }
  const announcement =
    server.signingIn === true &&
    (signInFallback === "announced" || (signInFallback === "pending" && linkVisible))
      ? t("signInTabBlocked", server.name)
      : undefined;
  return {
    localError,
    setLocalError,
    markSignInFallback: () => setSignInFallback("pending"),
    announcement,
  };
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
  const cancel = useAction(manage);
  const { localError, setLocalError, markSignInFallback, announcement } = useServerRowFeedback(
    server,
    pendingLink,
  );
  const inFlight = useRef<{ cancelled: boolean } | null>(null);
  const serverName = server.name;
  const blank = useRef<ReturnType<typeof openProviderTab> | null>(null);
  useEffect(
    () => () => {
      if (inFlight.current) {
        inFlight.current.cancelled = true;
        inFlight.current = null;
      }
      blank.current?.cancel();
      blank.current = null;
    },
    [],
  );
  const mode = serverAction(server);
  const signIn = mode === "signIn";
  let label = t(mode);
  if (!signIn && server.status === "connecting") {
    label = t("connecting");
  }
  async function choose(access: Manage): Promise<void> {
    setLocalError(undefined);
    if (!signIn) {
      const result = await action.run((ctx) => access.reconnect({ serverName }, ctx));
      if (result.kind === "failed") {
        setLocalError(result.error);
      }
      return;
    }
    const attempt = { cancelled: false };
    inFlight.current = attempt;
    const tab = openProviderTab(
      async (): Promise<string | undefined> => {
        const result = await action.run((ctx) => access.startSignIn({ serverName }, ctx));
        if (attempt.cancelled) {
          return;
        }
        if (result.kind === "failed") {
          setLocalError(result.error);
        }
        return result.kind === "done" ? result.value.authorizationUrl : undefined;
      },
      () => {
        if (!attempt.cancelled) {
          markSignInFallback();
        }
      },
    );
    blank.current = tab;
    await tab.link;
    if (blank.current === tab) {
      blank.current = null;
      if (inFlight.current === attempt) {
        inFlight.current = null;
      }
    }
  }
  function stopSignIn(access: Manage): void {
    setLocalError(undefined);
    if (inFlight.current) {
      inFlight.current.cancelled = true;
      inFlight.current = null;
    }
    blank.current?.cancel();
    blank.current = null;
    cancel
      .run((ctx) => access.cancelSignIn({ serverName }, ctx))
      .then((result) => {
        if (result.kind === "failed") {
          setLocalError(result.error);
        }
      })
      .catch((error: unknown) => reportError("MCP sign-in", error));
  }
  const problem = server.error ?? localError;
  return (
    <ValueRow
      data={{ "data-mcp-server": serverName }}
      label={<span className={styles["name"]}>{serverName}</span>}
      description={
        <ServerDescription
          server={server}
          problem={problem}
          pendingLink={pendingLink}
          announcement={announcement}
        />
      }
      control={
        <ServerControl
          server={server}
          manage={manage}
          signIn={signIn}
          mode={mode}
          label={label}
          actionPending={action.pending}
          cancelPending={cancel.pending}
          choose={choose}
          stopSignIn={stopSignIn}
        />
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

export function McpServersPane({ session }: { readonly session: SessionId }): ReactElement {
  const { t } = useMessages(messages);
  const hold = useHeld(McpAdapterStatus, { session }, ["status"]);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const manage = held?.can.manage;
  const signInLinks = useWatch(manage?.signInLinks);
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
  // A visit owns one status kind; leaving ready clears its refresh error, while
  // ready updates during a refresh keep the same mounted action.
  return <StatusPane key={status.kind} status={status} manage={manage} signInLinks={signInLinks} />;
}

function StatusPane({
  status,
  manage,
  signInLinks,
}: {
  readonly status: VisibleStatus;
  readonly manage: Manage | undefined;
  readonly signInLinks: Readonly<Record<string, string>> | undefined;
}): ReactElement {
  const { t } = useMessages(messages);
  const refresh = useAction(manage);
  const reload = (): void => {
    if (manage) {
      refresh
        .run((ctx) => manage.refresh({}, ctx))
        .catch((error: unknown) => reportError("MCP refresh", error));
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
  const refreshError = refresh.error === undefined ? null : <ErrorLine text={refresh.error} />;
  if (status.kind === "failed" || status.kind === "unavailable") {
    const problem = status.kind === "failed" ? t("startupFailed") : t("machineUnavailable");
    return (
      <Stack className={styles["pane"]} align="stretch" gap="small">
        <ErrorLine text={problem} />
        {retry}
        {refreshError}
      </Stack>
    );
  }
  return (
    <Stack className={styles["pane"]} align="stretch" gap="small">
      {status.servers.length === 0 ? (
        <>
          <RowHeading>{t("empty")}</RowHeading>
          <RowNote>{t("emptyNative")}</RowNote>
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
      {refreshError}
    </Stack>
  );
}
