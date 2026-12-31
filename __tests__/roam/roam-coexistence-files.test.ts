import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { FileError } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import { createDurableMcpAdapter, hasAdapterSpecificServerConfig } from "../../durable.ts";
import { Coexistence, type Ownership } from "../../roam/coexistence.ts";
import { nativeTimeoutProtocol } from "../../roam/native-config.ts";
import { nativeLocationFiles } from "../../roam/worker.ts";
import {
  activeOwnership,
  createRoamCoreTempRoot,
  makeFakeExecutionEnv,
} from "./roam-core-harness.ts";

const directory = await createRoamCoreTempRoot();

const project = "/project/.pi/mcp.json";
const machine = "/home/user/.config/pi/mcp.json";
const one: ServerEntry = { url: "https://mcp.example" };
const two: ServerEntry = { url: "https://other.example" };
const held = {
  thing: "radius",
  name: "Radius",
  alias: "work_api",
  transport: { kind: "http", url: "https://MCP.example:443/" },
};
const active: Ownership = { ...activeOwnership, servers: [held] };

function policy(ownership: Ownership): Coexistence {
  const result = new Coexistence(hasAdapterSpecificServerConfig);
  result.ownership = ownership;
  result.isLocalMachine = true;
  result.cwd = "/project";
  return result;
}

function observeNativeFiles(
  machineServers: Record<string, unknown>,
  projectServers: Record<string, unknown>,
): Coexistence {
  const adapter = policy(activeOwnership);
  adapter.setMachineId("machine");
  adapter.observeMachineFile("machine", machine, JSON.stringify({ mcpServers: machineServers }));
  adapter.observeMachineFile("machine", project, JSON.stringify({ mcpServers: projectServers }));
  return adapter;
}

