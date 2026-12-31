import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, glob, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildFacet, discoverPlugins } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT as context,
  defineFacet,
  memoryLinkPair,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { PublicAddresses } from "@earendil-works/pi-roam/v1/server";
import { OAuthReturnReceiver } from "@earendil-works/pi-roam/v1/server/auth";
import {
  builtInPlugin,
  ids,
  pluginFacet,
  runTool,
  testPlugin,
} from "@earendil-works/pi-roam/v1/testing";
import { WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import manifest from "../../package.json" with { type: "json" };
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import { OAuthRecoveryHttp } from "../fixtures/oauth-recovery-http.ts";

const session = ids.session("session");
const directory = await mkdtemp(join(tmpdir(), "mcp-roam-"));
const pkg = join(directory, "package");
const pluginDir = join(pkg, "roam");
const installed = join(directory, "node_modules", manifest.name);

beforeAll(async () => {
  // Chord installs production dependencies without running the Git checkout's prepare script.
  await cp("roam", pluginDir, { recursive: true });
  for await (const file of glob([
    "*.ts",
    "package.json",
    "docs/client-metadata.json",
    "mcp-keyring-helper.cjs",
  ])) {
    await cp(file, join(pkg, file));
  }
  // npm ships only the compiled SDK. Keep the actual files under node_modules.
  for (const file of ["roam", "package.json", "dist"]) {
    await cp(file, join(installed, file), { recursive: true });
  }
  for (const name of Object.keys(manifest.dependencies)) {
    const link = join(directory, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(resolve("node_modules", name), link, "junction");
  }
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

function supportsPiRoamCli(nodeVersion: string): boolean {
  const [major = 0, minor = 0, patch = 0] = nodeVersion.split(".").map(Number);
  if (major !== 26) {
    return major > 26;
  }
  if (minor !== 15) {
    return minor > 15;
  }
  return patch >= 1;
}

it("discovers and builds all Pi Roam plugin facets in the Git layout", async () => {
  const { plugins, problems } = await discoverPlugins(
    [directory],
    { kinds: ["server", "worker", "web"] },
    context,
  );
  expect(problems).toEqual([]);
  const found = plugins.find(({ dir }) => basename(dir) === "roam");
  assert(found !== undefined, "Expected discovered fitchmultz.mcpadapter plugin");
  const api = { name: "@earendil-works/pi-roam", versions: ["v1"] };
  const facets = [
    {
      kind: "server" as const,
      platform: "node" as const,
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/server",
        "@earendil-works/pi-roam/v1/server/auth",
        "@earendil-works/pi-roam/v1/server/secrets",
      ],
    },
    {
      kind: "worker" as const,
      platform: "node" as const,
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/worker",
        "@earendil-works/pi-roam/v1/worker/environments",
        "@earendil-works/pi-roam/v1/worker/harness",
      ],
    },
    {
      kind: "web" as const,
      platform: "browser" as const,
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/web",
        "@earendil-works/pi-roam/v1/web/transcript",
        "react",
        "react/jsx-runtime",
        "@earendil-works/elanor-react",
      ],
    },
  ];
  for (const { kind, platform, hostPackages } of facets) {
    const built = await buildFacet(found, kind, { platform, plugins, api, hostPackages }, context);
    assert(
      built.kind === "script",
      built.kind === "failed" ? `${kind}: ${built.errors.join("\n")}` : `Expected ${kind} script`,
    );
  }
});

// `@earendil-works/pi-roam/dist/pi-roam.js` enforces Node >= 26.15.1 via `minimum-node.js`.
it.skipIf(!supportsPiRoamCli(process.versions.node))(
  "passes Pi Roam's plugin check in both repo and published layouts",
  async () => {
    const cli = resolve("node_modules/@earendil-works/pi-roam/dist/pi-roam.js");
    // The dual-host package doesn't ship a standalone Roam project tsconfig.
    const repoAdvisory = {
      level: "warning",
      path: "tsconfig.json",
      text: "extend \"@earendil-works/pi-roam/tsconfig.plugin.json\": Pi Roam's compiler options, which other plugins' contracts are checked with",
    };
    const publishedAdvisory = {
      level: "warning",
      path: "tsconfig.json",
      text: `missing: ${repoAdvisory.text}`,
    };
    for (const [target, advisory] of [
      [resolve("."), repoAdvisory],
      [installed, publishedAdvisory],
    ] as const) {
      const { stdout } = await promisify(execFile)(process.execPath, [
        cli,
        "plugin",
        "check",
        target,
        "--json",
      ]);
      const findings: unknown = JSON.parse(stdout);
      expect([[], [advisory]]).toContainEqual(findings);
    }
  },
);

type Tested = Awaited<ReturnType<typeof testPlugin>>;

async function oauthServer(): Promise<Tested> {
  return testPlugin(
    pluginDir,
    {
      kind: "server",
      stubs: [
        await pluginFacet(builtInPlugin("auth"), "server", context),
        {
          name: "origin",
          facet: defineFacet((_host, self) =>
            self.contribute(PublicAddresses, { kind: "host", origin: "https://pi.example" }),
          ),
        },
      ],
    },
    context,
  );
}

async function withWorker(
  mcpServers: Record<string, ServerEntry>,
  exercise: (worker: Tested) => Promise<void>,
  dir = pluginDir,
): Promise<void> {
  const home = await mkdtemp(join(directory, "worker-"));
  const agent = join(home, ".pi", "agent");
  const configDir = join(agent, "fitch-mcp-adapter");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "mcp.json"), JSON.stringify({ mcpServers }));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  try {
    const worker = await testPlugin(dir, { kind: "worker", session }, context);
    try {
      await exercise(worker);
    } finally {
      await worker.close(context);
    }
  } finally {
    vi.unstubAllEnvs();
  }
}

