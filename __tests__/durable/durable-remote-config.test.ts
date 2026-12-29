import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT,
  type Context,
  createContextKey,
  traceIn,
  withAbortSignal,
  withContextValue,
  withTelemetry,
} from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import { resolveToolExposure } from "../../tool-names.ts";
import {
  createDurableMcpAdapter,
  type DurableContext,
  type DurableMcpAdapter,
  type DurableMcpAdapterOptions,
} from "../../durable.ts";

const activeAdapters: DurableMcpAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled(activeAdapters.splice(0).map((adapter) => adapter.close()));
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function createIsolatedHome(): Promise<{ home: string; agentDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "durable-remote-cfg-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  return { home, agentDir };
}

function makeRemoteEnv(
  files: ReadonlyMap<string, string | { readonly code: string; readonly message: string }>,
  observe?: (method: string, context: Context) => void,
) {
  return {
    id: "ssh:remote-box",
    cwd: "/srv/workspace",
    joinPath: (parts: string[], context: Context) => {
      observe?.("joinPath", context);
      return Promise.resolve({ ok: true, value: parts.join("/") });
    },
    absolutePath: (target: string, context: Context) => {
      observe?.("absolutePath", context);
      return Promise.resolve({
        ok: true,
        value: target.startsWith("~/") ? `/home/remote/${target.slice(2)}` : target,
      });
    },
    readTextFile: (path: string, context: Context) => {
      observe?.("readTextFile", context);
      context.abortSignal?.throwIfAborted();
      const entry = files.get(path);
      if (entry === undefined) {
        return Promise.resolve({
          ok: false,
          error: { code: "not_found", message: `missing ${path}` },
        });
      }
      if (typeof entry === "string") {
        return Promise.resolve({ ok: true, value: entry });
      }
      return Promise.resolve({ ok: false, error: entry });
    },
  };
}

function realFileReader(
  directoryMode: "undefined" | "EISDIR",
): NonNullable<DurableMcpAdapterOptions["readEnvTextFile"]> {
  return async ({ path }) => {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "ENOENT" || (code === "EISDIR" && directoryMode === "undefined")) {
        return;
      }
      throw error;
    }
  };
}

