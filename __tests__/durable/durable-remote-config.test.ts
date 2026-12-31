import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import {
  isolateHome,
  resetDurableTestGlobals,
  trackAdapter,
  writeWorkerConfig,
} from "./durable-adapter-harness.ts";
import {
  adapterPath,
  machinePath,
  makeRemoteEnv,
  projectPath,
  remoteAdapter,
} from "./durable-remote-fixture.ts";

afterEach(resetDurableTestGlobals);

describe("Durable remote config discovery and precedence", () => {
  it("loads the target adapter but not native machine or agent config when native Pi is disabled", async () => {
    await isolateHome();
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";
    const server = { command: "node", lifecycle: "lazy" };
    const env = makeRemoteEnv(
      new Map([
        [machinePath, JSON.stringify({ mcpServers: { native: server } })],
        [
          nativePiPath,
          JSON.stringify({
            mcpServers: { nativeOnly: { url: "https://native.internal/mcp", lifecycle: "lazy" } },
          }),
        ],
        [adapterPath, JSON.stringify({ mcpServers: { target: server } })],
      ]),
    );
    const adapter = trackAdapter({ env, includeNativePi: false, metadataCache: false });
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

  it("discovers remote shared-global, agents, native-pi, and adapter configs execution-machine-first without worker self-SSH leakage", async () => {
    const { home, agentDir } = await isolateHome();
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
    const adapter = trackAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition, source) => {
        seen.set(name, { definition, source });
        return true;
      },
    });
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

  it("strips worker fallback fields while preserving earlier remote global settings on later transport replacement", async () => {
    const { home } = await isolateHome();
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
    const adapter = trackAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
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
    const { home, agentDir } = await isolateHome();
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
    const adapter = trackAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition, source) => {
        seen.set(name, { definition, source });
        return true;
      },
    });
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

  it("preserves worker hostConfigDiscovery opt-out when the opting-out worker layer is shadowed remotely", async () => {
    const { home } = await isolateHome();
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
    const adapter = trackAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.has("cursorOnly")).toBe(false);
    expect(seen.get("remoteAgent")).toMatchObject({
      url: "https://remote-agent.example.test/mcp",
      lifecycle: "lazy",
    });
  });
});
