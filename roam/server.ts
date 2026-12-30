import { randomUUID } from "node:crypto";
import {
  type AdmitSelf,
  allow,
  awaitWithContext,
  constant,
  type Context,
  defineFacet,
  deny,
  method,
  obj,
  type PiRoamPrincipal,
  type Reference,
  SessionId,
  type Static,
  str,
  untilAborted,
} from "@earendil-works/pi-roam/v1";
import {
  callerKey,
  PublicAddresses,
  ServerRuntime,
  SessionAccess,
} from "@earendil-works/pi-roam/v1/server";
import {
  OAUTH_CALLBACK_PATH,
  type OAuthReturnHandler,
  OAuthReturnReceiver,
} from "@earendil-works/pi-roam/v1/server/auth";
import { McpAdapterOAuthService } from "./oauth-contract.ts";
import { mcpAdapterPlugin } from "./plugin.ts";
import { serveAdapterSettings } from "./settings-server.ts";
import {
  McpAdapterActions,
  McpAdapterReport,
  McpAdapterStatus,
  reportFields,
  statusFields,
} from "./status-contract.ts";

const reported = obj({ incarnation: str(), ...reportFields });
const board = mcpAdapterPlugin.local("board", {
  version: 1,
  params: { session: SessionId },
  members: { ...statusFields, put: method(reported) },
});

const manage = allow({ granted: ["manage"] });
const read = allow({});
const refused = deny("No access to this session");
function admitStatus(
  { session }: { session: SessionId },
  principal: PiRoamPrincipal,
  self: AdmitSelf,
) {
  if (principal.kind === "server") {
    return constant(manage);
  }
  if (principal.kind === "worker") {
    return constant(refused);
  }
  const { answer } = self.get(SessionAccess, { session, callerKey: callerKey(principal) });
  return self.derive([answer], ([access]) => {
    if (access === null) {
      return refused;
    }
    // These actions are also available by sending a request to the session's MCP gateway.
    if (access.ticks.includes("send")) {
      return manage;
    }
    return access.ticks.includes("read") ? read : refused;
  });
}

// auth-start may precede auth-complete by the full manual sign-in window (mcp-oauth-start.ts).
const unclaimedMs = 5 * 60 * 1000;

interface PendingReturn {
  readonly state: string;
  readonly receiver: ReturnType<OAuthReturnHandler["expect"]>;
  expiry: NodeJS.Timeout | undefined;
}

