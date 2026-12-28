import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableMcpAdapter, type DurableMcpAdapter } from "../../durable.ts";

const activeAdapters: DurableMcpAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled(activeAdapters.splice(0).map((adapter) => adapter.close()));
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function createIsolatedHome(): Promise<{ home: string; agentDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "durable-remote-cfg-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  return { home, agentDir };
}

function makeRemoteEnv(
  files: ReadonlyMap<string, string | { readonly code: string; readonly message: string }>,
) {
  return {
    id: "ssh:remote-box",
    cwd: "/srv/workspace",
    joinPath: (parts: string[]) => Promise.resolve({ ok: true, value: parts.join("/") }),
    absolutePath: (target: string) =>
      Promise.resolve({
        ok: true,
        value: target.startsWith("~/") ? `/home/remote/${target.slice(2)}` : target,
      }),
    readTextFile: (path: string) => {
      const entry = files.get(path);
      if (entry === undefined) {
        return Promise.resolve({
          ok: false,
          error: { code: "not_found", message: `missing ${path}` },
        });
      }
      if (typeof entry === "string") {
        return Promise.resolve({ ok: true, value: entry });
      }
      return Promise.resolve({ ok: false, error: entry });
    },
  };
}

describe("remote durable configuration isolation and diagnostics", () => {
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
      await createIsolatedHome();
      vi.stubEnv("WORKER_SECRET", "top-secret-worker-value");
      const remotePath = "/home/remote/.config/pi/mcp.json";
      const env = makeRemoteEnv(
        new Map([[remotePath, JSON.stringify({ mcpServers: { bad: server } })]]),
      );
      const adapter = createDurableMcpAdapter({
        env,
        projectTrusted: false,
        metadataCache: false,
      });
      activeAdapters.push(adapter);

      await expect(adapter.start(BACKGROUND_CONTEXT)).rejects.toThrow(
        new RegExp(`${remotePath}.*bad.*${expectedField.replace(".", "\\.")}`),
      );
      expect(adapter.status().servers).toEqual([]);
    },
  );

  it("allows static remote machine entries and ignores dynamic secrets in entries yielded to pi.mcp", async () => {
    await createIsolatedHome();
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
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
      shouldManageServer: (name) => name !== "yielded",
    });
    activeAdapters.push(adapter);

    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.status().servers.map((s) => s.name)).toEqual(["literal"]);
  });

  it("propagates non-not_found remote read failures instead of treating the file as absent", async () => {
    await createIsolatedHome();
    const remotePath = "/home/remote/.config/pi/mcp.json";
    const env = makeRemoteEnv(
      new Map([[remotePath, { code: "permission_denied", message: "EACCES reading mcp.json" }]]),
    );
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: false,
      metadataCache: false,
    });
    activeAdapters.push(adapter);

    await expect(adapter.start(BACKGROUND_CONTEXT)).rejects.toThrow(
      /Failed to read remote MCP config "\/home\/remote\/\.config\/pi\/mcp\.json": EACCES/,
    );
  });

  it("propagates file-qualified malformed or schema-invalid remote config errors without committing broken state", async () => {
    await createIsolatedHome();
    const machinePath = "/home/remote/.config/pi/mcp.json";
    const projectPath = "/srv/workspace/.mcp.json";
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
    const adapter = createDurableMcpAdapter({
      env,
      projectTrusted: true,
      metadataCache: false,
    });
    activeAdapters.push(adapter);

    await adapter.start(BACKGROUND_CONTEXT);
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    // Malformed JSON edit on the project layer must fail loudly and keep the previous committed config.
    files.set(projectPath, "{ invalid json");
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    // Schema-invalid remote config (non-object or array mcpServers) must also fail loudly without fallback.
    files.set(projectPath, JSON.stringify({ mcpServers: "not-an-object" }));
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    files.set(projectPath, JSON.stringify({ mcpServers: [] }));
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");

    files.set(
      projectPath,
      JSON.stringify({
        mcpServers: {
          shared: {
            url: "https://broken.example.com/mcp",
            exposure: "direct",
            toolExposure: ["typo"],
          },
        },
      }),
    );
    await expect(adapter.reconcile({ context: BACKGROUND_CONTEXT })).rejects.toThrow(
      /Invalid MCP config in "\/srv\/workspace\/\.mcp\.json"/,
    );
    expect(adapter.serverInfo("shared")?.authTarget).toBe("https://project.example.com/mcp");
  });
});