describe("roam coexistence native files and overrides", () => {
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

  it("honors machine/project switches independently and reserves native names for retained entries", () => {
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

  it("reserves only accepted names from the conversation machine and drops them on removal", () => {
    const adapter = policy(activeOwnership);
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

  it.each([
    { label: "unresolved arg variable", entry: { command: "tool", args: ["${REGION}"] } },
    {
      label: "mismatched env variable",
      entry: { command: "tool", env: { REGION: "${ALT_REGION}" } },
    },
    { label: "URL with userinfo", entry: { url: "https://user@mcp.example" } },
    { label: "URL with variable", entry: { url: "https://${HOST}/mcp" } },
  ])("retains machine entry refused by pi.mcp ($label)", ({ entry }) => {
    const adapter = policy(activeOwnership);
    expect(adapter.shouldManageServer("custom", entry, machine)).toBe(true);
    expect(adapter.resolveServerNamespace("custom")).toBeUndefined();
  });

  it("yields native timeout/protocol settings while keeping adapter-specific overrides", () => {
    const adapter = policy(activeOwnership);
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

  it.each([
    [0.0001, { requestTimeoutMs: 1 }],
    [9_999_999, { requestTimeoutMs: 2_147_483_647 }],
    [2.5, { requestTimeoutMs: 2500 }],
    [0, {}],
    [-5, {}],
    [Number.NaN, {}],
    [Number.POSITIVE_INFINITY, {}],
  ])("clamps nativeTimeoutProtocol({ timeout: %s })", (timeout, expected) => {
    expect(nativeTimeoutProtocol({ timeout })).toEqual(expected);
  });

  it.each([
    ["machine", machine],
    ["project", project],
  ])("retains %s native file entries on JSONC and yields valid JSON", (_kind, path) => {
    const jsonc = `{
      // Comment
      "mcpServers": {
        "jsonc": { "url": "https://mcp.example" },
      },
    }`;
    const adapter = policy(activeOwnership);
    adapter.setMachineId("machine");
    adapter.observeMachineFile("machine", path, jsonc);
    expect(adapter.shouldManageServer("jsonc", one, path, { jsonc: one })).toBe(true);
    adapter.observeMachineFile("machine", path, JSON.stringify({ mcpServers: { jsonc: one } }));
    expect(adapter.shouldManageServer("jsonc", one, path, { jsonc: one })).toBe(false);
  });

  it("reads local project JSONC and explicit adapter fields from disk", async () => {
    const root = await mkdtemp(join(directory, "project-"));
    const projectFile = join(root, ".pi", "mcp.json");
    await mkdir(join(root, ".pi"), { recursive: true });
    const adapter = policy(activeOwnership);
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

  it("retains project entries when local .pi/mcp.json fails with a non-ENOENT error", async () => {
    const projectDir = await mkdtemp(join(directory, "eisdir-"));
    const unreadableProjectFile = join(projectDir, ".pi", "mcp.json");
    await mkdir(unreadableProjectFile, { recursive: true });

    const adapter = policy(activeOwnership);
    adapter.cwd = projectDir;
    adapter.setMachineId("local");
    const entry = { url: "https://proj.example/mcp" };
    adapter.observeMachineFile("local", machine, JSON.stringify({ mcpServers: { svc: entry } }));
    expect(adapter.shouldManageServer("svc", entry, unreadableProjectFile, { svc: entry })).toBe(
      true,
    );
  });

  it("retains enabled-only project overrides when only adapter config has the transport", async () => {
    const root = await mkdtemp(join(directory, "override-"));
    const projectFile = join(root, ".pi", "mcp.json");
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(projectFile, JSON.stringify({ mcpServers: { foo: { enabled: true } } }));
    const adapter = policy(activeOwnership);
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

  it.each([
    {
      label: "different project target",
      machineServers: { foo: one },
      projectServers: { foo: two },
      definition: two,
      manage: true,
      namespace: "foo_adapter",
    },
    {
      label: "identical project target",
      machineServers: { foo: one },
      projectServers: { foo: one },
      definition: one,
      manage: false,
      namespace: undefined,
    },
    {
      label: "disabled machine with identical project target",
      machineServers: { foo: { ...one, enabled: false } },
      projectServers: { foo: one },
      definition: one,
      manage: true,
      namespace: "foo_adapter",
    },
    {
      label: "disabled machine with enabled-only project override",
      machineServers: { foo: { ...one, enabled: false } },
      projectServers: { foo: { enabled: true } },
      definition: { ...one, disabled: false } satisfies ServerEntry,
      manage: false,
      namespace: undefined,
    },
    {
      label: "disabled machine with enabled and exposure policy override",
      machineServers: { foo: { ...one, enabled: false } },
      projectServers: { foo: { enabled: true, exposure: "direct" } },
      definition: { ...one, directTools: true, disabled: false } satisfies ServerEntry,
      manage: true,
      namespace: "foo_adapter",
    },
  ])(
    "follows Roam project file refusal rules ($label)",
    ({ machineServers, projectServers, definition, manage, namespace }) => {
      const adapter = observeNativeFiles(machineServers, projectServers);
      expect(adapter.shouldManageServer("foo", definition, project, { foo: definition })).toBe(
        manage,
      );
      expect(adapter.resolveServerNamespace("foo")).toBe(namespace);
    },
  );

  it.each([{ exposure: "direct" }, { toolExposure: { whoami: "direct" } }])(
    "preserves a project policy %j that Roam's file reader ignores",
    async (policyOverride) => {
      const ownership = policy(activeOwnership);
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
          JSON.stringify({ mcpServers: { foo: { ...one, directTools: true } } }),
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

  it.each([
    {
      label: "project native timeout/protocol redefining machine adapter fields",
      machineServers: { foo: { ...one, requestTimeoutMs: 9_000, protocolVersion: "2025-11-25" } },
      projectServers: { foo: { ...one, timeout: 5, protocol: "2026-07-28" } },
      definition: {
        ...one,
        requestTimeoutMs: 5_000,
        protocolVersion: "2026-07-28",
      } satisfies ServerEntry,
      manage: true,
      namespace: "foo_adapter",
    },
    {
      label: "machine native timeout/protocol preserved when project redefines server",
      machineServers: { foo: { ...one, timeout: 9, protocol: "2026-07-28" } },
      projectServers: { foo: { ...one, timeout: 5, protocol: "auto" } },
      definition: {
        ...one,
        requestTimeoutMs: 9_000,
        protocolVersion: "2026-07-28",
      } satisfies ServerEntry,
      manage: false,
      namespace: undefined,
    },
    {
      label: "project native timeout/protocol retained over machine native settings",
      machineServers: { foo: { ...one, timeout: 9, protocol: "2026-07-28" } },
      projectServers: { foo: { ...one, timeout: 5, protocol: "auto" } },
      definition: {
        ...one,
        requestTimeoutMs: 5_000,
        protocolVersion: "auto",
      } satisfies ServerEntry,
      manage: true,
      namespace: "foo_adapter",
    },
    {
      label: "inherited machine adapter fields for an enabled-only project override",
      machineServers: { foo: { ...one, requestTimeoutMs: 9_000, protocolVersion: "2025-11-25" } },
      projectServers: { foo: { enabled: true } },
      definition: {
        ...one,
        requestTimeoutMs: 9_000,
        protocolVersion: "2025-11-25",
        disabled: false,
      } satisfies ServerEntry,
      manage: true,
      namespace: "foo_adapter",
    },
  ])(
    "handles project-over-machine timeout and protocol precedence ($label)",
    ({ machineServers, projectServers, definition, manage, namespace }) => {
      const adapter = observeNativeFiles(machineServers, projectServers);
      expect(adapter.shouldManageServer("foo", definition, project, { foo: definition })).toBe(
        manage,
      );
      expect(adapter.resolveServerNamespace("foo", definition)).toBe(namespace);
    },
  );

  it("orders listed vs observed files monotonically, prunes unlisted, and clears on switch", () => {
    const adapter = new Coexistence(hasAdapterSpecificServerConfig);
    adapter.ownership = activeOwnership;
    adapter.cwd = "/repo";
    adapter.isLocalMachine = false;
    adapter.setMachineId("machine-a");

    const entry = { url: "https://svc.example/mcp" };
    const repoProjectPath = "/repo/.pi/mcp.json";
    const listedBoth = [
      {
        source: "machine" as const,
        machine: "machine-a",
        text: JSON.stringify({ mcpServers: { m: entry } }),
      },
      {
        source: "project" as const,
        machine: "machine-a",
        folder: "/repo",
        text: JSON.stringify({ mcpServers: { p: entry } }),
      },
    ];

    adapter.setNativeFiles(listedBoth);
    expect(adapter.shouldManageServer("m", entry, machine, { m: entry })).toBe(false);
    expect(adapter.shouldManageServer("p", entry, repoProjectPath, { p: entry })).toBe(false);

    adapter.observeMachineFile("machine-a", machine, JSON.stringify({ mcpServers: {} }));
    adapter.observeMachineFile("machine-a", repoProjectPath, JSON.stringify({ mcpServers: {} }));
    expect(adapter.shouldManageServer("m", entry, machine, { m: entry })).toBe(true);
    expect(adapter.shouldManageServer("p", entry, repoProjectPath, { p: entry })).toBe(true);

    adapter.setNativeFiles(listedBoth);
    expect(adapter.shouldManageServer("m", entry, machine, { m: entry })).toBe(false);
    expect(adapter.shouldManageServer("p", entry, repoProjectPath, { p: entry })).toBe(false);

    adapter.observeMachineFile("machine-a", machine, JSON.stringify({ mcpServers: { m: entry } }));
    adapter.observeMachineFile(
      "machine-a",
      repoProjectPath,
      JSON.stringify({ mcpServers: { p: entry } }),
    );
    adapter.setNativeFiles([]);
    expect(adapter.shouldManageServer("m", entry, machine, { m: entry })).toBe(true);
    expect(adapter.shouldManageServer("p", entry, repoProjectPath, { p: entry })).toBe(true);

    adapter.observeMachineFile("machine-a", machine, JSON.stringify({ mcpServers: { m: entry } }));
    expect(adapter.shouldManageServer("m", entry, machine, { m: entry })).toBe(false);
    adapter.setMachineId("machine-b");
    adapter.setMachineId("machine-a");
    expect(adapter.shouldManageServer("m", entry, machine, { m: entry })).toBe(true);
  });

  it("distinguishes missing vs unreadable files in nativeLocationFiles and honors abort", async () => {
    const device = ids.thing("dev", Machine);
    const missingEnv = makeFakeExecutionEnv("env-missing", "/work/a");
    const unreadableEnv = makeFakeExecutionEnv("env-io", "/work/b", {
      readTextFile: async () => ({
        ok: false as const,
        error: new FileError("permission_denied", "EACCES"),
      }),
    });

    const open = {
      locations: constant({
        [ids.conversation("c1")]: { machine: device, folder: ids.folder("/work/a") },
        [ids.conversation("c2")]: { machine: device, folder: ids.folder("/work/b") },
        [ids.conversation("c3")]: { machine: device, folder: ids.folder("/work/c") },
      }),
      env: async ({ folder }: Location) => (folder === "/work/a" ? missingEnv : unreadableEnv),
    };

    const files = await nativeLocationFiles(open, activeOwnership, context);
    const machineFiles = files.filter((file) => file.source === "machine");
    expect(machineFiles).toEqual([
      { source: "machine", machine: "env-missing", text: undefined },
      { source: "machine", machine: "env-io", text: undefined, unreadable: true },
      { source: "machine", machine: "env-io", text: undefined, unreadable: true },
    ]);

    const coexistence = new Coexistence(hasAdapterSpecificServerConfig);
    coexistence.ownership = activeOwnership;
    coexistence.setMachineId("env-io");
    coexistence.cwd = "/work/b";
    coexistence.setNativeFiles(files);
    const entry = { url: "https://svc.example/mcp" };
    expect(
      coexistence.shouldManageServer("svc", entry, "/home/remote/.config/pi/mcp.json", {
        svc: entry,
      }),
    ).toBe(true);
    expect(
      coexistence.shouldManageServer("svc", entry, "/work/b/.pi/mcp.json", { svc: entry }),
    ).toBe(true);

    const abortController = new AbortController();
    const abortingEnv = makeFakeExecutionEnv("env-abort", "/work", {
      readTextFile: async () => {
        abortController.abort(new Error("pass superseded"));
        return { ok: true as const, value: JSON.stringify({ mcpServers: {} }) };
      },
    });
    const abortOpen = {
      locations: constant({
        [ids.conversation("c1")]: { machine: device, folder: ids.folder("/work") },
      }),
      env: async () => abortingEnv,
    };
    await expect(
      nativeLocationFiles(
        abortOpen,
        activeOwnership,
        withAbortSignal(abortController.signal, context),
      ),
    ).rejects.toThrow(/superseded/i);
  });
});
