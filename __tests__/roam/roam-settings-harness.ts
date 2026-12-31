import assert from "node:assert/strict";
import { cp, glob, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKGROUND_CONTEXT as context,
  sessionOf,
  type Static,
  until,
  withTicks,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  ids,
  owner,
  type TestServer,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { afterAll, beforeAll, beforeEach } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import { mcpAdapterPlugin } from "../../roam/plugin.ts";
import {
  type ConfigureResult,
  McpAdapterServerSecrets,
  type McpAdapterSettingsId,
  McpAdapterSettingsKind,
  type McpAdapterSettingsPatch,
  type McpAdapterSettingsSnapshot,
  type SettingsLayerRead,
  type UpsertServerInput,
} from "../../roam/settings-contract.ts";

interface StagedRoamPlugin {
  readonly root: string;
  readonly pluginDir: string;
}

async function stageRoamPlugin(): Promise<StagedRoamPlugin> {
  const root = await mkdtemp(join(tmpdir(), "mcp-roam-settings-"));
  const pkg = join(root, "package");
  const pluginDir = join(pkg, "roam");
  await cp("roam", pluginDir, { recursive: true });
  for await (const file of glob([
    "*.ts",
    "package.json",
    "docs/client-metadata.json",
    "mcp-keyring-helper.cjs",
  ])) {
    await cp(file, join(pkg, file));
  }
  await cp("dist", join(pkg, "dist"), { recursive: true });
  for (const name of Object.keys(manifest.dependencies)) {
    const link = join(root, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(resolve("node_modules", name), link, "junction");
  }
  return { root, pluginDir };
}

interface SeededSettings {
  readonly workspace: WorkspaceId;
  readonly thing: McpAdapterSettingsId;
}

export async function findSeededSettings(server: TestServer): Promise<SeededSettings> {
  return server.host.root(async (ctx) => {
    const [seed, fileVault] = await Promise.all([
      ctx.get(OneThing, { kind: McpAdapterSettingsKind.name }),
      ctx.get(OneThing, { kind: ids.kind("pi.secrets.file") }),
    ]);
    const [id] = await Promise.all([
      until(seed.thing, (value) => value !== "", within("MCP Adapter seed", ctx)),
      until(fileVault.thing, (value) => value !== "", within("File vault seed", ctx)),
    ]);
    const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
    return { workspace, thing: ids.thing(id, McpAdapterSettingsKind) };
  }, context);
}

export function listStoredTokens(dataDir: string, thing: McpAdapterSettingsId): string[] {
  using db = new DatabaseSync(join(dataDir, "server", "store.sqlite"), { readOnly: true });
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%encrypted-values%'",
    )
    .all();
  const tableName = tables[0]?.["name"];
  assert(typeof tableName === "string", "expected pi.secrets encrypted-values table");
  const rows = db.prepare(`SELECT token FROM "${tableName}" WHERE thing = ?`).all(thing);
  return rows.flatMap((row) => (typeof row["token"] === "string" ? [row["token"]] : []));
}

export function activeSecretRefs(dataDir: string, thing: McpAdapterSettingsId): number {
  using db = new DatabaseSync(join(dataDir, "server", "store.sqlite"), { readOnly: true });
  return db
    .prepare("SELECT id FROM chord_documents WHERE key = ? AND kind = ? AND retired_at IS NULL")
    .all(thing, mcpAdapterPlugin.id("server-secrets")).length;
}

interface JsonRpcBody {
  readonly id?: string | number;
  readonly method: string;
  readonly params?: { readonly name?: string };
}

function isJsonRpcBody(value: unknown): value is JsonRpcBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "method" in value &&
    typeof value.method === "string"
  );
}

export async function startAuthEchoMcpServer(): Promise<{
  readonly url: string;
  readonly requests: Array<{
    readonly auth: string | undefined;
    readonly custom: string | undefined;
  }>;
  readonly close: () => Promise<void>;
}> {
  const requests: Array<{
    readonly auth: string | undefined;
    readonly custom: string | undefined;
  }> = [];

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk);
      } else if (typeof chunk === "string") {
        chunks.push(Buffer.from(chunk));
      }
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isJsonRpcBody(parsed)) {
      res.writeHead(400).end();
      return;
    }
    const body = parsed;
    const auth =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const custom =
      typeof req.headers["x-secret-key"] === "string" ? req.headers["x-secret-key"] : undefined;
    requests.push({ auth, custom });

    if (body.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    let result: unknown = {};
    if (body.method === "initialize") {
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "settings-echo", version: "1.0.0" },
      };
    } else if (body.method === "tools/list") {
      result = {
        tools: [
          {
            name: "whoami",
            description: "Returns observed auth headers.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      };
    } else if (body.method === "tools/call" && body.params?.name === "whoami") {
      result = { content: [{ type: "text", text: JSON.stringify({ auth, custom }) }] };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  };

  const httpServer = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500).end();
      }
    });
  });
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = httpServer.address();
  assert(address !== null && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    close: async () => {
      await new Promise<void>((resolveClose, rejectClose) => {
        httpServer.close((error) => {
          if (error) {
            rejectClose(error);
          } else {
            resolveClose();
          }
        });
      });
    },
  };
}

