import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  contribute,
  defineFacet,
  memoryLinkPair,
  type NativeWatchable,
  type Writable,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ids, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { messages } from "../../roam/messages.ts";
import {
  type AdapterStatus,
  McpAdapterActions,
  McpAdapterStatus,
} from "../../roam/status-contract.ts";

const session = ids.session("session");
const directory = await mkdtemp(join(tmpdir(), "mcp-roam-status-"));
const pkg = join(directory, "package");
const pluginDir = join(pkg, "roam");

function isOpenHarness(value: unknown): value is OpenHarness {
  return typeof value === "object" && value !== null;
}

beforeAll(async () => {
  await cp("roam", pluginDir, { recursive: true });
  await cp("package.json", join(pkg, "package.json"));
  await symlink(resolve("dist"), join(pkg, "dist"), "dir");
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

interface FixtureEnv {
  readonly id: string;
  readonly cwd: string;
  absolutePath: (path: string) => Promise<{ ok: true; value: string }>;
  readTextFile: (
    path: string,
  ) => Promise<
    { ok: true; value: string } | { ok: false; error: { code: string; message: string } }
  >;
}

function remoteEnv(files: Map<string, string>): FixtureEnv {
  return {
    id: "pi.ssh:fixture",
    cwd: "/srv/work",
    absolutePath: async (path: string) => ({
      ok: true as const,
      value: path.replace(/^~(?=\/|$)/u, "/home/remote"),
    }),
    readTextFile: async (path: string) => {
      const value = files.get(path);
      return value !== undefined
        ? { ok: true as const, value }
        : { ok: false as const, error: { code: "not_found", message: "not found" } };
    },
  };
}

const adapterConfig = "/home/remote/.pi/agent/fitch-mcp-adapter/mcp.json";
const validConfig = JSON.stringify({
  mcpServers: { remote: { url: "https://mcp.example/mcp", lifecycle: "lazy" } },
});

async function withActiveSession(
  initial: FixtureEnv | undefined,
  exercise: (subject: {
    status: () => AdapterStatus | null;
    refresh: () => Promise<unknown>;
    setEnv: (env: FixtureEnv | undefined) => void;
    setFolder: (folder: string) => void;
    onEnvCall: (hook: (() => void) | undefined) => void;
    envCalls: () => number;
    errors: () => readonly { readonly kind: string }[];
  }) => Promise<void>,
): Promise<void> {
  let currentEnv = initial;
  let calls = 0;
  let envHook: (() => void) | undefined;
  const home = await mkdtemp(join(directory, "home-"));
  const agent = join(home, ".pi", "agent");
  await mkdir(agent, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const initialLocation: Location = {
    machine: ids.thing("device", Machine),
    folder: ids.folder("/srv/work"),
  };
  const initialLocations: Readonly<Record<string, Location>> = {
    [ids.conversation("main")]: initialLocation,
  };
  let locations: Writable<Readonly<Record<string, Location>>> | undefined;
  const open: {
    locations: NativeWatchable<Readonly<Record<string, Location>>>;
    env: () => Promise<FixtureEnv | undefined>;
  } = {
    locations: constant(initialLocations),
    env: async () => {
      calls++;
      const hook = envHook;
      if (hook !== undefined) {
        envHook = undefined;
        hook();
        await new Promise<void>((done) => {
          setTimeout(done, 0);
        });
      }
      return currentEnv;
    },
  };
  const harnessStub = {
    name: "test-harness",
    facet: defineFacet((host) => {
      host.serve(SessionHarness, { compose: () => (isOpenHarness(open) ? open : undefined) });
      contribute(host, "test-harness.locations", (self) => {
        locations = self.writable(initialLocations);
        open.locations = locations;
      });
    }),
  };
  const server = await testPlugin(pluginDir, { kind: "server" }, context);
  const worker = await testPlugin(
    pluginDir,
    { kind: "worker", session, stubs: [harnessStub] },
    context,
  );
  try {
    const [up, down] = memoryLinkPair();
    worker.host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
    server.host.connect(down, { principal: { kind: "worker", session }, trusted: true }, context);
    await server.root(
      async (root) => {
        const board = await root.get(McpAdapterStatus, { session });
        const refresh = async (): Promise<unknown> =>
          worker.root(
            async (caller) =>
              (await caller.get(McpAdapterActions, { session })).refresh({}, context),
            context,
            { principal: { kind: "server" } },
          );
        await exercise({
          status: () => board.status.value,
          refresh,
          setEnv: (env) => {
            currentEnv = env;
          },
          setFolder: (folder) => {
            assert(locations);
            locations.set({
              [ids.conversation("main")]: {
                machine: initialLocation.machine,
                folder: ids.folder(folder),
              },
            });
          },
          onEnvCall: (hook) => {
            envHook = hook;
          },
          envCalls: () => calls,
          errors: () => worker.errors,
        });
      },
      context,
      { principal: { kind: "server" } },
    );
  } finally {
    await worker.close(context);
    await server.close(context);
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

function unexpectedErrors(errors: readonly { readonly kind: string }[]): readonly unknown[] {
  return errors.filter(({ kind }) => kind !== "registry_undeclared");
}

describe("active Roam session status after startup failure", () => {
  it("reports unavailable and recovers on refresh when the target machine returns", async () => {
    await withActiveSession(undefined, async ({ status, refresh, setEnv, envCalls, errors }) => {
      await vi.waitFor(() => {
        assert(envCalls() > 0);
        expect(status()).toEqual({ kind: "unavailable" });
      });
      setEnv(remoteEnv(new Map([[adapterConfig, validConfig]])));
      await expect(refresh()).resolves.toBeNull();
      await vi.waitFor(() => {
        expect(status()).toMatchObject({
          kind: "ready",
          servers: [expect.objectContaining({ name: "remote" })],
        });
      });
      expect(unexpectedErrors(errors())).toEqual([]);
    });
  });

  it("reports failed without exposing diagnostics, fails retry safely, and recovers after a fix", async () => {
    const secret = "worker-secret-token";
    const failing: FixtureEnv = {
      ...remoteEnv(new Map()),
      readTextFile: async (path: string) => {
        if (path === adapterConfig) {
          return {
            ok: false as const,
            error: {
              code: "permission_denied",
              message: `cannot read ${secret} \u001b]52;c;clipboard-secret\u0007`,
            },
          };
        }
        return { ok: false as const, error: { code: "not_found", message: "not found" } };
      },
    };
    await withActiveSession(failing, async ({ status, refresh, setEnv, errors }) => {
      await vi.waitFor(() => expect(status()).toEqual({ kind: "failed" }));
      expect(JSON.stringify(status())).not.toContain(secret);
      expect(JSON.stringify(status())).not.toContain("clipboard-secret");
      await expect(refresh()).rejects.toThrow(/didn’t start/u);
      expect(JSON.stringify(status())).not.toContain(secret);
      await vi.waitFor(() => expect(status()).toEqual({ kind: "failed" }));
      setEnv(remoteEnv(new Map([[adapterConfig, validConfig]])));
      await expect(refresh()).resolves.toBeNull();
      await vi.waitFor(() => expect(status()).toMatchObject({ kind: "ready" }));
      expect(JSON.stringify(status())).not.toContain(secret);
      expect(unexpectedErrors(errors())).toEqual([]);
    });
  });

  it("refresh waits for a superseding reconcile and reports the latest result", async () => {
    const env = remoteEnv(new Map([[adapterConfig, validConfig]]));
    const failing: FixtureEnv = {
      ...env,
      readTextFile: async () => ({
        ok: false as const,
        error: { code: "permission_denied", message: "cannot read config" },
      }),
    };
    await withActiveSession(
      env,
      async ({ status, refresh, setEnv, setFolder, onEnvCall, envCalls }) => {
        await vi.waitFor(() => expect(status()).toMatchObject({ kind: "ready" }));
        onEnvCall(() => {
          setFolder("/srv/other");
          setEnv(failing);
        });
        await expect(refresh()).rejects.toThrow(/didn’t start/u);
        expect(envCalls()).toBeGreaterThanOrEqual(3);
        expect(status()).toEqual({ kind: "failed" });
        setEnv(env);
        await expect(refresh()).resolves.toBeNull();
        expect(status()).toMatchObject({ kind: "ready" });
      },
    );
  });

  it("keeps ready servers visible and reports a refresh error after a malformed edit", async () => {
    const files = new Map([[adapterConfig, validConfig]]);
    const env = remoteEnv(files);
    await withActiveSession(env, async ({ status, refresh, errors }) => {
      await vi.waitFor(() => {
        expect(status()).toMatchObject({
          kind: "ready",
          servers: [expect.objectContaining({ name: "remote" })],
        });
      });
      const ready = status();
      assert(ready !== null && ready.kind === "ready");
      files.set(adapterConfig, "{");
      const failure = await refresh().then(
        () => undefined,
        (error: unknown) => error,
      );
      assert(failure instanceof Error);
      expect(failure.message).toContain(adapterConfig);
      expect(failure.message).toContain("JSON");
      expect(failure.message).not.toBe(messages("refreshFailed"));
      expect(failure.message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
      expect(status()).toMatchObject({ kind: "ready", servers: ready.servers });
      files.set(adapterConfig, validConfig);
      await expect(refresh()).resolves.toBeNull();
      await vi.waitFor(() => {
        expect(status()).toMatchObject({ kind: "ready", servers: ready.servers });
      });
      expect(unexpectedErrors(errors())).toEqual([]);
    });
  });
});