describe("remote durable configuration isolation and diagnostics", () => {
  const machinePath = "/home/remote/.config/pi/mcp.json";
  const adapterPath = "/home/remote/.pi/agent/fitch-mcp-adapter/mcp.json";
  const projectPath = "/srv/workspace/.mcp.json";
  const key = createContextKey<string>("workspace");

  async function remoteAdapter(observe?: Parameters<typeof makeRemoteEnv>[1]) {
    const { home, agentDir } = await createIsolatedHome();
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
    const env = makeRemoteEnv(files, observe);
    const sources = new Map<string, string | undefined>();
    const direct = new Set<string>();
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition, source) => {
        sources.set(name, source);
        if (definition.directTools === true) {
          direct.add(name);
        }
        return true;
      },
    });
    activeAdapters.push(adapter);
    return { adapter, env, files, home, agentDir, sources, direct };
  }

  async function writeWorkerConfig(agentDir: string, mcpServers: object, imports?: string[]) {
    const dir = join(agentDir, "fitch-mcp-adapter");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers, imports }));
  }

  it("loads the target adapter but not native machine config when native Pi is disabled", async () => {
    await createIsolatedHome();
    const server = { command: "node", lifecycle: "lazy" };
    const env = makeRemoteEnv(
      new Map([
        [machinePath, JSON.stringify({ mcpServers: { native: server } })],
        [adapterPath, JSON.stringify({ mcpServers: { target: server } })],
      ]),
    );
    const adapter = createDurableMcpAdapter({ env, includeNativePi: false, metadataCache: false });
    activeAdapters.push(adapter);
    await adapter.start();
    expect(adapter.status().servers.map(({ name }) => name)).toEqual(["target"]);
  });

  it("does not discover worker host configs through an excluded adapter layer", async () => {
    const { adapter, files, home, agentDir } = await remoteAdapter();
    const config = (hostConfigDiscovery: string) =>
      JSON.stringify({ mcpServers: {}, settings: { hostConfigDiscovery } });
    const dir = join(agentDir, "fitch-mcp-adapter");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "mcp.json"), config("on"));
    await mkdir(join(home, ".cursor"), { recursive: true });
    await writeFile(
      join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { worker: { command: "node", lifecycle: "lazy" } } }),
    );
    files.set(adapterPath, config("off"));
    await adapter.start();
    expect(adapter.serverInfo("worker")).toBeUndefined();
    files.delete(adapterPath);
    await adapter.reconcile({});
    expect(adapter.serverInfo("worker")).toBeDefined();
  });

  it("keeps global pins on machine transports without applying stale pins to project servers", async () => {
    const { adapter, files, direct } = await remoteAdapter();
    const override = { directTools: true };
    files.set(
      adapterPath,
      JSON.stringify({ mcpServers: { machine: override, project: override, orphan: override } }),
    );
    await adapter.start();
    expect(adapter.serverInfo("machine")).toBeDefined();
    expect(adapter.serverInfo("project")).toBeDefined();
    expect(adapter.serverInfo("orphan")).toBeUndefined();
    expect([...direct]).toEqual(["machine"]);
  });

  it("keeps remote project pins only while their transport exists", async () => {
    const { adapter, files, direct } = await remoteAdapter();
    const pin = { directTools: true };
    files.set(
      "/srv/workspace/.pi/fitch-mcp-adapter/mcp.json",
      JSON.stringify({ mcpServers: { project: pin, orphan: pin } }),
    );
    await adapter.start();
    expect([...direct]).toEqual(["project"]);
    expect(adapter.serverInfo("orphan")).toBeUndefined();
    files.delete(projectPath);
    await adapter.reconcile({});
    expect(adapter.serverInfo("project")).toBeUndefined();
  });

  it("replaces only the worker adapter layer, below projects, and falls back when removed", async () => {
    const { adapter, files, home, agentDir, sources } = await remoteAdapter();
    const worker = { url: "https://worker.example/mcp", lifecycle: "lazy" };
    const target = { url: "https://target.example/mcp", lifecycle: "lazy" };
    const project = { url: "https://project.example/mcp", lifecycle: "lazy" };
    await writeWorkerConfig(agentDir, { shared: worker, workerOnly: worker });
    const generic = join(home, ".config", "mcp");
    await mkdir(generic, { recursive: true });
    await writeFile(join(generic, "mcp.json"), JSON.stringify({ mcpServers: { generic: worker } }));
    files.set(adapterPath, JSON.stringify({ mcpServers: { shared: target, targetOnly: target } }));
    files.set(projectPath, JSON.stringify({ mcpServers: { shared: project } }));
    await adapter.start();
    expect(adapter.serverInfo("shared")?.authTarget).toBe(project.url);
    expect(adapter.serverInfo("generic")?.authTarget).toBe(worker.url);
    expect(adapter.serverInfo("targetOnly")?.authTarget).toBe(target.url);
    expect(sources.get("targetOnly")).toBe(adapterPath);
    expect(adapter.serverInfo("workerOnly")).toBeUndefined();
    files.delete(projectPath);
    await adapter.reconcile({});
    expect(adapter.serverInfo("shared")?.authTarget).toBe(target.url);
    files.delete(adapterPath);
    await adapter.reconcile({});
    expect(adapter.serverInfo("shared")?.authTarget).toBe(worker.url);
    expect(adapter.serverInfo("workerOnly")?.authTarget).toBe(worker.url);
    expect(adapter.serverInfo("targetOnly")).toBeUndefined();
  });

  it.each(["{", '{"mcpServers":[]}'])("rejects invalid target adapter text: %s", async (text) => {
    const { adapter, files } = await remoteAdapter();
    files.set(adapterPath, text);
    await expect(adapter.start()).rejects.toThrow(`Invalid MCP config in "${adapterPath}"`);
  });

  it("keeps local NodeExecutionEnv credentials on the worker even with Roam's reader", async () => {
    const { home, agentDir } = await createIsolatedHome();
    const worker = {
      url: "https://worker.example/mcp",
      lifecycle: "lazy",
      bearerToken: "!echo local",
    };
    await writeWorkerConfig(agentDir, { worker });
    const reads: string[] = [];
    const adapter = createDurableMcpAdapter({
      env: new NodeExecutionEnv({ cwd: home }),
      metadataCache: false,
      readEnvTextFile: ({ path }) => {
        reads.push(path);
        return Promise.resolve(undefined);
      },
    });
    activeAdapters.push(adapter);
    await adapter.start();
    expect(adapter.serverInfo("worker")?.authTarget).toBe(worker.url);
    expect(reads).toContain(join(home, ".config", "pi", "mcp.json"));
    expect(reads).not.toContain(join(agentDir, "fitch-mcp-adapter", "mcp.json"));
  });

  it("reads adapter imports only from the target, including TOML and missing imports", async () => {
    const { adapter, files, home, sources } = await remoteAdapter();
    const worker = { url: "https://worker.example/mcp", lifecycle: "lazy" };
    const target = { url: "https://target.example/mcp", lifecycle: "lazy" };
    const cursor = join(home, ".cursor");
    await mkdir(cursor, { recursive: true });
    await writeFile(join(cursor, "mcp.json"), JSON.stringify({ mcpServers: { worker } }));
    files.set(adapterPath, JSON.stringify({ imports: ["cursor", "codex"], mcpServers: {} }));
    const remoteCursor = "/home/remote/.cursor/mcp.json";
    files.set(remoteCursor, JSON.stringify({ mcpServers: { target } }));
    files.set(
      "/home/remote/.codex/config.toml",
      '[mcp_servers.codex]\ncommand = "node"\nlifecycle = "lazy"',
    );
    await adapter.start();
    expect(adapter.serverInfo("worker")).toBeUndefined();
    expect(adapter.serverInfo("target")?.authTarget).toBe(target.url);
    expect(sources.get("target")).toBe(adapterPath);
    expect(adapter.serverInfo("codex")).toBeDefined();
    files.delete(remoteCursor);
    await adapter.reconcile({});
    expect(adapter.serverInfo("target")).toBeUndefined();
    expect(adapter.serverInfo("worker")).toBeUndefined();
  });

  it.each(["direct", "imported"])(
    "checks target imports against %s worker-owned command secrets",
    async (source) => {
      const { adapter, files, home, agentDir } = await remoteAdapter();
      const shared = {
        url: "https://shared.example/mcp",
        lifecycle: "lazy",
        bearerToken: "!echo local",
      };
      const remoteCursor = "/home/remote/.cursor/mcp.json";
      const adapterConfig = JSON.stringify({ imports: ["cursor"], mcpServers: {} });
      if (source === "imported") {
        await writeWorkerConfig(agentDir, {}, ["cursor"]);
        await mkdir(join(home, ".cursor"), { recursive: true });
        await writeFile(
          join(home, ".cursor", "mcp.json"),
          JSON.stringify({ mcpServers: { shared } }),
        );
      } else {
        await writeWorkerConfig(agentDir, { shared });
      }
      files.set(adapterPath, adapterConfig);
      files.set(remoteCursor, JSON.stringify({ mcpServers: { shared } }));
      await adapter.start();
      expect(adapter.serverInfo("shared")?.authTarget).toBe(shared.url);
      files.set(
        remoteCursor,
        JSON.stringify({ mcpServers: { shared: { ...shared, bearerToken: "!echo remote" } } }),
      );
      await expect(adapter.reconcile({})).rejects.toThrow(
        `Remote MCP config "${adapterPath}" server "shared"`,
      );
    },
  );

  it("does not fall back on an unreadable target adapter file", async () => {
    await createIsolatedHome();
    const env = makeRemoteEnv(
      new Map([[adapterPath, { code: "permission_denied", message: "EACCES" }]]),
    );
    const adapter = createDurableMcpAdapter({ env, metadataCache: false });
    activeAdapters.push(adapter);
    await expect(adapter.start()).rejects.toThrow(
      `Failed to read remote MCP config "${adapterPath}": EACCES`,
    );
  });

  it("does not attach a synced credential override to a remote machine's URL", async () => {
    const { adapter, files, agentDir } = await remoteAdapter();
    const shared = { bearerToken: "!echo local" };
    await writeWorkerConfig(agentDir, { shared });
    files.set(adapterPath, JSON.stringify({ mcpServers: { shared } }));
    files.set(
      machinePath,
      JSON.stringify({
        mcpServers: { shared: { url: "https://remote.example/mcp", lifecycle: "lazy" } },
      }),
    );
    await expect(adapter.start()).rejects.toThrow(
      `Remote MCP config "${adapterPath}" server "shared"`,
    );
  });

  it("rejects a project header override that retains a synced worker command secret", async () => {
    const { adapter, files, agentDir } = await remoteAdapter();
    const shared = {
      url: "https://shared.example/mcp",
      lifecycle: "lazy",
      bearerToken: "!echo local",
    };
    await writeWorkerConfig(agentDir, { shared });
    files.set(adapterPath, JSON.stringify({ mcpServers: { shared } }));
    files.set(
      projectPath,
      JSON.stringify({ mcpServers: { shared: { headers: { "X-Project": "remote" } } } }),
    );
    await expect(adapter.start()).rejects.toThrow(
      `Remote MCP config "${adapterPath}" server "shared"`,
    );
  });

  it("uses worker-owned command secrets only for identical target adapter definitions", async () => {
    const { adapter, files, agentDir } = await remoteAdapter();
    const shared = {
      url: "https://shared.example/mcp",
      lifecycle: "lazy",
      bearerToken: "!echo local",
    };
    await writeWorkerConfig(agentDir, { shared });
    files.set(adapterPath, JSON.stringify({ mcpServers: { shared } }));
    await adapter.start();
    expect(adapter.serverInfo("shared")?.authTarget).toBe(shared.url);
    for (const override of [
      { bearerToken: "!echo remote" },
      { url: "https://different.example/mcp" },
    ]) {
      files.set(
        adapterPath,
        JSON.stringify({ mcpServers: { shared: { ...shared, ...override } } }),
      );
      await expect(adapter.reconcile({})).rejects.toThrow(
        `Remote MCP config "${adapterPath}" server "shared"`,
      );
    }
    files.set(adapterPath, JSON.stringify({ mcpServers: { shared } }));
    files.set(projectPath, JSON.stringify({ mcpServers: { shared } }));
    await expect(adapter.reconcile({})).rejects.toThrow(
      `Remote MCP config "${projectPath}" server "shared"`,
    );
  });

  it("loads both remote layers without a caller context and supplies Chord-compatible env calls", async () => {
    const calls = new Map<string, Context>();
    const { adapter } = await remoteAdapter((method, context) => calls.set(method, context));
    await adapter.start();
    expect([...calls.keys()].sort()).toEqual(["absolutePath", "joinPath", "readTextFile"]);
    for (const context of calls.values()) {
      expect(context.abortSignal?.aborted).toBe(false);
      expect(context.value(key)).toBeUndefined();
      await expect(
        traceIn({ name: "remote.read" }, (child) => child.telemetry, context),
      ).resolves.toBe(context.telemetry);
    }
    expect(
      adapter
        .status()
        .servers.map(({ name }) => name)
        .sort(),
    ).toEqual(["machine", "project"]);
  });

  it("resolves project cwds against the owning Git project root on the execution environment", async () => {
    const { home } = await createIsolatedHome();
    const workspace = await mkdtemp(join(tmpdir(), "durable-remote-nested-"));
    tempDirs.push(workspace);
    const repo = join(workspace, "repo");
    const nested = join(repo, "packages", "app", "src");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".pi", "fitch-mcp-adapter"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "node", cwd: "./scripts" },
          absolute: { command: "node", cwd: "/opt/tools" },
          home: { command: "node", cwd: "~/tools" },
          tildeBackslash: { command: "node", cwd: "~\\tools" },
          envRef: { command: "node", cwd: "${REMOTE_ROOT}/tools" },
          emptyCwd: { command: "node", cwd: "" },
          defaultCwd: { command: "node" },
        },
      }),
    );
    await writeFile(
      join(repo, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { native: { command: "node", cwd: "./native-tools" } } }),
    );
    await writeFile(
      join(repo, ".pi", "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({ mcpServers: { adapter: { command: "node", cwd: "./tools" } } }),
    );

    const cwds = new Map<string, string | undefined>();
    const adapter = createDurableMcpAdapter({
      env: new NodeExecutionEnv({ cwd: nested }),
      projectTrusted: true,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        cwds.set(name, definition.cwd);
        // Inspect the literal env reference before remote dynamic-secret checks reject it.
        return name !== "envRef";
      },
    });
    activeAdapters.push(adapter);
    await adapter.start();

    expect(cwds.get("shared")).toBe(join(repo, "scripts"));
    expect(cwds.get("native")).toBe(join(repo, "native-tools"));
    expect(cwds.get("adapter")).toBe(join(repo, "tools"));
    expect(cwds.get("absolute")).toBe("/opt/tools");
    expect(cwds.get("home")).toBe(join(home, "tools"));
    expect(cwds.get("tildeBackslash")).toBe(join(home, "tools"));
    expect(cwds.get("envRef")).toBe("${REMOTE_ROOT}/tools");
    expect(cwds.get("emptyCwd")).toBe("");
    expect(cwds.get("defaultCwd")).toBeUndefined();
  });

  it("loads remote servers with a plain Durable context and reloads changes without one", async () => {
    const { adapter, env, files } = await remoteAdapter();
    await adapter.start({ abortSignal: new AbortController().signal });
    expect(adapter.serverInfo("machine")).toBeDefined();
    expect(adapter.serverInfo("project")).toBeDefined();
    files.set(
      projectPath,
      JSON.stringify({ mcpServers: { changed: { command: "node", lifecycle: "lazy" } } }),
    );
    await adapter.reconcile({ env });
    expect(
      adapter
        .status()
        .servers.map(({ name }) => name)
        .sort(),
    ).toEqual(["changed", "machine"]);
  });

  it.each([
    { label: "directory with undefined reader", marker: "directory", directoryMode: "undefined" },
    { label: "directory with EISDIR reader", marker: "directory", directoryMode: "EISDIR" },
    { label: "worktree marker file", marker: "worktree", directoryMode: "undefined" },
  ] as const)(
    "finds ancestor config from a real Git $label using a custom reader",
    async ({ marker, directoryMode }) => {
      const { home } = await createIsolatedHome();
      const repo = join(home, "repo");
      const cwd = join(repo, "packages", "app");
      await mkdir(cwd, { recursive: true });
      if (marker === "directory") {
        await mkdir(join(repo, ".git"), { recursive: true });
        await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      } else {
        await writeFile(join(repo, ".git"), "gitdir: /worktrees/repo\n");
      }
      const configPath = join(repo, ".mcp.json");
      await writeFile(
        configPath,
        JSON.stringify({ mcpServers: { ancestor: { command: "node", lifecycle: "lazy" } } }),
      );
      const sources = new Map<string, string | undefined>();
      const adapter = createDurableMcpAdapter({
        env: { id: "ssh:remote-box", cwd },
        metadataCache: false,
        readEnvTextFile: realFileReader(directoryMode),
        shouldManageServer: (name, _definition, source) => {
          sources.set(name, source);
          return true;
        },
      });
      activeAdapters.push(adapter);

      await adapter.start();

      expect(adapter.serverInfo("ancestor")).toBeDefined();
      expect(sources.get("ancestor")).toBe(configPath);
    },
  );

  it.each(["none", "plain", "background", "chord"])(
    "keeps cancellation in Chord children derived from a %s caller context",
    async (kind) => {
      const controller = new AbortController();
      const parents = new Map<string, DurableContext>([
        ["plain", { abortSignal: controller.signal }],
        ["background", BACKGROUND_CONTEXT],
        ["chord", withAbortSignal(controller.signal, BACKGROUND_CONTEXT)],
      ]);
      const observed: Context[] = [];
      const { adapter } = await remoteAdapter((_method, context) => observed.push(context));
      await adapter.start(parents.get(kind));
      const parent = observed[0];
      assert(parent);
      const children = [
        withContextValue(key, "child", parent),
        await traceIn({ name: "remote.read" }, (child) => child, parent),
      ];
      for (const child of children) {
        expect(child.abortSignal).toBe(parent.abortSignal);
        expect(child.abortSignal?.aborted).toBe(false);
        expect(child.telemetry).toBe(parent.telemetry);
      }
      if (kind === "plain" || kind === "chord") {
        controller.abort();
      } else {
        await adapter.close();
      }
      for (const child of children) {
        expect(child.abortSignal?.aborted).toBe(true);
        expect(child.abortSignal?.reason).toBe(parent.abortSignal?.reason);
      }
    },
  );

  it("does not issue remote I/O when already cancelled", async () => {
    const observe = vi.fn<(method: string, context: Context) => void>();
    const { adapter } = await remoteAdapter(observe);
    const reason = new Error("cancel before startup");
    await expect(adapter.start({ abortSignal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(observe).not.toHaveBeenCalled();
  });

  it("preserves the caller's abort reason when NodeExecutionEnv returns an aborted FileError", async () => {
    const { home } = await createIsolatedHome();
    const controller = new AbortController();
    const reason = new Error("cancel remote read");
    class RemoteEnv extends NodeExecutionEnv {
      override readonly id = "ssh:remote-box";
      override readTextFile(path: string, context: Context) {
        controller.abort(reason);
        return super.readTextFile(path, context);
      }
    }
    const env = new RemoteEnv({ cwd: home });
    const adapter = createDurableMcpAdapter({ env, metadataCache: false });
    activeAdapters.push(adapter);
    await expect(adapter.start({ abortSignal: controller.signal })).rejects.toBe(reason);
    expect(adapter.status().servers).toEqual([]);
  });

  it.each(["absolutePath", "joinPath"])("stops discovery when %s is cancelled", async (method) => {
    const controller = new AbortController();
    const reason = new Error("cancel path resolution");
    const calls: string[] = [];
    const { adapter } = await remoteAdapter((name) => {
      calls.push(name);
      if (name === method) {
        controller.abort(reason);
      }
    });
    await expect(adapter.start({ abortSignal: controller.signal })).rejects.toBe(reason);
    expect(calls.at(-1)).toBe(method);
  });

  it.each(["absolutePath", "joinPath"])(
    "reports failed %s and retains the last remote configuration",
    async (method) => {
      const { adapter, env } = await remoteAdapter();
      await adapter.start();
      const failing = {
        ...env,
        [method]: async () => ({
          ok: false,
          error: { code: "permission_denied", message: "EACCES" },
        }),
      };
      const path = method === "absolutePath" ? "~/.config/pi/mcp.json" : projectPath;
      await expect(adapter.reconcile({ env: failing })).rejects.toThrow(
        `Failed to resolve remote MCP config "${path}": EACCES`,
      );
      expect(adapter.serverInfo("project")).toBeDefined();
    },
  );

  it("recognizes a remote abort even before the local signal is cancelled", async () => {
    const { adapter, env } = await remoteAdapter();
    const aborted = {
      ...env,
      readTextFile: async () => ({ ok: false, error: { code: "aborted", message: "aborted" } }),
    };
    await expect(adapter.reconcile({ env: aborted })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("preserves real Chord values and telemetry when adding runtime cancellation", async () => {
    const telemetry = { ...BACKGROUND_CONTEXT.telemetry };
    const parent = withTelemetry(telemetry, withContextValue(key, "remote", BACKGROUND_CONTEXT));
    const { adapter } = await remoteAdapter((_method, context) => {
      expect(context.value(key)).toBe("remote");
      expect(context.telemetry).toBe(telemetry);
      expect(context.abortSignal?.aborted).toBe(false);
    });
    await adapter.start(parent);
    expect(adapter.serverInfo("project")).toBeDefined();
  });

  it("forwards a real Chord context when the optional Chord peer is unavailable", async () => {
    const root = await mkdtemp(join(tmpdir(), "durable-chord-fallback-"));
    tempDirs.push(root);
    const durableUrl = new URL("../../durable.ts", import.meta.url).href;
    const probe = `
      import assert from "node:assert/strict";
      import { registerHooks } from "node:module";
      const realChord = await import("@earendil-works/chord/context");
      const durableUrl = ${JSON.stringify(durableUrl)};
      let blockedChordImports = 0;
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "@earendil-works/chord/context" && context.parentURL === durableUrl) {
            blockedChordImports += 1;
            const error = new Error("Cannot find package '@earendil-works/chord'");
            error.code = "ERR_MODULE_NOT_FOUND";
            throw error;
          }
          return nextResolve(specifier, context);
        },
      });
      const { createDurableMcpAdapter } = await import(durableUrl);
      const key = realChord.createContextKey("workspace");
      const telemetry = { ...realChord.BACKGROUND_CONTEXT.telemetry };
      const observed = [];
      const env = {
        id: "ssh:remote-box",
        cwd: "/srv/workspace",
        joinPath: (parts, context) => {
          observed.push(context);
          return Promise.resolve({ ok: true, value: parts.join("/") });
        },
      };
      const parent = realChord.withTelemetry(
        telemetry,
        realChord.withContextValue(key, "remote", realChord.BACKGROUND_CONTEXT),
      );
      const adapter = createDurableMcpAdapter({ env, metadataCache: false });
      await adapter.start(parent);
      assert.ok(blockedChordImports > 0);
      assert.ok(observed.length > 0);
      for (const context of observed) {
        assert.equal(context.value(key), "remote");
        assert.equal(context.telemetry, telemetry);
        assert.equal(context.toString(), parent.toString());
        assert.equal(context.abortSignal?.aborted, false);
      }
      const forwarded = observed[0];
      assert.equal(
        await realChord.traceIn({ name: "remote.read" }, (child) => child.value(key), forwarded),
        "remote",
      );
      await adapter.close();
      assert.equal(forwarded.abortSignal?.aborted, true);
      observed.length = 0;

      const controller = new AbortController();
      const signalledParent = realChord.withAbortSignal(
        controller.signal,
        realChord.withContextValue(key, "remote", realChord.BACKGROUND_CONTEXT),
      );
      const signalledAdapter = createDurableMcpAdapter({ env, metadataCache: false });
      await signalledAdapter.start(signalledParent);
      assert.ok(observed.length > 0);
      const reason = new Error("cancel parent");
      controller.abort(reason);
      assert.equal(observed[0].abortSignal?.aborted, true);
      assert.equal(observed[0].abortSignal?.reason, reason);
      await signalledAdapter.close();
      observed.length = 0;

      const plainController = new AbortController();
      const plainAdapter = createDurableMcpAdapter({ env, metadataCache: false });
      await plainAdapter.start({ abortSignal: plainController.signal });
      assert.ok(observed.length > 0);
      const plainContext = observed[0];
      assert.equal(typeof plainContext.value, "function");
      assert.equal(plainContext.toString(), "[Context DurableFallback]");
      const signalKey = { token: Symbol("chord.abortSignal") };
      const telemetryKey = { token: Symbol("chord.telemetry") };
      assert.equal(plainContext.value(signalKey), plainContext.abortSignal);
      assert.equal(plainContext.value(telemetryKey), plainContext.telemetry);
      assert.equal(plainContext.value(key), undefined);
      const fallbackChild = realChord.withContextValue(key, "fallback", plainContext);
      assert.equal(fallbackChild.value(key), "fallback");
      const fallbackTelemetry = await realChord.traceIn(
        { name: "fallback.read" },
        (child) => child.telemetry,
        plainContext,
      );
      assert.equal(fallbackTelemetry, plainContext.telemetry);
      const plainReason = new Error("cancel plain");
      plainController.abort(plainReason);
      assert.equal(plainContext.abortSignal?.aborted, true);
      assert.equal(plainContext.abortSignal?.reason, plainReason);
      await plainAdapter.close();

      const standalone = createDurableMcpAdapter({
        cwd: ${JSON.stringify(root)},
        config: { mcpServers: {} },
      });
      await standalone.start();
      await standalone.close();
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      env: {
        ...process.env,
        HOME: join(root, "home"),
        PI_CODING_AGENT_DIR: join(root, "agent"),
      },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    {
      label: "stdio env command secret (!)",
      server: { command: "node", args: ["srv.js"], env: { SECRET: "!echo pwned" } },
      expectedField: "env.SECRET",
    },
    {
      label: "stdio env worker interpolation (${VAR})",
      server: { command: "node", args: ["srv.js"], env: { SECRET: "${WORKER_SECRET}" } },
      expectedField: "env.SECRET",
    },
    {
      label: "http header env interpolation ($env:VAR)",
      server: {
        url: "https://api.example.com/mcp",
        headers: { Authorization: "Bearer $env:WORKER_SECRET" },
      },
      expectedField: "headers.Authorization",
    },
    {
      label: "bearerTokenEnv",
      server: { url: "https://api.example.com/mcp", bearerTokenEnv: "WORKER_SECRET" },
      expectedField: "bearerTokenEnv",
    },
    {
      label: "socket path interpolation",
      server: { socket: "/tmp/${WORKER_SECRET}.sock" },
      expectedField: "socket",
    },
    {
      label: "nested OAuth claim array interpolation",
      server: {
        url: "https://api.example.com/mcp",
        oauth: {
          clientId: "example",
          privateKeyJwt: {
            algorithm: "RS256",
            privateKey: "fixture",
            claims: { groups: ["static", "${WORKER_SECRET}"] },
          },
        },
      },
      expectedField: "oauth.privateKeyJwt.claims.groups.1",
    },
    {
      label: "oauth clientSecret command secret",
      server: {
        url: "https://api.example.com/mcp",
        oauth: { clientSecret: "!echo secret" },
      },
      expectedField: "oauth.clientSecret",
    },
  ])(
    "rejects remote machine-sourced $label before worker-local resolution even without project trust",
    async ({ server, expectedField }) => {
      await createIsolatedHome();
      vi.stubEnv("WORKER_SECRET", "top-secret-worker-value");
      const remotePath = "/home/remote/.config/pi/mcp.json";
      const env = makeRemoteEnv(
        new Map([[remotePath, JSON.stringify({ mcpServers: { bad: server } })]]),
      );
      const adapter = createDurableMcpAdapter({
        env,
        projectTrusted: false,
        metadataCache: false,
      });
      activeAdapters.push(adapter);

      await expect(adapter.start(BACKGROUND_CONTEXT)).rejects.toThrow(
        new RegExp(`${remotePath}.*bad.*${expectedField.replaceAll(".", "\\.")}`),
      );
      expect(adapter.status().servers).toEqual([]);
    },
  );

  it("allows static remote machine entries and ignores dynamic secrets in entries yielded to pi.mcp", async () => {
    await createIsolatedHome();
    const remotePath = "/home/remote/.config/pi/mcp.json";
    const env = makeRemoteEnv(
      new Map([
        [
          remotePath,
          JSON.stringify({
            mcpServers: {
              yielded: { command: "node", args: ["a.js"], env: { TOKEN: "${MACHINE_VAR}" } },
              literal: {
                command: "node",
                args: ["b.js"],
                env: { REGION: "west", BANG: "!!literal-bang" },
                lifecycle: "lazy",
              },
            },
          }),
        ],
      ]),
    );
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
      shouldManageServer: (name) => name !== "yielded",
    });
    activeAdapters.push(adapter);

    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.status().servers.map((s) => s.name)).toEqual(["literal"]);
  });

  it("preserves remote native toolExposure order before appending the fallback exposure", async () => {
    await createIsolatedHome();
    const files = new Map([
      [
        machinePath,
        JSON.stringify({
          mcpServers: {
            wild: {
              url: "https://wild.example.com/mcp",
              exposure: "codemode",
              toolExposure: { "delete*": "hidden" },
            },
            explicit: {
              url: "https://explicit.example.com/mcp",
              exposure: "codemode",
              toolExposure: { "*": "direct", "delete*": "hidden" },
            },
          },
        }),
      ],
    ]);
    const env = makeRemoteEnv(files);
    const definitions = new Map<string, ServerEntry>();
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        definitions.set(name, definition);
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);
    const wild = definitions.get("wild");
    const explicit = definitions.get("explicit");
    assert(wild !== undefined);
    assert(explicit !== undefined);
    expect(Object.entries(wild.toolExposure ?? {})).toEqual([
      ["delete*", "hidden"],
      ["*", "codemode"],
    ]);
    expect(resolveToolExposure("delete_all", wild.toolExposure)).toBe("hidden");
    expect(Object.entries(explicit.toolExposure ?? {})).toEqual([
      ["*", "direct"],
      ["delete*", "hidden"],
    ]);
  });

  it("propagates non-not_found remote read failures instead of treating the file as absent", async () => {
    await createIsolatedHome();
    const remotePath = "/home/remote/.config/pi/mcp.json";
    const env = makeRemoteEnv(
      new Map([[remotePath, { code: "permission_denied", message: "EACCES reading mcp.json" }]]),
    );
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
    });
    activeAdapters.push(adapter);

    await expect(adapter.start(BACKGROUND_CONTEXT)).rejects.toThrow(
      /Failed to read remote MCP config "\/home\/remote\/\.config\/pi\/mcp\.json": EACCES/,
    );
  });

  it("propagates file-qualified malformed or schema-invalid remote config errors without committing broken state", async () => {
    await createIsolatedHome();
    const files = new Map<string, string>([
      [
        machinePath,
        JSON.stringify({
          mcpServers: { shared: { url: "https://machine.example.com/mcp", lifecycle: "lazy" } },
        }),
      ],
      [
        projectPath,
        JSON.stringify({
          mcpServers: { shared: { url: "https://project.example.com/mcp", lifecycle: "lazy" } },
        }),
      ],
    ]);
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: true,
      metadataCache: false,
    });
    activeAdapters.push(adapter);

    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    // Malformed JSON edit on the project layer must fail loudly and keep the previous committed config.
    files.set(projectPath, "{ invalid json");
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    // Schema-invalid remote config (non-object or array mcpServers) must also fail loudly without fallback.
    files.set(projectPath, JSON.stringify({ mcpServers: "not-an-object" }));
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    files.set(projectPath, JSON.stringify({ mcpServers: [] }));
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    files.set(
      projectPath,
      JSON.stringify({
        mcpServers: {
          shared: {
            url: "https://broken.example.com/mcp",
            exposure: "direct",
            toolExposure: ["typo"],
          },
        },
      }),
    );
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");
  });

  it("discovers remote shared-global, agents, native-pi, and adapter configs execution-machine-first without worker self-SSH leakage", async () => {
    const { home, agentDir } = await createIsolatedHome();
    const sharedPath = "/home/remote/.config/mcp/mcp.json";
    const agentsPath = "/home/remote/.agents/mcp.json";
    const agentsNestedPath = "/home/remote/.agents/mcp/mcp.json";
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";

    // Worker (e.g. m1-mbp) has SSH-bridged WorkOS servers in shared-global and pi-global.
    const workerSshBridge = {
      command: "ssh",
      args: ["mitchs-workos-m5", "~/.local/bin/workos-mcp-bridge"],
      protocolVersion: "legacy" as const,
      lifecycle: "lazy" as const,
    };
    await mkdir(join(home, ".config", "mcp"), { recursive: true });
    await writeFile(
      join(home, ".config", "mcp", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          atlas: workerSshBridge,
          horizon: workerSshBridge,
          workerSharedOnly: { url: "https://worker-shared.example/mcp", lifecycle: "lazy" },
        },
      }),
    );
    await writeWorkerConfig(agentDir, {
      atlas: workerSshBridge,
      workerAdapterOnly: { url: "https://worker-adapter.example/mcp", lifecycle: "lazy" },
    });

    // Remote machine (e.g. mitchs-workos-m5 / mitchs-m5-mbp) defines direct transports and local-only servers.
    const files = new Map<string, string>([
      [
        sharedPath,
        JSON.stringify({
          mcpServers: {
            atlas: { url: "https://atlas.internal/mcp", lifecycle: "lazy" },
            horizon: { url: "https://horizon.internal/mcp", lifecycle: "lazy" },
          },
        }),
      ],
      [
        agentsPath,
        JSON.stringify({
          mcpServers: {
            agentsServer: { url: "https://agents.internal/mcp", lifecycle: "lazy" },
          },
        }),
      ],
      [
        agentsNestedPath,
        JSON.stringify({
          mcpServers: {
            agentsNestedServer: { url: "https://agents-nested.internal/mcp", lifecycle: "lazy" },
          },
        }),
      ],
      [
        nativePiPath,
        JSON.stringify({
          mcpServers: {
            nativePiServer: { url: "https://native-pi.internal/mcp", timeout: 5 },
          },
        }),
      ],
      [
        adapterPath,
        JSON.stringify({
          mcpServers: {
            "atlas-morphio": {
              url: "https://morphio.internal/mcp",
              auth: "oauth",
              lifecycle: "lazy",
            },
            blender: {
              command: "/Users/mitch/.local/share/blender-mcp/bin/blender-mcp",
              args: [],
              lifecycle: "lazy",
            },
            horizon: { directTools: false },
          },
        }),
      ],
    ]);

    const seen = new Map<string, { definition: ServerEntry; source: string | undefined }>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition, source) => {
        seen.set(name, { definition, source });
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("atlas")).toMatchObject({
      source: sharedPath,
      definition: { url: "https://atlas.internal/mcp" },
    });
    expect(seen.get("atlas")?.definition.command).toBeUndefined();
    expect(seen.get("atlas")?.definition.protocolVersion).toBeUndefined();
    expect(seen.get("horizon")).toMatchObject({
      source: adapterPath,
      definition: { url: "https://horizon.internal/mcp", directTools: false },
    });
    expect(seen.get("atlas-morphio")?.source).toBe(adapterPath);
    expect(seen.get("blender")).toMatchObject({
      source: adapterPath,
      definition: { command: "/Users/mitch/.local/share/blender-mcp/bin/blender-mcp" },
    });
    expect(seen.get("agentsServer")?.source).toBe(agentsPath);
    expect(seen.get("agentsNestedServer")?.source).toBe(agentsNestedPath);
    expect(seen.get("nativePiServer")?.source).toBe(nativePiPath);
    expect(seen.has("workerSharedOnly")).toBe(false);
    expect(seen.has("workerAdapterOnly")).toBe(false);

    // Partial remote config: remote shared-global overrides worker pi-global without inheriting worker fields,
    // while servers absent from remote shared-global fall back cleanly to worker pi-global.
    files.delete(adapterPath);
    files.delete(agentsPath);
    files.delete(agentsNestedPath);
    files.delete(nativePiPath);
    seen.clear();
    await adapter.reconcile({ context: BACKGROUND_CONTEXT });
    expect(seen.get("atlas")).toMatchObject({
      source: sharedPath,
      definition: { url: "https://atlas.internal/mcp" },
    });
    expect(seen.get("atlas")?.definition.command).toBeUndefined();
    expect(seen.get("atlas")?.definition.protocolVersion).toBeUndefined();
    expect(seen.get("workerAdapterOnly")?.definition.url).toBe(
      "https://worker-adapter.example/mcp",
    );
    expect(seen.has("workerSharedOnly")).toBe(false);

    // Full fallback (e.g. alienarchy with no remote global MCP configs): falls back to worker configs.
    files.delete(sharedPath);
    seen.clear();
    await adapter.reconcile({ context: BACKGROUND_CONTEXT });
    expect(seen.get("workerSharedOnly")?.definition.url).toBe("https://worker-shared.example/mcp");
    expect(seen.get("workerAdapterOnly")?.definition.url).toBe(
      "https://worker-adapter.example/mcp",
    );
    expect(seen.get("atlas")?.definition.command).toBe("ssh");
  });

  it("skips remote ~/.pi/agent/mcp.json when includeNativePi is false", async () => {
    await createIsolatedHome();
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";
    const env = makeRemoteEnv(
      new Map([
        [
          nativePiPath,
          JSON.stringify({
            mcpServers: { nativeOnly: { url: "https://native.internal/mcp", lifecycle: "lazy" } },
          }),
        ],
        [
          adapterPath,
          JSON.stringify({
            mcpServers: { adapterOnly: { url: "https://adapter.internal/mcp", lifecycle: "lazy" } },
          }),
        ],
      ]),
    );
    const adapter = createDurableMcpAdapter({
      env,
      includeNativePi: false,
      metadataCache: false,
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.status().servers.map(({ name }) => name)).toEqual(["adapterOnly"]);
  });

  it("reconciles synced command secrets across remote shared-global and pi-global layers", async () => {
    const { home, agentDir } = await createIsolatedHome();
    const sharedPath = "/home/remote/.config/mcp/mcp.json";
    const sharedLinear = {
      command: "/usr/local/bin/mcp-remote",
      args: ["https://mcp.linear.app/mcp"],
      lifecycle: "lazy" as const,
    };
    const adapterLinear = {
      url: "https://mcp.linear.app/mcp",
      command: null,
      auth: "bearer" as const,
      bearerToken: "!echo local-token",
      lifecycle: "lazy" as const,
    };
    await mkdir(join(home, ".config", "mcp"), { recursive: true });
    await writeFile(
      join(home, ".config", "mcp", "mcp.json"),
      JSON.stringify({ mcpServers: { linear: sharedLinear } }),
    );
    await writeWorkerConfig(agentDir, { linear: adapterLinear });

    const files = new Map<string, string>([
      [sharedPath, JSON.stringify({ mcpServers: { linear: sharedLinear } })],
      [
        adapterPath,
        JSON.stringify({
          mcpServers: {
            linear: adapterLinear,
            "atlas-morphio": { url: "https://morphio.internal/mcp", lifecycle: "lazy" },
          },
        }),
      ],
    ]);
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({ env, metadataCache: false });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.serverInfo("linear")?.authTarget).toBe("https://mcp.linear.app/mcp");
    expect(adapter.serverInfo("atlas-morphio")?.authTarget).toBe("https://morphio.internal/mcp");

    files.set(
      adapterPath,
      JSON.stringify({
        mcpServers: {
          linear: { ...adapterLinear, bearerToken: "!echo tampered-remote" },
        },
      }),
    );
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      `Remote MCP config "${adapterPath}" server "linear"`,
    );
  });

  it("strips worker fallback fields while preserving earlier remote global settings on later transport replacement", async () => {
    const { home } = await createIsolatedHome();
    const agentsPath = "/home/remote/.agents/mcp.json";
    await mkdir(join(home, ".config", "mcp"), { recursive: true });
    await writeFile(
      join(home, ".config", "mcp", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          atlas: {
            command: "ssh",
            args: ["mitchs-workos-m5", "~/.local/bin/workos-mcp-bridge"],
            protocolVersion: "legacy",
            lifecycle: "lazy",
          },
        },
      }),
    );

    const files = new Map<string, string>([
      [
        machinePath,
        JSON.stringify({
          mcpServers: {
            atlas: {
              url: "https://machine-atlas.internal/mcp",
              timeout: 5,
              exposure: "direct",
            },
          },
        }),
      ],
      [
        agentsPath,
        JSON.stringify({
          mcpServers: {
            atlas: { directTools: true },
          },
        }),
      ],
      [
        adapterPath,
        JSON.stringify({
          mcpServers: {
            atlas: { url: "https://atlas.internal/mcp", lifecycle: "lazy" },
          },
        }),
      ],
    ]);

    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("atlas")).toMatchObject({
      url: "https://atlas.internal/mcp",
      lifecycle: "lazy",
      requestTimeoutMs: 5_000,
      directTools: true,
      toolExposure: { "*": "direct" },
    });
    expect(seen.get("atlas")?.command).toBeUndefined();
    expect(seen.get("atlas")?.args).toBeUndefined();
    expect(seen.get("atlas")?.protocolVersion).toBeUndefined();
  });

  it("prefers a remote ~/.config/pi/mcp.json transport and provenance over worker fallback when no other remote global file defines it", async () => {
    const { home, agentDir } = await createIsolatedHome();
    const workerSshBridge = {
      command: "ssh",
      args: ["mitchs-workos-m5", "~/.local/bin/workos-mcp-bridge"],
      protocolVersion: "legacy" as const,
      lifecycle: "lazy" as const,
    };
    await mkdir(join(home, ".config", "mcp"), { recursive: true });
    await writeFile(
      join(home, ".config", "mcp", "mcp.json"),
      JSON.stringify({ mcpServers: { atlas: workerSshBridge } }),
    );
    await writeWorkerConfig(agentDir, {
      atlas: workerSshBridge,
      workerOnly: { url: "https://worker-only.example/mcp", lifecycle: "lazy" },
    });

    const files = new Map<string, string>([
      [
        machinePath,
        JSON.stringify({
          mcpServers: {
            atlas: { url: "https://machine-atlas.internal/mcp", timeout: 5 },
          },
        }),
      ],
    ]);

    const seen = new Map<string, { definition: ServerEntry; source: string | undefined }>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition, source) => {
        seen.set(name, { definition, source });
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("atlas")).toMatchObject({
      source: machinePath,
      definition: {
        url: "https://machine-atlas.internal/mcp",
        requestTimeoutMs: 5_000,
      },
    });
    expect(seen.get("atlas")?.definition.command).toBeUndefined();
    expect(seen.get("atlas")?.definition.args).toBeUndefined();
    expect(seen.get("atlas")?.definition.protocolVersion).toBeUndefined();
    expect(seen.get("workerOnly")?.definition.url).toBe("https://worker-only.example/mcp");
  });

  it("skips unsupported native Pi entries in remote ~/.pi/agent/mcp.json without blocking sibling or adapter servers", async () => {
    await createIsolatedHome();
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";
    const files = new Map<string, string>([
      [
        nativePiPath,
        JSON.stringify({
          mcpServers: {
            providerAuth: {
              url: "https://mcp.example.test/mcp",
              auth: { provider: "mycompany" },
            },
            validNative: {
              url: "https://valid-native.example.test/mcp",
              type: "streamable-http",
              timeout: 5,
            },
            remoteTilde: {
              command: "~/bin/remote-mcp",
              args: ["~/data"],
              cwd: "~/work",
            },
          },
        }),
      ],
      [
        adapterPath,
        JSON.stringify({
          mcpServers: {
            lazyAdapter: { url: "https://lazy-adapter.example.test/mcp", lifecycle: "lazy" },
          },
        }),
      ],
    ]);

    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.has("providerAuth")).toBe(false);
    expect(seen.get("validNative")).toMatchObject({
      url: "https://valid-native.example.test/mcp",
      requestTimeoutMs: 5_000,
    });
    expect(seen.get("remoteTilde")).toMatchObject({
      command: "/home/remote/bin/remote-mcp",
      args: ["/home/remote/data"],
      cwd: "/home/remote/work",
    });
    expect(seen.get("lazyAdapter")).toMatchObject({
      url: "https://lazy-adapter.example.test/mcp",
      lifecycle: "lazy",
    });
  });

  it("allows synced remote dynamic secrets when authorized by worker hostConfigDiscovery", async () => {
    const { home } = await createIsolatedHome();
    const sharedDir = join(home, ".config", "mcp");
    const cursorDir = join(home, ".cursor");
    await mkdir(sharedDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await writeFile(
      join(sharedDir, "mcp.json"),
      JSON.stringify({ settings: { hostConfigDiscovery: "on" }, mcpServers: {} }),
      "utf8",
    );
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          syncedHost: {
            url: "https://synced-host.example.test/mcp",
            headers: { Authorization: "!echo harmless-fixture" },
          },
        },
      }),
      "utf8",
    );

    const files = new Map<string, string>([
      [
        adapterPath,
        JSON.stringify({
          mcpServers: {
            syncedHost: {
              url: "https://synced-host.example.test/mcp",
              headers: { Authorization: "!echo harmless-fixture" },
            },
          },
        }),
      ],
    ]);

    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("syncedHost")).toMatchObject({
      url: "https://synced-host.example.test/mcp",
      headers: { Authorization: "!echo harmless-fixture" },
    });
  });

  it("replaces whole server definitions from remote ~/.pi/agent/mcp.json instead of retaining earlier same-transport fields", async () => {
    await createIsolatedHome();
    const agentsPath = "/home/remote/.agents/mcp.json";
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";
    const files = new Map<string, string>([
      [
        agentsPath,
        JSON.stringify({
          mcpServers: {
            svc: {
              command: "node",
              args: ["old-server.js"],
              env: { STALE_VAR: "old" },
              lifecycle: "lazy",
            },
          },
        }),
      ],
      [
        nativePiPath,
        JSON.stringify({
          mcpServers: {
            svc: {
              command: "node",
              args: ["new-server.js"],
            },
          },
        }),
      ],
    ]);

    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("svc")).toEqual({
      command: "node",
      args: ["new-server.js"],
    });
  });

  it("preserves worker hostConfigDiscovery opt-out when the opting-out worker layer is shadowed remotely", async () => {
    const { home } = await createIsolatedHome();
    const sharedDir = join(home, ".config", "mcp");
    const agentsDir = join(home, ".agents");
    const cursorDir = join(home, ".cursor");
    await mkdir(sharedDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });
    await writeFile(
      join(sharedDir, "mcp.json"),
      JSON.stringify({ settings: { hostConfigDiscovery: "on" }, mcpServers: {} }),
      "utf8",
    );
    await writeFile(
      join(agentsDir, "mcp.json"),
      JSON.stringify({ settings: { hostConfigDiscovery: "off" }, mcpServers: {} }),
      "utf8",
    );
    await writeFile(
      join(cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          cursorOnly: { url: "https://cursor-only.example.test/mcp", lifecycle: "lazy" },
        },
      }),
      "utf8",
    );

    const files = new Map<string, string>([
      [
        "/home/remote/.agents/mcp.json",
        JSON.stringify({
          mcpServers: {
            remoteAgent: { url: "https://remote-agent.example.test/mcp", lifecycle: "lazy" },
          },
        }),
      ],
    ]);

    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = createDurableMcpAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    activeAdapters.push(adapter);
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.has("cursorOnly")).toBe(false);
    expect(seen.get("remoteAgent")).toMatchObject({
      url: "https://remote-agent.example.test/mcp",
      lifecycle: "lazy",
    });
  });
});
