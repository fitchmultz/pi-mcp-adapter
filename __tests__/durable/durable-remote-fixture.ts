import { win32 } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { DurableExecutionEnv, DurableMcpAdapter } from "../../durable.ts";
import { isolateHome, trackAdapter } from "./durable-adapter-harness.ts";

export const machinePath = "/home/remote/.config/pi/mcp.json";
export const adapterPath = "/home/remote/.pi/agent/fitch-mcp-adapter/mcp.json";
export const projectPath = "/srv/workspace/.mcp.json";

type Observe = (method: "joinPath" | "absolutePath" | "readTextFile", context: Context) => void;
type ReadError = { readonly code: string; readonly message: string };
type PathResult = { readonly ok: true; readonly value: string };
type ReadResult = PathResult | { readonly ok: false; readonly error: ReadError };

interface RemoteEnv extends DurableExecutionEnv {
  readonly joinPath: (parts: string[], context: Context) => Promise<PathResult>;
  readonly absolutePath: (target: string, context: Context) => Promise<PathResult>;
  readonly readTextFile: (path: string, context: Context) => Promise<ReadResult>;
}

interface RemoteFixture {
  readonly adapter: DurableMcpAdapter;
  readonly env: RemoteEnv;
  readonly files: Map<string, string>;
  readonly home: string;
  readonly agentDir: string;
  readonly sources: Map<string, string | undefined>;
  readonly direct: Set<string>;
}

export function makeRemoteEnv(
  files: ReadonlyMap<string, string | ReadError>,
  options?: {
    readonly id?: string;
    readonly cwd?: string;
    readonly home?: string;
    readonly observe?: Observe;
    readonly observeRead?: (path: string, context: Context) => Promise<void> | void;
    readonly observePath?: (path: string) => void;
    readonly windowsPaths?: boolean;
  },
): RemoteEnv {
  const home = options?.home ?? "/home/remote";
  const sep = options?.windowsPaths === true ? "\\" : "/";
  return {
    id: options?.id ?? "ssh:remote-box",
    cwd: options?.cwd ?? "/srv/workspace",
    joinPath: (parts, context): Promise<PathResult> => {
      options?.observe?.("joinPath", context);
      const value = options?.windowsPaths === true ? win32.join(...parts) : parts.join("/");
      options?.observePath?.(value);
      return Promise.resolve({ ok: true, value });
    },
    absolutePath: (target, context): Promise<PathResult> => {
      options?.observe?.("absolutePath", context);
      let value = target;
      if (target === "~") {
        value = home;
      } else if (target.startsWith("~/")) {
        value = `${home.replace(/[\\/]+$/u, "")}${sep}${target.slice(2).replaceAll("/", sep)}`;
      }
      options?.observePath?.(value);
      return Promise.resolve({ ok: true, value });
    },
    readTextFile: async (path, context): Promise<ReadResult> => {
      options?.observe?.("readTextFile", context);
      await options?.observeRead?.(path, context);
      context.abortSignal?.throwIfAborted();
      const entry = files.get(path);
      if (entry === undefined) {
        return { ok: false, error: { code: "not_found", message: `missing ${path}` } };
      }
      return typeof entry === "string" ? { ok: true, value: entry } : { ok: false, error: entry };
    },
  };
}

export async function remoteAdapter(observe?: Observe): Promise<RemoteFixture> {
  const { home, agentDir } = await isolateHome();
  const files = new Map([
    [
      machinePath,
      JSON.stringify({ mcpServers: { machine: { command: "node", lifecycle: "lazy" } } }),
    ],
    [
      projectPath,
      JSON.stringify({ mcpServers: { project: { command: "node", lifecycle: "lazy" } } }),
    ],
  ]);
  const env = makeRemoteEnv(files, observe === undefined ? undefined : { observe });
  const sources = new Map<string, string | undefined>();
  const direct = new Set<string>();
  const adapter = trackAdapter({
    env,
    shouldManageServer: (name, definition, source) => {
      sources.set(name, source);
      if (definition.directTools === true) {
        direct.add(name);
      }
      return true;
    },
  });
  return { adapter, env, files, home, agentDir, sources, direct };
}
