import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cp,
  glob,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildFacet, discoverPlugins } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  defineFacet,
  memoryLinkPair,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { PublicAddresses } from "@earendil-works/pi-roam/v1/server";
import { OAuthReturnReceiver } from "@earendil-works/pi-roam/v1/server/auth";
import {
  builtInPlugin,
  ids,
  pluginFacet,
  runTool,
  testPlugin,
} from "@earendil-works/pi-roam/v1/testing";
import {
  chord,
  createMcpToolName,
  NodeExecutionEnv,
  withChordHost,
  WorkerBusy,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import type {
  MachineProcess,
  MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { type JSONRPCMessage, ReadBuffer, serializeMessage } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableMcpAdapter, hasAdapterSpecificServerConfig } from "../../durable.ts";
import manifest from "../../package.json" with { type: "json" };
import type { ServerEntry } from "../../config-types.ts";
import { Coexistence, type Ownership } from "../../roam/coexistence.ts";
import { McpAdapterOAuthService } from "../../roam/oauth-contract.ts";
import {
  createMachineFetch,
  createMachineStdioTransport,
  machineEnvironment,
  readMachineTextFile,
} from "../../roam/transport-bridge.ts";
import { nativeLocationFiles } from "../../roam/worker.ts";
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
  const server = await buildFacet(
    found,
    "server",
    {
      platform: "node",
      plugins,
      api,
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/server",
        "@earendil-works/pi-roam/v1/server/auth",
        "@earendil-works/pi-roam/v1/server/secrets",
      ],
    },
    context,
  );
  assert(
    server.kind === "script",
    server.kind === "failed" ? `server: ${server.errors.join("\n")}` : "Expected server script",
  );
  const worker = await buildFacet(
    found,
    "worker",
    {
      platform: "node",
      plugins,
      api,
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/worker",
        "@earendil-works/pi-roam/v1/worker/environments",
        "@earendil-works/pi-roam/v1/worker/harness",
      ],
    },
    context,
  );
  assert(
    worker.kind === "script",
    worker.kind === "failed" ? `worker: ${worker.errors.join("\n")}` : "Expected worker script",
  );
  const web = await buildFacet(
    found,
    "web",
    {
      platform: "browser",
      plugins,
      api,
      hostPackages: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/web",
        "@earendil-works/pi-roam/v1/web/transcript",
        "react",
        "react/jsx-runtime",
        "@earendil-works/elanor-react",
      ],
    },
    context,
  );
  assert(
    web.kind === "script",
    web.kind === "failed" ? `web: ${web.errors.join("\n")}` : "Expected web script",
  );
});

// `@earendil-works/pi-roam/dist/pi-roam.js` enforces Node >= 26.15.1 via `minimum-node.js`.
it.skipIf(!supportsPiRoamCli(process.versions.node))(
  "passes Pi Roam's plugin check in the published layout",
  async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve("node_modules/@earendil-works/pi-roam/dist/pi-roam.js"),
      "plugin",
      "check",
      installed,
      "--json",
    ]);
    const findings: unknown = JSON.parse(stdout);
    // The dual-host package doesn't ship a standalone Roam project tsconfig.
    const advisory = {
      level: "warning",
      path: "tsconfig.json",
      text: "missing: extend \"@earendil-works/pi-roam/tsconfig.plugin.json\": Pi Roam's compiler options, which other plugins' contracts are checked with",
    };
    expect([[], [advisory]]).toContainEqual(findings);
  },
);

it("references only defined Elanor design tokens across Roam CSS stylesheets", async () => {
  const tokensCss = await readFile(
    resolve("node_modules/@earendil-works/design-tokens/dist/elanor/tokens.css"),
    "utf8",
  );
  const definedTokens = new Set(
    [...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gu)].map((match) => match[1]),
  );
  const cssFiles: string[] = [];
  for await (const file of glob("roam/*.css")) {
    cssFiles.push(file);
  }
  expect(cssFiles.length).toBeGreaterThan(0);
  const missing: string[] = [];
  for (const file of cssFiles) {
    const css = await readFile(file, "utf8");
    for (const match of css.matchAll(/var\((--[a-z0-9-]+)/gu)) {
      const token = match[1];
      if (token !== undefined && !definedTokens.has(token)) {
        missing.push(`${file}: ${token}`);
      }
    }
  }
  expect(missing).toEqual([]);
});

it("declares every imported non-base Pi Roam built-in plugin in roam/plugin.json#requires", async () => {
  const parsed: unknown = JSON.parse(await readFile("roam/plugin.json", "utf8"));
  assert(
    typeof parsed === "object" &&
      parsed !== null &&
      "requires" in parsed &&
      Array.isArray(parsed.requires),
    "Expected roam/plugin.json to declare requires[]",
  );
  const declared = parsed.requires
    .filter((item): item is string => typeof item === "string")
    .toSorted((left, right) => left.localeCompare(right));
  const baseSubpaths = new Set(["server", "worker", "web", "testing"]);
  const importedBuiltIns = new Set<string>();
  const importPattern =
    /from\s+["']@earendil-works\/pi-roam\/v1\/(?:(?:server|worker|web)\/)?([a-z0-9-]+)["']/gu;
  for await (const file of glob(["roam/*.ts", "roam/*.tsx"])) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(importPattern)) {
      const segment = match[1];
      if (segment !== undefined && !baseSubpaths.has(segment)) {
        importedBuiltIns.add(`pi.${segment}`);
      }
    }
  }
  const expected = [...importedBuiltIns].toSorted((left, right) => left.localeCompare(right));
  expect(declared).toEqual([
    "pi.auth",
    "pi.environments",
    "pi.harness",
    "pi.secrets",
    "pi.transcript",
  ]);
  expect(declared).toEqual(expected);
});

