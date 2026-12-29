import {
  arr,
  bool,
  int,
  lit,
  map,
  method,
  nul,
  obj,
  opt,
  Server,
  Session,
  SessionId,
  type Static,
  str,
  union,
} from "@earendil-works/pi-roam/v1";
import { mcpAdapterPlugin } from "./plugin.ts";

const server = obj({
  name: str(),
  status: union([
    lit("connected"),
    lit("connecting"),
    lit("cached"),
    lit("not-connected"),
    lit("needs-auth"),
    lit("failed"),
    lit("disabled"),
  ]),
  toolCount: int({ min: 0 }),
  resourceCount: int({ min: 0 }),
  description: opt(str()),
  error: opt(str()),
  supportsAuth: bool(),
  signingIn: opt(bool()),
  managedBy: lit("adapter"),
  source: opt(union([lit("settings"), lit("file")])),
});

export const StatusSnapshot = obj({
  kind: lit("ready"),
  servers: arr(server),
  totalTools: int({ min: 0 }),
  connectedCount: int({ min: 0 }),
  updatedAt: int({ min: 0 }),
});
export type StatusSnapshot = Static<typeof StatusSnapshot>;
export type ServerSnapshot = StatusSnapshot["servers"][number];

export const AdapterStatus = union([
  obj({ kind: lit("starting") }),
  obj({ kind: lit("unavailable") }),
  obj({ kind: lit("failed") }),
  StatusSnapshot,
]);
export type AdapterStatus = Static<typeof AdapterStatus>;

// Published together, but a session reader never receives the manager's sign-in links.
export const reportFields = { status: AdapterStatus, signInLinks: map(str()) };
export const statusFields = { status: union([AdapterStatus, nul()]), signInLinks: map(str()) };

const target = obj({ serverName: str({ min: 1 }) });
const actions = {
  reconnect: method(target),
  refresh: method(obj({})),
  startSignIn: method(target, obj({ authorizationUrl: str() })),
  cancelSignIn: method(target),
};

// Reading a session's report never starts its worker. Only an explicit action reaches it.
export const McpAdapterStatus = mcpAdapterPlugin.remote("status", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: statusFields,
  methods: actions,
  ticks: {
    manage: { gives: ["reconnect", "refresh", "startSignIn", "cancelSignIn", "signInLinks"] },
  },
});

export const McpAdapterReport = mcpAdapterPlugin.remote("report", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { missing: bool() },
  methods: { report: method(obj(reportFields)) },
});

export const McpAdapterActions = mcpAdapterPlugin.remote("actions", {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: actions,
});
