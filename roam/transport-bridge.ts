import { addAbortListener } from "node:events";
import { type Context, withAbortSignal, withCancel } from "@earendil-works/pi-roam/v1";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type {
  MachineFetcher,
  MachineProcess,
  MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ReadBuffer, serializeMessage, Transport } from "@modelcontextprotocol/client";
import type { DurableExecutionEnv, DurableStdioTransportInput } from "../durable-types.ts";

// Only environments issued by this harness authorize work on the machine.
type Environment = (context: Context, cwd?: string) => Promise<ExecutionEnv>;
export interface Framing {
  readonly ReadBuffer: typeof ReadBuffer;
  readonly serializeMessage: typeof serializeMessage;
}

interface MachineTarget {
  readonly cwd: string;
  readonly env: DurableExecutionEnv | undefined;
}

interface ResolvedLocation {
  readonly at: Location;
  readonly env: ExecutionEnv;
}

// A placed folder may be a symlink while the environment reports its canonical cwd.
async function locate(
  open: Pick<OpenHarness, "env" | "locations">,
  target: MachineTarget,
  context: Context,
): Promise<ResolvedLocation | undefined> {
  const candidates: ResolvedLocation[] = [];
  for (const at of Object.values(open.locations.value)) {
    const env = await open.env(at, context);
    if (!env) {
      continue;
    }
    if (env === target.env) {
      return { at, env };
    }
    if (!target.env || env.id === target.env.id) {
      candidates.push({ at, env });
    }
  }
  const matching = candidates.find(
    ({ at, env }) => env.cwd === target.cwd || at.folder === target.cwd,
  );
  return matching ?? (target.env && candidates.length === 1 ? candidates[0] : undefined);
}

export async function machineEnvironment(
  open: Pick<OpenHarness, "env" | "locations">,
  target: MachineTarget,
  context: Context,
  cwd?: string,
): Promise<ExecutionEnv> {
  const selected = await locate(open, target, context);
  if (!selected) {
    throw new Error("The conversation's MCP machine is unavailable");
  }
  const { env, at } = selected;
  if (cwd === undefined || cwd === env.cwd || cwd === at.folder) {
    return env;
  }
  const path = await env.absolutePath(cwd, context);
  if (!path.ok) {
    throw path.error;
  }
  const there = await open.env({ machine: at.machine, folder: path.value }, context);
  if (!there) {
    throw new Error("The MCP server's working directory is unavailable");
  }
  return there;
}

export async function readMachineTextFile(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<string | undefined> {
  let file = path;
  if (path.startsWith("~")) {
    const absolute = await env.absolutePath(path, context);
    if (!absolute.ok) {
      throw absolute.error;
    }
    file = absolute.value;
  }
  const result = await env.readTextFile(file, context);
  if (result.ok) {
    return result.value;
  }
  if (result.error.code === "not_found") {
    return;
  }
  throw result.error;
}

export function createMachineFetch(
  fetcher: MachineFetcher | (() => MachineFetcher),
  environment: Environment,
  lifetime: Context,
): typeof globalThis.fetch {
  const resolveFetcher = (): MachineFetcher =>
    typeof fetcher === "function" ? fetcher() : fetcher;
  return async (input, init) => {
    let signal: AbortSignal | undefined;
    if (init !== undefined && init.signal !== undefined) {
      signal = init.signal ?? undefined;
    } else if (input instanceof Request) {
      signal = input.signal;
    }
    const context = signal ? withAbortSignal(signal, lifetime) : lifetime;
    context.abortSignal?.throwIfAborted();
    const env = await environment(context);
    context.abortSignal?.throwIfAborted();
    const forwardedInit =
      context.abortSignal === undefined ? init : { ...init, signal: context.abortSignal };
    return resolveFetcher().fetch(env, context)(input, forwardedInit);
  };
}

function isAborted(ctx: Context): boolean {
  return ctx.abortSignal?.aborted === true;
}

export function createMachineStdioTransport(
  starter: MachineProcessStarter | (() => MachineProcessStarter),
  environment: Environment,
  sdk: Framing,
  lifetime: Context,
): (input: DurableStdioTransportInput) => Transport {
  const resolveStarter = (): MachineProcessStarter =>
    typeof starter === "function" ? starter() : starter;
  return ({ command, args, cwd, envOverrides, signal, onStderr }) => {
    const parent = signal ? withAbortSignal(signal, lifetime) : lifetime;
    const { context, cancel } = withCancel(parent);
    const reader = new sdk.ReadBuffer();
    const stderr = new TextDecoder();
    let pipe: MachineProcess | undefined;
    let opening: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    let abort: Disposable | undefined;
    let closed = false;

    function onStdout(bytes: Uint8Array): void {
      if (isAborted(context)) {
        return;
      }
      try {
        reader.append(Buffer.from(bytes));
        for (let message = reader.readMessage(); message !== null; message = reader.readMessage()) {
          if (closing || isAborted(context)) {
            break;
          }
          transport.onmessage?.(message);
        }
      } catch (error) {
        failed(error);
      }
    }
    function failed(error: unknown): void {
      try {
        if (!closing) {
          transport.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
      } finally {
        stop();
      }
    }
    function stop(): void {
      transport.close().catch((error: unknown) => {
        transport.onerror?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
    async function open(): Promise<void> {
      const location = await environment(context, cwd);
      context.abortSignal?.throwIfAborted();
      pipe = await resolveStarter().start(
        location,
        {
          argv: [command, ...args],
          ...(envOverrides && Object.keys(envOverrides).length > 0 ? { env: envOverrides } : {}),
          onStdout,
          onStderr: (bytes) => {
            if (!closed) {
              onStderr?.(stderr.decode(bytes, { stream: true }));
            }
          },
        },
        context,
      );
      pipe.exited
        .then(stop)
        .catch(failed)
        .catch(() => undefined);
      context.abortSignal?.throwIfAborted();
    }
    async function close(): Promise<void> {
      abort?.[Symbol.dispose]();
      cancel();
      await Promise.allSettled(opening ? [opening] : []);
      if (pipe) {
        pipe.close();
        await Promise.allSettled([pipe.exited]);
      }
      closed = true;
      const tail = stderr.decode();
      if (tail !== "") {
        onStderr?.(tail);
      }
      reader.clear();
      transport.onclose?.();
    }
    const transport: Transport = {
      start: async () => {
        if (opening || closing) {
          throw new Error("MCP machine transport already started or closed");
        }
        signal?.throwIfAborted();
        lifetime.abortSignal?.throwIfAborted();
        if (parent.abortSignal) {
          abort = addAbortListener(parent.abortSignal, stop);
        }
        opening = open();
        try {
          await opening;
        } catch (error) {
          await transport.close();
          throw error;
        }
      },
      send: async (message) => {
        signal?.throwIfAborted();
        context.abortSignal?.throwIfAborted();
        if (!pipe || closing) {
          throw new Error("MCP machine transport is not connected");
        }
        pipe.write(sdk.serializeMessage(message));
      },
      close: () => {
        closing ??= Promise.resolve().then(close);
        return closing;
      },
    };
    return transport;
  };
}