export default defineFacet((host) => {
  serveAdapterSettings(host);
  host.serve(board, ({ session }, self) => {
    const last = self.writable<Static<typeof reported> | null>(null);
    const reports = host.references(McpAdapterReport);
    const hasIncarnation = (references: typeof reports.value, incarnation: string): boolean =>
      references.some(
        ({ params, incarnation: active }) => params.session === session && active === incarnation,
      );
    const live = self.derive([last, reports], ([value, references]) =>
      value !== null && hasIncarnation(references, value.incarnation) ? value : null,
    );
    return {
      status: self.derive([live], ([value]) => value?.status ?? null),
      signInLinks: self.derive([live], ([value]) => (value?.status ? value.signInLinks : {})),
      put: async (value) => {
        if (hasIncarnation(reports.value, value.incarnation)) {
          last.set(value);
        }
        return null;
      },
    };
  });
  host.serve(
    McpAdapterReport,
    (params, _principal, _admitted, self) => {
      const session = self.get(board, params);
      return {
        missing: self.derive([session.status], ([status]) => status === null),
        report: (value, ctx) => session.put({ ...value, incarnation: ctx.incarnation }, ctx),
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(
          principal.kind === "worker" && principal.session === session ? allow({}) : refused,
        ),
    },
  );
  host.serve(
    McpAdapterStatus,
    (params, _principal, _admitted, self) => {
      const { status, signInLinks } = self.get(board, params);
      const runtime = self.registry(ServerRuntime);
      function dispatch<T>(
        ctx: Context,
        run: (worker: Reference<typeof McpAdapterActions>) => Promise<T>,
      ): Promise<T> {
        if (status.value === null) {
          throw new Error("The session is offline.");
        }
        return runtime.value.host.root(
          async (root) => run(await root.get(McpAdapterActions, params)),
          ctx,
        );
      }
      return {
        status,
        signInLinks: () => signInLinks,
        reconnect: (input, ctx) => dispatch(ctx, (worker) => worker.reconnect(input, ctx)),
        refresh: (input, ctx) => dispatch(ctx, (worker) => worker.refresh(input, ctx)),
        startSignIn: (input, ctx) => dispatch(ctx, (worker) => worker.startSignIn(input, ctx)),
        cancelSignIn: (input, ctx) => dispatch(ctx, (worker) => worker.cancelSignIn(input, ctx)),
      };
    },
    { admit: admitStatus },
  );
  host.serve(
    McpAdapterOAuthService,
    (_params, _principal, _admission, self) => {
      const runtime = self.registry(ServerRuntime);
      const pending = new Map<string, PendingReturn>();
      const lifetime = new AbortController();
      self.onLive(async (context) => {
        try {
          await untilAborted(context);
        } finally {
          lifetime.abort();
          for (const id of pending.keys()) {
            cancel(id);
          }
        }
      });
      function cancel(registrationId: string): void {
        const registration = pending.get(registrationId);
        if (registration) {
          pending.delete(registrationId);
          clearTimeout(registration.expiry);
          registration.receiver.close();
        }
      }
      const lifetimeAborted = (): boolean => lifetime.signal.aborted;
      return {
        beginReturn: async ({ expectedState }, context) => {
          context.abortSignal?.throwIfAborted();
          if (lifetimeAborted()) {
            return { available: false };
          }
          const server = runtime.value.host;
          const receiver = server.usableRegistry(OAuthReturnReceiver)?.value;
          const addresses = server.usableRegistry(PublicAddresses)?.value;
          const origin = addresses
            ?.map((address) => (address.kind === "host" ? address.origin : address.base))
            .find((base) => base.startsWith("https://") && URL.parse(base)?.pathname === "/");
          if (receiver === undefined || origin === undefined) {
            return { available: false };
          }
          // pi.auth validates the origin, path, and state, and serves its own oauthPageHtml response.
          const redirectUrl = new URL(OAUTH_CALLBACK_PATH, origin).href;
          const registrationId = randomUUID();
          const handle = receiver.expect({ state: expectedState, redirectUrl }, lifetime.signal);
          pending.set(registrationId, {
            state: expectedState,
            receiver: handle,
            expiry: setTimeout(cancel, unclaimedMs, registrationId).unref(),
          });
          if (lifetimeAborted()) {
            cancel(registrationId);
            return { available: false };
          }
          if (context.abortSignal?.aborted === true) {
            cancel(registrationId);
            context.abortSignal.throwIfAborted();
          }
          return { available: true, registrationId, redirectUrl };
        },
        waitForReturn: async ({ registrationId }, context) => {
          const registration = pending.get(registrationId);
          if (registration?.expiry === undefined) {
            throw new Error("Unknown OAuth registration");
          }
          clearTimeout(registration.expiry);
          // Claim once before awaiting, but keep the receiver reachable by cancelReturn.
          registration.expiry = undefined;
          try {
            const result = await awaitWithContext(registration.receiver.response, context);
            context.abortSignal?.throwIfAborted();
            // pi.auth deliberately collapses provider error redirects and closed returns to null.
            return (
              result ?? {
                state: registration.state,
                error: "access_denied",
                errorDescription:
                  "Authorization was denied or closed at the Pi Roam OAuth callback.",
              }
            );
          } finally {
            cancel(registrationId);
          }
        },
        cancelReturn: async ({ registrationId }) => {
          cancel(registrationId);
          return null;
        },
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(
          principal.kind === "worker" && principal.session === session
            ? allow({})
            : deny("Only the session's worker can receive its OAuth return"),
        ),
    },
  );
});
