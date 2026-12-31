import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createHost,
  defineFacet as chordFacet,
  keyedEntries,
  translationsFacet,
} from "@earendil-works/chord";
import { buildFacet, discoverPlugins } from "@earendil-works/chord/plugins";
import { HostProvider } from "@earendil-works/chord/react";
import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  defineFacet,
  deny,
  type JsonObject,
  memoryLinkPair,
  NO_TIME,
  type Reference,
  Server,
  until,
} from "@earendil-works/pi-roam/v1";
import { callerKey, PublicAddresses, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
  type OAuthReturnHandler,
  OAuthReturnReceiver,
} from "@earendil-works/pi-roam/v1/server/auth";
import { builtInPlugin, ids, pluginFacet, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import {
  ActionRow,
  componentOf,
  Components,
  ErrorLine,
  NotAvailable,
  RowHeading,
  RowList,
  RowNote,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import type { CallStatus, CardCall, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import { messages } from "../../roam/messages.ts";
import { openProviderTab } from "../../roam/provider-tab.ts";
import {
  McpAdapterActions,
  McpAdapterReport,
  McpAdapterStatus,
  type AdapterStatus,
  type StatusSnapshot,
} from "../../roam/status-contract.ts";
import { McpServersPane } from "../../roam/status-pane.tsx";
import { toolCards } from "../../roam/tool-cards.ts";
import { OAuthRecoveryHttp } from "../fixtures/oauth-recovery-http.ts";

const session = ids.session("session");
const directory = await mkdtemp(join(tmpdir(), "mcp-roam-web-"));
const pkg = join(directory, "package");
const pluginDir = join(pkg, "roam");

type HostCallRef = {
  readonly kind: "call";
  readonly toolCall: string;
  readonly name: string;
  readonly args: JsonObject;
  readonly entry: Record<string, never>;
  readonly result: {
    readonly model: readonly [
      {
        readonly content: readonly [{ readonly type: "text"; readonly text: string }];
        readonly isError: false;
        readonly details: ToolCall["details"];
      },
    ];
    readonly data: { readonly diagnostics: readonly [] };
  };
};
type HostCards = {
  readonly callStatus: (call: HostCallRef, slot: undefined, busy: boolean) => CallStatus;
  readonly cardCallOf: (call: HostCallRef, status: CallStatus, sessionId: SessionId) => CardCall;
  readonly toolCallOf: (
    call: HostCallRef,
    slot: undefined,
    nested: undefined,
    status: CallStatus,
    sessionId: SessionId,
  ) => ToolCall;
};
type SessionId = typeof session;
const hostCardsPath = "../../node_modules/@earendil-works/pi-roam/plugins/transcript/cards.ts";
function isHostCards(value: unknown): value is HostCards {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "callStatus" in value &&
    typeof value.callStatus === "function" &&
    "cardCallOf" in value &&
    typeof value.cardCallOf === "function" &&
    "toolCallOf" in value &&
    typeof value.toolCallOf === "function"
  );
}
const loadedHostCards: unknown = await import(/* @vite-ignore */ hostCardsPath);
if (!isHostCards(loadedHostCards)) {
  throw new Error("Host transcript projection is unavailable");
}
const hostCards = loadedHostCards;

function readyStatus(status: AdapterStatus | null): StatusSnapshot {
  assert(status?.kind === "ready");
  return status;
}

beforeAll(async () => {
  await cp("roam", pluginDir, { recursive: true });
  await cp("package.json", join(pkg, "package.json"));
  await symlink(resolve("dist"), join(pkg, "dist"), "dir");
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("builds the installed web facet and its stylesheet with the browser host packages", async () => {
  const { plugins, problems } = await discoverPlugins(
    [directory],
    { kinds: ["server", "worker", "web"] },
    context,
  );
  expect(problems).toEqual([]);
  const plugin = plugins.find(({ dir }) => basename(dir) === "roam");
  assert(plugin);
  const built = await buildFacet(
    plugin,
    "web",
    {
      platform: "browser",
      plugins,
      api: { name: "@earendil-works/pi-roam", versions: ["v1"] },
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/web",
        "@earendil-works/pi-roam/v1/web/transcript",
        "react",
        "react/jsx-runtime",
        "@earendil-works/elanor-react",
      ],
    },
    context,
  );
  assert(
    built.kind === "script",
    built.kind === "failed" ? built.errors.join("\n") : "Expected a script",
  );
  expect(built.css?.text).toContain("--semantic-color-icon-positive");
});

async function withStatus(
  entries: (wire: OAuthRecoveryHttp) => Record<string, ServerEntry>,
  exercise: (
    board: Pick<Reference<typeof McpAdapterStatus>, "status" | "signInLinks"> &
      Pick<
        Reference<typeof McpAdapterActions>,
        "refresh" | "startSignIn" | "reconnect" | "cancelSignIn"
      >,
    receiver: OAuthReturnHandler,
    wire: OAuthRecoveryHttp,
    configFile: string,
  ) => Promise<void>,
  machineEnv?: () => Promise<NodeExecutionEnv | undefined>,
): Promise<void> {
  const home = await mkdtemp(join(directory, "status-"));
  const agent = join(home, ".pi", "agent");
  const config = join(agent, "fitch-mcp-adapter");
  await mkdir(config, { recursive: true });
  const wire = new OAuthRecoveryHttp("legacy");
  wire.controls.protectedMethod = "initialize";
  await wire.listen();
  try {
    const configFile = join(config, "mcp.json");
    await writeFile(configFile, JSON.stringify({ mcpServers: entries(wire) }));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    const server = await testPlugin(
      pluginDir,
      {
        kind: "server",
        stubs: [
          await pluginFacet(builtInPlugin("auth"), "server", context),
          {
            name: "origin",
            facet: defineFacet((_host, self) =>
              self.contribute(PublicAddresses, { kind: "host", origin: "https://pi.example" }),
            ),
          },
        ],
      },
      context,
    );
    try {
      const stubs = machineEnv
        ? [
            {
              name: "harness",
              facet: defineFacet((host) => {
                const location = {
                  machine: ids.thing("device", Machine),
                  folder: ids.folder(directory),
                };
                function unusedConversation(): never {
                  throw new Error("No conversation needed");
                }
                host.serve(SessionHarness, {
                  compose: () => ({
                    get durable(): never {
                      return unusedConversation();
                    },
                    get models(): never {
                      return unusedConversation();
                    },
                    get media(): never {
                      return unusedConversation();
                    },
                    closing: false,
                    active: constant(false),
                    deadline: constant({ wakeAt: NO_TIME }),
                    objects: undefined,
                    locations: constant({ [ids.conversation("main")]: location }),
                    location: async () => location,
                    env: machineEnv,
                    ready: async () => {},
                    submit: unusedConversation,
                    continueRun: unusedConversation,
                    compactionPolicy: unusedConversation,
                    moveLocation: unusedConversation,
                  }),
                });
              }),
            },
          ]
        : [];
      const worker = await testPlugin(pluginDir, { kind: "worker", session, stubs }, context);
      try {
        const [up, down] = memoryLinkPair();
        worker.host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
        server.host.connect(
          down,
          { principal: { kind: "worker", session }, trusted: true },
          context,
        );
        const receiver = server.host.usableRegistry(OAuthReturnReceiver)?.value;
        assert(receiver);
        await server.root(
          async (root) => {
            const board = await root.get(McpAdapterStatus, { session });
            await vi.waitFor(
              () => {
                const status = board.status.value;
                assert(
                  machineEnv === undefined
                    ? status?.kind === "ready"
                    : status !== null && status.kind !== "starting",
                  `Expected settled status, got ${status?.kind ?? "null"}`,
                );
              },
              { timeout: 5000 },
            );
            // testPlugin's server route starts no sessions. Run its actions on the linked worker.
            await worker.root(
              async (caller) => {
                const { refresh, startSignIn, reconnect, cancelSignIn } = await caller.get(
                  McpAdapterActions,
                  { session },
                );
                assert(board.signInLinks);
                await exercise(
                  {
                    status: board.status,
                    signInLinks: board.signInLinks,
                    refresh,
                    startSignIn,
                    reconnect,
                    cancelSignIn,
                  },
                  receiver,
                  wire,
                  configFile,
                );
              },
              context,
              { principal: { kind: "server" } },
            );
          },
          context,
          { principal: { kind: "server" } },
        );
      } finally {
        await worker.close(context);
      }
    } finally {
      await server.close(context);
    }
  } finally {
    vi.unstubAllEnvs();
    await wire.close();
  }
}

describe("live status pane", () => {
  const target = { serverName: "work" };
  const work = (wire: OAuthRecoveryHttp): ServerEntry => ({
    url: `${wire.origin}/mcp`,
    auth: "oauth",
    protocolVersion: "legacy",
    lifecycle: "lazy-keep-alive",
  });

  it("reports the other rows even when enabled and disabled URLs cannot resolve", async () => {
    const invalid = { url: "https://${MCP_ROAM_UNSET_HOST}/mcp" };
    await withStatus(
      (wire) => ({ work: work(wire), broken: invalid, disabled: { ...invalid, disabled: true } }),
      async (board) => {
        expect(readyStatus(board.status.value).servers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "work", supportsAuth: true }),
            expect.objectContaining({ name: "broken", supportsAuth: false }),
            expect.objectContaining({ name: "disabled", status: "disabled", supportsAuth: false }),
          ]),
        );
        await expect(board.startSignIn({ serverName: "broken" }, context)).rejects.toThrow(
          messages("signInFailed"),
        );
        expect(readyStatus(board.status.value).servers).toHaveLength(3);
      },
    );
  });

  it("reconnects after client credentials without waiting for a browser callback", async () => {
    await withStatus(
      (wire) => ({
        work: {
          ...work(wire),
          oauth: { grantType: "client_credentials", clientId: "machine", clientSecret: "fixture" },
        },
      }),
      async (board, _receiver, wire) => {
        expect(await board.startSignIn(target, context)).toEqual({ authorizationUrl: "" });
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).connectedCount).toBe(1);
          expect(readyStatus(board.status.value).servers[0]?.signingIn).toBeUndefined();
        });
        expect(board.signInLinks?.value).toEqual({});
        expect(wire.exchanges.map((entry) => entry.get("grant_type"))).toEqual([
          "client_credentials",
        ]);
        expect(wire.requests).toContainEqual(
          expect.objectContaining({ method: "tools/list", token: "issued-1" }),
        );
      },
    );
  });

  it("cancels an abandoned sign-in and allows an immediate retry", async () => {
    await withStatus(
      (wire) => ({ work: work(wire) }),
      async (board, receiver, wire) => {
        await board.reconnect(target, context);
        const row = () => readyStatus(board.status.value).servers[0];
        await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
        const first = await board.startSignIn(target, context);
        expect(row()?.signingIn).toBe(true);
        expect(board.signInLinks?.value).toEqual({ work: first.authorizationUrl });
        await board.cancelSignIn(target, context);
        await vi.waitFor(() => {
          expect(row()?.signingIn).toBeUndefined();
          expect(row()?.status).toBe("needs-auth");
          expect(row()?.error).toBeUndefined();
          expect(board.signInLinks?.value).toEqual({});
        });
        const firstResponse = await fetch(first.authorizationUrl, { redirect: "manual" });
        const firstLocation = firstResponse.headers.get("location");
        assert(firstLocation !== null);
        const firstCallback = new URL(firstLocation);
        expect(
          receiver.receive({
            origin: firstCallback.origin,
            path: firstCallback.pathname,
            query: firstCallback.searchParams,
          }),
        ).toBe("invalid");

        const second = await board.startSignIn(target, context);
        expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
        const secondResponse = await fetch(second.authorizationUrl, { redirect: "manual" });
        const secondLocation = secondResponse.headers.get("location");
        assert(secondLocation !== null);
        const secondCallback = new URL(secondLocation);
        expect(
          receiver.receive({
            origin: secondCallback.origin,
            path: secondCallback.pathname,
            query: secondCallback.searchParams,
          }),
        ).toBe("received");
        await vi.waitFor(() => {
          expect(row()?.status).toBe("connected");
          expect(row()?.signingIn).toBeUndefined();
          expect(board.signInLinks?.value).toEqual({});
        });
        expect(wire.exchanges).toHaveLength(1);
      },
    );
  });

  it("cancels a sign-in while publishing its link and retries cleanly", async () => {
    await withStatus(
      (wire) => ({ work: work(wire) }),
      async (board, receiver, wire) => {
        await board.reconnect(target, context);
        const row = () => readyStatus(board.status.value).servers[0];
        await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
        const links = board.signInLinks;
        assert(links);
        let settled = false;
        const firstStart = board.startSignIn(target, context).finally(() => {
          settled = true;
        });
        firstStart.catch(() => undefined);
        await until(links, (value) => typeof value["work"] === "string", context);
        const firstUrl = links.value["work"];
        assert(firstUrl !== undefined);
        expect(settled).toBe(false);
        expect(row()?.signingIn).toBe(true);
        const cancelled = board.cancelSignIn(target, context);
        await expect(firstStart).rejects.toThrow(messages("signInFailed"));
        await cancelled;
        expect(row()?.signingIn).toBeUndefined();
        expect(row()?.status).toBe("needs-auth");
        expect(row()?.error).toBeUndefined();
        expect(links.value).toEqual({});
        const firstResponse = await fetch(firstUrl, { redirect: "manual" });
        const firstLocation = firstResponse.headers.get("location");
        assert(firstLocation !== null);
        const firstCallback = new URL(firstLocation);
        expect(
          receiver.receive({
            origin: firstCallback.origin,
            path: firstCallback.pathname,
            query: firstCallback.searchParams,
          }),
        ).toBe("invalid");
        const second = await board.startSignIn(target, context);
        expect(second.authorizationUrl).not.toBe(firstUrl);
        expect(links.value).toEqual({ work: second.authorizationUrl });
        const secondResponse = await fetch(second.authorizationUrl, { redirect: "manual" });
        const secondLocation = secondResponse.headers.get("location");
        assert(secondLocation !== null);
        const secondCallback = new URL(secondLocation);
        expect(
          receiver.receive({
            origin: secondCallback.origin,
            path: secondCallback.pathname,
            query: secondCallback.searchParams,
          }),
        ).toBe("received");
        await vi.waitFor(() => {
          expect(row()?.status).toBe("connected");
          expect(row()?.signingIn).toBeUndefined();
          expect(row()?.error).toBeUndefined();
          expect(links.value).toEqual({});
        });
        expect(wire.exchanges).toHaveLength(1);
      },
    );
  });

  it("keeps the sign-in URL when the callback completes before the caller awaits start", async () => {
    await withStatus(
      (wire) => ({ work: work(wire) }),
      async (board, receiver, wire) => {
        await board.reconnect(target, context);
        const row = () => readyStatus(board.status.value).servers[0];
        await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
        const links = board.signInLinks;
        assert(links);
        const start = board.startSignIn(target, context);
        await until(links, (value) => typeof value["work"] === "string", context);
        const firstUrl = links.value["work"];
        assert(firstUrl !== undefined);
        const response = await fetch(firstUrl, { redirect: "manual" });
        const location = response.headers.get("location");
        assert(location !== null);
        const callback = new URL(location);
        expect(
          receiver.receive({
            origin: callback.origin,
            path: callback.pathname,
            query: callback.searchParams,
          }),
        ).toBe("received");
        expect(await start).toEqual({ authorizationUrl: firstUrl });
        await vi.waitFor(() => {
          expect(row()?.status).toBe("connected");
          expect(row()?.signingIn).toBeUndefined();
          expect(links.value).toEqual({});
        });
        expect(wire.exchanges).toHaveLength(1);
      },
    );
  });

  it("recovers an unavailable machine on Refresh before an adapter exists", async () => {
    let online = false;
    const cwd = await mkdtemp(join(directory, "recovered-"));
    await writeFile(
      join(cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { work: { command: "node" } } }),
    );
    const env = new NodeExecutionEnv({ cwd });
    await withStatus(
      () => ({}),
      async (board) => {
        await vi.waitFor(() => expect(board.status.value).toEqual({ kind: "unavailable" }));
        online = true;
        await board.refresh({}, context);
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).servers[0]?.name).toBe("work");
        });
      },
      async () => (online ? env : undefined),
    );
  });

  it("keeps an unavailable machine on Refresh without reporting an offline error", async () => {
    await withStatus(
      () => ({}),
      async (board) => {
        await vi.waitFor(() => expect(board.status.value).toEqual({ kind: "unavailable" }));
        await expect(board.refresh({}, context)).resolves.toBeNull();
        expect(board.status.value).toEqual({ kind: "unavailable" });
      },
      async () => undefined,
    );
  });

  it("keeps ready servers visible on malformed Refresh, reports refresh failure, then recovers", async () => {
    await withStatus(
      (wire) => ({ work: work(wire) }),
      async (board, _receiver, _wire, configFile) => {
        const original = await readFile(configFile, "utf8");
        await vi.waitFor(() => expect(readyStatus(board.status.value).servers).toHaveLength(1));
        const working = readyStatus(board.status.value).servers[0];
        assert(working);
        await writeFile(configFile, "{");
        await expect(board.refresh({}, context)).rejects.toThrow(configFile);
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).servers).toEqual([working]);
        });
        await writeFile(configFile, original);
        await expect(board.refresh({}, context)).resolves.toBeNull();
        await vi.waitFor(() => {
          expect(readyStatus(board.status.value).servers).toEqual([working]);
        });
      },
    );
  });

  it("retries failed servers on Refresh without restarting healthy connections", async () => {
    const healthyLog = join(directory, "healthy-start.log");
    const brokenLog = join(directory, "broken-start.log");
    await withStatus(
      (wire) => ({
        work: work(wire),
        healthy: {
          command: process.execPath,
          args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
          env: { MCP_START_LOG_FILE: healthyLog },
          lifecycle: "lazy-keep-alive",
        },
        broken: {
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(brokenLog)}, "try\\n");process.exit(1)`,
          ],
          lifecycle: "lazy-keep-alive",
        },
      }),
      async (board) => {
        await board.reconnect({ serverName: "healthy" }, context);
        await board.reconnect({ serverName: "broken" }, context);
        await vi.waitFor(() => {
          const byName = new Map(
            readyStatus(board.status.value).servers.map((server) => [server.name, server.status]),
          );
          expect(byName.get("healthy")).toBe("connected");
          expect(byName.get("broken")).toBe("failed");
        });
        const healthyPid = Number((await readFile(healthyLog, "utf8")).trim());
        expect(Number.isSafeInteger(healthyPid)).toBe(true);
        expect((await readFile(brokenLog, "utf8")).trim().split("\n")).toHaveLength(1);
        await board.refresh({}, context);
        await vi.waitFor(async () => {
          expect((await readFile(brokenLog, "utf8")).trim().split("\n")).toHaveLength(2);
        });
        expect(
          readyStatus(board.status.value).servers.find((server) => server.name === "healthy")
            ?.status,
        ).toBe("connected");
        expect(Number((await readFile(healthyLog, "utf8")).trim())).toBe(healthyPid);
        expect(process.kill(healthyPid, 0)).toBe(true);
      },
    );
  });

  it.each(["denied", "missing issuer"])(
    "starts a fresh flow on the next click after %s",
    async (failure) => {
      await withStatus(
        (wire) => ({ work: work(wire) }),
        async (board, receiver, wire) => {
          await board.reconnect(target, context);
          const row = () => readyStatus(board.status.value).servers[0];
          await vi.waitFor(() => expect(row()?.status).toBe("needs-auth"));
          const start = board.startSignIn;
          const click = async (): Promise<URL> => {
            const { authorizationUrl } = await start(target, context);
            expect(board.signInLinks?.value["work"]).toBe(authorizationUrl);
            const response = await fetch(authorizationUrl, { redirect: "manual" });
            const location = response.headers.get("location");
            assert(location !== null);
            return new URL(location);
          };
          const deliver = (url: URL) =>
            receiver.receive({
              origin: url.origin,
              path: url.pathname,
              query: url.searchParams,
            });
          const first = await click();
          first.searchParams.delete("iss");
          if (failure === "denied") {
            first.searchParams.delete("code");
            first.searchParams.set("error", "access_denied");
          }
          expect(deliver(first)).toBe(failure === "denied" ? "denied" : "received");
          await vi.waitFor(() => {
            expect(row()?.signingIn).toBeUndefined();
            expect(row()?.error).toBeDefined();
            expect(board.signInLinks?.value).toEqual({});
          });
          expect(wire.exchanges).toHaveLength(0);
          expect(deliver(first)).toBe("invalid");
          const fresh = await click();
          expect(fresh.searchParams.get("state")).not.toBe(first.searchParams.get("state"));
          expect(deliver(fresh)).toBe("received");
          await vi.waitFor(() => {
            expect(row()?.status).toBe("connected");
            expect(row()?.signingIn).toBeUndefined();
            expect(row()?.error).toBeUndefined();
            expect(board.signInLinks?.value).toEqual({});
          });
          expect(wire.exchanges).toHaveLength(1);
        },
      );
    },
  );
});

describe("sign-in from a browser gesture", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the live board link when the browser blocks the sign-in tab", async () => {
    const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
    for (const key of [
      "window",
      "document",
      "HTMLElement",
      "Element",
      "Node",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const) {
      vi.stubGlobal(key, dom.window[key]);
    }
    const open = vi.spyOn(dom.window, "open").mockReturnValue(null);
    const url = "https://login.example/authorize";
    const errors: unknown[] = [];
    const host = createHost({
      address: Server(),
      principal: { kind: "server" },
      onError: (error) => errors.push(error),
    });
    const root = createRoot(document.body);
    try {
      const page = chordFacet((app, self) => {
        app.serve(Components, {
          compose: (table, ctx) =>
            keyedEntries(
              table,
              (entries) => Object.fromEntries(entries.map((entry) => [entry.token.name, entry])),
              (issue) => ctx.report(issue),
            ),
        });
        self.contribute(Components, [
          componentOf(RowNote, ({ children, end }) => createElement("div", null, children, end)),
          componentOf(RowList, ({ children }) => createElement("ul", null, children)),
          componentOf(ValueRow, ({ label, description, control }) =>
            createElement("li", null, label, description, control),
          ),
        ]);
        app.serve(
          McpAdapterStatus,
          (_params, _principal, _admission, object) => {
            const pending = object.writable(false);
            return {
              status: object.derive([pending], ([signingIn]): StatusSnapshot => ({
                kind: "ready",
                servers: [
                  {
                    name: "Work",
                    status: "needs-auth",
                    signingIn,
                    toolCount: 0,
                    resourceCount: 0,
                    supportsAuth: true,
                    managedBy: "adapter",
                  },
                ],
                connectedCount: 0,
                totalTools: 0,
                updatedAt: 1,
              })),
              signInLinks: () =>
                object.derive([pending], ([active]): Record<string, string> =>
                  active ? { Work: url } : {},
                ),
              startSignIn: async ({ serverName }) => {
                assert.equal(serverName, "Work");
                pending.set(true);
                return { authorizationUrl: url };
              },
              cancelSignIn: async () => null,
              refresh: async () => null,
              reconnect: async () => null,
            };
          },
          { admit: () => constant(allow({ granted: ["manage"] })) },
        );
      });
      const loaded = await host.load(
        [
          { name: "translations", facet: translationsFacet() },
          { name: "pane", facet: page },
        ],
        context,
      );
      expect(loaded.failed).toEqual([]);
      root.render(
        createElement(HostProvider, { host }, createElement(McpServersPane, { session })),
      );
      const button = await vi.waitFor(() => {
        const signIn = document.querySelector<HTMLButtonElement>("li button");
        assert(signIn);
        return signIn;
      });
      expect(button.textContent).toBe("Sign in");
      expect(document.querySelector("a")).toBeNull();
      button.click();
      expect(open).toHaveBeenCalledWith("about:blank", "_blank");
      await vi.waitFor(() =>
        expect(document.querySelector("a")?.textContent).toBe("Open sign-in page"),
      );
      expect(document.querySelector("a")?.href).toBe(url);
      expect(document.querySelector("a")?.getAttribute("aria-label")).toBe(
        `${messages("openSignIn")} · Work`,
      );
      await vi.waitFor(() => {
        expect(document.querySelector("li [role=status]")?.textContent).toBe(
          messages("signInTabBlocked", "Work"),
        );
      });
      expect(document.querySelector("li button")?.textContent).toBe("Cancel sign-in");
      expect(document.querySelector("li button")?.getAttribute("aria-label")).toBe(
        `Cancel sign-in · Work`,
      );
      root.render(
        createElement(
          HostProvider,
          { host },
          createElement(McpServersPane, { session, key: "reopened" }),
        ),
      );
      await vi.waitFor(() => {
        expect(button.isConnected).toBe(false);
        expect(document.querySelector("a")?.href).toBe(url);
      });
      expect(errors).toEqual([]);
    } finally {
      root.unmount();
      await host.close(context);
      await setImmediate();
      open.mockRestore();
      dom.window.close();
    }
  });

  it("cancels a pending sign-in tab and ignores the late start reply", async () => {
    const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
    for (const key of [
      "window",
      "document",
      "HTMLElement",
      "Element",
      "Node",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const) {
      vi.stubGlobal(key, dom.window[key]);
    }
    const tab = {
      opener: {},
      closed: false,
      location: { href: "about:blank" },
      close: vi.fn<() => void>(),
    };
    const open = vi.fn<() => typeof tab>(() => tab);
    Object.defineProperty(dom.window, "open", { value: open, configurable: true });
    const reply = Promise.withResolvers<{ authorizationUrl: string }>();
    const errors: unknown[] = [];
    const host = createHost({
      address: Server(),
      principal: { kind: "server" },
      onError: (error) => errors.push(error),
    });
    const root = createRoot(document.body);
    try {
      const url = "https://login.example/authorize";
      const page = chordFacet((app, self) => {
        app.serve(Components, {
          compose: (table, ctx) =>
            keyedEntries(
              table,
              (entries) => Object.fromEntries(entries.map((entry) => [entry.token.name, entry])),
              (issue) => ctx.report(issue),
            ),
        });
        self.contribute(Components, [
          componentOf(RowNote, ({ children, end }) => createElement("div", null, children, end)),
          componentOf(RowList, ({ children }) => createElement("ul", null, children)),
          componentOf(ValueRow, ({ label, description, control }) =>
            createElement("li", null, label, description, control),
          ),
        ]);
        app.serve(
          McpAdapterStatus,
          (_params, _principal, _admission, object) => {
            const pending = object.writable(false);
            return {
              status: object.derive([pending], ([signingIn]): StatusSnapshot => ({
                kind: "ready",
                servers: [
                  {
                    name: "Work",
                    status: "needs-auth",
                    signingIn,
                    toolCount: 0,
                    resourceCount: 0,
                    supportsAuth: true,
                    managedBy: "adapter",
                  },
                ],
                connectedCount: 0,
                totalTools: 0,
                updatedAt: 1,
              })),
              signInLinks: () =>
                object.derive([pending], ([active]): Record<string, string> =>
                  active ? { Work: url } : {},
                ),
              startSignIn: async ({ serverName }) => {
                assert.equal(serverName, "Work");
                pending.set(true);
                return reply.promise;
              },
              cancelSignIn: async ({ serverName }) => {
                assert.equal(serverName, "Work");
                pending.set(false);
                return null;
              },
              refresh: async () => null,
              reconnect: async () => null,
            };
          },
          { admit: () => constant(allow({ granted: ["manage"] })) },
        );
      });
      const loaded = await host.load(
        [
          { name: "translations", facet: translationsFacet() },
          { name: "pane", facet: page },
        ],
        context,
      );
      expect(loaded.failed).toEqual([]);
      root.render(
        createElement(HostProvider, { host }, createElement(McpServersPane, { session })),
      );
      const button = await vi.waitFor(() => {
        const signIn = document.querySelector<HTMLButtonElement>("li button");
        assert(signIn);
        return signIn;
      });
      button.click();
      expect(open).toHaveBeenCalledWith("about:blank", "_blank");
      await vi.waitFor(() => {
        expect(document.querySelector("li button")?.textContent).toBe("Cancel sign-in");
      });
      document.querySelector<HTMLButtonElement>("li button")?.click();
      expect(tab.close).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(document.querySelector("li button")?.textContent).toBe("Sign in");
      });
      reply.resolve({ authorizationUrl: url });
      await setImmediate();
      expect(tab.location.href).toBe("about:blank");
      expect(document.querySelector("[role=alert]")).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      root.unmount();
      await host.close(context);
      await setImmediate();
      dom.window.close();
    }
  });

  it.each([true, false])("returns a usable link with popup blocking: %s", async (blocked) => {
    const opener = {};
    const tab = {
      opener,
      closed: false,
      location: { href: "about:blank" },
      close: vi.fn<() => void>(),
    };
    const open = vi.fn<() => typeof tab | null>(() => (blocked ? null : tab));
    vi.stubGlobal("window", { open });
    const reply = Promise.withResolvers<string>();
    const onFallback = vi.fn<() => void>();
    const attempt = openProviderTab(() => {
      expect(open).toHaveBeenCalledWith("about:blank", "_blank");
      expect(tab.opener).toBe(blocked ? opener : null);
      return reply.promise;
    }, onFallback);
    expect(open).toHaveBeenCalledOnce();
    const url = "https://login.example/authorize";
    reply.resolve(url);
    expect(await attempt.link).toBe(url);
    expect(tab.location.href).toBe(blocked ? "about:blank" : url);
    expect(tab.close).not.toHaveBeenCalled();
    expect(onFallback).toHaveBeenCalledTimes(blocked ? 1 : 0);
  });

  it("announces the fallback when a reserved tab was closed", async () => {
    const tab = { closed: true, location: { href: "about:blank" }, close: vi.fn<() => void>() };
    vi.stubGlobal("window", { open: () => tab });
    const onFallback = vi.fn<() => void>();
    const attempt = openProviderTab(async () => "https://login.example/authorize", onFallback);
    await expect(attempt.link).resolves.toBe("https://login.example/authorize");
    expect(onFallback).toHaveBeenCalledOnce();
    expect(tab.location.href).toBe("about:blank");
  });

  it("closes the reserved tab when authorization completes without navigation", async () => {
    const tab = { location: { href: "about:blank" }, close: vi.fn<() => void>() };
    vi.stubGlobal("window", { open: () => tab });
    await expect(openProviderTab(async () => "").link).resolves.toBeUndefined();
    expect(tab.close).toHaveBeenCalledOnce();
    expect(tab.location.href).toBe("about:blank");
  });

  it.each([true, false])("closes a blank tab on failure or unmount: %s", async (unmount) => {
    const tab = { location: { href: "about:blank" }, close: vi.fn<() => void>() };
    vi.stubGlobal("window", { open: () => tab });
    const onFallback = vi.fn<() => void>();
    const attempt = openProviderTab(
      async () => (unmount ? "https://login.example/authorize" : undefined),
      onFallback,
    );
    if (unmount) {
      attempt.cancel();
    }
    await attempt.link;
    expect(tab.close).toHaveBeenCalledOnce();
    expect(tab.location.href).toBe("about:blank");
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("completes sign-in through the local callback fallback without external receiver", async () => {
    const home = await mkdtemp(join(directory, "local-signin-"));
    const agent = join(home, ".pi", "agent");
    const config = join(agent, "fitch-mcp-adapter");
    await mkdir(config, { recursive: true });
    const wire = new OAuthRecoveryHttp("legacy");
    wire.controls.protectedMethod = "initialize";
    await wire.listen();
    try {
      await writeFile(
        join(config, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            work: {
              url: `${wire.origin}/mcp`,
              auth: "oauth",
              protocolVersion: "legacy",
              lifecycle: "lazy-keep-alive",
            },
          },
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("PI_CODING_AGENT_DIR", agent);
      const server = await testPlugin(pluginDir, { kind: "server" }, context);
      try {
        const worker = await testPlugin(pluginDir, { kind: "worker", session }, context);
        try {
          const [up, down] = memoryLinkPair();
          worker.host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
          server.host.connect(
            down,
            { principal: { kind: "worker", session }, trusted: true },
            context,
          );
          await server.root(
            async (root) => {
              const board = await root.get(McpAdapterStatus, { session });
              await vi.waitFor(() => expect(board.status.value?.kind).toBe("ready"), {
                timeout: 5000,
              });
              await worker.root(
                async (caller) => {
                  const { reconnect, startSignIn } = await caller.get(McpAdapterActions, {
                    session,
                  });
                  await reconnect({ serverName: "work" }, context);
                  await vi.waitFor(
                    () =>
                      expect(readyStatus(board.status.value).servers[0]?.status).toBe("needs-auth"),
                    { timeout: 5000 },
                  );
                  const started = await startSignIn({ serverName: "work" }, context);
                  const authorizationUrl = new URL(started.authorizationUrl);
                  expect(authorizationUrl.searchParams.get("redirect_uri")).toMatch(
                    /^http:\/\/localhost:\d+\/callback$/u,
                  );
                  const authorizeResponse = await fetch(started.authorizationUrl, {
                    redirect: "manual",
                  });
                  const location = authorizeResponse.headers.get("location");
                  assert(location !== null);
                  const callback = new URL(location);
                  expect(callback.origin).toMatch(/^http:\/\/localhost:\d+$/u);
                  expect((await fetch(callback)).status).toBe(200);
                  await vi.waitFor(
                    () => {
                      expect(readyStatus(board.status.value).servers[0]?.status).toBe("connected");
                      expect(readyStatus(board.status.value).servers[0]?.signingIn).toBeUndefined();
                    },
                    { timeout: 5000 },
                  );
                  expect(wire.exchanges).toHaveLength(1);
                },
                context,
                { principal: { kind: "server" } },
              );
            },
            context,
            { principal: { kind: "server" } },
          );
        } finally {
          await worker.close(context);
        }
      } finally {
        await server.close(context);
      }
    } finally {
      vi.unstubAllEnvs();
      await wire.close();
    }
  });
});

describe("status states", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function withPane(
    status: AdapterStatus | null,
    exercise: (pane: {
      readonly calls: { refresh: number };
      readonly errors: unknown[];
      readonly setStatus: (next: AdapterStatus | null) => void;
    }) => Promise<void>,
    options?: {
      readonly denial?: string;
      readonly refresh?: () => Promise<null>;
      readonly reconnect?: () => Promise<null>;
    },
  ): Promise<void> {
    const dom = new JSDOM("<main></main>", { pretendToBeVisual: true });
    for (const key of [
      "window",
      "document",
      "HTMLElement",
      "Element",
      "Node",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const) {
      vi.stubGlobal(key, dom.window[key]);
    }
    const errors: unknown[] = [];
    const calls = { refresh: 0 };
    let updateStatus: ((next: AdapterStatus | null) => void) | undefined;
    const host = createHost({
      address: Server(),
      principal: { kind: "server" },
      onError: (error) => errors.push(error),
    });
    const root = createRoot(document.body);
    try {
      const page = chordFacet((app, self) => {
        app.serve(Components, {
          compose: (table, ctx) =>
            keyedEntries(
              table,
              (entries) => Object.fromEntries(entries.map((entry) => [entry.token.name, entry])),
              (issue) => ctx.report(issue),
            ),
        });
        self.contribute(Components, [
          componentOf(RowNote, ({ children, end }) => createElement("div", null, children, end)),
          componentOf(RowList, ({ children }) => createElement("ul", null, children)),
          componentOf(ValueRow, ({ label, description, control }) =>
            createElement("li", null, label, description, control),
          ),
          componentOf(ErrorLine, ({ text }) => createElement("div", { role: "alert" }, text)),
          componentOf(RowHeading, ({ children }) => createElement("h2", null, children)),
          componentOf(ActionRow, ({ label, disabled, onChoose }) =>
            createElement("button", { disabled, onClick: onChoose }, label),
          ),
          componentOf(NotAvailable, () => createElement("div", null, "Not available")),
        ]);
        app.serve(
          McpAdapterStatus,
          (_params, _principal, _admission, object) => {
            const current = object.writable<AdapterStatus | null>(status);
            updateStatus = (next) => {
              current.set(next);
            };
            return {
              status: object.derive([current], ([value]) => value),
              signInLinks: () => object.derive([current], (): Record<string, string> => ({})),
              startSignIn: async () => ({ authorizationUrl: "" }),
              cancelSignIn: async () => null,
              refresh: async () => {
                calls.refresh += 1;
                return options?.refresh === undefined ? null : options.refresh();
              },
              reconnect: async () => options?.reconnect?.() ?? null,
            };
          },
          {
            admit: () =>
              constant(
                options?.denial === undefined
                  ? allow({ granted: ["manage"] })
                  : deny(options.denial),
              ),
          },
        );
      });
      const loaded = await host.load(
        [
          { name: "translations", facet: translationsFacet() },
          { name: "pane", facet: page },
        ],
        context,
      );
      expect(loaded.failed).toEqual([]);
      root.render(
        createElement(HostProvider, { host }, createElement(McpServersPane, { session })),
      );
      await exercise({
        calls,
        errors,
        setStatus: (next) => {
          assert(updateStatus);
          updateStatus(next);
        },
      });
    } finally {
      root.unmount();
      await host.close(context);
      await setImmediate();
      dom.window.close();
    }
  }

  it("shows offline without a retry action when no worker reports", async () => {
    await withPane(null, async ({ errors }) => {
      await vi.waitFor(() => expect(document.body.textContent).toContain(messages("offline")));
      expect(document.querySelector("button")).toBeNull();
      expect(errors).toEqual([]);
    });
  });

  it("shows loading while an active worker starts", async () => {
    await withPane({ kind: "starting" }, async ({ errors }) => {
      await vi.waitFor(() => expect(document.body.textContent).toContain(messages("loading")));
      expect(document.body.textContent).not.toContain(messages("offline"));
      expect(document.querySelector("button")).toBeNull();
      expect(errors).toEqual([]);
    });
  });

  it("shows the unavailable machine message and retries", async () => {
    await withPane({ kind: "unavailable" }, async ({ calls, errors }) => {
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain(messages("machineUnavailable")),
      );
      expect(document.body.textContent).not.toContain(messages("offline"));
      const button = document.querySelector("button");
      assert(button);
      expect(button.textContent).toBe(messages("refresh"));
      button.click();
      await vi.waitFor(() => expect(calls.refresh).toBe(1));
      expect(errors).toEqual([]);
    });
  });

  it("shows the startup failure message and retries", async () => {
    await withPane({ kind: "failed" }, async ({ calls, errors }) => {
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain(messages("startupFailed")),
      );
      expect(document.body.textContent).not.toContain(messages("offline"));
      const button = document.querySelector("button");
      assert(button);
      expect(button.textContent).toBe(messages("refresh"));
      button.click();
      await vi.waitFor(() => expect(calls.refresh).toBe(1));
      expect(errors).toEqual([]);
    });
  });

  it.each(["failed", "unavailable"] as const)(
    "R09-12 shows refresh errors in the %s pane",
    async (kind) => {
      await withPane(
        { kind },
        async () => {
          const button = await vi.waitFor(() => {
            const result = document.querySelector("button");
            assert(result);
            return result;
          });
          button.click();
          await vi.waitFor(() => {
            expect(
              [...document.querySelectorAll('[role="alert"]')].map((line) => line.textContent),
            ).toContain("Refresh failed in this state");
          });
        },
        {
          refresh: async () => {
            throw new Error("Refresh failed in this state");
          },
        },
      );
    },
  );

  it("R09-13 shows reconnect failures on connected rows and clears them on retry", async () => {
    const reconnect = vi
      .fn<() => Promise<null>>()
      .mockRejectedValueOnce(new Error("Reconnect failed"))
      .mockResolvedValueOnce(null);
    await withPane(
      {
        kind: "ready",
        servers: [
          {
            name: "remote",
            status: "connected",
            toolCount: 1,
            resourceCount: 0,
            supportsAuth: false,
            managedBy: "adapter",
          },
        ],
        connectedCount: 1,
        totalTools: 1,
        updatedAt: 1,
      },
      async () => {
        const button = await vi.waitFor(() => {
          const result = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Reconnect · remote"]',
          );
          assert(result);
          return result;
        });
        button.click();
        await vi.waitFor(() =>
          expect(document.querySelector('[role="alert"]')?.textContent).toBe("Reconnect failed"),
        );
        button.click();
        await vi.waitFor(() => {
          expect(reconnect).toHaveBeenCalledTimes(2);
          expect(document.querySelector('[role="alert"]')).toBeNull();
        });
      },
      { reconnect },
    );
  });

  it.each(["connection recovery", "a reported server error"] as const)(
    "R09-13 clears a stale reconnect error after %s",
    async (change) => {
      const row = {
        name: "remote",
        status: "failed",
        toolCount: 0,
        resourceCount: 0,
        supportsAuth: false,
        managedBy: "adapter",
      } as const;
      const initial: AdapterStatus = {
        kind: "ready",
        servers: [row],
        connectedCount: 0,
        totalTools: 0,
        updatedAt: 1,
      };
      await withPane(
        initial,
        async ({ setStatus }) => {
          const button = await vi.waitFor(() => {
            const result = document.querySelector<HTMLButtonElement>(
              'button[aria-label="Reconnect · remote"]',
            );
            assert(result);
            return result;
          });
          button.click();
          await vi.waitFor(() =>
            expect(document.querySelector('[role="alert"]')?.textContent).toBe("Reconnect failed"),
          );

          const recovered = change === "connection recovery";
          const reportedRow = { ...row, status: recovered ? ("connected" as const) : row.status };
          const error = recovered ? undefined : "Server reported a failure";
          const updated = { ...initial, connectedCount: recovered ? 1 : 0 };
          setStatus({
            ...updated,
            servers: [error === undefined ? reportedRow : { ...reportedRow, error }],
            updatedAt: 2,
          });
          await vi.waitFor(() =>
            expect(document.querySelector('[role="alert"]')?.textContent).toBe(error),
          );
          setStatus({
            ...updated,
            servers: [{ ...reportedRow, description: "New server report" }],
            updatedAt: 3,
          });
          await vi.waitFor(() => {
            expect(document.body.textContent).toContain("New server report");
            expect(document.querySelector('[role="alert"]')).toBeNull();
          });
        },
        {
          reconnect: async () => {
            throw new Error("Reconnect failed");
          },
        },
      );
    },
  );

  it("clears a failed refresh beneath a recovered ready server list", async () => {
    await withPane(
      { kind: "failed" },
      async ({ calls, setStatus, errors }) => {
        await vi.waitFor(() =>
          expect(document.body.textContent).toContain(messages("startupFailed")),
        );
        const button = document.querySelector("button");
        assert(button);
        button.click();
        await vi.waitFor(() => expect(calls.refresh).toBe(1));
        await setImmediate();
        setStatus({
          kind: "ready",
          servers: [
            {
              name: "remote",
              status: "connected",
              toolCount: 1,
              resourceCount: 0,
              supportsAuth: false,
              managedBy: "adapter",
            },
          ],
          totalTools: 1,
          connectedCount: 1,
          updatedAt: 2,
        });
        await vi.waitFor(() => expect(document.body.textContent).toContain("remote"));
        expect(document.body.textContent).not.toContain(messages("startupFailed"));
        expect(document.body.textContent).not.toContain(messages("offline"));
        expect(document.querySelector('[role="alert"]')).toBeNull();
        expect(errors).toEqual([]);
      },
      {
        refresh: async () => {
          throw new Error(messages("startupFailed"));
        },
      },
    );
  });

  it("keeps a refresh failure after a ready status update", async () => {
    let rejectRefresh: ((reason: unknown) => void) | undefined;
    const rejected = new Promise<null>((_, reject) => {
      rejectRefresh = reject;
    });
    const ready = (updatedAt: number, totalTools: number): AdapterStatus => ({
      kind: "ready",
      servers: [
        {
          name: "remote",
          status: "connected",
          toolCount: totalTools,
          resourceCount: 0,
          supportsAuth: false,
          managedBy: "adapter",
        },
      ],
      totalTools,
      connectedCount: 1,
      updatedAt,
    });
    await withPane(
      ready(1, 1),
      async ({ calls, setStatus, errors }) => {
        await vi.waitFor(() => expect(document.body.textContent).toContain("1 tool"));
        const button = document.querySelector("button");
        assert(button);
        button.click();
        await vi.waitFor(() => expect(calls.refresh).toBe(1));
        setStatus(ready(2, 2));
        await vi.waitFor(() => expect(document.body.textContent).toContain("2 tools"));
        assert(rejectRefresh);
        rejectRefresh(new Error("refresh failed"));
        await vi.waitFor(() => expect(document.body.textContent).toContain("refresh failed"));
        expect(document.querySelector('[role="alert"]')?.textContent).toBe("refresh failed");
        expect(errors).toEqual([]);
      },
      { refresh: () => rejected },
    );
  });

  it("shows empty separately from loading and failure with a refresh action", async () => {
    await withPane(
      { kind: "ready", servers: [], totalTools: 0, connectedCount: 0, updatedAt: 1 },
      async ({ calls, errors }) => {
        await vi.waitFor(() => expect(document.body.textContent).toContain(messages("empty")));
        expect(document.body.textContent).not.toContain(messages("loading"));
        expect(document.body.textContent).not.toContain(messages("offline"));
        const button = document.querySelector("button");
        assert(button);
        button.click();
        await vi.waitFor(() => expect(calls.refresh).toBe(1));
        expect(errors).toEqual([]);
      },
    );
  });

  it("shows the native unavailable state instead of the offline placeholder", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await withPane(
        null,
        async ({ errors }) => {
          await vi.waitFor(() => expect(document.body.textContent).toContain("Not available"));
          expect(document.body.textContent).not.toContain(messages("offline"));
          expect(errors).toEqual([]);
        },
        { denial: "No access to this session" },
      );
    } finally {
      reported.mockRestore();
    }
  });
});

const actions = [
  ["status", "read", "Checked MCP servers", "Checking MCP servers", "Check MCP servers", undefined],
  ["search", "search", "Searched MCP tools", "Searching MCP tools", "Search MCP tools", "invoices"],
  ["list", "read", "Listed MCP tools", "Listing MCP tools", "List MCP tools", "Work"],
  [
    "instructions",
    "read",
    "Read MCP server instructions",
    "Reading MCP server instructions",
    "Read MCP server instructions",
    "Work",
  ],
  [
    "ui-messages",
    "read",
    "Read MCP app messages",
    "Reading MCP app messages",
    "Read MCP app messages",
    undefined,
  ],
  [
    "describe",
    "read",
    "Described MCP tool",
    "Describing MCP tool",
    "Describe MCP tool",
    "Work/find",
  ],
  ["call", "tool", "Called MCP tool", "Calling MCP tool", "Call MCP tool", "Work/find"],
  ["read-result", "read", "Read MCP result", "Reading MCP result", "Read MCP result", "result.txt"],
  [
    "read-resource",
    "read",
    "Read MCP resource",
    "Reading MCP resource",
    "Read MCP resource",
    "doc://invoice",
  ],
  [
    "list-resources",
    "read",
    "Listed MCP resources",
    "Listing MCP resources",
    "List MCP resources",
    "Work",
  ],
  ["list-prompts", "read", "Listed MCP prompts", "Listing MCP prompts", "List MCP prompts", "Work"],
  ["get-prompt", "read", "Read MCP prompt", "Reading MCP prompt", "Read MCP prompt", "Work/review"],
  [
    "connect",
    "command",
    "Connected MCP server",
    "Connecting MCP server",
    "Connect MCP server",
    "Work",
  ],
  [
    "reconnect",
    "command",
    "Connected MCP server",
    "Connecting MCP server",
    "Connect MCP server",
    "Work",
  ],
  [
    "auth-start",
    "tool",
    "Started MCP sign-in",
    "Signing in to MCP server",
    "Start MCP sign-in",
    "Work",
  ],
  [
    "auth-complete",
    "tool",
    "Signed in to MCP server",
    "Signing in to MCP server",
    "Sign in to MCP server",
    "Work",
  ],
  [
    "mcp_list_resources",
    "read",
    "Listed MCP resources",
    "Listing MCP resources",
    "List MCP resources",
    "Work",
  ],
  [
    "mcp_list_resource_templates",
    "read",
    "Listed MCP resource templates",
    "Listing MCP resource templates",
    "List MCP resource templates",
    "Work",
  ],
  [
    "mcp_read_resource",
    "read",
    "Read MCP resource",
    "Reading MCP resource",
    "Read MCP resource",
    "doc://invoice",
  ],
] as const;

function toolCall(name: string, action: string): ToolCall {
  return {
    name,
    session,
    status: "done",
    toolCall: "step",
    diagnostics: [],
    images: [],
    output: "{}",
    args: {
      kind: "object",
      value: {
        action,
        server: "Work",
        tool: "find",
        uri: "doc://invoice",
        ref: "result.txt",
        query: "invoices",
        prompt: "review",
      },
    },
  };
}

function hostProjection(
  name: string,
  action: string,
  details: ToolCall["details"],
): { readonly cardCall: CardCall; readonly toolCall: ToolCall } {
  const call = toolCall(name, action);
  assert(call.args.kind === "object");
  const callRef: HostCallRef = {
    kind: "call",
    toolCall: "step",
    name,
    args: call.args.value,
    entry: {},
    result: {
      data: { diagnostics: [] },
      model: [
        {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          details,
        },
      ],
    },
  };
  const status = hostCards.callStatus(callRef, undefined, false);
  return {
    cardCall: hostCards.cardCallOf(callRef, status, session),
    toolCall: hostCards.toolCallOf(callRef, undefined, undefined, status, session),
  };
}

function cardForAction(action: string): {
  readonly name: string;
  readonly card: (typeof toolCards)[keyof typeof toolCards];
} {
  if (action === "mcp_list_resources") {
    return { name: action, card: toolCards.mcp_list_resources };
  }
  if (action === "mcp_list_resource_templates") {
    return { name: action, card: toolCards.mcp_list_resource_templates };
  }
  if (action === "mcp_read_resource") {
    return { name: action, card: toolCards.mcp_read_resource };
  }
  return { name: "mcp", card: toolCards.mcp };
}

function assertCardLabels(
  card: (typeof toolCards)[keyof typeof toolCards],
  call: ToolCall,
  kind: string,
  past: string,
  present: string,
  neutral: string,
  object: string | undefined,
): void {
  const done = card.describe?.(call);
  const running = card.running?.({ ...call, status: "running" });
  const parked = card.describe?.({ ...call, status: "parked" });
  const failed = card.describe?.({ ...call, status: "error" });
  const interrupted = card.describe?.({ ...call, status: "interrupted" });
  const cancelled = card.describe?.({ ...call, status: "cancelled" });
  const failure = card.failure?.({ ...call, status: "error" });
  const summary = card.summary?.(3, "later");
  assert(done);
  assert(running);
  assert(parked);
  assert(failed);
  assert(interrupted);
  assert(cancelled);
  assert(failure);
  assert(summary);
  expect(messages.render(done.verb)).toBe(past);
  expect(messages.render(running.verb)).toBe(present);
  expect(messages.render(parked.verb)).toBe(present);
  for (const label of [failed, interrupted, cancelled]) {
    expect(messages.render(label.verb)).toBe(neutral);
  }
  for (const label of [done, running, parked, failed, interrupted, cancelled]) {
    expect(label.kind).toBe(kind);
    expect(label.object).toBe(object);
    expect(messages.render(label.verb)).toMatch(/^[A-Z]/u);
  }
  expect(card.failure?.({ ...call, status: "interrupted" })).toBeUndefined();
  expect(card.failure?.({ ...call, status: "cancelled" })).toBeUndefined();
  expect(summary.count).toBe(3);
  for (const label of [failure, summary.message]) {
    expect(messages.render(label)).toMatch(/^[A-Za-z]/u);
    expect(messages.render(label)).not.toMatch(/_|undefined|[{}]/u);
  }
  expect(card.outputLanguage?.(call)).toBe("json");
}

describe("MCP transcript", () => {
  it("leaves pi.mcp's cards unclaimed and labels failed adapter reads", () => {
    expect(Object.keys(toolCards).sort()).toEqual([
      "mcp",
      "mcp_list_resource_templates",
      "mcp_list_resources",
      "mcp_read_resource",
    ]);
    const failure = toolCards.mcp_read_resource.failure?.({
      ...toolCall("mcp_read_resource", "read"),
      status: "error",
    });
    assert(failure);
    expect(messages.render(failure)).toBe("Couldn't read MCP resource");
  });

  it.each(actions)("labels %s in every state", (action, kind, past, present, neutral, object) => {
    const { name, card } = cardForAction(action);
    const call = toolCall(name, action);
    assertCardLabels(card, call, kind, past, present, neutral, object);
    const label = card.describe?.(call);
    assert(label);
    expect(label.kind).toBe(kind);
  });

  it.each([
    ["list", "Couldn't list MCP tools"],
    ["instructions", "Couldn't read MCP server instructions"],
    ["ui-messages", "Couldn't read MCP app messages"],
    ["read-result", "Couldn't read saved MCP result"],
  ])("R09-11 labels %s failures specifically", (action, expected) => {
    const failure = toolCards.mcp.failure?.({ ...toolCall("mcp", action), status: "error" });
    assert(failure);
    expect(messages.render(failure)).toBe(expected);
  });

  it("describes completed noninteractive auth-start through host projection", () => {
    for (const details of [
      { mode: "auth-start", server: "Work", authorizationUrl: "" },
      { mode: "auth-start", server: "Work", authenticated: true },
    ]) {
      const projected = hostProjection("mcp", "auth-start", details);
      expect("details" in projected.cardCall).toBe(false);
      const line = toolCards.mcp.describe?.(projected.cardCall);
      assert(line);
      expect(messages.render(line.verb)).toBe("Started MCP sign-in");
      const description = toolCards.mcp.description?.(projected.toolCall);
      assert(description !== undefined && typeof description !== "string");
      expect(messages.render(description)).toBe("Signed in to MCP server");
    }
    const started = hostProjection("mcp", "auth-start", {
      mode: "auth-start",
      server: "Work",
      authorizationUrl: "https://login.example/authorize",
    });
    const line = toolCards.mcp.describe?.(started.cardCall);
    assert(line);
    expect(messages.render(line.verb)).toBe("Started MCP sign-in");
    expect(toolCards.mcp.description?.(started.toolCall)).toBe("Work");
  });

  it("normalizes listing aliases and shows the saved-result filename", () => {
    const resources = toolCards.mcp.describe?.(toolCall("mcp", "resources"));
    const prompts = toolCards.mcp.describe?.(toolCall("mcp", "prompts"));
    assert(resources && prompts);
    expect(messages.render(resources.verb)).toBe("Listed MCP resources");
    expect(resources).toMatchObject({ kind: "read", object: "Work" });
    expect(messages.render(prompts.verb)).toBe("Listed MCP prompts");
    expect(prompts).toMatchObject({ kind: "read", object: "Work" });
    const readResult = toolCards.mcp.describe?.({
      ...toolCall("mcp", "read-result"),
      args: {
        kind: "object",
        value: {
          action: "read-result",
          ref: "/worker/mcp-outputs/session/mcp-result-1.txt",
        },
      },
    });
    assert(readResult);
    expect(readResult.object).toBe("mcp-result-1.txt");
  });

  it("leaves error and interrupted descriptions to the host and labels cancelled calls", () => {
    const call = toolCall("mcp", "call");
    for (const status of ["error", "interrupted"] as const) {
      expect(toolCards.mcp.description?.({ ...call, status })).toBeUndefined();
    }
    const cancelled = toolCards.mcp.description?.({ ...call, status: "cancelled" });
    assert(cancelled !== undefined && typeof cancelled !== "string");
    expect(messages.render(cancelled)).toBe("Cancelled");
  });

  it("keeps raw response text, incomplete calls, and arguments out of headers", () => {
    const call = toolCall("mcp", "status");
    const result = toolCards.mcp.description?.({
      ...call,
      details: { mode: "status", connectedCount: 1, totalTools: 5 },
    });
    assert(result !== undefined && typeof result !== "string");
    expect(messages.render(result)).toBe("1 connected · 5 tools");
    const cut = toolCards.mcp.describe?.({
      ...call,
      args: { kind: "cut", text: '{"action":"auth-complete"' },
    });
    assert(cut);
    expect(cut.object).toBeUndefined();
    expect(messages.render(cut.verb)).toBe("Called MCP tool");
  });
});

it("admits session readers, follows the reporting worker, and forgets its status on release", async () => {
  const viewer = { kind: "person", person: ids.person("viewer"), name: "Viewer" } as const;
  const signInLinks = { Work: "https://login.example/authorize" };
  const server = await testPlugin(
    pluginDir,
    {
      kind: "server",
      stubs: [
        {
          name: "access",
          facet: defineFacet((host) =>
            host.serve(SessionAccess, (params) => ({
              answer: constant(
                params.session === session
                  ? {
                      agentThing: ids.thing("agent"),
                      ticks: params.callerKey === callerKey(viewer) ? ["read"] : ["read", "send"],
                    }
                  : null,
              ),
            })),
          ),
        },
      ],
    },
    context,
  );
  const status: StatusSnapshot = {
    kind: "ready",
    servers: [
      {
        name: "Work",
        status: "needs-auth",
        signingIn: true,
        toolCount: 5,
        resourceCount: 0,
        supportsAuth: true,
        managedBy: "adapter",
      },
    ],
    connectedCount: 0,
    totalTools: 5,
    updatedAt: Date.now(),
  };
  const person = { kind: "person", person: ids.person("owner"), name: "Owner" } as const;
  try {
    await server.root(
      async (page) => {
        const board = await page.get(McpAdapterStatus, { session });
        expect(board.status.value).toBeNull();
        expect(board.startSignIn).toBeTypeOf("function");
        await server.root(
          async (worker) => {
            const sink = await worker.get(McpAdapterReport, { session });
            expect(sink.missing.value).toBe(true);
            await sink.report({ status, signInLinks }, worker);
            expect(board.status.value).toEqual(status);
            expect(board.signInLinks?.value).toEqual(signInLinks);
            await server.root(
              async (reader) => {
                const view = await reader.get(McpAdapterStatus, { session });
                expect(view.status.value).toEqual(status);
                expect(readyStatus(view.status.value).servers[0]).not.toHaveProperty(
                  "authorizationUrl",
                );
                expect(view.signInLinks).toBeUndefined();
                expect(view.startSignIn).toBeUndefined();
              },
              worker,
              { principal: viewer },
            );
            expect(sink.missing.value).toBe(false);
          },
          page,
          { principal: { kind: "worker", session } },
        );
        await until(board.status, (now) => now === null, page);
        expect(board.status.value).toBeNull();
        expect(board.signInLinks?.value).toEqual({});
      },
      context,
      { principal: person },
    );
    await expect(
      server.root(
        async (page) => page.get(McpAdapterStatus, { session: ids.session("other") }),
        context,
        { principal: person },
      ),
    ).rejects.toThrow(/access|denied|forbidden/i);
  } finally {
    await server.close(context);
  }
});
