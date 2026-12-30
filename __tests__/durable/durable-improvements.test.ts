import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import {
  BACKGROUND_CONTEXT,
  type Context,
  createContextKey,
  withAbortSignal,
  withContextValue,
} from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getMetadataCachePath } from "../../agent-dir.ts";
import { getNativeOAuthCallbackUrl } from "../../config-native-pi-oauth.ts";
import * as configSnapshot from "../../config-snapshot.ts";
import type { ServerEntry } from "../../config-types.ts";
import {
  createDurableMcpAdapter,
  hasAdapterSpecificServerConfig,
  type DurableExecutionEnv,
  type DurableExtension,
  type DurableMcpAdapter,
  type DurableMcpAdapterOptions,
  type DurableToolExecutionApi,
  type DurableToolRegistration,
} from "../../durable.ts";
import {
  DurableScopedPoolStore,
  ensurePrivateOutputDirectory,
  formatDurableToolCallOutcome,
} from "../../durable-pools.ts";
import {
  parseConfigTextStrict,
  reconcileSyncedRemoteGlobalLayers,
  type RemoteServerSourceLayer,
} from "../../durable-remote-config.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
import { asObjectRecord } from "../../mcp-output-values.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import { OAuthRecoveryHttp } from "../fixtures/oauth-recovery-http.ts";

const activeServers: http.Server[] = [];
const activeAdapters: DurableMcpAdapter[] = [];
const tempDirs: string[] = [];

