import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  defineFacet,
  memoryLinkPair,
  NO_TIME,
  type Reference,
} from "@earendil-works/pi-roam/v1";
import { PublicAddresses } from "@earendil-works/pi-roam/v1/server";
import {
  type OAuthReturnHandler,
  OAuthReturnReceiver,
} from "@earendil-works/pi-roam/v1/server/auth";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { builtInPlugin, ids, pluginFacet, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import {
  McpAdapterActions,
  McpAdapterStatus,
  type AdapterStatus,
  type StatusSnapshot,
} from "../../roam/status-contract.ts";
import { OAuthRecoveryHttp } from "../fixtures/oauth-recovery-http.ts";

export const session = ids.session("session");

export async function withInstalledWebPlugin(
  exercise: (fixture: { readonly directory: string; readonly pluginDir: string }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mcp-roam-web-"));
  const pkg = join(directory, "package");
  const pluginDir = join(pkg, "roam");
  try {
    await cp("roam", pluginDir, { recursive: true });
    await cp("package.json", join(pkg, "package.json"));
    await symlink(resolve("dist"), join(pkg, "dist"), "dir");
    await exercise({ directory, pluginDir });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function readyStatus(status: AdapterStatus | null): StatusSnapshot {
  assert(status?.kind === "ready");
  return status;
}

export function oauthServer(wire: OAuthRecoveryHttp): ServerEntry {
  return {
    url: `${wire.origin}/mcp`,
    auth: "oauth",
    protocolVersion: "legacy",
    lifecycle: "lazy-keep-alive",
  };
}

export async function withStatus(
  entries: (wire: OAuthRecoveryHttp) => Record<string, ServerEntry>,
  exercise: (
    board: Pick<Reference<typeof McpAdapterStatus>, "status" | "signInLinks"> &
      Pick<
        Reference<typeof McpAdapterActions>,
        "refresh" | "startSignIn" | "reconnect" | "cancelSignIn"
      >,
    fixture: {
      readonly receiver: OAuthReturnHandler | undefined;
      readonly wire: OAuthRecoveryHttp;
      readonly configFile: string;
    },
  ) => Promise<void>,
  options?: {
    readonly machineEnv?: () => Promise<NodeExecutionEnv | undefined>;
    readonly callback?: "local";
  },
): Promise<void> {
  await withInstalledWebPlugin(async ({ directory, pluginDir }) => {
    const machineEnv = options?.machineEnv;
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
          stubs:
            options?.callback === "local"
              ? []
              : [
                  await pluginFacet(builtInPlugin("auth"), "server", context),
                  {
                    name: "origin",
                    facet: defineFacet((_host, self) =>
                      self.contribute(PublicAddresses, {
                        kind: "host",
                        origin: "https://pi.example",
                      }),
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
                    { receiver, wire, configFile },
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
  });
}
