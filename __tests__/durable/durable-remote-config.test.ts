import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
import {
  createDurableMcpAdapter,
  type DurableContext,
  type DurableMcpAdapter,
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

describe("remote durable configuration isolation and diagnostics", () => {
  const machinePath = "/home/remote/.config/pi/mcp.json";
  const projectPath = "/srv/workspace/.mcp.json";
  const key = createContextKey<string>("workspace");

  async function remoteAdapter(observe?: Parameters<typeof makeRemoteEnv>[1]) {
    await createIsolatedHome();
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
    const adapter = createDurableMcpAdapter({ env, metadataCache: false });
    activeAdapters.push(adapter);
    return { adapter, env, files };
  }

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
        new RegExp(`${remotePath}.*bad.*${expectedField.replace(".", "\\.")}`),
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
});
