import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  constant,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { createMcpToolName, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import { createDurableMcpAdapter, hasAdapterSpecificServerConfig } from "../../durable.ts";
import { Coexistence, type Ownership } from "../../roam/coexistence.ts";
import { machineEnvironment, readMachineTextFile } from "../../roam/transport-bridge.ts";
import { nativeLocationFiles } from "../../roam/worker.ts";
import { activeOwnership, createRoamCoreTempRoot } from "./roam-core-harness.ts";

const directory = await createRoamCoreTempRoot();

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

describe("roam coexistence scopes, targets, and namespaces", () => {
  beforeEach(() => {
    vi.stubEnv("HOME", directory);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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
    ownership.ownership = { ...activeOwnership, projectFile: false };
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
      ownership.ownership = { ...activeOwnership, machineFile: false, projectFile: false };
      await adapter.reconcile();
      expect(ownership.resolveServerNamespace("shared")).toBeUndefined();
      const namespaces = adapter.extension.namespaces?.map(({ name }) => name) ?? [];
      expect(namespaces).toContain("mcp__shared");
      expect(namespaces).not.toContain("mcp__shared_adapter");
    } finally {
      await adapter.close();
    }
  });

  it("disambiguates retained tools when .mcp.json overrides the exact machine key", async () => {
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
      JSON.stringify({ mcpServers: { work_api: retained, env_server: retained } }),
    );
    const ownership = policy(activeOwnership);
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

  it("scopes managed aliases per snapshot and bounds fallback to base and latest scopes", () => {
    const adapter = policy(activeOwnership);
    adapter.setMachineId("machine");
    adapter.cwd = "/main";
    adapter.isLocalMachine = false;
    adapter.observeMachineFile(
      "machine",
      machine,
      JSON.stringify({ mcpServers: { foo: one, other: two } }),
    );
    const primaryFoo = {
      url: "https://foo.example",
      headers: { "X-Test": "1" },
    } satisfies ServerEntry;
    expect(
      adapter.shouldManageServer("foo", primaryFoo, "/main/.mcp.json", { foo: primaryFoo }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("foo", primaryFoo)).toBe("foo_adapter");
    const secondaryOther = {
      url: "https://other-adapter.example",
      headers: { "X-Test": "1" },
    } satisfies ServerEntry;
    expect(
      adapter.shouldManageServer(
        "other",
        secondaryOther,
        "/other/.mcp.json",
        { other: secondaryOther },
        { envId: "machine", cwd: "/other" },
      ),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("other", secondaryOther)).toBe("other_adapter");
    expect(adapter.resolveServerNamespace("foo", primaryFoo)).toBe("foo_adapter");
    expect(adapter.resolveServerNamespace("foo")).toBe("foo_adapter");

    const scoped = policy(activeOwnership);
    scoped.setMachineId("machine");
    scoped.cwd = "/main";
    scoped.isLocalMachine = false;
    scoped.observeMachineFile("machine", machine, JSON.stringify({ mcpServers: { foo: one } }));
    expect(
      scoped.shouldManageServer(
        "foo",
        one,
        "/other/.mcp.json",
        { foo: one },
        { envId: "machine", cwd: "/other" },
      ),
    ).toBe(true);
    expect(scoped.resolveServerNamespace("foo", one)).toBe("foo_adapter");
    expect(scoped.resolveServerNamespace("foo")).toBe("foo_adapter");
    const baseEntry = { url: "https://base.example" };
    expect(
      scoped.shouldManageServer("base", baseEntry, "/main/.mcp.json", { base: baseEntry }),
    ).toBe(true);
    expect(scoped.resolveServerNamespace("foo", one)).toBe("foo_adapter");
    expect(scoped.resolveServerNamespace("foo")).toBeUndefined();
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
    const adapter = policy(activeOwnership);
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
    adapter.ownership = { ...activeOwnership, projectFile: false };
    adapter.setNativeFiles([
      { source: "project", text: JSON.stringify({ mcpServers: { disabledProject: one } }) },
    ]);
    expect(
      adapter.shouldManageServer("disabledProject", two, undefined, { disabledProject: two }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("disabledProject")).toBeUndefined();
    adapter.ownership = { ...activeOwnership, machineFile: true };
    adapter.setNativeFiles([{ source: "machine", text: "{ // invalid JSONC\n }" }]);
    expect(
      adapter.shouldManageServer("jsoncElsewhere", two, undefined, { jsoncElsewhere: two }),
    ).toBe(true);
    expect(adapter.resolveServerNamespace("jsoncElsewhere")).toBeUndefined();
  });

  it("yields project files opened at a secondary location only on their machine", () => {
    const adapter = policy(activeOwnership);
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
    const adapter = policy(activeOwnership);
    adapter.setMachineId("main-machine");
    adapter.cwd = "/main";
    adapter.isLocalMachine = false;
    const remoteNative = { url: "https://remote-native.example" };
    const projectEntry = { url: "https://secondary.example" };
    adapter.observeMachineFile(
      "main-machine",
      machine,
      JSON.stringify({ mcpServers: { base: { url: "https://base.example" } } }),
    );
    adapter.observeMachineFile(
      "other-machine",
      machine,
      JSON.stringify({ mcpServers: { remoteNative } }),
    );
    adapter.observeMachineFile(
      "other-machine",
      "/repo/.pi/mcp.json",
      JSON.stringify({ mcpServers: { shared: projectEntry } }),
    );
    adapter.setNativeFiles([
      {
        source: "machine",
        machine: "other-machine",
        text: JSON.stringify({ mcpServers: { remoteNative } }),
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
    ownership.ownership = activeOwnership;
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

  it("yields only verified name and target matches, including command args and cwd", () => {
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
    const adapter = policy(activeOwnership);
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

  it("reserves normalized aliases in stable order even when retained names normalize alike", () => {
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
