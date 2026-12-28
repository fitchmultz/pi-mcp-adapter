import { Button, Chip, Link, Stack, Text } from "@earendil-works/elanor-react";
import { reportError, type SessionId } from "@earendil-works/pi-roam/v1";
import {
  type Access,
  ActionRow,
  ErrorLine,
  KeyIcon,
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
import { McpAdapterStatus, type StatusSnapshot } from "./status-contract.ts";
import styles from "./status-pane.module.css";

type Manage = Access<typeof McpAdapterStatus, "manage">;
type Server = StatusSnapshot["servers"][number];
const problemText = (value: string | undefined): string | undefined =>
  value?.trim() === "" ? undefined : value;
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
    <span className={styles.details}>
      <Status server={server} />
      {problem === undefined ? (
        server.description
      ) : (
        <span className={styles.problem} role="alert">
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
      <span className={styles.visuallyHidden} role="status">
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

function EmptyState({
  unavailableReason,
  manage,
  refreshPending,
  reload,
}: {
  readonly unavailableReason: string | undefined;
  readonly manage: Manage | undefined;
  readonly refreshPending: boolean;
  readonly reload: () => void;
}): ReactElement | null {
  const { t } = useMessages(messages);
  if (unavailableReason !== undefined) {
    return manage === undefined ? null : (
      <RowList>
        <ActionRow
          Icon={RefreshIcon}
          label={t("refresh")}
          disabled={refreshPending}
          onChoose={reload}
        />
      </RowList>
    );
  }
  return (
    <>
      <RowHeading>{t("empty")}</RowHeading>
      <RowNote>{t("emptyNative")}</RowNote>
      {manage === undefined ? null : (
        <RowList>
          <ActionRow
            Icon={RefreshIcon}
            label={t("refresh")}
            disabled={refreshPending}
            onChoose={reload}
          />
        </RowList>
      )}
    </>
  );
}

function ProblemLines({
  unavailableReason,
  diagnostics,
}: {
  readonly unavailableReason: string | undefined;
  readonly diagnostics: readonly string[];
}): ReactElement {
  return (
    <>
      {unavailableReason === undefined ? null : <ErrorLine text={unavailableReason} />}
      {diagnostics.map((diagnostic, index) => (
        <ErrorLine key={`${index}-${diagnostic}`} text={diagnostic} />
      ))}
    </>
  );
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
  const [localError, setLocalError] = useState<string>();
  const [fallback, setFallback] = useState(false);
  const [announcement, setAnnouncement] = useState<string>();
  const inFlight = useRef<{ cancelled: boolean } | null>(null);
  useEffect(() => {
    if (server.status === "connected" || server.error !== undefined) {
      setLocalError(undefined);
    }
  }, [server.status, server.error, localError]);
  const serverName = server.name;
  const linkVisible = hasSignInLink(server, pendingLink);
  useEffect(() => {
    if (!fallback || !linkVisible) {
      return;
    }
    setFallback(false);
    setAnnouncement(t("signInTabBlocked", serverName));
  }, [fallback, linkVisible, serverName, t]);
  useEffect(() => {
    if (server.signingIn !== true) {
      setFallback(false);
      setAnnouncement(undefined);
    }
  }, [server.signingIn]);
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
  if (signIn) {
    label = t("signIn");
  } else if (server.status === "connecting") {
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
          setFallback(true);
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
  const problem = server.error ?? (server.status === "connected" ? undefined : localError);
  return (
    <ValueRow
      data={{ "data-mcp-server": serverName }}
      label={<span className={styles.name}>{serverName}</span>}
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

export function McpServersPane({ session }: { readonly session: SessionId }): ReactElement {
  const { t } = useMessages(messages);
  const hold = useHeld(McpAdapterStatus, { session }, ["status"]);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const status = held?.data.status;
  const manage = held?.can.manage;
  const signInLinks = useWatch(manage?.signInLinks);
  const refresh = useAction(manage);
  if (hold.kind === "loading") {
    return <RowNote>{t("loading")}</RowNote>;
  }
  if (hold.kind === "unavailable") {
    return <ErrorLine text={hold.why ?? t("unavailable")} />;
  }
  if (hold.kind === "failed") {
    return <ErrorLine text={hold.error} />;
  }
  if (!status) {
    return <RowNote>{t("offline")}</RowNote>;
  }
  const unavailableReason = problemText(status.unavailableReason);
  const diagnostics =
    status.diagnostics?.map(problemText).filter((text): text is string => text !== undefined) ?? [];
  const reload = (): void => {
    if (manage) {
      refresh
        .run((ctx) => manage.refresh({}, ctx))
        .catch((error: unknown) => reportError("MCP refresh", error));
    }
  };
  return (
    <Stack className={styles.pane} align="stretch" gap="small">
      <ProblemLines unavailableReason={unavailableReason} diagnostics={diagnostics} />
      {status.servers.length === 0 ? (
        <EmptyState
          unavailableReason={unavailableReason}
          manage={manage}
          refreshPending={refresh.pending}
          reload={reload}
        />
      ) : (
        <>
          <RowNote
            end={
              manage === undefined ? null : (
                <Button
                  hierarchy="tertiary"
                  iconStart={<RefreshIcon />}
                  pending={refresh.pending}
                  onClick={reload}
                >
                  {t("refresh")}
                </Button>
              )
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
      {refresh.error === undefined ? null : <ErrorLine text={refresh.error} />}
    </Stack>
  );
}