const project = "/project/.pi/mcp.json";
const machine = "/home/user/.config/pi/mcp.json";
const one = { url: "https://mcp.example" };
const two = { url: "https://other.example" };
const held = {
  thing: "radius",
  name: "Radius",
  alias: "work_api",
  transport: { kind: "http", url: "https://MCP.example:443/" },
};
const active: Ownership = { active: true, servers: [held], machineFile: true, projectFile: true };

function policy(ownership: Ownership): Coexistence {
  const result = new Coexistence(hasAdapterSpecificServerConfig);
  result.ownership = ownership;
  result.isLocalMachine = true;
  result.cwd = "/project";
  return result;
}

describe("per-server ownership", () => {
  beforeEach(() => {
    vi.stubEnv("HOME", directory);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps all servers with pi.mcp off, even with a stale holding", () => {
    const adapter = policy({ ...active, active: false });
    for (const source of [project, machine, undefined]) {
      expect(adapter.shouldManageServer("work_api", one, source, { work_api: one })).toBe(true);
      expect(adapter.resolveServerNamespace("work_api")).toBeUndefined();
    }
  });

  it("honors the two switches independently and reserves native accounts even for retained entries", () => {
    const adapter = policy({ ...active, projectFile: false });
    const plain = { command: "server", args: ["--stdio"] };
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({ mcpServers: { local: plain } }),
    );
    adapter.observeMachineFile(
      "machine",
      project,
      JSON.stringify({ mcpServers: { local: plain, personal: one, work_api: one } }),
    );
    expect(adapter.shouldManageServer("local", plain, project, { local: plain })).toBe(true);
    expect(adapter.shouldManageServer("local", plain, machine, { local: plain })).toBe(false);
    adapter.ownership = { ...active, machineFile: false };
    expect(adapter.shouldManageServer("local", plain, project, { local: plain })).toBe(false);
    expect(adapter.shouldManageServer("local", plain, machine, { local: plain })).toBe(true);
    const personal = { url: "https://MCP.example:443/" };
    const definitions = { work_api: one, personal };
    for (const [name, definition] of Object.entries(definitions)) {
      expect(adapter.shouldManageServer(name, definition, project, definitions)).toBe(false);
    }
    for (const entry of [
      { ...one, headers: { account: "work" } },
      { ...one, directTools: true },
      { ...one, auth: "oauth" } satisfies ServerEntry,
    ]) {
      expect(adapter.shouldManageServer("personal", entry, project, { personal: entry })).toBe(
        true,
      );
      expect(adapter.resolveServerNamespace("personal")).toBe(
        "directTools" in entry ? "personal_adapter" : undefined,
      );
      expect(adapter.shouldManageServer("work_api", entry, project, { work_api: entry })).toBe(
        true,
      );
      expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
    }
  });

  it("drops a machine-file alias when native machine ownership turns off on reconcile", async () => {
    const home = await mkdtemp(join(directory, "machine-alias-"));
    vi.stubEnv("HOME", home);
    await mkdir(join(home, ".config", "pi"), { recursive: true });
    await writeFile(
      join(home, ".config", "pi", "mcp.json"),
      JSON.stringify({ mcpServers: { shared: one } }),
    );
    const ownership = new Coexistence(hasAdapterSpecificServerConfig);
    ownership.ownership = { ...active, servers: [], projectFile: false };
    ownership.isLocalMachine = true;
    ownership.cwd = home;
    const definition = {
      url: "https://adapter.example",
      headers: { "X-Test": "1" },
    } satisfies ServerEntry;
    const adapter = createDurableMcpAdapter({
      cwd: home,
      metadataCache: false,
      config: { mcpServers: { shared: definition } },
      shouldManageServer: ownership.shouldManageServer,
      resolveServerNamespace: ownership.resolveServerNamespace,
    });
    try {
      await adapter.start();
      expect(ownership.resolveServerNamespace("shared")).toBe("shared_adapter");
      expect(adapter.extension.namespaces?.map(({ name }) => name)).toContain(
        "mcp__shared_adapter",
      );
      ownership.ownership = { ...active, servers: [], machineFile: false, projectFile: false };
      await adapter.reconcile();
      expect(ownership.resolveServerNamespace("shared")).toBeUndefined();
      const namespaces = adapter.extension.namespaces?.map(({ name }) => name) ?? [];
      expect(namespaces).toContain("mcp__shared");
      expect(namespaces).not.toContain("mcp__shared_adapter");
    } finally {
      await adapter.close();
    }
  });

  it("disambiguates retained tools even when .mcp.json overrides the exact machine key", async () => {
    const home = await mkdtemp(join(directory, "machine-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    const dir = join(home, ".config", "pi");
    await mkdir(dir, { recursive: true });
    const stdio = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
      env: { REGION: "west", MACHINE_HOME: "${MACHINE_HOME}" },
      cwd: home,
    };
    const retained = { ...stdio, env: { REGION: "west" }, lifecycle: "eager" };
    const mcpServers = {
      team: one,
      personal: one,
      "env-server": stdio,
      work_api: stdio,
      custom: retained,
    };
    await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
    await writeFile(
      join(home, ".mcp.json"),
      JSON.stringify({
        mcpServers: { work_api: retained, env_server: retained },
      }),
    );
    const ownership = policy({ ...active, servers: [] });
    const adapter = createDurableMcpAdapter({
      cwd: home,
      metadataCache: false,
      shouldManageServer: ownership.shouldManageServer,
      resolveServerNamespace: ownership.resolveServerNamespace,
    });
    try {
      expect(
        adapter
          .status()
          .servers.map(({ name }) => name)
          .sort(),
      ).toEqual(["custom", "env_server", "work_api"]);
      await adapter.start();
      const native = new Set(
        ["team", "personal", "work_api", "env_server", "custom"].map((part) =>
          createMcpToolName(part, "noop"),
        ),
      );
      const names = adapter.extension.tools?.map(({ name }) => name) ?? [];
      expect(names.filter((name) => native.has(name))).toEqual([]);
      expect(names).toEqual(
        expect.arrayContaining([
          "mcp__custom_adapter__noop",
          "mcp__work_api_adapter__noop",
          "mcp__env_server_adapter__noop",
        ]),
      );
    } finally {
      await adapter.close();
    }
  });

  it("reserves only accepted names from the conversation machine and drops them on removal", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.isLocalMachine = false;
    adapter.setMachineId("first");
    const path = "/workspace/.mcp.json";
    const entries = { work_api: two, custom: two };
    adapter.observeMachineFile(
      "first",
      machine,
      JSON.stringify({
        mcpServers: { work_api: one, custom: { ...one, auth: "oauth" } },
      }),
    );
    for (const [name, entry] of Object.entries(entries)) {
      expect(adapter.shouldManageServer(name, entry, path, entries)).toBe(true);
    }
    expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
    expect(adapter.resolveServerNamespace("custom")).toBeUndefined();
    expect(adapter.shouldManageServer("work_api", two, path, { ...entries })).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
    adapter.setMachineId("second");
    expect(adapter.resolveServerNamespace("work_api")).toBeUndefined();
    const file = JSON.stringify({ mcpServers: { work_api: one } });
    adapter.observeMachineFile("first", machine, file);
    expect(adapter.shouldManageServer("work_api", two, path, { ...entries })).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBeUndefined();
    adapter.observeMachineFile("second", machine, file);
    expect(adapter.shouldManageServer("work_api", two, path, { ...entries })).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
    adapter.observeMachineFile("second", machine, undefined);
    expect(adapter.shouldManageServer("work_api", two, path, { ...entries })).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBeUndefined();
  });

  it("keeps managed aliases scoped to each definitions snapshot", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("machine");
    adapter.cwd = "/main";
    adapter.isLocalMachine = false;
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({
        mcpServers: { foo: one, other: two },
      }),
    );
    const primaryFoo = {
      url: "https://foo.example",
      headers: { "X-Test": "1" },
    } satisfies ServerEntry;
    const primary = { foo: primaryFoo };
    expect(adapter.shouldManageServer("foo", primaryFoo, "/main/.mcp.json", primary)).toBe(true);
    expect(adapter.resolveServerNamespace("foo", primaryFoo)).toBe("foo_adapter");
    const secondaryOther = {
      url: "https://other-adapter.example",
      headers: { "X-Test": "1" },
    } satisfies ServerEntry;
    const secondary = { other: secondaryOther };
    expect(
      adapter.shouldManageServer("other", secondaryOther, "/other/.mcp.json", secondary, {
        envId: "machine",
        cwd: "/other",
      }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("other", secondaryOther)).toBe("other_adapter");
    expect(adapter.resolveServerNamespace("foo", primaryFoo)).toBe("foo_adapter");
    expect(adapter.resolveServerNamespace("foo")).toBe("foo_adapter");
  });

  it("bounds the fallback namespace snapshot to the latest and base scopes", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("machine");
    adapter.cwd = "/main";
    adapter.isLocalMachine = false;
    adapter.observeMachineFile("machine", machine, JSON.stringify({ mcpServers: { foo: one } }));
    const first = { foo: one };
    expect(
      adapter.shouldManageServer("foo", one, "/other/.mcp.json", first, {
        envId: "machine",
        cwd: "/other",
      }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("foo", one)).toBe("foo_adapter");
    expect(adapter.resolveServerNamespace("foo")).toBe("foo_adapter");
    const baseEntry = { url: "https://base.example" };
    expect(
      adapter.shouldManageServer("base", baseEntry, "/main/.mcp.json", { base: baseEntry }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("foo", one)).toBe("foo_adapter");
    expect(adapter.resolveServerNamespace("foo")).toBeUndefined();
  });

  it("retains machine entries pi.mcp refuses rather than losing their tools", () => {
    const adapter = policy({ ...active, servers: [] });
    for (const entry of [
      { command: "tool", args: ["${REGION}"] },
      { command: "tool", env: { REGION: "${ALT_REGION}" } },
      { url: "https://user@mcp.example" },
      { url: "https://${HOST}/mcp" },
    ]) {
      expect(adapter.shouldManageServer("custom", entry, machine)).toBe(true);
      expect(adapter.resolveServerNamespace("custom")).toBeUndefined();
    }
  });

  it("yields native file timeout and protocol settings while keeping adapter-specific overrides", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({
        mcpServers: {
          timeoutOnly: { command: "tool", args: ["run"], timeout: 5 },
          protocolOnly: { url: "https://mcp.example", protocol: "2026-07-28" },
          both: { command: "tool", protocol: "auto", timeout: 2 },
          explicitTimeout: { command: "tool", requestTimeoutMs: 5_000 },
          explicitProtocol: { url: "https://mcp.example", protocolVersion: "2026-07-28" },
          bothExplicit: { command: "tool", timeout: 5, requestTimeoutMs: 5_000 },
          overridden: { command: "tool", args: ["run"], timeout: 5 },
        },
      }),
    );
    const yieldDefinitions: Record<string, ServerEntry> = {
      timeoutOnly: { command: "tool", args: ["run"], requestTimeoutMs: 5_000 },
      protocolOnly: { url: "https://mcp.example", protocolVersion: "2026-07-28" },
      both: { command: "tool", protocolVersion: "legacy", requestTimeoutMs: 2_000 },
    };
    const retainDefinitions: Record<string, ServerEntry> = {
      explicitTimeout: { command: "tool", requestTimeoutMs: 5_000 },
      explicitProtocol: { url: "https://mcp.example", protocolVersion: "2026-07-28" },
      bothExplicit: { command: "tool", requestTimeoutMs: 5_000 },
      overridden: { command: "tool", args: ["run"], requestTimeoutMs: 9_000 },
    };
    const definitions = { ...yieldDefinitions, ...retainDefinitions };
    for (const [name, definition] of Object.entries(yieldDefinitions)) {
      expect(adapter.shouldManageServer(name, definition, machine, definitions)).toBe(false);
    }
    for (const [name, definition] of Object.entries(retainDefinitions)) {
      expect(adapter.shouldManageServer(name, definition, machine, definitions)).toBe(true);
    }
    expect(adapter.resolveServerNamespace("explicitTimeout")).toBe("explicitTimeout_adapter");
  });

  it("retains native file entries when Roam rejects the file, preserving JSONC support", () => {
    const jsonc = `{
      // Comment
      "mcpServers": {
        "jsonc": { "url": "https://mcp.example" },
      },
    }`;
    const entry = { url: "https://mcp.example" };
    const machineAdapter = policy({ ...active, servers: [] });
    machineAdapter.setMachineId("machine");
    machineAdapter.observeMachineFile("machine", machine, jsonc);
    expect(machineAdapter.shouldManageServer("jsonc", entry, machine, { jsonc: entry })).toBe(true);
    machineAdapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({ mcpServers: { jsonc: entry } }),
    );
    expect(machineAdapter.shouldManageServer("jsonc", entry, machine, { jsonc: entry })).toBe(
      false,
    );
    const projectAdapter = policy({ ...active, servers: [] });
    projectAdapter.setMachineId("machine");
    projectAdapter.observeMachineFile("machine", project, jsonc);
    expect(projectAdapter.shouldManageServer("jsonc", entry, project, { jsonc: entry })).toBe(true);
    projectAdapter.observeMachineFile(
      "machine",
      project,
      JSON.stringify({ mcpServers: { jsonc: entry } }),
    );
    expect(projectAdapter.shouldManageServer("jsonc", entry, project, { jsonc: entry })).toBe(
      false,
    );
  });

  it("reads local project JSONC and explicit adapter fields from disk", async () => {
    const root = await mkdtemp(join(directory, "project-"));
    const projectFile = join(root, ".pi", "mcp.json");
    await mkdir(join(root, ".pi"), { recursive: true });
    const adapter = policy({ ...active, servers: [] });
    adapter.cwd = root;
    await writeFile(
      projectFile,
      `{ // Comment\n "mcpServers": { "jsonc": { "url": "https://mcp.example" }, } }`,
    );
    expect(adapter.shouldManageServer("jsonc", one, projectFile, { jsonc: one })).toBe(true);
    await writeFile(
      projectFile,
      JSON.stringify({
        mcpServers: {
          nativeTimeout: { url: "https://mcp.example", timeout: 5 },
          explicitTimeout: { url: "https://mcp.example", requestTimeoutMs: 5_000 },
        },
      }),
    );
    const nativeTimeout = { url: "https://mcp.example", requestTimeoutMs: 5_000 };
    expect(
      adapter.shouldManageServer("nativeTimeout", nativeTimeout, projectFile, {
        nativeTimeout,
      }),
    ).toBe(false);
    expect(
      adapter.shouldManageServer("explicitTimeout", nativeTimeout, projectFile, {
        explicitTimeout: nativeTimeout,
      }),
    ).toBe(true);
  });

  it("retains enabled-only project overrides when only adapter config provides the transport", async () => {
    const root = await mkdtemp(join(directory, "override-"));
    const projectFile = join(root, ".pi", "mcp.json");
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(projectFile, JSON.stringify({ mcpServers: { foo: { enabled: true } } }));
    const adapter = policy({ ...active, servers: [] });
    adapter.cwd = root;
    adapter.setMachineId("machine");
    expect(adapter.shouldManageServer("foo", one, projectFile, { foo: one })).toBe(true);
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({
        mcpServers: { foo: { ...one, timeout: 5, protocol: "2026-07-28" } },
      }),
    );
    const nativeOverride = {
      ...one,
      requestTimeoutMs: 5_000,
      protocolVersion: "2026-07-28",
      disabled: false,
    } satisfies ServerEntry;
    expect(
      adapter.shouldManageServer("foo", nativeOverride, projectFile, {
        foo: nativeOverride,
      }),
    ).toBe(false);
  });

  it("follows Roam project file refusals on native file targets and policies", () => {
    function nativeFiles(
      machineServers: Record<string, unknown>,
      projectServers: Record<string, unknown>,
    ): Coexistence {
      const adapter = policy({ ...active, servers: [] });
      adapter.setMachineId("machine");
      adapter.observeMachineFile(
        "machine",
        machine,
        JSON.stringify({ mcpServers: machineServers }),
      );
      adapter.observeMachineFile(
        "machine",
        project,
        JSON.stringify({ mcpServers: projectServers }),
      );
      return adapter;
    }

    const different = nativeFiles({ foo: one }, { foo: two });
    expect(different.shouldManageServer("foo", two, project, { foo: two })).toBe(true);
    expect(different.resolveServerNamespace("foo")).toBe("foo_adapter");

    const identical = nativeFiles({ foo: one }, { foo: one });
    expect(identical.shouldManageServer("foo", one, project, { foo: one })).toBe(false);

    const disabledIdentical = nativeFiles({ foo: { ...one, enabled: false } }, { foo: one });
    expect(disabledIdentical.shouldManageServer("foo", one, project, { foo: one })).toBe(true);

    const disabledEnabledOnly = nativeFiles(
      { foo: { ...one, enabled: false } },
      { foo: { enabled: true } },
    );
    const enabledOverride = { ...one, disabled: false } satisfies ServerEntry;
    expect(
      disabledEnabledOnly.shouldManageServer("foo", enabledOverride, project, {
        foo: enabledOverride,
      }),
    ).toBe(false);

    const policyDefinition = { ...one, directTools: true, disabled: false } satisfies ServerEntry;
    const reenabled = nativeFiles(
      { foo: { ...one, enabled: false } },
      { foo: { enabled: true, exposure: "direct" } },
    );
    expect(
      reenabled.shouldManageServer("foo", policyDefinition, project, {
        foo: policyDefinition,
      }),
    ).toBe(true);
    expect(reenabled.resolveServerNamespace("foo")).toBe("foo_adapter");
  });

  it.each([{ exposure: "direct" }, { toolExposure: { whoami: "direct" } }])(
    "preserves a project policy %j that Roam's file reader ignores",
    async (policyOverride) => {
      const ownership = policy({ ...active, servers: [] });
      ownership.setMachineId("machine");
      const files = new Map([
        ["~/.config/pi/mcp.json", JSON.stringify({ mcpServers: { foo: one } })],
        [project, JSON.stringify({ mcpServers: { foo: policyOverride } })],
      ]);
      const adapter = createDurableMcpAdapter({
        env: { id: "machine", cwd: "/project" },
        metadataCache: false,
        shouldManageServer: ownership.shouldManageServer,
        readEnvTextFile: async ({ env, path }) => {
          const text = files.get(path);
          ownership.observeMachineFile(env.id, path, text);
          return text;
        },
      });
      try {
        await adapter.start();
        expect(adapter.serverInfo("foo")).toBeDefined();
        expect(ownership.resolveServerNamespace("foo")).toBe("foo_adapter");
        files.set(
          "~/.config/pi/mcp.json",
          JSON.stringify({
            mcpServers: { foo: { ...one, directTools: true } },
          }),
        );
        await adapter.reconcile();
        expect(adapter.serverInfo("foo")).toBeDefined();
        files.delete("~/.config/pi/mcp.json");
        files.set("/project/.mcp.json", JSON.stringify({ mcpServers: { foo: one } }));
        await adapter.reconcile();
        expect(adapter.serverInfo("foo")).toBeDefined();
      } finally {
        await adapter.close();
      }
    },
  );

  it("keeps project native timeout and protocol overrides adapter-specific when the project redefines a machine server", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({
        mcpServers: { foo: { ...one, requestTimeoutMs: 9_000, protocolVersion: "2025-11-25" } },
      }),
    );
    adapter.observeMachineFile(
      "machine",
      project,
      JSON.stringify({
        mcpServers: { foo: { ...one, timeout: 5, protocol: "2026-07-28" } },
      }),
    );
    const definition = {
      ...one,
      requestTimeoutMs: 5_000,
      protocolVersion: "2026-07-28",
    } satisfies ServerEntry;
    expect(adapter.shouldManageServer("foo", definition, project, { foo: definition })).toBe(true);
    expect(adapter.resolveServerNamespace("foo", definition)).toBe("foo_adapter");
  });

  it("strips only machine native timeout and protocol when a project entry redefines the machine server", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({
        mcpServers: { foo: { ...one, timeout: 9, protocol: "2026-07-28" } },
      }),
    );
    adapter.observeMachineFile(
      "machine",
      project,
      JSON.stringify({
        mcpServers: { foo: { ...one, timeout: 5, protocol: "auto" } },
      }),
    );
    const machineDefinition = {
      ...one,
      requestTimeoutMs: 9_000,
      protocolVersion: "2026-07-28",
    } satisfies ServerEntry;
    const projectDefinition = {
      ...one,
      requestTimeoutMs: 5_000,
      protocolVersion: "auto",
    } satisfies ServerEntry;
    expect(
      adapter.shouldManageServer("foo", machineDefinition, project, { foo: machineDefinition }),
    ).toBe(false);
    expect(
      adapter.shouldManageServer("foo", projectDefinition, project, { foo: projectDefinition }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("foo", projectDefinition)).toBe("foo_adapter");
  });

  it("preserves inherited machine adapter fields for an enabled-only project override", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({
        mcpServers: { foo: { ...one, requestTimeoutMs: 9_000, protocolVersion: "2025-11-25" } },
      }),
    );
    adapter.observeMachineFile(
      "machine",
      project,
      JSON.stringify({ mcpServers: { foo: { enabled: true } } }),
    );
    const definition = {
      ...one,
      requestTimeoutMs: 9_000,
      protocolVersion: "2025-11-25",
      disabled: false,
    } satisfies ServerEntry;
    expect(adapter.shouldManageServer("foo", definition, project, { foo: definition })).toBe(true);
  });

  it("retains project entries Roam misses outside the working folder", () => {
    const adapter = policy(active);
    adapter.cwd = "/repo/sub";
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      "/repo/sub/.pi/mcp.json",
      JSON.stringify({ mcpServers: { local: one } }),
    );
    expect(
      adapter.shouldManageServer("ancestor", one, "/repo/.pi/mcp.json", { ancestor: one }),
    ).toBe(true);
    expect(adapter.shouldManageServer("local", one, "/repo/sub/.pi/mcp.json", { local: one })).toBe(
      false,
    );
  });

  it("reserves native file namespaces across open locations under active switches", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setNativeFiles([
      {
        source: "machine",
        text: JSON.stringify({ mcpServers: { shared: one, "other-machine": two } }),
      },
      {
        source: "project",
        text: JSON.stringify({ mcpServers: { projectOnly: one } }),
      },
    ]);
    const definitions = { shared: two, "other-machine": two, projectOnly: two, mine: two };
    for (const [name, entry] of Object.entries(definitions)) {
      expect(adapter.shouldManageServer(name, entry, undefined, definitions)).toBe(true);
    }
    expect(adapter.resolveServerNamespace("shared")).toBe("shared_adapter");
    expect(adapter.resolveServerNamespace("other-machine")).toBe("other_machine_adapter");
    expect(adapter.resolveServerNamespace("projectOnly")).toBe("projectOnly_adapter");
    expect(adapter.resolveServerNamespace("mine")).toBeUndefined();
    adapter.ownership = { ...active, servers: [], projectFile: false };
    adapter.setNativeFiles([
      { source: "project", text: JSON.stringify({ mcpServers: { disabledProject: one } }) },
    ]);
    expect(
      adapter.shouldManageServer("disabledProject", two, undefined, {
        disabledProject: two,
      }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("disabledProject")).toBeUndefined();
    adapter.ownership = { ...active, servers: [], machineFile: true };
    adapter.setNativeFiles([{ source: "machine", text: "{ // invalid JSONC\n }" }]);
    expect(
      adapter.shouldManageServer("jsoncElsewhere", two, undefined, { jsoncElsewhere: two }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("jsoncElsewhere")).toBeUndefined();
  });

  it("forgets native files removed from a later setNativeFiles snapshot", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.isLocalMachine = false;
    adapter.setMachineId("machine");
    const machineEntry = { url: "https://machine-only.example" };
    const projectEntry = { url: "https://project-only.example" };
    adapter.setNativeFiles([
      {
        source: "machine",
        machine: "machine",
        text: JSON.stringify({ mcpServers: { machineOnly: machineEntry } }),
      },
      {
        source: "project",
        machine: "machine",
        folder: "/project",
        text: JSON.stringify({ mcpServers: { projectOnly: projectEntry } }),
      },
    ]);
    expect(
      adapter.shouldManageServer("machineOnly", machineEntry, machine, {
        machineOnly: machineEntry,
      }),
    ).toBe(false);
    expect(
      adapter.shouldManageServer("projectOnly", projectEntry, project, {
        projectOnly: projectEntry,
      }),
    ).toBe(false);
    adapter.setNativeFiles([]);
    expect(
      adapter.shouldManageServer("machineOnly", machineEntry, machine, {
        machineOnly: machineEntry,
      }),
    ).toBe(true);
    expect(
      adapter.shouldManageServer("projectOnly", projectEntry, project, {
        projectOnly: projectEntry,
      }),
    ).toBe(true);
  });

  it("yields project files opened at a secondary location only on their machine", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.cwd = "/main";
    adapter.isLocalMachine = false;
    adapter.setMachineId("machine");
    const entry = { url: "https://secondary.example" };
    adapter.observeMachineFile(
      "machine",
      "/repo/.pi/mcp.json",
      JSON.stringify({ mcpServers: { shared: entry } }),
    );
    adapter.observeMachineFile(
      "machine",
      "/ancestor/.pi/mcp.json",
      JSON.stringify({ mcpServers: { ancestor: entry } }),
    );
    adapter.observeMachineFile(
      "machine",
      "/other-machine/.pi/mcp.json",
      JSON.stringify({ mcpServers: { foreign: entry } }),
    );
    adapter.setNativeFiles([
      { source: "project", machine: "machine", folder: "/main", text: undefined },
      {
        source: "project",
        machine: "machine",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { shared: entry } }),
      },
      {
        source: "project",
        machine: "other",
        folder: "/other-machine",
        text: JSON.stringify({ mcpServers: { foreign: entry } }),
      },
    ]);
    expect(
      adapter.shouldManageServer("shared", entry, "/repo/.pi/mcp.json", { shared: entry }),
    ).toBe(false);
    expect(
      adapter.shouldManageServer("ancestor", entry, "/ancestor/.pi/mcp.json", { ancestor: entry }),
    ).toBe(true);
    expect(
      adapter.shouldManageServer("foreign", entry, "/other-machine/.pi/mcp.json", {
        foreign: entry,
      }),
    ).toBe(true);
    expect(
      adapter.shouldManageServer(
        "foreign",
        entry,
        "/other-machine/.pi/mcp.json",
        { foreign: entry },
        { envId: "other", cwd: "/other-machine" },
      ),
    ).toBe(false);
  });

  it("filters scoped loads with their machine identity and cwd", () => {
    const adapter = policy({ ...active, servers: [] });
    adapter.setMachineId("main-machine");
    adapter.cwd = "/main";
    adapter.isLocalMachine = false;
    adapter.observeMachineFile(
      "main-machine",
      machine,
      JSON.stringify({ mcpServers: { base: { url: "https://base.example" } } }),
    );
    adapter.observeMachineFile(
      "other-machine",
      machine,
      JSON.stringify({
        mcpServers: { remoteNative: { url: "https://remote-native.example" } },
      }),
    );
    const projectEntry = { url: "https://secondary.example" };
    adapter.observeMachineFile(
      "other-machine",
      "/repo/.pi/mcp.json",
      JSON.stringify({ mcpServers: { shared: projectEntry } }),
    );
    adapter.setNativeFiles([
      {
        source: "machine",
        machine: "other-machine",
        text: JSON.stringify({
          mcpServers: { remoteNative: { url: "https://remote-native.example" } },
        }),
      },
      {
        source: "project",
        machine: "other-machine",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { shared: projectEntry } }),
      },
    ]);
    expect(
      adapter.shouldManageServer(
        "shared",
        projectEntry,
        "/repo/.pi/mcp.json",
        { shared: projectEntry },
        { envId: "other-machine", cwd: "/repo" },
      ),
    ).toBe(false);
    const remoteNative = { url: "https://remote-native.example" };
    expect(
      adapter.shouldManageServer(
        "remoteNative",
        remoteNative,
        machine,
        { remoteNative },
        { envId: "other-machine", cwd: "/repo" },
      ),
    ).toBe(false);
    expect(
      adapter.shouldManageServer("shared", projectEntry, "/repo/.pi/mcp.json", {
        shared: projectEntry,
      }),
    ).toBe(true);
  });

  it("yields a secondary location project server in a scoped load and preserves base aliases", async () => {
    const home = await mkdtemp(join(directory, "locations-"));
    const agent = join(home, ".pi", "agent");
    const main = join(home, "work");
    const repo = join(home, "repo");
    await mkdir(join(home, ".config", "pi"), { recursive: true });
    await mkdir(join(agent, "fitch-mcp-adapter"), { recursive: true });
    await mkdir(join(repo, ".pi"), { recursive: true });
    await mkdir(main, { recursive: true });
    const machineText = JSON.stringify({
      mcpServers: { base: { url: "https://base.example" } },
    });
    await writeFile(join(home, ".config", "pi", "mcp.json"), machineText);
    const projectText = JSON.stringify({
      mcpServers: {
        shared: { url: "https://secondary.example" },
        custom: { url: "https://custom.example", headers: { "X-Test": "1" } },
      },
    });
    await writeFile(join(repo, ".pi", "mcp.json"), projectText);
    await writeFile(
      join(agent, "fitch-mcp-adapter", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          base: { url: "https://adapter.example", directTools: true },
        },
      }),
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    const mainEnv = new NodeExecutionEnv({ cwd: main });
    const secondaryEnv = new NodeExecutionEnv({ cwd: repo });
    const ownership = new Coexistence(hasAdapterSpecificServerConfig);
    ownership.ownership = { ...active, servers: [] };
    ownership.isLocalMachine = true;
    ownership.cwd = main;
    ownership.setMachineId(mainEnv.id);
    const device = ids.thing("device", Machine);
    const open = {
      locations: constant({
        [ids.conversation("main")]: { machine: device, folder: ids.folder(main) },
        [ids.conversation("secondary")]: { machine: device, folder: ids.folder(repo) },
      }),
      env: async ({ folder }: { folder: string }) => (folder === repo ? secondaryEnv : mainEnv),
    };
    const files = await nativeLocationFiles(open, ownership.ownership, context);
    ownership.setNativeFiles(files);
    const adapter = createDurableMcpAdapter({
      env: mainEnv,
      cwd: main,
      metadataCache: false,
      shouldManageServer: ownership.shouldManageServer,
      resolveServerNamespace: ownership.resolveServerNamespace,
      readEnvTextFile: async ({ env, path, signal }) => {
        const read = signal ? withAbortSignal(signal, context) : context;
        const located = await machineEnvironment(open, { env, cwd: env.cwd }, read);
        const text = await readMachineTextFile(located, path, read);
        ownership.observeMachineFile(env.id, path, text);
        return text;
      },
    });
    try {
      await adapter.start();
      expect(adapter.status().servers.map(({ name }) => name)).toEqual(["base"]);
      expect(ownership.resolveServerNamespace("base")).toBe("base_adapter");
      const gatewayTool = adapter.extension.tools?.find(({ name }) => name === "mcp");
      assert(gatewayTool !== undefined, "Expected the MCP gateway tool");
      const secondary = await gatewayTool.execute(
        { action: "status" },
        { callId: "secondary", caller: "model", env: secondaryEnv },
        context,
      );
      expect(secondary.isError).not.toBe(true);
      const output = (secondary.output ?? [])
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
      expect(output).toContain("- custom:");
      expect(output).not.toContain("- shared:");
      expect(ownership.resolveServerNamespace("base")).toBe("base_adapter");
      expect(files.filter((file) => file.source === "machine")).toEqual([
        { source: "machine", machine: mainEnv.id, text: machineText },
        { source: "machine", machine: mainEnv.id, text: machineText },
      ]);
      expect(files.find((file) => file.source === "project" && file.folder === repo)).toEqual({
        source: "project",
        machine: mainEnv.id,
        folder: repo,
        text: projectText,
      });
    } finally {
      await adapter.close();
    }
  });

  it("never yields adapter paths, native agent config, or .mcp.json", () => {
    const adapter = policy(active);
    for (const source of [
      "/home/user/.pi/agent/fitch-mcp-adapter/mcp.json",
      "/project/.pi/fitch-mcp-adapter/mcp.json",
      "/home/user/.pi/agent/mcp.json",
      "/project/.mcp.json",
    ]) {
      expect(adapter.shouldManageServer("work_api", one, source, { work_api: one })).toBe(true);
    }
  });

  it("yields only verified name and target matches, including the command arguments and cwd", () => {
    const adapter = policy(active);
    expect(adapter.shouldManageServer("Radius", one, undefined, { Radius: one })).toBe(false);
    expect(adapter.shouldManageServer("work_api", one, undefined, { work_api: one })).toBe(false);
    expect(adapter.shouldManageServer("other", one, undefined, { other: one })).toBe(true);
    expect(adapter.shouldManageServer("work_api", two, undefined, { work_api: two })).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
    expect(adapter.shouldManageServer("Radius", two, undefined, { Radius: two })).toBe(true);
    adapter.ownership = { ...active, servers: [{ ...held, transport: undefined }] };
    expect(adapter.shouldManageServer("work_api", one, undefined, { work_api: one })).toBe(true);
    const stdio = { command: "tool", args: ["run"], cwd: "/jobs" };
    adapter.ownership = {
      ...active,
      servers: [
        { ...held, transport: { kind: "stdio", command: "tool", args: ["run"], folder: "/jobs" } },
      ],
    };
    expect(adapter.shouldManageServer("work_api", stdio, undefined, { work_api: stdio })).toBe(
      false,
    );
    for (const entry of [
      { ...stdio, command: "other" },
      { ...stdio, args: [] },
      { ...stdio, cwd: "/other" },
    ]) {
      expect(adapter.shouldManageServer("work_api", entry, undefined, { work_api: entry })).toBe(
        true,
      );
    }
  });

  it("only yields omitted stdio folders when the conversation runs in This device's home", () => {
    const entry = { command: "tool", args: ["run"] };
    const adapter = policy({
      ...active,
      servers: [{ ...held, transport: { kind: "stdio", ...entry } }],
    });
    adapter.cwd = join(homedir(), "project");
    expect(adapter.shouldManageServer("work_api", entry, undefined)).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
    adapter.cwd = homedir();
    expect(adapter.shouldManageServer("work_api", entry, undefined)).toBe(false);
    adapter.isLocalMachine = false;
    expect(adapter.shouldManageServer("work_api", entry, undefined)).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBe("work_api_adapter");
  });

  it("yields local stdio folders by expanding home and resolving relative directories", () => {
    const home = homedir();
    const entry = { command: "tool", args: ["run"] };
    const adapter = policy({
      ...active,
      servers: [
        {
          ...held,
          transport: {
            kind: "stdio",
            command: "tool",
            args: ["run"],
            folder: join(home, "project"),
          },
        },
      ],
    });
    adapter.cwd = home;
    for (const cwd of ["~/project", "project"]) {
      const definition = { ...entry, cwd };
      expect(
        adapter.shouldManageServer("work_api", definition, undefined, { work_api: definition }),
      ).toBe(false);
    }
  });

  it("reserves normalized names from enabled native files even without held servers", () => {
    const adapter = policy({ ...active, servers: [] });
    const definitions = { "work-api": one, work_api: two };
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({ mcpServers: { "work-api": one } }),
    );
    expect(adapter.shouldManageServer("work-api", one, machine, definitions)).toBe(false);
    expect(adapter.shouldManageServer("work_api", two, undefined, definitions)).toBe(true);
    expect(adapter.resolveServerNamespace("work_api")).toBeDefined();
    expect(adapter.resolveServerNamespace("work_api")).not.toBe("work_api");
  });

  it("reserves pi.mcp's hashed namespaces when holdings and a file share a name", () => {
    const adapter = policy({ ...active, servers: [held, { ...held, thing: "nearest" }] });
    const definitions = { "work-api": one, work_api_981979: two, work_api_579c9f: two };
    adapter.setMachineId("machine");
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({ mcpServers: { "work-api": one } }),
    );
    expect(adapter.shouldManageServer("work-api", one, machine, definitions)).toBe(false);
    for (const name of ["work_api_981979", "work_api_579c9f"]) {
      expect(adapter.shouldManageServer(name, two, undefined, definitions)).toBe(true);
    }
    expect(adapter.resolveServerNamespace("work_api_981979")).toBe("work_api_981979_adapter");
    expect(adapter.resolveServerNamespace("work_api_579c9f")).toBe("work_api_579c9f_adapter");
  });

  it("reserves normalized aliases in stable order, even when two retained names normalize alike", () => {
    function aliases(keys: string[]): (string | undefined)[] {
      const adapter = policy(active);
      const definitions = Object.fromEntries(keys.map((key) => [key, two]));
      for (const key of keys) {
        expect(adapter.shouldManageServer(key, two, undefined, definitions)).toBe(true);
      }
      return ["work_api", "work-api"].map((key) =>
        adapter.resolveServerNamespace(key)?.replaceAll("-", "_"),
      );
    }
    const result = aliases(["work_api", "work-api"]);
    expect(result).toEqual(aliases(["work-api", "work_api"]));
    expect(result).not.toContain(undefined);
    expect(new Set(["work_api", ...result]).size).toBe(3);
  });
});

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

describe("machine bridge", () => {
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
    const link = join(directory, "linked");
    await symlink(pkg, link, "dir");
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
});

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
    15_000,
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
  });

  it("routes OAuth through real pi.auth, enforcing state and disposing cancelled and unloaded returns", async () => {
    const server = await oauthServer();
    try {
      const receiver = server.host.usableRegistry(OAuthReturnReceiver)?.value;
      assert(receiver);
      const deliver = (state: string, denied = false): string => {
        return receiver.receive({
          origin: "https://pi.example",
          path: "/x/pi.auth/callback",
          query: new URLSearchParams(
            denied
              ? { state, error: "access_denied" }
              : { state, code: "received", iss: "https://issuer.example" },
          ),
        });
      };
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
  }, 15_000);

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
  }, 15_000);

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
  }, 15_000);
});