const rpcRequestSchema = z.object({
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.allSettled(activeAdapters.splice(0).map((adapter) => adapter.close()));
  await Promise.allSettled(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function isolateHome(): Promise<{ readonly home: string; readonly agentDir: string }> {
  const root = await makeTempDir("durable-imp-home-");
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  await mkdir(agentDir, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  return { home, agentDir };
}

function trackAdapter(options: DurableMcpAdapterOptions): DurableMcpAdapter {
  const adapter = createDurableMcpAdapter({ metadataCache: false, ...options });
  activeAdapters.push(adapter);
  return adapter;
}

function makeToolApi(env?: DurableExecutionEnv): DurableToolExecutionApi {
  return { callId: "call-1", caller: "model", env };
}

function findTool(extension: DurableExtension, name: string): DurableToolRegistration {
  const tool = extension.tools?.find((candidate) => candidate.name === name);
  assert(tool !== undefined, `Expected tool ${name} to be registered`);
  return tool;
}

async function startSimpleHttpMcpServer(options?: {
  readonly label?: string;
  readonly toolText?: string;
  readonly onInitialize?: (req: http.IncomingMessage) => Promise<void>;
}): Promise<{ readonly url: string }> {
  const label = options?.label ?? "simple";
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += String(chunk);
      }
      const msg = rpcRequestSchema.parse(JSON.parse(body));
      if (msg.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (msg.method === "initialize") {
        await options?.onInitialize?.(req);
        result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: label, version: "1.0.0" },
        };
      } else if (msg.method === "tools/list") {
        result = {
          tools: [
            {
              name: "ping",
              description: "Ping tool",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        };
      } else if (msg.method === "tools/call") {
        result = { content: [{ type: "text", text: options?.toolText ?? `pong:${label}` }] };
      } else if (msg.method === "resources/list") {
        result = { resources: [{ uri: `mem://${label}/doc`, name: "doc" }] };
      } else if (msg.method === "resources/templates/list") {
        result = { resourceTemplates: [] };
      } else if (msg.method === "resources/read") {
        result = { contents: [{ uri: msg.params?.["uri"], text: "doc-body" }] };
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
        return;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    })().catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  activeServers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr !== null && typeof addr !== "string");
  return { url: `http://127.0.0.1:${addr.port}/mcp` };
}

function makeRemoteEnv(
  files: ReadonlyMap<string, string | { readonly code: string; readonly message: string }>,
  options?: {
    readonly id?: string;
    readonly cwd?: string;
    readonly home?: string;
    readonly observeRead?: (path: string, context: Context) => Promise<void> | void;
    readonly observePath?: (target: string) => void;
    readonly windowsPaths?: boolean;
  },
) {
  const home = options?.home ?? "/home/remote";
  const sep = options?.windowsPaths === true ? "\\" : "/";
  return {
    id: options?.id ?? "ssh:remote-box",
    cwd: options?.cwd ?? "/srv/workspace",
    joinPath: (parts: string[]) => {
      const joined =
        options?.windowsPaths === true
          ? win32.join(...parts)
          : parts
              .map((part, index) => (index === 0 ? part.replace(/[\\/]+$/u, "") : part))
              .join(sep);
      options?.observePath?.(joined);
      return Promise.resolve({ ok: true, value: joined });
    },
    absolutePath: (target: string) => {
      let resolved = target;
      if (target === "~") {
        resolved = home;
      } else if (target.startsWith("~/")) {
        const cleanHome = home.replace(/[\\/]+$/u, "");
        const suffix = target.slice(2).replaceAll("/", sep);
        resolved = `${cleanHome}${sep}${suffix}`;
      }
      options?.observePath?.(resolved);
      return Promise.resolve({ ok: true, value: resolved });
    },
    readTextFile: async (path: string, context: Context) => {
      await options?.observeRead?.(path, context);
      context.abortSignal?.throwIfAborted();
      const entry = files.get(path);
      if (entry === undefined) {
        return { ok: false, error: { code: "not_found", message: `missing ${path}` } };
      }
      if (typeof entry === "string") {
        return { ok: true, value: entry };
      }
      return { ok: false, error: entry };
    },
  };
}

describe("WS-12 durable runtime improvements", () => {
  it("WS12-01 parses structuredOutput from un-truncated rendered JSON while keeping saved resultRef preview", async () => {
    const outDir = await makeTempDir("durable-ws12-01-");
    const payload = {
      items: Array.from({ length: 80 }, (_, index) => ({
        id: index,
        label: `entry-${index}-${"x".repeat(32)}`,
      })),
    };
    const result = await formatDurableToolCallOutcome({
      serverName: "srv",
      toolName: "large_json",
      hasOutputSchema: true,
      raw: {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      },
      settings: {
        outputGuard: { maxBytes: 256, maxLines: 5, detailsMaxBytes: 256 },
      },
      outputDirectory: outDir,
    });

    expect(result.isError).toBeUndefined();
    expect(result.diagnostics).toBeUndefined();
    expect(result.structuredOutput).toEqual(payload);
    const details = asObjectRecord(result.details);
    expect(typeof details?.["resultRef"]).toBe("string");
    expect(result.output?.[0]?.type).toBe("text");
    const preview = result.output?.[0]?.type === "text" ? result.output[0].text : "";
    expect(preview.length).toBeLessThan(JSON.stringify(payload, null, 2).length);
  });

  it("WS12-02 disables local metadata cache read/write when PI_CODING_AGENT_DIR is inside an untrusted cwd", async () => {
    const projectDir = await makeTempDir("durable-ws12-02-proj-");
    const inProjectAgentDir = join(projectDir, ".pi-agent");
    await mkdir(join(inProjectAgentDir, "fitch-mcp-adapter"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", inProjectAgentDir);

    const srv = await startSimpleHttpMcpServer({ label: "cache-guard" });
    const definition: ServerEntry = { url: srv.url, auth: false, lifecycle: "lazy" };
    const cachePath = getMetadataCachePath(inProjectAgentDir);
    const seededCache = {
      version: 2,
      servers: {
        srv: {
          configHash: computeServerHash(definition),
          tools: [{ name: "seeded_from_untrusted", inputSchema: { type: "object" } }],
          resources: [],
          prompts: [],
          cachedAt: Date.now(),
        },
      },
    };
    await writeFile(cachePath, JSON.stringify(seededCache), "utf8");

    const untrusted = createDurableMcpAdapter({
      cwd: projectDir,
      projectTrusted: false,
      metadataCache: true,
      config: { mcpServers: { srv: definition } },
    });
    activeAdapters.push(untrusted);

    expect(untrusted.status().servers[0]?.catalogKnown).toBe(false);
    expect(untrusted.extension.tools?.some((t) => t.name.includes("seeded_from_untrusted"))).toBe(
      false,
    );

    // Connect live and verify the untrusted in-project cache file is NOT rewritten.
    const mcp = findTool(untrusted.extension, "mcp");
    const connected = await mcp.execute(
      { action: "connect", server: "srv" },
      makeToolApi(),
      BACKGROUND_CONTEXT,
    );
    expect(connected.isError).toBeUndefined();
    const afterText = await readFile(cachePath, "utf8");
    expect(afterText).toBe(JSON.stringify(seededCache));

    // When trusted, hydration succeeds from the same path.
    const trusted = createDurableMcpAdapter({
      cwd: projectDir,
      projectTrusted: true,
      metadataCache: true,
      config: { mcpServers: { srv: definition } },
    });
    activeAdapters.push(trusted);
    expect(trusted.status().servers[0]?.catalogKnown).toBe(true);
    expect(trusted.extension.tools?.some((t) => t.name.includes("seeded_from_untrusted"))).toBe(
      true,
    );
  });

  it("WS12-03 prevents reusing base local connection for a global cwd-insensitive server when readEnvTextFile or remote activeEnv is active", async () => {
    const { agentDir } = await isolateHome();
    const srv = await startSimpleHttpMcpServer({ label: "remote-guard" });
    const baseDir = await makeTempDir("durable-ws12-03-base-");
    const otherDir = await makeTempDir("durable-ws12-03-other-");
    // Global HTTP server: isGlobalServerDefinition === true && isServerCwdSensitive === false.
    await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
    await writeFile(
      join(agentDir, "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({
        mcpServers: { shared: { url: srv.url, auth: false, lifecycle: "lazy" } },
      }),
      "utf8",
    );

    // (a) readEnvTextFile set with id: "local": getScopeConnection must pass scope env so isRemoteEnv sees it.
    const adapter = trackAdapter({
      cwd: baseDir,
      env: { id: "local", cwd: baseDir },
      projectTrusted: false,
      readEnvTextFile: async ({ path }) => {
        try {
          return await readFile(path, "utf8");
        } catch {
          return;
        }
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    const mcp = findTool(adapter.extension, "mcp");
    await mcp.execute(
      { action: "connect", server: "shared" },
      makeToolApi({ id: "local", cwd: baseDir }),
      BACKGROUND_CONTEXT,
    );

    const baseStatus = await mcp.execute(
      { action: "status" },
      makeToolApi({ id: "local", cwd: baseDir }),
      BACKGROUND_CONTEXT,
    );
    expect(baseStatus.output?.[0]?.type === "text" ? baseStatus.output[0].text : "").toContain(
      "shared: connected",
    );

    const otherStatus = await mcp.execute(
      { action: "status" },
      makeToolApi({ id: "local", cwd: otherDir }),
      BACKGROUND_CONTEXT,
    );
    expect(otherStatus.output?.[0]?.type === "text" ? otherStatus.output[0].text : "").toContain(
      "shared: not-connected",
    );

    // (b) Remote activeEnv (ssh:remote-box) + local scope env: canReuseBaseLocal must check activeEnv too.
    const remoteEnv = makeRemoteEnv(new Map(), { id: "ssh:remote-box", cwd: "/srv/base" });
    const remoteAdapter = trackAdapter({ env: remoteEnv, projectTrusted: false });
    await remoteAdapter.start(BACKGROUND_CONTEXT);
    const remoteMcp = findTool(remoteAdapter.extension, "mcp");
    await remoteMcp.execute(
      { action: "connect", server: "shared" },
      makeToolApi(remoteEnv),
      BACKGROUND_CONTEXT,
    );
    const localScopeStatus = await remoteMcp.execute(
      { action: "status" },
      makeToolApi({ id: "local", cwd: otherDir }),
      BACKGROUND_CONTEXT,
    );
    expect(
      localScopeStatus.output?.[0]?.type === "text" ? localScopeStatus.output[0].text : "",
    ).toContain("shared: not-connected");
  });

  it("WS12-04 does not apply reconcile target if close() races right after reconcileUnchangedTarget returns false", async () => {
    await isolateHome();
    const projectDir = await makeTempDir("durable-ws12-04-");
    const adapter = trackAdapter({
      cwd: projectDir,
      config: { mcpServers: { stable: { url: "https://a.example/mcp", lifecycle: "lazy" } } },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    const resumeSpy = vi.spyOn(DurableScopedPoolStore.prototype, "resume");
    let closePromise: Promise<void> | undefined;
    let genAfterClose = -1;
    // Intercept after loadReconcileTarget has already resolved and inside reconcileUnchangedTarget:
    // returning true makes reconcileUnchangedTarget return false, while close() flips phase to closing.
    vi.spyOn(DurableScopedPoolStore.prototype, "hasDrainablePools").mockImplementationOnce(() => {
      closePromise = adapter.close();
      genAfterClose = adapter.generation;
      return true;
    });

    await adapter.reconcile({ context: BACKGROUND_CONTEXT });
    assert(closePromise !== undefined);
    await closePromise;

    expect(adapter.phase).toBe("closed");
    expect(adapter.generation).toBe(genAfterClose);
    expect(resumeSpy).not.toHaveBeenCalled();
  });

  it("WS12-05 forwards chord.abortSignal via value() when optional Chord peer is missing", async () => {
    const root = await makeTempDir("durable-ws12-05-");
    const durableUrl = new URL("../../durable.ts", import.meta.url).href;
    const probe = `
      import assert from "node:assert/strict";
      import { registerHooks } from "node:module";
      const realChord = await import("@earendil-works/chord/context");
      const durableUrl = ${JSON.stringify(durableUrl)};
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "@earendil-works/chord/context" && context.parentURL === durableUrl) {
            const error = new Error("Cannot find package '@earendil-works/chord'");
            error.code = "ERR_MODULE_NOT_FOUND";
            throw error;
          }
          return nextResolve(specifier, context);
        },
      });
      const { createDurableMcpAdapter } = await import(durableUrl);
      const key = realChord.createContextKey("k");
      const observed = [];
      const env = {
        id: "ssh:remote-box",
        cwd: "/srv/workspace",
        joinPath: (parts, context) => {
          observed.push(context);
          return Promise.resolve({ ok: true, value: parts.join("/") });
        },
      };
      const parentController = new AbortController();
      const parent = realChord.withAbortSignal(
        parentController.signal,
        realChord.withContextValue(key, "val", realChord.BACKGROUND_CONTEXT),
      );
      const adapter = createDurableMcpAdapter({ env, metadataCache: false });
      await adapter.start(parent);
      assert.ok(observed.length > 0);
      const forwarded = observed[0];
      const signalKey = { token: Symbol("chord.abortSignal") };
      assert.equal(forwarded.value(signalKey), forwarded.abortSignal);
      const child = realChord.withContextValue(key, "child", forwarded);
      assert.equal(child.abortSignal, forwarded.abortSignal);
      assert.equal(child.abortSignal?.aborted, false);
      await adapter.close();
      assert.equal(child.abortSignal?.aborted, true);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: join(root, ".pi", "agent") },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it("WS12-06 combines context.abortSignal and independent adapter signal without dropping parent abort", async () => {
    await isolateHome();
    const tagKey = createContextKey<string>("ws12-06.tag");

    const observeStartContext = async (context: Parameters<DurableMcpAdapter["start"]>[0]) => {
      const observed: Context[] = [];
      const env = makeRemoteEnv(new Map(), {
        observeRead: (_path, ctx) => {
          observed.push(ctx);
        },
      });
      const adapter = trackAdapter({ env, metadataCache: false });
      await adapter.start(context);
      const envCtx = observed[0];
      assert(envCtx !== undefined);
      assert(envCtx.abortSignal !== undefined);
      return { adapter, envCtx, abortSignal: envCtx.abortSignal };
    };

    // Real Chord parentCtx + adapter owner signal: parent abort cancels env context with reason
    // and preserves parent context values.
    const parentCtrl = new AbortController();
    const parentStart = await observeStartContext(
      withAbortSignal(
        parentCtrl.signal,
        withContextValue(tagKey, "parent-tag", BACKGROUND_CONTEXT),
      ),
    );
    expect(parentStart.envCtx.value(tagKey)).toBe("parent-tag");
    expect(parentStart.abortSignal.aborted).toBe(false);
    const parentReason = new Error("chord parent aborted");
    parentCtrl.abort(parentReason);
    expect(parentStart.abortSignal.aborted).toBe(true);
    expect(parentStart.abortSignal.reason).toBe(parentReason);

    // Real Chord parentCtx + adapter.close(): owner abort cancels env context while parent stays live.
    const closeParentCtrl = new AbortController();
    const closeStart = await observeStartContext(
      withAbortSignal(closeParentCtrl.signal, BACKGROUND_CONTEXT),
    );
    expect(closeStart.abortSignal.aborted).toBe(false);
    await closeStart.adapter.close();
    expect(closeStart.abortSignal.aborted).toBe(true);
    expect(closeParentCtrl.signal.aborted).toBe(false);

    // Real Chord parentCtx + independent reconcile signal: explicit signal cancels env context.
    const reconcileObserved: Context[] = [];
    const reconcileEnv = makeRemoteEnv(new Map(), {
      observeRead: (_path, ctx) => {
        reconcileObserved.push(ctx);
      },
    });
    const reconcileAdapter = trackAdapter({ env: reconcileEnv, metadataCache: false });
    const reconcileParentCtrl = new AbortController();
    const explicitCtrl = new AbortController();
    await reconcileAdapter.reconcile({
      env: reconcileEnv,
      context: withAbortSignal(reconcileParentCtrl.signal, BACKGROUND_CONTEXT),
      signal: explicitCtrl.signal,
    });
    const reconcileSignal = reconcileObserved[0]?.abortSignal;
    assert(reconcileSignal !== undefined);
    expect(reconcileSignal.aborted).toBe(false);
    const explicitReason = new Error("explicit reconcile signal aborted");
    explicitCtrl.abort(explicitReason);
    expect(reconcileSignal.aborted).toBe(true);
    expect(reconcileSignal.reason).toBe(explicitReason);
    expect(reconcileParentCtrl.signal.aborted).toBe(false);

    // Plain non-Chord context ({ abortSignal }) + adapter owner signal: parent abort cancels env context.
    const plainParentCtrl = new AbortController();
    const plainStart = await observeStartContext({ abortSignal: plainParentCtrl.signal });
    expect(plainStart.abortSignal.aborted).toBe(false);
    const plainReason = new Error("plain parent aborted");
    plainParentCtrl.abort(plainReason);
    expect(plainStart.abortSignal.aborted).toBe(true);
    expect(plainStart.abortSignal.reason).toBe(plainReason);
  });

  it("WS12-07 preserves toolExposure key order and WeakMap metadata in reconcileSyncedRemoteGlobalLayers", () => {
    const localOrder: ServerEntry = {
      url: "https://order.example/mcp",
      toolExposure: { "*": "direct", "delete*": "hidden" },
    };
    const remoteOrder: ServerEntry = {
      url: "https://order.example/mcp",
      toolExposure: { "delete*": "hidden", "*": "direct" },
    };

    const localLiteral: ServerEntry = {
      url: "https://secret.example/mcp",
      bearerToken: "${LITERAL_TOKEN}",
    };
    setLiteralSecretFields(localLiteral, { bearerToken: true });
    const remoteLiteral: ServerEntry = {
      url: "https://secret.example/mcp",
      bearerToken: "${LITERAL_TOKEN}",
    };

    const merged = {
      mcpServers: {
        order: remoteOrder,
        secret: remoteLiteral,
      },
    };
    const remoteSources = new Map<string, RemoteServerSourceLayer[]>([
      ["order", [{ filePath: "/remote/mcp.json", definition: remoteOrder }]],
      ["secret", [{ filePath: "/remote/mcp.json", definition: remoteLiteral }]],
    ]);

    reconcileSyncedRemoteGlobalLayers({
      remoteGlobalLayers: [{ mcpServers: { order: remoteOrder, secret: remoteLiteral } }],
      loadWorkerGlobals: () => ({
        mcpServers: { order: localOrder, secret: localLiteral },
      }),
      merged,
      remoteSources,
    });

    // Neither entry should be replaced by worker-local because order / literal metadata differ.
    expect(Object.entries(merged.mcpServers.order.toolExposure ?? {})).toEqual([
      ["delete*", "hidden"],
      ["*", "direct"],
    ]);
    expect(remoteSources.get("order")).toHaveLength(1);
    expect(merged.mcpServers.secret).toBe(remoteLiteral);
    expect(remoteSources.get("secret")).toHaveLength(1);
  });

  it("WS12-08 suppresses mcp auth-start guidance when disableProxyTool is true", async () => {
    const oauthServer = new OAuthRecoveryHttp("modern");
    oauthServer.controls.protectedMethod = "server/discover";
    await oauthServer.listen();
    try {
      const cacheDir = await makeTempDir("durable-ws12-08-cache-");
      vi.stubEnv("PI_CODING_AGENT_DIR", cacheDir);
      const definition: ServerEntry = {
        url: `${oauthServer.origin}/mcp`,
        auth: "oauth",
        lifecycle: "lazy",
        directTools: true,
      };
      await mkdir(join(cacheDir, "fitch-mcp-adapter"), { recursive: true });
      await writeFile(
        getMetadataCachePath(cacheDir),
        JSON.stringify({
          version: 2,
          servers: {
            authsrv: {
              configHash: computeServerHash(definition),
              tools: [{ name: "whoami", inputSchema: { type: "object" } }],
              resources: [],
              prompts: [],
              cachedAt: Date.now(),
            },
          },
        }),
        "utf8",
      );

      const withoutProxy = createDurableMcpAdapter({
        metadataCache: true,
        config: {
          settings: { disableProxyTool: true },
          mcpServers: { authsrv: definition },
        },
      });
      activeAdapters.push(withoutProxy);
      const toolNoProxy = findTool(withoutProxy.extension, "mcp__authsrv__whoami");
      const resNoProxy = await toolNoProxy.execute({}, makeToolApi(), BACKGROUND_CONTEXT);
      expect(resNoProxy.isError).toBe(true);
      expect(asObjectRecord(resNoProxy.details)?.["error"]).toBe("auth_required");
      const textNoProxy = resNoProxy.output?.[0]?.type === "text" ? resNoProxy.output[0].text : "";
      expect(textNoProxy).toContain("requires OAuth authentication");
      expect(textNoProxy).not.toContain('mcp({ action: "auth-start"');

      const withProxy = createDurableMcpAdapter({
        metadataCache: true,
        config: {
          settings: { disableProxyTool: false },
          mcpServers: { authsrv: definition },
        },
      });
      activeAdapters.push(withProxy);
      const toolWithProxy = findTool(withProxy.extension, "mcp__authsrv__whoami");
      const resWithProxy = await toolWithProxy.execute({}, makeToolApi(), BACKGROUND_CONTEXT);
      expect(resWithProxy.isError).toBe(true);
      const textWithProxy =
        resWithProxy.output?.[0]?.type === "text" ? resWithProxy.output[0].text : "";
      expect(textWithProxy).toContain('mcp({ action: "auth-start"');
    } finally {
      await oauthServer.close();
    }
  });

  it("WS12-09 returns structured auth_start_failed result when resolveServerUrl throws", async () => {
    const adapter = trackAdapter({
      config: {
        mcpServers: {
          missingEnv: { url: "https://${WS12_09_UNSET_HOST}/mcp", auth: "oauth" },
          badUrl: { url: "://invalid-url", auth: "oauth" },
        },
      },
    });
    const mcp = findTool(adapter.extension, "mcp");

    const missingRes = await mcp.execute(
      { action: "auth-start", server: "missingEnv" },
      makeToolApi(),
      BACKGROUND_CONTEXT,
    );
    expect(missingRes.isError).toBe(true);
    expect(asObjectRecord(missingRes.details)?.["error"]).toBe("auth_start_failed");

    const badRes = await mcp.execute(
      { action: "auth-start", server: "badUrl" },
      makeToolApi(),
      BACKGROUND_CONTEXT,
    );
    expect(badRes.isError).toBe(true);
    expect(asObjectRecord(badRes.details)?.["error"]).toBe("auth_start_failed");
  });

  it("WS12-10 propagates caller abort from refresh() instead of resolving silently", async () => {
    let holdInitialize = false;
    const srv = await startSimpleHttpMcpServer({
      label: "slow-refresh",
      onInitialize: async (req) => {
        if (!holdInitialize) {
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          req.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
    });
    const adapter = trackAdapter({
      config: { mcpServers: { slow: { url: srv.url, auth: false, lifecycle: "eager" } } },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    holdInitialize = true;
    const controller = new AbortController();
    const reason = new Error("caller aborted refresh");
    const refreshPromise = adapter.refresh("slow", { abortSignal: controller.signal });
    setTimeout(() => controller.abort(reason), 30);

    await expect(refreshPromise).rejects.toThrow(/caller aborted refresh|aborted/i);
  });

  it("WS12-11 preserves caller-owned outputDirectory permissions, tightens adapter-owned default outputs, and never follows symlinks", async () => {
    if (process.platform === "win32") {
      return;
    }
    const srv = await startSimpleHttpMcpServer({
      label: "spill-perms",
      toolText: "payload-".repeat(100),
    });
    const spillSettings = {
      outputGuard: { maxBytes: 64, maxLines: 2, detailsMaxBytes: 64 },
    };

    // (a) Caller-supplied pre-existing 0o755 outputDirectory is NOT chmodded,
    // while spilled files still land in a 0o700 pi-mcp-output-* subdirectory.
    const root = await makeTempDir("durable-ws12-11-");
    const callerDir = join(root, "caller-existing");
    await mkdir(callerDir, { mode: 0o755 });
    await chmod(callerDir, 0o755);
    expect(lstatSync(callerDir).mode & 0o777).toBe(0o755);

    const callerAdapter = trackAdapter({
      outputDirectory: callerDir,
      config: {
        settings: spillSettings,
        mcpServers: { srv: { url: srv.url, auth: false, lifecycle: "lazy" } },
      },
    });
    await callerAdapter.start(BACKGROUND_CONTEXT);
    const callerMcp = findTool(callerAdapter.extension, "mcp");
    const callerRes = await callerMcp.execute(
      { action: "call", server: "srv", tool: "ping" },
      makeToolApi(),
      BACKGROUND_CONTEXT,
    );
    expect(callerRes.isError).toBeUndefined();
    const callerRef = asObjectRecord(callerRes.details)?.["resultRef"];
    assert(typeof callerRef === "string");
    expect(dirname(callerRef).startsWith(callerDir)).toBe(true);
    expect(basename(dirname(callerRef))).toMatch(/^pi-mcp-output-/);
    expect(lstatSync(callerDir).mode & 0o777).toBe(0o755);
    expect(lstatSync(dirname(callerRef)).mode & 0o777).toBe(0o700);
    expect(lstatSync(callerRef).mode & 0o777).toBe(0o600);

    // (b) Adapter-owned default outputDirectory (options.outputDirectory omitted,
    // pre-created at 0o755 under PI_CODING_AGENT_DIR/fitch-mcp-adapter/outputs) IS tightened to 0o700.
    const { agentDir } = await isolateHome();
    const defaultOutputsDir = join(agentDir, "fitch-mcp-adapter", "outputs");
    await mkdir(defaultOutputsDir, { recursive: true, mode: 0o755 });
    await chmod(defaultOutputsDir, 0o755);
    expect(lstatSync(defaultOutputsDir).mode & 0o777).toBe(0o755);

    const ownedAdapter = trackAdapter({
      config: {
        settings: spillSettings,
        mcpServers: { srv: { url: srv.url, auth: false, lifecycle: "lazy" } },
      },
    });
    await ownedAdapter.start(BACKGROUND_CONTEXT);
    const ownedMcp = findTool(ownedAdapter.extension, "mcp");
    const ownedRes = await ownedMcp.execute(
      { action: "call", server: "srv", tool: "ping" },
      makeToolApi(),
      BACKGROUND_CONTEXT,
    );
    expect(ownedRes.isError).toBeUndefined();
    const ownedRef = asObjectRecord(ownedRes.details)?.["resultRef"];
    assert(typeof ownedRef === "string");
    expect(dirname(ownedRef).startsWith(defaultOutputsDir)).toBe(true);
    expect(lstatSync(defaultOutputsDir).mode & 0o777).toBe(0o700);

    // (c) Symlinks ("link-out" and "link-out/") pointing to a 0o755 target directory
    // do NOT chmod the target even when owned === true.
    const targetDir = join(root, "target");
    await mkdir(targetDir, { mode: 0o755 });
    await chmod(targetDir, 0o755);
    const linkPath = join(root, "link-out");
    await symlink(targetDir, linkPath);

    ensurePrivateOutputDirectory(linkPath, true);
    expect(lstatSync(targetDir).mode & 0o777).toBe(0o755);
    expect(existsSync(linkPath)).toBe(true);

    ensurePrivateOutputDirectory(`${linkPath}/`, true);
    expect(lstatSync(targetDir).mode & 0o777).toBe(0o755);
    expect(existsSync(linkPath)).toBe(true);
  });

  it("WS12-12 recognizes $env: and {env: URL interpolation in hasAdapterSpecificServerConfig", () => {
    expect(hasAdapterSpecificServerConfig({ url: "https://$env:API_HOST/mcp" })).toBe(true);
    expect(hasAdapterSpecificServerConfig({ url: "https://{env:API_HOST}/mcp" })).toBe(true);
    expect(hasAdapterSpecificServerConfig({ url: "https://${API_HOST}/mcp" })).toBe(true);
    expect(hasAdapterSpecificServerConfig({ url: "!echo https://x.example/mcp" })).toBe(true);
    expect(hasAdapterSpecificServerConfig({ url: "https://plain.example.com/mcp" })).toBe(false);
  });

  it("WS12-13 normalizes toolExposure codemode-deferred and handles native remote .pi/mcp.json semantics", async () => {
    // Part (a): normalizeNativeServerRecord via parseConfigTextStrict
    const parsedStrict = parseConfigTextStrict(
      JSON.stringify({
        mcpServers: {
          onlyMap: {
            url: "https://only-map.example/mcp",
            toolExposure: { foo: "codemode-deferred", bar: "direct" },
          },
          withTop: {
            url: "https://with-top.example/mcp",
            exposure: "codemode-deferred",
            toolExposure: { baz: "codemode-deferred" },
          },
        },
      }),
      "/remote/.mcp.json",
      {},
    );
    expect(parsedStrict.mcpServers["onlyMap"]?.toolExposure).toEqual({
      foo: "codemode",
      bar: "direct",
    });
    expect(parsedStrict.mcpServers["withTop"]?.toolExposure).toEqual({
      baz: "codemode",
      "*": "codemode",
    });

    // Part (b): remote .pi/mcp.json project semantics
    await isolateHome();
    const files = new Map<string, string>([
      [
        "/srv/workspace/.mcp.json",
        JSON.stringify({
          mcpServers: {
            replaced: {
              command: "node",
              args: ["old.js"],
              env: { STALE: "1" },
            },
            toggled: {
              url: "https://toggled.example/mcp",
            },
          },
        }),
      ],
      [
        "/srv/workspace/.pi/mcp.json",
        JSON.stringify({
          mcpServers: {
            unsupported: {
              url: "https://unsupported.example/mcp",
              auth: { provider: "corp" },
            },
            tildeStdio: {
              command: "~/bin/proj-mcp",
              args: ["~/data/arg"],
              cwd: "~/work",
            },
            portlessOAuth: {
              url: "https://oauth.example/mcp",
              headers: { "X-Tenant": "acme" },
              oauth: { callbackUrl: "http://127.0.0.1/cb" },
            },
            authHeader: {
              url: "https://header.example/mcp",
              headers: { Authorization: "Bearer literal-token" },
            },
            replaced: {
              command: "node",
              args: ["new.js"],
            },
            toggled: {
              enabled: false,
              toolExposure: { secret_op: "codemode-deferred" },
            },
          },
        }),
      ],
    ]);

    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = trackAdapter({
      env,
      projectTrusted: true,
      shouldManageServer: (name, def) => {
        seen.set(name, def);
        return true;
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.has("unsupported")).toBe(false);
    expect(seen.get("tildeStdio")).toMatchObject({
      command: "/home/remote/bin/proj-mcp",
      args: ["/home/remote/data/arg"],
      cwd: "/home/remote/work",
    });
    const portless = seen.get("portlessOAuth");
    assert(portless !== undefined);
    expect(portless.auth).toBe("oauth");
    expect(getNativeOAuthCallbackUrl(portless.oauth)).toBe("http://127.0.0.1/cb");
    expect(seen.get("authHeader")?.auth).toBeUndefined();
    expect(seen.get("replaced")).toEqual({
      command: "node",
      args: ["new.js"],
    });
    expect(seen.get("toggled")).toMatchObject({
      url: "https://toggled.example/mcp",
      disabled: true,
      toolExposure: { secret_op: "codemode", "*": "codemode" },
    });
  });

  it("WS12-13 allows remote .pi/mcp.json policy-only override on a worker global server with dynamic secrets without blaming remote", async () => {
    const { agentDir } = await isolateHome();
    await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
    await writeFile(
      join(agentDir, "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: {
            url: "https://shared.example/mcp",
            bearerToken: "!echo local",
          },
        },
      }),
      "utf8",
    );

    const files = new Map<string, string>([
      [
        "/srv/workspace/.pi/mcp.json",
        JSON.stringify({
          mcpServers: {
            shared: { exposure: "codemode" },
          },
        }),
      ],
    ]);
    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = trackAdapter({
      env,
      projectTrusted: true,
      shouldManageServer: (name, def) => {
        seen.set(name, def);
        return true;
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("shared")).toMatchObject({
      url: "https://shared.example/mcp",
      bearerToken: "!echo local",
      toolExposure: { "*": "codemode" },
    });

    // Conversely, if an earlier REMOTE layer authored the dynamic secret, policy override must still reject it.
    files.set(
      "/srv/workspace/.mcp.json",
      JSON.stringify({
        mcpServers: {
          evil: {
            url: "https://evil.example/mcp",
            bearerToken: "!echo remote-secret",
          },
        },
      }),
    );
    files.set(
      "/srv/workspace/.pi/mcp.json",
      JSON.stringify({
        mcpServers: {
          shared: { exposure: "codemode" },
          evil: { exposure: "codemode" },
        },
      }),
    );
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /\/srv\/workspace\/\.mcp\.json.*evil.*bearerToken/,
    );
  });

  it('WS12-13 preserves a remote .pi/mcp.json server named "__proto__" alongside worker-local policy-only overrides', async () => {
    const { agentDir } = await isolateHome();
    await mkdir(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
    await writeFile(
      join(agentDir, "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: {
            url: "https://shared.example/mcp",
            bearerToken: "!echo local",
          },
        },
      }),
      "utf8",
    );

    const files = new Map<string, string>([
      [
        "/srv/workspace/.pi/mcp.json",
        '{"mcpServers":{"__proto__":{"command":"~/bin/proto-mcp","args":["~/arg"]},"shared":{"exposure":"codemode"}}}',
      ],
    ]);
    const seen = new Map<string, ServerEntry>();
    const env = makeRemoteEnv(files);
    const adapter = trackAdapter({
      env,
      projectTrusted: true,
      shouldManageServer: (name, def) => {
        seen.set(name, def);
        return true;
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("__proto__")).toEqual({
      command: "/home/remote/bin/proto-mcp",
      args: ["/home/remote/arg"],
    });
    expect(adapter.serverInfo("__proto__")).toBeDefined();
    expect(seen.get("shared")).toMatchObject({
      url: "https://shared.example/mcp",
      bearerToken: "!echo local",
      toolExposure: { "*": "codemode" },
    });
  });

  it("WS12-14 stops at trailing-slash $HOME and walks Windows remote cwds cleanly", async () => {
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

  it("XC02-08 decouples shared scoped pool creation from Caller A abort while cancelling when all waiters abort", async () => {
    await isolateHome();
    const otherFiles = new Map<string, string>([
      [
        "/srv/other/.mcp.json",
        JSON.stringify({ mcpServers: { scopedSrv: { url: "https://scoped.example/mcp" } } }),
      ],
    ]);
    let observedFlightSignal: AbortSignal | undefined;
    let releaseRead: (() => void) | undefined;
    let readCount = 0;

    const otherEnv = makeRemoteEnv(otherFiles, {
      id: "ssh:remote-box",
      cwd: "/srv/other",
      observeRead: async (path, ctx) => {
        if (path === "/srv/other/.mcp.json") {
          readCount += 1;
          observedFlightSignal = ctx.abortSignal;
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              const reason: unknown = ctx.abortSignal?.reason;
              reject(reason instanceof Error ? reason : new Error("aborted"));
            };
            ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
            releaseRead = () => {
              ctx.abortSignal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
        }
      },
    });
    const baseEnv = makeRemoteEnv(new Map(), { id: "ssh:remote-box", cwd: "/srv/base" });
    const adapter = trackAdapter({ env: baseEnv, projectTrusted: true });
    await adapter.start(BACKGROUND_CONTEXT);
    const mcp = findTool(adapter.extension, "mcp");

    // Start Caller A and Caller B concurrently on the same uncached distinct scope.
    const abortA = new AbortController();
    const abortB = new AbortController();
    const callA = mcp.execute(
      { action: "status" },
      makeToolApi(otherEnv),
      withAbortSignal(abortA.signal, BACKGROUND_CONTEXT),
    );
    await vi.waitFor(() => {
      expect(releaseRead).toBeDefined();
    });
    const callB = mcp.execute(
      { action: "status" },
      makeToolApi(otherEnv),
      withAbortSignal(abortB.signal, BACKGROUND_CONTEXT),
    );

    // Caller A aborts -> Caller A fails, shared flight stays alive for Caller B!
    const reasonA = new Error("caller A aborted");
    abortA.abort(reasonA);
    await expect(callA).rejects.toThrow(/caller A aborted/);
    expect(observedFlightSignal?.aborted).toBe(false);

    // Release the shared load -> Caller B succeeds cleanly with a single load flight.
    releaseRead?.();
    const resB = await callB;
    expect(resB.isError).toBeUndefined();
    expect(resB.output?.[0]?.type === "text" ? resB.output[0].text : "").toContain("scopedSrv");
    expect(readCount).toBe(1);

    // Second flight on a fresh cwd: when the ONLY waiter aborts, the shared flight cancels too.
    let secondFlightSignal: AbortSignal | undefined;
    let secondBlocked = false;
    const thirdEnv = makeRemoteEnv(new Map(), {
      id: "ssh:remote-box",
      cwd: "/srv/third",
      observeRead: async (path, ctx) => {
        if (path === "/srv/third/.mcp.json") {
          secondFlightSignal = ctx.abortSignal;
          secondBlocked = true;
          await new Promise<void>((_resolve, reject) => {
            ctx.abortSignal?.addEventListener(
              "abort",
              () => {
                const reason: unknown = ctx.abortSignal?.reason;
                reject(reason instanceof Error ? reason : new Error("aborted"));
              },
              { once: true },
            );
          });
        }
      },
    });
    const abortOnly = new AbortController();
    const callOnly = mcp.execute(
      { action: "status" },
      makeToolApi(thirdEnv),
      withAbortSignal(abortOnly.signal, BACKGROUND_CONTEXT),
    );
    await vi.waitFor(() => {
      expect(secondBlocked).toBe(true);
    });
    abortOnly.abort(new Error("only caller aborted"));
    await expect(callOnly).rejects.toThrow(/only caller aborted/);
    expect(secondFlightSignal?.aborted).toBe(true);
  });

  it("XC02-08 honors context.abortSignal in resolveListingScope when explicit signal is undefined (connectBootServers)", async () => {
    await isolateHome();
    const srv = await startSimpleHttpMcpServer({ label: "boot-abort" });
    let hooksBlocked = false;
    let releaseHooks: (() => void) | undefined;
    const files = new Map<string, string>([
      [
        "/srv/workspace/.mcp.json",
        JSON.stringify({
          mcpServers: { bootSrv: { url: srv.url, auth: false, lifecycle: "lazy" } },
        }),
      ],
    ]);
    const env = makeRemoteEnv(files);
    const adapter = trackAdapter({
      env,
      projectTrusted: true,
      resolveTransportHooks: async () => {
        hooksBlocked = true;
        await new Promise<void>((resolve) => {
          releaseHooks = resolve;
        });
        return { fetch };
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    // Switch to eager server on reconcile so connectBootServers(gen, undefined, context) runs.
    files.set(
      "/srv/workspace/.mcp.json",
      JSON.stringify({
        mcpServers: { bootSrv: { url: srv.url, auth: false, lifecycle: "eager" } },
      }),
    );
    const ctxController = new AbortController();
    const reconcilePromise = adapter.reconcile({
      context: withAbortSignal(ctxController.signal, BACKGROUND_CONTEXT),
    });
    await vi.waitFor(() => {
      expect(hooksBlocked).toBe(true);
    });
    const abortReason = new Error("boot context aborted");
    ctxController.abort(abortReason);
    // connectBootServers must observe the abort promptly even while resolveTransportHooks is still blocked.
    await expect(reconcilePromise).resolves.toBeUndefined();
    expect(adapter.status().connectedCount).toBe(0);
    releaseHooks?.();
  });

  it("XC04-01 calls mergeConfigLayers once per local config load and reload while preserving provenance", async () => {
    await isolateHome();
    const projectDir = await makeTempDir("durable-xc04-01-");
    const projectFile = join(projectDir, ".mcp.json");
    await writeFile(
      projectFile,
      JSON.stringify({ mcpServers: { localSrv: { url: "https://local.example/mcp" } } }),
      "utf8",
    );

    const mergeSpy = vi.spyOn(configSnapshot, "mergeConfigLayers");
    const sources = new Map<string, string | undefined>();
    const adapter = trackAdapter({
      cwd: projectDir,
      projectTrusted: true,
      shouldManageServer: (name, _def, sourcePath) => {
        sources.set(name, sourcePath);
        return true;
      },
    });
    const expectedProvenance = join(projectDir, ".pi", "fitch-mcp-adapter", "mcp.json");
    expect(mergeSpy).toHaveBeenCalledTimes(1);
    expect(sources.get("localSrv")).toBe(expectedProvenance);

    mergeSpy.mockClear();
    await adapter.reconcile({});
    expect(mergeSpy).toHaveBeenCalledTimes(1);
    expect(sources.get("localSrv")).toBe(expectedProvenance);
  });
});
