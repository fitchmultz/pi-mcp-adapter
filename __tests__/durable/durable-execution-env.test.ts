import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import type { DurableContext, DurableMcpAdapterOptions } from "../../durable.ts";
import { isolateHome, resetDurableTestGlobals, trackAdapter } from "./durable-adapter-harness.ts";
import {
  adapterPath,
  machinePath,
  makeRemoteEnv,
  projectPath,
  remoteAdapter,
} from "./durable-remote-fixture.ts";

afterEach(resetDurableTestGlobals);

const key = createContextKey<string>("workspace");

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

describe("Durable execution environment", () => {
  it("does not fall back on an unreadable target adapter file", async () => {
    await isolateHome();
    const env = makeRemoteEnv(
      new Map([[adapterPath, { code: "permission_denied", message: "EACCES" }]]),
    );
    const adapter = trackAdapter({ env, metadataCache: false });
    await expect(adapter.start()).rejects.toThrow(
      `Failed to read remote MCP config "${adapterPath}": EACCES`,
    );
  });

  it("loads both remote layers without a caller context and supplies Chord-compatible env calls", async () => {
    const { adapter } = await remoteAdapter();
    await adapter.start();
    expect(
      adapter
        .status()
        .servers.map(({ name }) => name)
        .sort(),
    ).toEqual(["machine", "project"]);
  });

  it("resolves project cwds against the owning Git project root on the execution environment", async () => {
    const { home } = await isolateHome();
    const workspace = await makeTempDir("durable-remote-nested-");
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
    const adapter = trackAdapter({
      env: new NodeExecutionEnv({ cwd: nested }),
      projectTrusted: true,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        cwds.set(name, definition.cwd);
        // Inspect the literal env reference before remote dynamic-secret checks reject it.
        return name !== "envRef";
      },
    });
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
      const { home } = await isolateHome();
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
      const adapter = trackAdapter({
        env: { id: "ssh:remote-box", cwd },
        metadataCache: false,
        readEnvTextFile: realFileReader(directoryMode),
        shouldManageServer: (name, _definition, source) => {
          sources.set(name, source);
          return true;
        },
      });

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
    const { home } = await isolateHome();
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
    const adapter = trackAdapter({ env, metadataCache: false });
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
    const root = await makeTempDir("durable-chord-fallback-");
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
      assert.equal(plainContext.value(key), undefined);
      const fallbackChild = realChord.withContextValue(key, "fallback", plainContext);
      assert.equal(fallbackChild.value(key), "fallback");
      assert.equal(fallbackChild.abortSignal, plainContext.abortSignal);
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

  it("propagates non-not_found remote read failures instead of treating the file as absent", async () => {
    await isolateHome();
    const remotePath = "/home/remote/.config/pi/mcp.json";
    const env = makeRemoteEnv(
      new Map([[remotePath, { code: "permission_denied", message: "EACCES reading mcp.json" }]]),
    );
    const adapter = trackAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
    });

    await expect(adapter.start(BACKGROUND_CONTEXT)).rejects.toThrow(
      /Failed to read remote MCP config "\/home\/remote\/\.config\/pi\/mcp\.json": EACCES/,
    );
  });

  it("propagates file-qualified malformed or schema-invalid remote config errors without committing broken state", async () => {
    await isolateHome();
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
    const adapter = trackAdapter({
      env,
      projectTrusted: true,
      metadataCache: false,
    });

    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    for (const invalid of [
      "{ invalid json",
      '{"mcpServers":"not-an-object"}',
      '{"mcpServers":[]}',
      '{"mcpServers":{"shared":{"url":"https://broken.example/mcp","toolExposure":["typo"]}}}',
    ]) {
      files.set(projectPath, invalid);
      await expect(adapter.reconcile()).rejects.toThrow(`Invalid MCP config in "${projectPath}"`);
      expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");
    }
  });

  it("combines an explicit reconcile signal with the Chord parent signal", async () => {
    await isolateHome();
    const parent = new AbortController();
    const explicit = new AbortController();
    const observed: Context[] = [];
    const env = makeRemoteEnv(new Map(), {
      observeRead: (_path, context) => {
        observed.push(context);
      },
    });
    const adapter = trackAdapter({ env });
    await adapter.reconcile({
      context: withAbortSignal(parent.signal, BACKGROUND_CONTEXT),
      signal: explicit.signal,
    });

    const signal = observed[0]?.abortSignal;
    assert(signal);
    expect(signal.aborted).toBe(false);
    const reason = new Error("explicit reconcile cancelled");
    explicit.abort(reason);
    expect(signal.reason).toBe(reason);
    expect(parent.signal.aborted).toBe(false);
  });

  it("stops at trailing-slash $HOME and walks Windows remote cwds cleanly", async () => {
    await isolateHome();
    // (a) Trailing-slash $HOME must not escape upward to /home/.mcp.json
    const posixFiles = new Map<string, string>([
      [
        "/home/.mcp.json",
        JSON.stringify({ mcpServers: { escaped: { url: "https://escaped.example/mcp" } } }),
      ],
    ]);
    const posixEnv = makeRemoteEnv(posixFiles, {
      home: "/home/remote/",
      cwd: "/home/remote/untracked-dir/",
    });
    const posixAdapter = trackAdapter({ env: posixEnv, projectTrusted: true });
    await posixAdapter.start(BACKGROUND_CONTEXT);
    expect(posixAdapter.serverInfo("escaped")).toBeUndefined();

    // (b) Windows drive cwd with trailing slash walks ancestors to repo .git and loads .mcp.json
    const winFiles = new Map<string, string>([
      ["C:\\Users\\alice\\repo\\.git", "gitdir: .git"],
      [
        "C:\\Users\\alice\\repo\\.mcp.json",
        JSON.stringify({ mcpServers: { winRepo: { url: "https://win-repo.example/mcp" } } }),
      ],
    ]);
    const winEnv = makeRemoteEnv(winFiles, {
      home: "C:\\Users\\alice\\",
      cwd: "C:\\Users\\alice\\repo\\packages\\app\\",
      windowsPaths: true,
    });
    const winAdapter = trackAdapter({ env: winEnv, projectTrusted: true });
    await winAdapter.start(BACKGROUND_CONTEXT);
    expect(winAdapter.serverInfo("winRepo")?.authTarget).toBe("https://win-repo.example/mcp");

    // (c) Windows drive cwd without .git terminates at drive root without probing "D:" or "."
    const probedPaths: string[] = [];
    const noGitWinEnv = makeRemoteEnv(new Map(), {
      home: "C:\\Users\\alice\\",
      cwd: "D:\\work\\sub",
      windowsPaths: true,
      observePath: (target) => probedPaths.push(target),
    });
    const noGitWinAdapter = trackAdapter({ env: noGitWinEnv, projectTrusted: true });
    await noGitWinAdapter.start(BACKGROUND_CONTEXT);
    expect(probedPaths.some((p) => p === ".git" || p.startsWith(".\\"))).toBe(false);
    expect(probedPaths.some((p) => p === "D:.git")).toBe(false);
    expect(probedPaths).toContain("D:\\.git");
  });
});
