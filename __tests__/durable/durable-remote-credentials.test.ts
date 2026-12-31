import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerEntry } from "../../config-types.ts";
import { reconcileSyncedRemoteGlobalLayers } from "../../durable-remote-config.ts";
import { assertNoRemoteDynamicSecrets } from "../../durable-remote-native.ts";
import { setLiteralSecretFields } from "../../literal-secrets.ts";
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

describe("Durable credential provenance", () => {
  it("keeps local NodeExecutionEnv credentials on the worker even with Roam's reader", async () => {
    const { home, agentDir } = await isolateHome();
    const worker = {
      url: "https://worker.example/mcp",
      lifecycle: "lazy",
      bearerToken: "!echo local",
    };
    await writeWorkerConfig(agentDir, { worker });
    const reads: string[] = [];
    const adapter = trackAdapter({
      env: new NodeExecutionEnv({ cwd: home }),
      metadataCache: false,
      readEnvTextFile: ({ path }) => {
        reads.push(path);
        return Promise.resolve(undefined);
      },
    });
    await adapter.start();
    expect(adapter.serverInfo("worker")?.authTarget).toBe(worker.url);
    expect(reads).toContain(join(home, ".config", "pi", "mcp.json"));
    expect(reads).not.toContain(join(agentDir, "fitch-mcp-adapter", "mcp.json"));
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
      await isolateHome();
      vi.stubEnv("WORKER_SECRET", "top-secret-worker-value");
      const remotePath = "/home/remote/.config/pi/mcp.json";
      const env = makeRemoteEnv(
        new Map([[remotePath, JSON.stringify({ mcpServers: { bad: server } })]]),
      );
      const adapter = trackAdapter({
        env,
        projectTrusted: false,
        metadataCache: false,
      });

      await expect(adapter.start(BACKGROUND_CONTEXT)).rejects.toThrow(
        new RegExp(`${remotePath}.*bad.*${expectedField.replaceAll(".", "\\.")}`),
      );
      expect(adapter.status().servers).toEqual([]);
    },
  );

  it("allows static remote machine entries and ignores dynamic secrets in entries yielded to pi.mcp", async () => {
    await isolateHome();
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
    const adapter = trackAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
      shouldManageServer: (name) => name !== "yielded",
    });

    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.status().servers.map((s) => s.name)).toEqual(["literal"]);
  });

  it("reconciles synced command secrets across remote shared-global and pi-global layers", async () => {
    const { home, agentDir } = await isolateHome();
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
    const adapter = trackAdapter({ env, metadataCache: false });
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

  it("allows synced remote dynamic secrets when authorized by worker hostConfigDiscovery", async () => {
    const { home } = await isolateHome();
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
    const adapter = trackAdapter({
      env,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        seen.set(name, definition);
        return true;
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);

    expect(seen.get("syncedHost")).toMatchObject({
      url: "https://synced-host.example.test/mcp",
      headers: { Authorization: "!echo harmless-fixture" },
    });
  });

  it("allows remote .pi/mcp.json policy-only override on a worker global server with dynamic secrets without blaming remote", async () => {
    const { agentDir } = await isolateHome();
    await writeWorkerConfig(agentDir, {
      shared: { url: "https://shared.example/mcp", bearerToken: "!echo local" },
    });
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

  it('preserves a remote .pi/mcp.json server named "__proto__" alongside worker-local policy-only overrides', async () => {
    const { agentDir } = await isolateHome();
    await writeWorkerConfig(agentDir, {
      shared: { url: "https://shared.example/mcp", bearerToken: "!echo local" },
    });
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
    expect(seen.get("shared")?.toolExposure).toEqual({ "*": "codemode" });
  });

  it.each(["exposure order", "literal secret provenance"])(
    "does not authorize a synced credential if %s differs",
    (difference) => {
      const remote: ServerEntry = {
        url: "https://service.example/mcp",
        bearerToken: "${SYNCED_TOKEN}",
        toolExposure: { "delete*": "hidden", "*": "direct" },
      };
      const worker: ServerEntry = { ...remote };
      if (difference === "exposure order") {
        worker.toolExposure = { "*": "direct", "delete*": "hidden" };
      } else {
        setLiteralSecretFields(worker, { bearerToken: true });
      }
      const filePath = "/remote/mcp.json";
      const merged = { mcpServers: { service: remote } };
      const remoteSources = new Map([["service", [{ filePath, definition: remote }]]]);
      reconcileSyncedRemoteGlobalLayers({
        remoteGlobalLayers: [{ mcpServers: { service: remote } }],
        loadWorkerGlobals: () => ({ mcpServers: { service: worker } }),
        merged,
        remoteSources,
      });
      expect(() => assertNoRemoteDynamicSecrets(merged.mcpServers, remoteSources)).toThrow(
        /Remote MCP config "\/remote\/mcp\.json" server "service".*"bearerToken"/,
      );
    },
  );
});
