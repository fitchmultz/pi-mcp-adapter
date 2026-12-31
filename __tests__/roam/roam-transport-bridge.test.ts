import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { builtInPlugin, ids, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { chord, NodeExecutionEnv, withChordHost } from "@earendil-works/pi-roam/v1/worker";
import type {
  MachineFetcher,
  MachineProcess,
  MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { type JSONRPCMessage, ReadBuffer, serializeMessage } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createDurableMcpAdapter } from "../../durable.ts";
import {
  createMachineFetch,
  createMachineStdioTransport,
  machineEnvironment,
  readMachineTextFile,
} from "../../roam/transport-bridge.ts";
import {
  asMachineProcess,
  createRoamCoreTempRoot,
  makeFakeExecutionEnv,
  makeStdioInput,
} from "./roam-core-harness.ts";

const session = ids.session("transport-bridge");
const directory = await createRoamCoreTempRoot();

function startProcess(
  cwd: string,
  options: Parameters<MachineProcessStarter["start"]>[1],
): MachineProcess {
  const child = spawn(process.execPath, options.argv.slice(1), {
    cwd,
    env: { MESSAGE: "machine", ...options.env },
  });
  child.stdout.on("data", options.onStdout);
  child.stderr.on("data", (data: Buffer) => options.onStderr?.(data));
  return {
    write: (data) => child.stdin.write(data),
    closeStdin: () => child.stdin.end(),
    close: () => child.kill(),
    exited: once(child, "close").then(() => child.exitCode ?? 1),
  };
}

describe("roam transport bridge", () => {
  const env = new NodeExecutionEnv({ cwd: directory });
  const principal = { kind: "worker", session } as const;
  let lifetime: ReturnType<typeof withChordHost>;

  beforeAll(async () => {
    const worker = await testPlugin(builtInPlugin("ssh"), principal, context);
    lifetime = withChordHost(worker.host, context);
    return () => worker.close(context);
  });

  it.each([
    ["~", "/home/remote-dev"],
    ["~/project", "/home/remote-dev/project"],
  ])(
    "resolves stdio cwd %s on the conversation machine before starting its server",
    async (cwd, expected) => {
      class RemoteEnv extends NodeExecutionEnv {
        override readonly id = "ssh:remote-dev";
        override async absolutePath(path: string) {
          return { ok: true as const, value: path.replace(/^~(?=\/|$)/u, "/home/remote-dev") };
        }
      }
      const remote = new RemoteEnv({ cwd: "/srv/workspace" });
      const location = { machine: ids.thing("device", Machine), folder: ids.folder(remote.cwd) };
      const open = {
        locations: constant({ [ids.conversation("remote")]: location }),
        env: async ({ folder }: { folder: string }) =>
          folder === remote.cwd ? remote : new RemoteEnv({ cwd: folder }),
      };
      const starts: string[] = [];
      const starter: MachineProcessStarter = {
        start: async (target, options, ctx) => {
          expect(await chord(async (root) => root.principal, ctx)).toEqual(principal);
          starts.push(target.cwd);
          return startProcess(directory, options);
        },
      };
      const adapter = createDurableMcpAdapter({
        env: remote,
        metadataCache: false,
        config: {
          mcpServers: {
            remote: {
              command: process.execPath,
              args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
              lifecycle: "eager",
              cwd,
            },
          },
        },
        resolveTransportHooks: (target) => ({
          createStdioTransport: createMachineStdioTransport(
            starter,
            (ctx, launchCwd) => machineEnvironment(open, target, ctx, launchCwd),
            { ReadBuffer, serializeMessage },
            lifetime,
          ),
        }),
      });
      try {
        await adapter.start(context);
        expect(starts).toEqual([expected]);
        expect(adapter.extension.tools?.map(({ name }) => name)).toContain("mcp__remote__noop");
      } finally {
        await adapter.close();
      }
    },
  );

  it("matches a symlinked location by environment before comparing canonical working directories", async () => {
    const targetDir = await mkdtemp(join(directory, "symlink-target-"));
    await mkdir(join(targetDir, "roam"), { recursive: true });
    await writeFile(
      join(targetDir, "roam", "plugin.json"),
      JSON.stringify({ name: "fitchmultz.mcpadapter" }),
    );
    const link = join(directory, "linked");
    await symlink(targetDir, link, "dir");
    const canonical = new NodeExecutionEnv({ cwd: await realpath(link) });
    const device = ids.thing("device", Machine);
    const open = {
      locations: constant({
        [ids.conversation("1")]: { machine: device, folder: ids.folder(directory) },
        [ids.conversation("2")]: { machine: device, folder: ids.folder(link) },
      }),
      env: async ({ folder }: { folder: string }) => (folder === link ? canonical : env),
    };
    const target = { cwd: canonical.cwd, env: { id: canonical.id, cwd: canonical.cwd } };
    const selected = await machineEnvironment(open, target, context);
    expect(selected).toBe(canonical);
    expect(await readMachineTextFile(selected, "roam/plugin.json", context)).toContain(
      "fitchmultz.mcpadapter",
    );
    expect(await readMachineTextFile(selected, "missing.json", context)).toBeUndefined();
    await expect(
      machineEnvironment(open, { cwd: directory, env: canonical }, context),
    ).resolves.toBe(canonical);
    await expect(
      machineEnvironment(open, { ...target, env: { ...target.env, id: "elsewhere" } }, context),
    ).rejects.toThrow("machine is unavailable");
  });

  it("sends the request through the harness environment with its headers and body", async () => {
    const fetch = createMachineFetch(
      {
        fetch: (target, ctx) => async (input, init) => {
          expect(await chord(async (root) => root.principal, ctx)).toEqual(principal);
          expect(target).toBe(env);
          const request = new Request(input, init);
          expect(request.headers.get("account")).toBe("work");
          return new Response(await request.text());
        },
      },
      async () => env,
      lifetime,
    );
    const response = await fetch("https://mcp.example", {
      method: "POST",
      headers: { account: "work" },
      body: "ping",
    });
    expect(await response.text()).toBe("ping");
  });

  it("honors init signal: null without inheriting aborted Request.signal and cancels on lifetime abort", async () => {
    const fakeEnv = makeFakeExecutionEnv("env-fetch", "/work");
    const forwardedSignals: (AbortSignal | null | undefined)[] = [];
    const fetcher: MachineFetcher = {
      fetch: () => async (_input, init) => {
        forwardedSignals.push(init?.signal);
        return new Response("ok");
      },
    };

    const fetchNoLifetime = createMachineFetch(fetcher, async () => fakeEnv, context);
    const abortedRequest = new Request("https://example.test", {
      signal: AbortSignal.abort(new Error("request aborted")),
    });
    const res = await fetchNoLifetime(abortedRequest, { signal: null });
    expect(await res.text()).toBe("ok");
    expect(forwardedSignals.at(-1)).toBeNull();

    const lifetimeAbort = new AbortController();
    const lifetimeCtx = withAbortSignal(lifetimeAbort.signal, context);
    let inFlightRejected = false;
    const hangingFetcher: MachineFetcher = {
      fetch: () => async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          forwardedSignals.push(init?.signal);
          init?.signal?.addEventListener("abort", () => {
            inFlightRejected = true;
            const reason: unknown = init.signal?.reason;
            reject(reason instanceof Error ? reason : new Error("aborted"));
          });
        }),
    };
    const fetchWithLifetime = createMachineFetch(hangingFetcher, async () => fakeEnv, lifetimeCtx);
    const pending = fetchWithLifetime("https://example.test/sse");
    await vi.waitFor(() => expect(forwardedSignals.length).toBe(2));
    lifetimeAbort.abort(new Error("worker closed"));
    await expect(pending).rejects.toThrow("worker closed");
    expect(inFlightRejected).toBe(true);
  });

  it.each([undefined, {}, { MESSAGE: "configured" }])(
    "sends only configured machine overrides (%j), frames real pipes, and drains on cancellation",
    async (envOverrides) => {
      const starter: MachineProcessStarter = {
        start: async (target, options) => {
          expect(target).toBe(env);
          expect(Object.hasOwn(options, "env")).toBe(envOverrides?.MESSAGE !== undefined);
          expect(options.env).toEqual(
            envOverrides?.MESSAGE === undefined ? undefined : { MESSAGE: "configured" },
          );
          return startProcess(target.cwd, options);
        },
      };
      const abort = new AbortController();
      const closed = vi.fn<() => void>();
      const errors = vi.fn<(error: Error) => void>();
      const stderr: string[] = [];
      const message = Promise.withResolvers<JSONRPCMessage>();
      const transport = createMachineStdioTransport(
        starter,
        async (_ctx, cwd) => {
          expect(cwd).toBe(directory);
          return env;
        },
        { ReadBuffer, serializeMessage },
        lifetime,
      )({
        command: process.execPath,
        args: [
          "-e",
          "process.stderr.write(process.env.MESSAGE);process.stdin.pipe(process.stdout)",
        ],
        cwd: directory,
        serverName: "test",
        env: { PATH: "/worker/bin", HOME: "/worker", WORKER_ONLY: "private", ...envOverrides },
        ...(envOverrides ? { envOverrides } : {}),
        definition: {},
        onStderr: (chunk) => stderr.push(chunk),
        signal: abort.signal,
      });
      Object.assign(transport, { onmessage: message.resolve, onclose: closed, onerror: errors });
      try {
        await transport.start();
        const request: JSONRPCMessage = { jsonrpc: "2.0", id: 7, method: "ping" };
        await transport.send(request);
        await expect(message.promise).resolves.toEqual(request);
        await vi.waitFor(() => expect(stderr.join("")).toBe(envOverrides?.MESSAGE ?? "machine"));
        abort.abort();
        await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
      } finally {
        await transport.close();
      }
      expect(closed).toHaveBeenCalledOnce();
      expect(errors).not.toHaveBeenCalled();
    },
  );

  it("rejects stdio start on pre-aborted lifetime and closes live pipe on lifetime abort", async () => {
    const fakeEnv = makeFakeExecutionEnv("env-stdio", "/work");
    const framing = { ReadBuffer, serializeMessage };

    let startCalls = 0;
    const starter: MachineProcessStarter = {
      start: async () => {
        startCalls += 1;
        const exited = Promise.withResolvers<undefined>();
        return asMachineProcess({
          write: () => undefined,
          close: () => exited.resolve(undefined),
          exited: exited.promise.then(() => undefined),
        });
      },
    };
    const preAborted = new AbortController();
    preAborted.abort(new Error("already gone"));
    const makePreAborted = createMachineStdioTransport(
      starter,
      async () => fakeEnv,
      framing,
      withAbortSignal(preAborted.signal, context),
    );
    await expect(makePreAborted(makeStdioInput()).start()).rejects.toThrow("already gone");
    expect(startCalls).toBe(0);

    const lifetimeAbort = new AbortController();
    const requestAbort = new AbortController();
    let pipeClosed = 0;
    const liveStarter: MachineProcessStarter = {
      start: async () => {
        const exited = Promise.withResolvers<undefined>();
        return asMachineProcess({
          write: () => undefined,
          close: () => {
            pipeClosed += 1;
            exited.resolve(undefined);
          },
          exited: exited.promise.then(() => undefined),
        });
      },
    };
    const makeLive = createMachineStdioTransport(
      liveStarter,
      async () => fakeEnv,
      framing,
      withAbortSignal(lifetimeAbort.signal, context),
    );
    const transport = makeLive(makeStdioInput({ signal: requestAbort.signal }));
    let oncloseCalls = 0;
    Object.assign(transport, {
      onclose: () => {
        oncloseCalls += 1;
      },
    });
    await transport.start();
    lifetimeAbort.abort(new Error("lifetime ended"));
    await vi.waitFor(() => expect(oncloseCalls).toBe(1));
    expect(pipeClosed).toBe(1);
  });

  it("closes stdio pipe even when onerror throws and ignores late stderr chunks after close", async () => {
    const fakeEnv = makeFakeExecutionEnv("env-err", "/work");
    const framing = { ReadBuffer, serializeMessage };
    let emitStderr: ((bytes: Uint8Array) => void) | undefined;
    let pipeClosed = 0;
    const exited = Promise.withResolvers<undefined>();
    const starter: MachineProcessStarter = {
      start: async (_env, spec) => {
        emitStderr = spec.onStderr;
        return asMachineProcess({
          write: () => undefined,
          close: () => {
            pipeClosed += 1;
          },
          exited: exited.promise.then(() => undefined),
        });
      },
    };
    const stderrChunks: string[] = [];
    const transport = createMachineStdioTransport(
      starter,
      async () => fakeEnv,
      framing,
      context,
    )(makeStdioInput({ onStderr: (chunk) => stderrChunks.push(chunk) }));

    let oncloseCalls = 0;
    Object.assign(transport, {
      onerror: () => {
        throw new Error("throwing onerror handler");
      },
      onclose: () => {
        oncloseCalls += 1;
      },
    });

    await transport.start();
    emitStderr?.(new TextEncoder().encode("before-close"));

    exited.reject(new Error("process crashed"));
    await vi.waitFor(() => expect(oncloseCalls).toBe(1));
    expect(pipeClosed).toBe(1);

    emitStderr?.(new TextEncoder().encode("after-close-must-not-appear"));
    expect(stderrChunks).toEqual(["before-close"]);
  });
});