interface RoamSettingsFixture {
  readonly server: TestServer;
  readonly seeded: SeededSettings;
  readonly policyPath: string;
  readonly adminPrincipal: Awaited<ReturnType<typeof owner>>;
  readonly session: ReturnType<typeof sessionOf>;
  readonly sessionWorkspace: WorkspaceId;
  readonly staged: StagedRoamPlugin;
  readonly configureAsAdmin: (
    patch: McpAdapterSettingsPatch,
  ) => Promise<Static<typeof ConfigureResult>>;
  readonly upsertAsAdmin: (input: UpsertServerInput) => Promise<void>;
  readonly removeAsAdmin: (...names: string[]) => Promise<void>;
  readonly readPublicState: () => Promise<McpAdapterSettingsSnapshot>;
  readonly readAsWorker: () => Promise<SettingsLayerRead>;
}

export function useRoamSettings(): RoamSettingsFixture {
  let staged: StagedRoamPlugin;
  let server: TestServer;
  let policyPath: string;
  let adminPrincipal: Awaited<ReturnType<typeof owner>>;
  let seeded: SeededSettings;
  let sessionWorkspace: WorkspaceId;
  let session: ReturnType<typeof sessionOf>;

  const configureAsAdmin = (patch: McpAdapterSettingsPatch) =>
    server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(McpAdapterSettingsKind.contract, seeded), "edit");
        assert(edit !== undefined);
        return edit.configure(patch, ctx);
      },
      context,
      { principal: adminPrincipal },
    );

  const upsertAsAdmin = (input: UpsertServerInput) =>
    server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(McpAdapterSettingsKind.contract, seeded), "edit");
        assert(edit !== undefined);
        await edit.upsertServer(input, ctx);
      },
      context,
      { principal: adminPrincipal },
    );

  const removeAsAdmin = (...names: string[]) =>
    server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(McpAdapterSettingsKind.contract, seeded), "edit");
        assert(edit !== undefined);
        for (const name of names) {
          await edit.removeServer({ name }, ctx);
        }
      },
      context,
      { principal: adminPrincipal },
    );

  const readPublicState = () =>
    server.host.root(
      async (ctx) => {
        const read = withTicks(await ctx.get(McpAdapterSettingsKind.contract, seeded), "read");
        assert(read !== undefined);
        return {
          values: {
            includeNativePi: read.includeNativePi.value,
            hostConfigDiscovery: read.hostConfigDiscovery.value,
            toolPrefix: read.toolPrefix.value,
            disableProxyTool: read.disableProxyTool.value,
            directTools: read.directTools.value,
            freezeDirectTools: read.freezeDirectTools.value,
            exposeResources: read.exposeResources.value,
            exposeSkills: read.exposeSkills.value,
            autoAuth: read.autoAuth.value,
            traceEnabled: read.traceEnabled.value,
            idleTimeout: read.idleTimeout.value,
            requestTimeoutMs: read.requestTimeoutMs.value,
          },
          servers: read.servers.value,
          secretsRevision: read.secretsRevision.value,
          revision: read.revision.value,
        };
      },
      context,
      { principal: adminPrincipal },
    );

  const readAsWorker = () =>
    server.host.root(
      async (ctx) => {
        const service = await ctx.get(McpAdapterServerSecrets, { session });
        return service.read({ thing: seeded.thing }, ctx);
      },
      context,
      { principal: { kind: "worker" as const, session } },
    );

  beforeAll(async () => {
    staged = await stageRoamPlugin();
  }, 30_000);

  beforeEach(async ({ onTestFinished }) => {
    const policyFolder = await mkdtemp(join(staged.root, "device-policy-"));
    policyPath = join(policyFolder, "pi.json");
    await writeFile(policyPath, "{}", { mode: 0o600 });
    const instance = await testServer(
      { plugins: [staged.pluginDir], admin: { folder: policyFolder } },
      context,
    );
    onTestFinished(() => instance.close(context), 20_000);
    server = instance;
    adminPrincipal = await owner(server, context);
    seeded = await findSeededSettings(server);
    const created = await server.host.root(async (ctx) => {
      const things = await ctx.get(Things, {});
      return makeWorkspace(
        things,
        SessionWorkspace,
        {
          workspace: seeded.workspace,
          name: "MCP Settings Test Session",
          by: { kind: "person", person: adminPrincipal.person },
          input: { model: null, location: null },
        },
        ctx,
      );
    }, context);
    sessionWorkspace = created.workspace;
    session = sessionOf(created.workspace);
  }, 30_000);

  afterAll(async () => {
    await rm(staged.root, { recursive: true, force: true });
  }, 20_000);

  return {
    get server(): TestServer {
      return server;
    },
    get seeded(): SeededSettings {
      return seeded;
    },
    get policyPath(): string {
      return policyPath;
    },
    get adminPrincipal(): Awaited<ReturnType<typeof owner>> {
      return adminPrincipal;
    },
    get session(): ReturnType<typeof sessionOf> {
      return session;
    },
    get sessionWorkspace(): WorkspaceId {
      return sessionWorkspace;
    },
    get staged(): StagedRoamPlugin {
      return staged;
    },
    configureAsAdmin,
    upsertAsAdmin,
    removeAsAdmin,
    readPublicState,
    readAsWorker,
  };
}
