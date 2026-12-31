import { chmod, lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import { getMetadataCachePath } from "../../agent-dir.ts";
import type { ServerEntry } from "../../config-types.ts";
import { ensurePrivateOutputDirectory, formatDurableToolCallOutcome } from "../../durable-pools.ts";
import { asObjectRecord } from "../../mcp-output-values.ts";
import { computeServerHash, loadMetadataCache } from "../../metadata-cache.ts";
import {
  findTool,
  isolateHome,
  makeToolApi,
  resetDurableTestGlobals,
  startHttpMcpServer,
  textOf,
  trackAdapter,
} from "./durable-adapter-harness.ts";

afterEach(resetDurableTestGlobals);

const env = { id: "ssh:machine", cwd: "/workspace" };

describe("Durable results and catalog cache", () => {
  it("cancels in-flight MCP tool calls via native context.abortSignal", async () => {
    const started = Promise.withResolvers<undefined>();
    const disconnected = Promise.withResolvers<undefined>();
    const srv = await startHttpMcpServer({
      serverLabel: "slow",
      onToolCall: async (response) => {
        response.once("close", () => disconnected.resolve(undefined));
        started.resolve(undefined);
        await disconnected.promise;
      },
    });
    const dir = await makeTempDir("durable-abort-");
    const adapter = trackAdapter({
      cwd: dir,
      config: {
        mcpServers: {
          slow: { url: srv.url, auth: false, lifecycle: "eager" },
        },
      },
    });

    await adapter.start();
    const tool = findTool(adapter.extension, "mcp__slow__whoami");
    const controller = new AbortController();
    const pending = tool.execute({}, makeToolApi(), {
      abortSignal: controller.signal,
    });
    await started.promise;
    const reason = new Error("user cancelled");
    controller.abort(reason);
    await expect(pending).rejects.toThrow(reason.message);
    await disconnected.promise;
  });

  it("persists spilled output across adapter close and recreation via outputDirectory read-result", async () => {
    const srv = await startHttpMcpServer({ serverLabel: "spiller" });
    const dir = await makeTempDir("durable-output-");
    const outputDir = join(dir, "saved-outputs");
    const config = {
      settings: {
        outputGuard: { maxBytes: 120, maxLines: 5 },
      },
      mcpServers: {
        spiller: { url: srv.url, auth: false as const, lifecycle: "eager" as const },
      },
    };

    const adapter1 = trackAdapter({
      cwd: dir,
      outputDirectory: outputDir,

      config,
    });
    await adapter1.start();
    const bigRes = await findTool(adapter1.extension, "mcp__spiller__whoami").execute(
      { pad: 400 },
      makeToolApi(),
      {},
    );
    const details = asObjectRecord(bigRes.details);
    const guard = asObjectRecord(details?.["outputGuard"]);
    const savedRef = details?.["resultRef"] ?? guard?.["outputPath"];
    expect(savedRef).toBeTypeOf("string");
    await adapter1.close();

    const adapter2 = trackAdapter({
      cwd: dir,
      outputDirectory: outputDir,
      config: {
        mcpServers: {
          spiller: { url: srv.url, auth: false, lifecycle: "lazy" },
        },
      },
    });
    const gateway = findTool(adapter2.extension, "mcp");
    const readBack = await gateway.execute(
      { action: "read-result", ref: savedRef, offset: 0, limit: 200 },
      makeToolApi(),
      {},
    );
    expect(readBack.isError).not.toBe(true);
    expect(textOf(readBack)).toContain("spiller:none:");
  });

  it("hydrates lazy tools from metadata cache at turn zero without contacting the server until first call", async () => {
    let httpRequests = 0;
    const srv = await startHttpMcpServer({
      serverLabel: "cached-srv",
      onHeader: () => {
        httpRequests += 1;
      },
    });
    const dir = await makeTempDir("durable-cache-");
    const agentDir = await makeTempDir("durable-agent-dir-");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const create = (lifecycle: "eager" | "lazy") =>
      trackAdapter({
        cwd: dir,
        metadataCache: true,
        config: { mcpServers: { cached: { url: srv.url, auth: false, lifecycle } } },
      });
    const adapter1 = create("eager");
    await adapter1.start();
    expect(httpRequests).toBeGreaterThan(0);
    await adapter1.close();

    await vi.waitFor(() => {
      expect(loadMetadataCache(true, undefined, agentDir)?.servers["cached"]).toBeDefined();
    });
    httpRequests = 0;

    for (const routed of [{ env }, { resolveTransportHooks: () => ({ fetch }) }]) {
      const isolated = trackAdapter({
        ...routed,
        cwd: dir,
        metadataCache: true,
        config: { mcpServers: { cached: { url: srv.url, auth: false, lifecycle: "lazy" } } },
      });
      expect(isolated.extension.tools?.map(({ name }) => name)).not.toContain(
        "mcp__cached__whoami",
      );
    }

    const adapter2 = create("lazy");
    const cachedTool = findTool(adapter2.extension, "mcp__cached__whoami");
    expect(httpRequests).toBe(0);

    const res = await cachedTool.execute({}, makeToolApi(), {});
    expect(res.isError).not.toBe(true);
    expect(res.structuredOutput).toEqual({ label: "cached-srv", account: "none" });
    expect(httpRequests).toBeGreaterThan(0);
  });

  it("applies new output settings to an existing remote connection on reconcile", async () => {
    const onInitialize = vi.fn<() => Promise<void>>(async () => {});
    const { url } = await startHttpMcpServer({ serverLabel: "retained", onInitialize });
    const settings = { outputGuard: { maxBytes: 4096 } };
    const adapter = trackAdapter({
      env,
      outputDirectory: await makeTempDir("durable-reconcile-"),
      config: {
        settings,
        mcpServers: { work: { url, auth: false, lifecycle: "eager" } },
      },
      resolveTransportHooks: () => ({ fetch }),
    });
    await adapter.start();
    const call = () =>
      findTool(adapter.extension, "mcp__work__whoami").execute({ pad: 400 }, makeToolApi(env), {});
    expect(textOf(await call())).toContain("x".repeat(400));
    settings.outputGuard = { maxBytes: 120 };
    await adapter.reconcile();
    const result = await call();
    expect(textOf(result)).not.toContain("x".repeat(400));
    expect(asObjectRecord(result.details)?.["resultRef"]).toBeTypeOf("string");
    expect(onInitialize).toHaveBeenCalledOnce();
  });

  it("parses structuredOutput from un-truncated rendered JSON while keeping saved resultRef preview", async () => {
    const outDir = await makeTempDir("durable-");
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

  it("disables local metadata cache read/write when PI_CODING_AGENT_DIR is inside an untrusted cwd", async () => {
    const projectDir = await makeTempDir("durable-proj-");
    const inProjectAgentDir = join(projectDir, ".pi-agent");
    await mkdir(join(inProjectAgentDir, "fitch-mcp-adapter"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", inProjectAgentDir);

    const srv = await startHttpMcpServer({ serverLabel: "cache-guard" });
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

    const untrusted = trackAdapter({
      cwd: projectDir,
      projectTrusted: false,
      metadataCache: true,
      config: { mcpServers: { srv: definition } },
    });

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
    const trusted = trackAdapter({
      cwd: projectDir,
      projectTrusted: true,
      metadataCache: true,
      config: { mcpServers: { srv: definition } },
    });
    expect(trusted.status().servers[0]?.catalogKnown).toBe(true);
    expect(trusted.extension.tools?.some((t) => t.name.includes("seeded_from_untrusted"))).toBe(
      true,
    );
  });

  it.skipIf(process.platform === "win32")(
    "preserves caller-owned outputDirectory permissions, tightens adapter-owned default outputs, and never follows symlinks",
    async () => {
      const srv = await startHttpMcpServer({ serverLabel: "spill-perms" });
      const spillSettings = {
        outputGuard: { maxBytes: 64, maxLines: 2, detailsMaxBytes: 64 },
      };

      // (a) Caller-supplied pre-existing 0o755 outputDirectory is NOT chmodded,
      // while spilled files still land in a 0o700 pi-mcp-output-* subdirectory.
      const root = await makeTempDir("durable-");
      const callerDir = join(root, "caller-existing");
      await mkdir(callerDir, { mode: 0o755 });
      await chmod(callerDir, 0o755);
      expect((await lstat(callerDir)).mode & 0o777).toBe(0o755);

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
        { action: "call", server: "srv", tool: "whoami", args: { pad: 800 } },
        makeToolApi(),
        BACKGROUND_CONTEXT,
      );
      expect(callerRes.isError).toBeUndefined();
      const callerRef = asObjectRecord(callerRes.details)?.["resultRef"];
      assert(typeof callerRef === "string");
      expect(dirname(callerRef).startsWith(callerDir)).toBe(true);
      expect(basename(dirname(callerRef))).toMatch(/^pi-mcp-output-/);
      expect((await lstat(callerDir)).mode & 0o777).toBe(0o755);
      expect((await lstat(dirname(callerRef))).mode & 0o777).toBe(0o700);
      expect((await lstat(callerRef)).mode & 0o777).toBe(0o600);

      // (b) Adapter-owned default outputDirectory (options.outputDirectory omitted,
      // pre-created at 0o755 under PI_CODING_AGENT_DIR/fitch-mcp-adapter/outputs) IS tightened to 0o700.
      const { agentDir } = await isolateHome();
      const defaultOutputsDir = join(agentDir, "fitch-mcp-adapter", "outputs");
      await mkdir(defaultOutputsDir, { recursive: true, mode: 0o755 });
      await chmod(defaultOutputsDir, 0o755);
      expect((await lstat(defaultOutputsDir)).mode & 0o777).toBe(0o755);

      const ownedAdapter = trackAdapter({
        config: {
          settings: spillSettings,
          mcpServers: { srv: { url: srv.url, auth: false, lifecycle: "lazy" } },
        },
      });
      await ownedAdapter.start(BACKGROUND_CONTEXT);
      const ownedMcp = findTool(ownedAdapter.extension, "mcp");
      const ownedRes = await ownedMcp.execute(
        { action: "call", server: "srv", tool: "whoami", args: { pad: 800 } },
        makeToolApi(),
        BACKGROUND_CONTEXT,
      );
      expect(ownedRes.isError).toBeUndefined();
      const ownedRef = asObjectRecord(ownedRes.details)?.["resultRef"];
      assert(typeof ownedRef === "string");
      expect(dirname(ownedRef).startsWith(defaultOutputsDir)).toBe(true);
      expect((await lstat(defaultOutputsDir)).mode & 0o777).toBe(0o700);

      // (c) Symlinks ("link-out" and "link-out/") pointing to a 0o755 target directory
      // do NOT chmod the target even when owned === true.
      const targetDir = join(root, "target");
      await mkdir(targetDir, { mode: 0o755 });
      await chmod(targetDir, 0o755);
      const linkPath = join(root, "link-out");
      await symlink(targetDir, linkPath);

      ensurePrivateOutputDirectory(linkPath, true);
      expect((await lstat(targetDir)).mode & 0o777).toBe(0o755);

      ensurePrivateOutputDirectory(`${linkPath}/`, true);
      expect((await lstat(targetDir)).mode & 0o777).toBe(0o755);
    },
  );
});
