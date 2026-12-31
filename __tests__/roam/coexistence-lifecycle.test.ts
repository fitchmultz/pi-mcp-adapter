import {
  allow,
  BACKGROUND_CONTEXT as context,
  constant,
  contribute,
  createHost,
  defineFacet,
  memberNames,
  NO_KIND,
  Server,
  Session,
  until,
  Workspace,
  type Contract,
  type FollowAttachment,
  type HostError,
  type Implementation,
  type JsonValue,
  type ListOf,
  type NativeWatchable,
  type RefState,
  type Watchable,
  type Writable,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { McpServerKind, type McpStatus, type McpTool } from "@earendil-works/pi-roam/v1/mcp";
import {
  AgentKind,
  type ConversationInfo,
  type ConversationSetting,
  type SubagentRow,
} from "@earendil-works/pi-roam/v1/sessions";
import { ids, kindServer } from "@earendil-works/pi-roam/v1/testing";
import type { HeldThing, Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import { describe, expect, it, vi } from "vitest";
import { followOwnership, type Ownership } from "../../roam/coexistence.ts";
import {
  asHeldRef,
  asHoldingAgent,
  asHoldingHere,
  delay,
  makeEndedRefState,
  makeManualWatchable,
} from "./roam-core-harness.ts";

const session = ids.session("session");
const loadingWorkspace = ids.workspace("loading-workspace");
const agentThing = ids.thing("agent", AgentKind);
const serverThing = ids.thing("radius", McpServerKind);

type Pair = Pick<Holding, "here" | "agent">;
type Releasable = { readonly release: () => void };

function unusedMethod(): never {
  throw new Error("The ownership lifecycle fixture does not call remote methods");
}

// Chord requires the exact member set. Official and Fitch Pi expose different contract revisions.
function currentMembers<C extends Contract>(
  contract: C,
  implementation: Implementation<NoInfer<C>>,
): Implementation<C> {
  const { state, methods, events } = memberNames(contract);
  const declared = new Set([...state, ...methods, ...events]);
  for (const name of Object.keys(implementation)) {
    if (!declared.has(name)) {
      Reflect.deleteProperty(implementation, name);
    }
  }
  return implementation;
}

function holdingWith(pair: Pair, workspace: WorkspaceId, server: HeldThing["ref"]): Holding {
  const heldThing: HeldThing = {
    thing: serverThing,
    workspace,
    depth: 0,
    kind: McpServerKind.name,
    implements: NO_KIND,
    ref: server,
    granted: new Set(["use"]),
  };
  return {
    here: pair.here,
    agent: pair.agent,
    things: new Map<string, readonly HeldThing[]>([[McpServerKind.name, [heldThing]]]),
  };
}

function holdingWithout(pair: Pair): Holding {
  return { here: pair.here, agent: pair.agent, things: new Map() };
}

async function createLifecycleHost() {
  let kinds: Writable<Readonly<Record<string, unknown>>> | undefined;
  let held: Writable<Holding | null | undefined> | undefined;
  const facet = defineFacet((fh) => {
    contribute(fh, "test.coexistence-state", (self) => {
      kinds = self.writable<Readonly<Record<string, unknown>>>({ "pi.mcp.server": {} });
      held = self.writable<Holding | null | undefined>(undefined);
    });
    fh.serve(
      AgentKind.contract,
      (_params, _principal, _admitted, self) => {
        const emptyList = <T>(): Watchable<ListOf<T>> =>
          self.follow((): Promise<FollowAttachment<ListOf<T>>> =>
            Promise.resolve({ value: { rows: [], moreAfter: false }, detach: () => {} }),
          );
        const agent = {
          conversations: emptyList<ConversationInfo>(),
          model: self.derive([], () => null),
          location: self.derive([], () => null),
          settings: emptyList<ConversationSetting>(),
          main: self.derive([], () => null),
          subagents: emptyList<SubagentRow>(),
          archivedSubagents: emptyList<SubagentRow>(),
          name: self.derive([], () => "Agent"),
          setModel: unusedMethod,
          moveLocation: unusedMethod,
          setCompaction: unusedMethod,
          setMaxTurns: unusedMethod,
          setMain: unusedMethod,
          addAgent: unusedMethod,
          setTools: unusedMethod,
          archiveAgent: unusedMethod,
        };
        return currentMembers(AgentKind.contract, agent);
      },
      { admit: () => constant(allow({ caller: { kind: "server" }, granted: [] })) },
    );
    fh.serve(
      McpServerKind.contract,
      (_params, _principal, _admitted, self) => {
        const server = {
          name: self.derive([], () => "Radius"),
          alias: () => self.derive([], () => "work_api"),
          status: () => self.derive([], (): McpStatus => ({ kind: "connected" })),
          tools: () => self.derive([], (): McpTool[] => []),
          source: () => self.derive([], () => null),
          inputSchemas: () => self.derive([], (): Record<string, JsonValue> => ({})),
          signedIn: () => self.derive([], () => false),
          hasResources: () => self.derive([], () => false),
          listResources: unusedMethod,
          readResource: unusedMethod,
          instructions: () => self.derive([], () => ""),
          outputSchemas: () => self.derive([], (): Record<string, JsonValue> => ({})),
          transport: () =>
            self.derive([], (): { readonly kind: "http"; readonly url: string } => ({
              kind: "http",
              url: "https://mcp.example",
            })),
          setTransport: unusedMethod,
          reconnect: unusedMethod,
          call: unusedMethod,
          startSignIn: unusedMethod,
          signIn: unusedMethod,
          signOut: unusedMethod,
          setAlias: unusedMethod,
        };
        return currentMembers(McpServerKind.contract, server);
      },
      { admit: () => constant(allow({ caller: { kind: "server" }, granted: ["use"] })) },
    );
  });
  const server = await kindServer(
    { name: "test.fixture", root: "", server: facet },
    AgentKind,
    context,
  );
  const workspace = await server.workspace(session);
  const serverContract: Contract = McpServerKind.contract;
  const pendingErrors: HostError[] = [];
  const pending = createHost({
    address: Session({ session }),
    principal: { kind: "worker", session },
    onError: (error) => pendingErrors.push(error),
  });
  pending.route(
    Server,
    {
      authorize: () => true,
      resolve: () => new Promise<never>(() => {}),
    },
    context,
  );
  const loaded = await pending.load([], context);
  expect(loaded.failed).toEqual([]);
  if (kinds === undefined || held === undefined) {
    throw new Error("The ownership state facet did not start");
  }
  return {
    workspace,
    kinds,
    held,
    worldErrors: server.world.errors,
    pendingErrors,
    holdLivePair: (): Pair => ({
      here: server.host.hold(Workspace, { workspace }, context),
      agent: server.host.hold(AgentKind.contract, { workspace, thing: agentThing }, context),
    }),
    holdLiveServer: (): HeldThing["ref"] =>
      server.host.hold(serverContract, { workspace, thing: serverThing }, context),
    holdLoadingPair: (): Pair => ({
      here: pending.hold(Workspace, { workspace: loadingWorkspace }, context),
      agent: pending.hold(
        AgentKind.contract,
        { workspace: loadingWorkspace, thing: agentThing },
        context,
      ),
    }),
    close: async (): Promise<void> => {
      await pending.close(context);
      await server.close();
    },
  };
}

type LifecycleFixture = Awaited<ReturnType<typeof createLifecycleHost>>;
type TrackFn = <T extends Releasable>(ref: T) => T;

async function expectLive(ref: { readonly state: NativeWatchable<RefState> }): Promise<void> {
  await until(ref.state, ({ kind }) => kind === "live", context);
}

function serverNames(ownership: Ownership | undefined): readonly string[] {
  return ownership?.servers.map(({ name }) => name) ?? [];
}

async function holdLiveAndLoading(
  fixture: LifecycleFixture,
  track: TrackFn,
): Promise<{
  readonly first: Pair;
  readonly server: HeldThing["ref"];
  readonly second: Pair;
  readonly releaseFirst: () => void;
}> {
  const first = fixture.holdLivePair();
  track(first.here);
  track(first.agent);
  const server = track(fixture.holdLiveServer());
  await expectLive(first.here);
  await expectLive(first.agent);
  await expectLive(server);
  const second = fixture.holdLoadingPair();
  track(second.here);
  track(second.agent);
  expect(second.here.state.value).toEqual({ kind: "loading" });
  expect(second.agent.state.value).toEqual({ kind: "loading" });
  return {
    first,
    server,
    second,
    releaseFirst: () => {
      first.here.release();
      first.agent.release();
      server.release();
    },
  };
}

async function withLifecycleHost(
  run: (fixture: LifecycleFixture, track: TrackFn) => Promise<void>,
): Promise<void> {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let fixture: LifecycleFixture | undefined;
  const refs: Releasable[] = [];
  try {
    fixture = await createLifecycleHost();
    await run(fixture, (ref) => {
      refs.push(ref);
      return ref;
    });
    expect(fixture.worldErrors).toEqual([]);
    expect(fixture.pendingErrors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  } finally {
    for (const ref of refs) {
      ref.release();
    }
    if (fixture !== undefined) {
      await fixture.close();
    }
    consoleError.mockRestore();
  }
}

describe("ownership reference lifecycle", () => {
  it("drops the previous holding when its references release while the replacement is loading", async () => {
    await withLifecycleHost(async (fixture, track) => {
      const { first, server, second, releaseFirst } = await holdLiveAndLoading(fixture, track);
      const updates: Ownership[] = [];
      const stop = followOwnership(fixture.kinds, fixture.held, (ownership) =>
        updates.push(ownership),
      );
      try {
        fixture.held.set(holdingWith(first, fixture.workspace, server));
        await vi.waitFor(() => expect(serverNames(updates.at(-1))).toEqual(["Radius"]));

        const before = updates.length;
        fixture.held.set(holdingWithout(second));
        await vi.waitFor(() => expect(updates.length).toBeGreaterThan(before));
        expect(serverNames(updates.at(-1))).toEqual(["Radius"]);

        releaseFirst();
        await vi.waitFor(() => expect(serverNames(updates.at(-1))).toEqual([]));
      } finally {
        stop();
      }
    });
  });

  it("observes release while the replacement watches are still attaching", async () => {
    await withLifecycleHost(async (fixture, track) => {
      const { first, server, second, releaseFirst } = await holdLiveAndLoading(fixture, track);
      let releaseOnUpdate = false;
      let released = false;
      const updates: Ownership[] = [];
      const stop = followOwnership(fixture.kinds, fixture.held, (ownership) => {
        updates.push(ownership);
        if (releaseOnUpdate) {
          releaseOnUpdate = false;
          released = true;
          releaseFirst();
        }
      });
      try {
        fixture.held.set(holdingWith(first, fixture.workspace, server));
        await vi.waitFor(() => expect(serverNames(updates.at(-1))).toEqual(["Radius"]));

        releaseOnUpdate = true;
        fixture.held.set(holdingWithout(second));
        await vi.waitFor(() => expect(serverNames(updates.at(-1))).toEqual([]));
        expect(released).toBe(true);
      } finally {
        stop();
      }
    });
  });

  it("re-attaches transiently closed watchables on value change or live refresh without spinning or re-watching ended refs", async () => {
    const kinds = makeManualWatchable<Readonly<Record<string, unknown>>>({ "pi.mcp.server": {} });
    const held = makeManualWatchable<Holding | null | undefined>(undefined);
    const updates: Ownership[] = [];

    const stop = followOwnership(kinds.watchable, held.watchable, (value) => {
      updates.push(value);
    });
    try {
      await vi.waitFor(() => expect(kinds.watchCalls()).toBe(1));
      expect(updates.at(-1)?.active).toBe(true);

      // Transient close without value change must not spin-loop.
      kinds.closeCurrent();
      await delay(25);
      expect(kinds.watchCalls()).toBe(1);

      // Live refresh from another watchable re-attaches kinds.
      held.setValue(null, true);
      await vi.waitFor(() => expect(kinds.watchCalls()).toBe(2));

      kinds.setValue({}, true);
      await vi.waitFor(() => expect(updates.at(-1)?.active).toBe(false));

      // Transient close with value change re-attaches immediately.
      const before = kinds.watchCalls();
      kinds.setValue({ "pi.mcp.server": {} }, false);
      kinds.closeCurrent();
      await vi.waitFor(() => expect(kinds.watchCalls()).toBeGreaterThan(before));
      expect(updates.at(-1)?.active).toBe(true);

      // Permanently-ended ref state is never watched.
      const endedRefState = makeManualWatchable<RefState>(makeEndedRefState());
      const livePairState = makeManualWatchable<RefState>({ kind: "live" });
      const endedThing: HeldThing = {
        thing: ids.thing("ended-srv", McpServerKind),
        workspace: ids.workspace("ws"),
        depth: 0,
        kind: McpServerKind.name,
        implements: NO_KIND,
        ref: asHeldRef({
          state: endedRefState.watchable,
          granted: new Set(["use"]),
        }),
        granted: new Set(["use"]),
      };
      const holding: Holding = {
        here: asHoldingHere({ state: livePairState.watchable }),
        agent: asHoldingAgent({ state: livePairState.watchable }),
        things: new Map([[McpServerKind.name, [endedThing]]]),
      };
      held.setValue(holding, true);
      await delay(25);
      expect(endedRefState.watchCalls()).toBe(0);
    } finally {
      stop();
    }
  });
});
