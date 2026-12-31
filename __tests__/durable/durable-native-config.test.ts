import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import { getNativeOAuthCallbackUrl } from "../../config-native-pi-oauth.ts";
import type { ServerEntry } from "../../config-types.ts";
import type { DurableContext } from "../../durable.ts";
import { resolveToolExposure } from "../../tool-names.ts";
import {
  findTool,
  isolateHome,
  makeToolApi,
  resetDurableTestGlobals,
  startHttpMcpServer,
  trackAdapter,
} from "./durable-adapter-harness.ts";
import {
  adapterPath,
  machinePath as remoteMachinePath,
  makeRemoteEnv,
} from "./durable-remote-fixture.ts";

afterEach(resetDurableTestGlobals);

describe("Durable native config compatibility", () => {
  it("preserves remote native toolExposure order before appending the fallback exposure", async () => {
    await isolateHome();
    const files = new Map([
      [
        remoteMachinePath,
        JSON.stringify({
          mcpServers: {
            wild: {
              url: "https://wild.example.com/mcp",
              exposure: "codemode",
              toolExposure: { "delete*": "hidden" },
            },
            explicit: {
              url: "https://explicit.example.com/mcp",
              exposure: "codemode",
              toolExposure: { "*": "direct", "delete*": "hidden" },
            },
          },
        }),
      ],
    ]);
    const env = makeRemoteEnv(files);
    const definitions = new Map<string, ServerEntry>();
    const adapter = trackAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
      shouldManageServer: (name, definition) => {
        definitions.set(name, definition);
        return true;
      },
    });
    await adapter.start(BACKGROUND_CONTEXT);
    const wild = definitions.get("wild");
    const explicit = definitions.get("explicit");
    assert(wild !== undefined);
    assert(explicit !== undefined);
    expect(resolveToolExposure("delete_all", wild.toolExposure)).toBe("hidden");
    expect(resolveToolExposure("read_all", wild.toolExposure)).toBe("codemode");
    expect(resolveToolExposure("delete_all", explicit.toolExposure)).toBe("direct");
  });

  it("skips unsupported native Pi entries in remote ~/.pi/agent/mcp.json without blocking sibling or adapter servers", async () => {
    await isolateHome();
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";
    const files = new Map<string, string>([
      [
        nativePiPath,
        JSON.stringify({
          mcpServers: {
            providerAuth: {
              url: "https://mcp.example.test/mcp",
              auth: { provider: "mycompany" },
            },
            validNative: {
              url: "https://valid-native.example.test/mcp",
              type: "streamable-http",
              timeout: 5,
            },
            remoteTilde: {
              command: "~/bin/remote-mcp",
              args: ["~/data"],
              cwd: "~/work",
            },
          },
        }),
      ],
      [
        adapterPath,
        JSON.stringify({
          mcpServers: {
            lazyAdapter: { url: "https://lazy-adapter.example.test/mcp", lifecycle: "lazy" },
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

    expect(seen.has("providerAuth")).toBe(false);
    expect(seen.get("validNative")).toMatchObject({
      url: "https://valid-native.example.test/mcp",
      requestTimeoutMs: 5_000,
    });
    expect(seen.get("remoteTilde")).toMatchObject({
      command: "/home/remote/bin/remote-mcp",
      args: ["/home/remote/data"],
      cwd: "/home/remote/work",
    });
    expect(seen.get("lazyAdapter")).toMatchObject({
      url: "https://lazy-adapter.example.test/mcp",
      lifecycle: "lazy",
    });
  });

  it("replaces whole server definitions from remote ~/.pi/agent/mcp.json instead of retaining earlier same-transport fields", async () => {
    await isolateHome();
    const agentsPath = "/home/remote/.agents/mcp.json";
    const nativePiPath = "/home/remote/.pi/agent/mcp.json";
    const files = new Map<string, string>([
      [
        agentsPath,
        JSON.stringify({
          mcpServers: {
            svc: {
              command: "node",
              args: ["old-server.js"],
              env: { STALE_VAR: "old" },
              lifecycle: "lazy",
            },
          },
        }),
      ],
      [
        nativePiPath,
        JSON.stringify({
          mcpServers: {
            svc: {
              command: "node",
              args: ["new-server.js"],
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

    expect(seen.get("svc")).toEqual({
      command: "node",
      args: ["new-server.js"],
    });
  });

  it("discovers ~/.config/pi/mcp.json locally and reads remote ExecutionEnv project configs via readTextFile", async () => {
    const srvRemote = await startHttpMcpServer({ serverLabel: "remote-box" });
    const srvRoamHome = await startHttpMcpServer({ serverLabel: "roam-home" });
    const fakeHome = await makeTempDir("durable-home-");
    const localWorkdir = await makeTempDir("durable-local-");
    await mkdir(join(fakeHome, ".config", "pi"), { recursive: true });
    await writeFile(
      join(fakeHome, ".config", "pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          roam_global: { url: srvRoamHome.url, auth: false, lifecycle: "lazy" },
        },
      }),
    );

    vi.stubEnv("HOME", fakeHome);
    const seenSources: Array<{ readonly name: string; readonly source: string | undefined }> = [];
    const localAdapter = trackAdapter({
      cwd: localWorkdir,

      shouldManageServer: (name, _def, sourcePath) => {
        seenSources.push({ name, source: sourcePath });
        return true;
      },
    });
    expect(
      seenSources.some(
        (s) => s.name === "roam_global" && (s.source?.endsWith(".config/pi/mcp.json") ?? false),
      ),
    ).toBe(true);
    expect(localAdapter.serverInfo("roam_global")?.supportsAuth).toBe(false);
    vi.unstubAllEnvs();

    const observedContexts: DurableContext[] = [];
    const remoteConfig = JSON.stringify({
      mcpServers: { remote_only: { url: srvRemote.url, auth: false, lifecycle: "eager" } },
    });
    const remoteEnv = {
      id: "ssh:devbox",
      cwd: "/srv/remote-repo",
      joinPath: (parts: string[]) => Promise.resolve({ ok: true, value: parts.join("/") }),
      absolutePath: (target: string) =>
        Promise.resolve({
          ok: true,
          value: target.startsWith("~/") ? `/home/remote/${target.slice(2)}` : target,
        }),
      readTextFile: (path: string, ctx: DurableContext) => {
        observedContexts.push(ctx);
        const content = path === "/srv/remote-repo/.mcp.json" ? remoteConfig : undefined;
        return Promise.resolve(
          content !== undefined
            ? { ok: true, value: content }
            : { ok: false, error: { code: "not_found", message: "ENOENT" } },
        );
      },
    };
    const remoteAdapter = trackAdapter({
      env: remoteEnv,
      projectTrusted: true,
    });

    await remoteAdapter.start(BACKGROUND_CONTEXT);
    const signal = observedContexts[0]?.abortSignal;
    expect(signal?.aborted).toBe(false);
    const remoteTool = findTool(remoteAdapter.extension, "mcp__remote_only__whoami");
    const remoteRes = await remoteTool.execute({}, makeToolApi(remoteEnv), BACKGROUND_CONTEXT);
    expect(remoteRes.structuredOutput).toEqual({ label: "remote-box", account: "none" });
    await remoteAdapter.close();
    expect(signal?.aborted).toBe(true);
  });

  it("attributes machine config transport conflicts to the concrete config file layer", async () => {
    const fakeHome = await makeTempDir("durable-machine-conflict-");
    const localWorkdir = await makeTempDir("durable-local-");
    const machinePath = join(fakeHome, ".config", "pi", "mcp.json");
    const projectPath = join(localWorkdir, ".mcp.json");
    await mkdir(join(fakeHome, ".config", "pi"), { recursive: true });
    await writeFile(
      machinePath,
      JSON.stringify({
        mcpServers: {
          mixed: { url: "https://mixed.example/mcp", command: "node", lifecycle: "lazy" },
          overridden: { url: "https://overridden.example/mcp", lifecycle: "lazy" },
        },
      }),
    );
    await writeFile(
      projectPath,
      JSON.stringify({
        mcpServers: {
          mixed: { lifecycle: "eager" },
          overridden: {
            url: "https://overridden.example/mcp",
            command: "node",
            lifecycle: "lazy",
          },
        },
      }),
    );

    vi.stubEnv("HOME", fakeHome);
    const adapter = trackAdapter({ cwd: localWorkdir });
    const diagnostics = adapter.configDiagnostics();
    expect(diagnostics).toContain(
      `${machinePath}: Server "mixed" configures multiple transports ("command" and "url"); set only one of "command", "url", or "socket"`,
    );
    expect(diagnostics).toContain(
      `${projectPath}: Server "overridden" configures multiple transports ("command" and "url"); set only one of "command", "url", or "socket"`,
    );
    expect(diagnostics.some((line) => line.startsWith("baseConfig:"))).toBe(false);
  });

  it("normalizes toolExposure codemode-deferred and handles native remote .pi/mcp.json semantics", async () => {
    await isolateHome();
    const files = new Map<string, string>([
      [
        "/srv/workspace/.mcp.json",
        JSON.stringify({
          mcpServers: {
            exactRules: {
              url: "https://rules.example/mcp",
              toolExposure: { foo: "codemode-deferred", bar: "direct" },
            },
            combinedRules: {
              url: "https://combined.example/mcp",
              exposure: "codemode-deferred",
              toolExposure: { baz: "codemode-deferred" },
            },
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
    expect(seen.get("exactRules")?.toolExposure).toEqual({ foo: "codemode", bar: "direct" });
    expect(seen.get("combinedRules")?.toolExposure).toEqual({ baz: "codemode", "*": "codemode" });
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

  it("preserves local project provenance across reconcile", async () => {
    await isolateHome();
    const projectDir = await makeTempDir("durable-");
    const projectFile = join(projectDir, ".mcp.json");
    await writeFile(
      projectFile,
      JSON.stringify({ mcpServers: { localSrv: { url: "https://local.example/mcp" } } }),
      "utf8",
    );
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
    expect(sources.get("localSrv")).toBe(expectedProvenance);

    await adapter.reconcile({});
    expect(sources.get("localSrv")).toBe(expectedProvenance);
  });
});