async function gateway(worker: Tested, args: object): Promise<string> {
  const tool = await vi.waitFor(
    () => {
      const tools = worker
        .contributions(HarnessPlugins)
        .flatMap(({ value }) => value.flatMap((extension) => extension.tools ?? []));
      const match = tools.find(({ name }) => name === "mcp");
      assert(
        match && "direct" in match && match.direct === true,
        "Expected the direct MCP gateway",
      );
      return match;
    },
    { timeout: 3000 },
  );
  return runTool({ tools: [{ ...tool, direct: true }] }, "mcp", args, context);
}

describe("Chord facets", () => {
  it.each([
    { layout: "Git", dir: pluginDir, absent: "../dist/durable.js" },
    { layout: "npm", dir: join(installed, "roam"), absent: "../durable.ts" },
  ])(
    "starts the $layout worker without TypeBox",
    async ({ dir, absent }) => {
      const load = createRequire(join(dir, "plugin.json"));
      assert.throws(() => load.resolve(absent), { code: "MODULE_NOT_FOUND" });
      assert.throws(() => load.resolve("typebox/compile"), { code: "MODULE_NOT_FOUND" });
      await withWorker(
        { example: { command: "node", lifecycle: "lazy" } },
        async (worker) => {
          expect(await gateway(worker, { action: "status" })).toContain("example");
        },
        dir,
      );
    },
    30_000,
  );

  const principal = { kind: "worker", session } satisfies {
    kind: "worker";
    session: typeof session;
  };

  it("falls back when the server cannot receive an OAuth return", async () => {
    const server = await testPlugin(pluginDir, { kind: "server" }, context);
    try {
      await server.root(
        async (ctx) => {
          const service = await ctx.get(McpAdapterOAuthService, { session });
          expect(
            await service.beginReturn({ serverName: "work", expectedState: "pending" }, ctx),
          ).toEqual({ available: false });
        },
        context,
        { principal },
      );
      expect(server.errors).toEqual([]);
    } finally {
      await server.close(context);
    }
  }, 30_000);

  it("routes OAuth through real pi.auth, enforcing state and disposing cancelled and unloaded returns", async () => {
    const server = await oauthServer();
    try {
      const receiver = server.host.usableRegistry(OAuthReturnReceiver)?.value;
      assert(receiver);
      const deliver = (state: string, denied = false): string =>
        receiver.receive({
          origin: "https://pi.example",
          path: "/x/pi.auth/callback",
          query: new URLSearchParams(
            denied
              ? { state, error: "access_denied" }
              : { state, code: "received", iss: "https://issuer.example" },
          ),
        });
      await server.root(
        async (ctx) => {
          const service = await ctx.get(McpAdapterOAuthService, { session });
          async function begin(expectedState: string): Promise<{ registrationId: string }> {
            const result = await service.beginReturn({ serverName: "work", expectedState }, ctx);
            assert(result.available);
            expect(result.redirectUrl).toBe("https://pi.example/x/pi.auth/callback");
            return { registrationId: result.registrationId };
          }
          const registration = await begin("one");
          expect(deliver("other")).toBe("invalid");
          expect(deliver("one")).toBe("received");
          await expect(service.waitForReturn(registration, ctx)).resolves.toEqual({
            code: "received",
            state: "one",
            iss: "https://issuer.example",
          });
          expect(deliver("one")).toBe("invalid");
          const denied = await begin("denied");
          expect(deliver("denied", true)).toBe("denied");
          await expect(service.waitForReturn(denied, ctx)).resolves.toMatchObject({
            error: "access_denied",
            state: "denied",
          });
          await expect(service.waitForReturn(denied, ctx)).rejects.toThrow(
            "Unknown OAuth registration",
          );
          expect(deliver("denied")).toBe("invalid");
          const closed = await begin("closed");
          const waiting = service.waitForReturn(closed, ctx);
          const duplicate = service.waitForReturn(closed, ctx);
          await service.cancelReturn(closed, ctx);
          await expect(waiting).resolves.toMatchObject({ state: "closed", error: "access_denied" });
          await expect(duplicate).rejects.toThrow("Unknown OAuth registration");
          expect(deliver("closed")).toBe("invalid");
          await service.cancelReturn(await begin("cancelled"), ctx);
          expect(deliver("cancelled")).toBe("invalid");
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            await begin("abandoned");
            vi.advanceTimersByTime(5 * 60 * 1000);
            expect(deliver("abandoned")).toBe("invalid");
          } finally {
            vi.useRealTimers();
          }
          const abort = new AbortController();
          const wait = service.waitForReturn(
            await begin("aborted"),
            withAbortSignal(abort.signal, ctx),
          );
          abort.abort();
          await expect(wait).rejects.toThrow(/abort/i);
          await begin("reload");
        },
        context,
        { principal },
      );
      await server.host.reload([], context);
      expect(deliver("reload")).toBe("invalid");
      expect(deliver("aborted")).toBe("invalid");
    } finally {
      await server.close(context);
    }
  }, 30_000);

  it("disconnects the gateway's live stdio child when the worker facet unloads", async () => {
    const log = join(directory, "child.pid");
    await withWorker(
      {
        child: {
          command: process.execPath,
          args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
          env: { MCP_START_LOG_FILE: log },
          lifecycle: "lazy-keep-alive",
        },
      },
      async (worker) => {
        const runtime = (await worker.host.registry(WorkerRuntime, context)).value;
        const busy = await worker.host.registry(WorkerBusy, context);
        const text = await gateway(worker, {
          action: "call",
          server: "child",
          tool: "noop",
          args: {},
        });
        expect(text).toContain("ok");
        const pid = Number((await readFile(log, "utf8")).trim());
        assert(Number.isSafeInteger(pid) && pid > 0);
        expect(process.kill(pid, 0)).toBe(true);
        expect(busy.value).toBe(0);
        const output = await stat(join(runtime.dir, "mcp-outputs"));
        expect(output.mode & 0o777).toBe(0o700);
        expect(worker.errors.filter(({ kind }) => kind !== "registry_undeclared")).toEqual([]);
        const report = await worker.host.reload([], context);
        expect(report.failed).toEqual([]);
        expect(worker.host.usableRegistry(HarnessPlugins)).toBeUndefined();
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"));
      },
    );
  }, 30_000);

  it("registers the automatic pi.auth callback through the worker's auth-start gateway", async () => {
    const wire = new OAuthRecoveryHttp("legacy");
    await wire.listen();
    try {
      const server = await oauthServer();
      try {
        const receiver = server.host.usableRegistry(OAuthReturnReceiver)?.value;
        assert(receiver);
        await withWorker(
          { work: { url: `${wire.origin}/mcp`, auth: "oauth", protocolVersion: "legacy" } },
          async (worker) => {
            const [up, down] = memoryLinkPair();
            worker.host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
            server.host.connect(down, { principal, trusted: true }, context);
            const result = await gateway(worker, { action: "auth-start", server: "work" });
            const authorize = result
              .split("\n")
              .find((line) => line.startsWith(`${wire.origin}/authorize?`));
            assert(authorize !== undefined, result);
            const response = await fetch(authorize, { redirect: "manual" });
            expect(response.status).toBe(302);
            const location = response.headers.get("location");
            assert(location !== null);
            const callback = new URL(location);
            expect(callback.origin + callback.pathname).toBe(
              "https://pi.example/x/pi.auth/callback",
            );
            expect(
              receiver.receive({
                origin: callback.origin,
                path: callback.pathname,
                query: callback.searchParams,
              }),
            ).toBe("received");
          },
        );
      } finally {
        await server.close(context);
      }
    } finally {
      await wire.close();
    }
  }, 30_000);
});
